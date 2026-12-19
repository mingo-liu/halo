import { randomUUID } from 'node:crypto';
import type { AuthInteraction, AuthPrompt, Credential } from '@earendil-works/pi-ai';
import { authEvent, authPrompt } from '../../../packages/contracts/providers.ts';
import type { AuthSession } from '../../../packages/contracts/providers.ts';
import { HttpError, required } from '../errors.ts';

type Pending = { id: string; value: AuthPrompt; resolve: (value: string) => void; reject: (cause: Error) => void };
type Listener = (view: AuthSession) => void;
type Session = { view: AuthSession; controller: AbortController; pending?: Pending; done: Promise<void>; timer: ReturnType<typeof setTimeout>; listeners: Set<Listener> };

export class ModelAuthSessions {
  readonly #sessions = new Map<string, Session>();
  #emit(session: Session) {
    if (session.listeners.size === 0) return;
    const listeners = [...session.listeners];
    if (session.view.status !== 'pending') session.listeners.clear();
    for (const listener of listeners) {
      try {
        listener(structuredClone(session.view));
      } catch {
        session.listeners.delete(listener);
      }
    }
  }
  start(providerId: string, login: (interaction: AuthInteraction, sessionId: string) => Promise<Credential>, save: (credential: Credential, signal: AbortSignal) => Promise<void>): AuthSession {
    this.prune();
    if ([...this.#sessions.values()].some((session) => session.view.status === 'pending')) throw new HttpError(409, '请先完成或取消当前模型连接。');
    const controller = new AbortController();
    const view: AuthSession = { id: randomUUID(), providerId, status: 'pending', expiresAt: Date.now() + 600_000, events: [], prompt: null, message: '' };
    const session: Session = { view, controller, done: Promise.resolve(), timer: setTimeout(() => this.cancel(view.id), 600_000), listeners: new Set() };
    session.timer.unref();
    this.#sessions.set(view.id, session);
    const interaction: AuthInteraction = {
      signal: controller.signal,
      notify: (event) => {
        if (view.status !== 'pending') return;
        const parsed = authEvent.parse(event);
        view.events = [...view.events.filter((event) => parsed.type !== 'progress' || event.type !== 'progress').slice(-19), parsed];
        this.#emit(session);
      },
      prompt: (value) => new Promise<string>((resolve, reject) => {
        const signal = value.signal ? AbortSignal.any([controller.signal, value.signal]) : controller.signal;
        if (signal.aborted) { reject(new Error('Cancelled')); return; }
        const parsed = authPrompt.parse(value);
        const id = randomUUID();
        const cleanup = () => {
          signal.removeEventListener('abort', abort);
          if (session.pending?.id === id) {
            session.pending = undefined;
            view.prompt = null;
            if (view.status === 'pending') this.#emit(session);
          }
        };
        const abort = () => { cleanup(); reject(new Error('Cancelled')); };
        signal.addEventListener('abort', abort, { once: true });
        session.pending = { id, value, resolve: (answer) => { cleanup(); resolve(answer); }, reject: (cause) => { cleanup(); reject(cause); } };
        view.prompt = { id, value: parsed };
        this.#emit(session);
      }),
    };
    session.done = Promise.resolve().then(() => login(interaction, view.id)).then(async (credential) => {
      controller.signal.throwIfAborted();
      await save(credential, controller.signal);
      view.status = 'succeeded'; view.message = '连接信息已保存，请选择模型并测试连接。';
    }).catch(() => {
      if (view.status === 'cancelled') return;
      view.status = 'failed'; view.message = '认证失败，请检查账号权限、网络及回调地址后重试。';
    }).finally(() => {
      clearTimeout(session.timer);
      session.pending?.reject(new Error('Login finished'));
      // Authorization URLs and device codes are no longer useful after the flow ends.
      view.events = [];
      this.#emit(session);
    });
    return this.get(view.id);
  }
  get(id: string): AuthSession {
    this.prune();
    return structuredClone(required(this.#sessions.get(id), '登录会话已过期，请重新连接。').view);
  }
  subscribe(id: string, listener: Listener): () => void {
    this.prune();
    const session = required(this.#sessions.get(id), '登录会话已过期，请重新连接。');
    if (session.view.status !== 'pending') return () => {};
    session.listeners.add(listener);
    return () => { session.listeners.delete(listener); };
  }
  listenerCount(id: string): number {
    return this.#sessions.get(id)?.listeners.size ?? 0;
  }
  answer(id: string, promptId: string, answer: string) {
    const session = required(this.#sessions.get(id));
    if (session.view.status !== 'pending' || session.view.expiresAt <= Date.now()) throw new HttpError(409, '登录会话已结束。');
    const pending = session.pending;
    if (!pending || pending.id !== promptId) throw new HttpError(409, '登录步骤已更新，请刷新后继续。');
    if (pending.value.type === 'secret' && !answer.trim()) throw new HttpError(400, '凭据不能为空。');
    if (pending.value.type === 'select' && !pending.value.options.some((item) => item.id === answer)) throw new HttpError(400, '请选择有效的认证方式。');
    pending.resolve(answer);
    return this.get(id);
  }
  cancel(id: string) {
    const session = this.#sessions.get(id);
    if (!session || session.view.status !== 'pending') return;
    session.view.status = 'cancelled'; session.view.message = '连接已取消。';
    session.view.events = [];
    clearTimeout(session.timer); session.controller.abort();
    this.#emit(session);
  }
  prune() {
    for (const [id, session] of this.#sessions) if (session.view.expiresAt < Date.now()) {
      this.cancel(id); this.#sessions.delete(id);
    }
  }
  async close() {
    for (const id of this.#sessions.keys()) this.cancel(id);
    await Promise.allSettled([...this.#sessions.values()].map((session) => session.done));
    this.#sessions.clear();
  }
  get pending() { return [...this.#sessions.values()].some((session) => session.view.status === 'pending'); }
}
