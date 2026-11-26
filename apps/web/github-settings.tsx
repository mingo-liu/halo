import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { githubConnection } from '../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../packages/contracts/index.ts';
import { api, errorMessage } from './api.ts';
import { dateText, Notice } from './ui.tsx';

export function GitHubSettings() {
  const [connection, setConnection] = useState<GitHubConnection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/connectors/github', githubConnection, { signal: controller.signal }).then(setConnection)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function change(action: 'connect' | 'check' | 'disconnect', event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const form = event?.currentTarget;
    const token = form ? new FormData(form).get('token') : undefined;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const next = await api(`/connectors/github${action === 'check' ? '/check' : ''}`, githubConnection, {
        method: action === 'connect' ? 'PUT' : action === 'check' ? 'POST' : 'DELETE',
        body: action === 'connect' ? { token } : undefined,
      });
      setConnection(next);
      form?.reset();
      setStatus(action === 'disconnect' ? '已删除 Halo 保存的连接凭据。需要彻底撤销令牌时，请前往 GitHub 设置。' : 'GitHub 连接验证成功。');
    } catch (cause) {
      setError(errorMessage(cause));
      try { setConnection(await api('/connectors/github', githubConnection)); } catch {}
    } finally { setBusy(false); }
  }
  return <section className="panel-form" aria-labelledby="github-heading">
    <h2 id="github-heading">第三方连接 · GitHub</h2>
    {!connection && !error && <p role="status">正在加载连接…</p>}
    {connection && <p>{connection.status === 'disconnected' ? '未连接' : `${connection.status === 'connected' ? '已连接' : '连接异常'} · ${connection.login}`}</p>}
    {connection && connection.status !== 'disconnected' && <>
      <p className="muted">最近检查：{dateText(connection.checkedAt)}</p>
      {connection.message && <Notice error={connection.message} />}
      <div className="actions"><button className="button secondary" disabled={busy} onClick={() => void change('check')}>检查连接</button>
        <button className="button danger" disabled={busy} onClick={() => void change('disconnect')}>断开连接</button></div>
    </>}
    <p className="muted">Halo 仅读取令牌允许访问的仓库和 Issue。连接后可在对话中要求列出仓库，或读取指定仓库的 Issue；读取结果会发送给当前模型服务。</p>
    <form className="panel-form connector-form" onSubmit={(event) => void change('connect', event)}>
      <label>GitHub 访问令牌<input name="token" type="password" autoComplete="off" spellCheck={false} maxLength={500} required placeholder="Fine-grained personal access token" /></label>
      <p className="muted">建议只授权所需仓库，Metadata 和 Issues 均设为只读。令牌在服务端加密保存。</p>
      <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer noopener">前往 GitHub 创建令牌</a>
      <button className="button primary" disabled={busy}>{busy ? '正在处理…' : connection?.status === 'disconnected' ? '连接 GitHub' : '连接或更换令牌'}</button>
    </form>
    <Notice error={error} /><p className="live-status" role="status">{status}</p>
  </section>;
}
