import { t } from '../i18n/index.ts';
import { ArrowUp } from 'lucide-react';
import { useCallback, useImperativeHandle, useEffect, useRef, useState } from 'react';
import type { Ref, FormEvent, KeyboardEvent } from 'react';
import { history, isTerminal, runSubmission, subagent, thread } from '../../../packages/contracts/index.ts';
import type { Attachment, History, Run, Subagent, Thread, TimelineItem } from '../../../packages/contracts/index.ts';
import type { MailDraft } from '../../../packages/contracts/mail.ts';
import { api, errorMessage } from '../shared/api.ts';
import { navigate } from '../shared/navigation.tsx';
import { Notice } from '../shared/ui.tsx';
import { SubagentActivity } from './subagents.tsx';
import { RunControls, RunSummary, Timeline, useRunView } from './run-view.tsx';
import { encodeFile, FilePicker } from './file-picker.tsx';
import { MESSAGE_LIMIT, useSpeechInput } from '../speech/use-speech-input.ts';
import { SpeechInputButton, SpeechInputSession } from '../speech/speech-input-button.tsx';
import { ComposerModelInfo } from './model-info.tsx';
import { MailDraftCard } from './mail-draft-card.tsx';
import { placeMailDrafts } from './mail-timeline.ts';
import { threadSyncKey } from './thread-sync.ts';

export { threadSyncKey };

const activeStatus = (run: Run) => !isTerminal(run.status);

function mergeTimeline(base: TimelineItem[], live: TimelineItem[]): TimelineItem[] {
  const flattened = new Map<string, TimelineItem>();
  for (const item of [...base, ...live]) {
    const key = item.kind === 'tool' ? `tool:${item.callId}` : item.input ? `input:${item.input.id}` : `message:${item.id}`;
    const previous = flattened.get(key);
    if (!previous || item.id > 0 || previous.id <= 0) {
      flattened.set(key, item.kind === 'message' && previous?.kind === 'message' && previous.superseded ? { ...item, superseded: true } : item);
    }
  }
  return [...flattened.values()].sort((left, right) => {
    const a = left.kind === 'message' ? left.input : undefined;
    const b = right.kind === 'message' ? right.input : undefined;
    return (a?.after ?? left.id) - (b?.after ?? right.id) || Number(Boolean(a)) - Number(Boolean(b)) || (a?.id ?? left.id) - (b?.id ?? right.id);
  });
}

type ChatProps = {
  selected?: Thread; runs: Run[]; refresh: () => void; showApprovals: () => void;
  mail: { drafts: MailDraft[]; reviewEnabled: boolean };
  incomingDraft?: { id: string; text: string } | null;
  onConsumeDraft?: () => void;
};

type EditMessage = (text: string, attachments?: Attachment[]) => void;

export function Chat({ selected, runs, refresh, showApprovals, mail, incomingDraft, onConsumeDraft }: ChatProps) {
  const latest = selected && runs.find((item) => item.threadId === selected.id);
  const [children, setChildren] = useState<Subagent[]>([]);
  const [backgroundNotice, setBackgroundNotice] = useState<string[]>([]);
  const delivered = useRef(new Set<string>());
  const initialized = useRef(false);
  const [localRun, setLocalRun] = useState<Run>();
  const [state, setState] = useState<History>({ items: [], cursor: null });
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [sending, setSending] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState('');
  const conversation = useRef<HTMLDivElement>(null);
  const composerLayer = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const current = localRun && (!latest || (localRun.id === latest.id ? localRun.revision >= latest.revision : localRun.createdAt >= latest.createdAt)) ? localRun : latest;
  const { view, connection, error: viewError } = useRunView(current?.id, current?.revision);
  const busy = view?.run && view.run.revision >= (current?.revision ?? 0) ? activeStatus(view.run) : Boolean(current && activeStatus(current));
  const adjusting = busy && Boolean((sending && selected) || view?.adjusting || (current && view && current.revision > view.run.revision));
  const partial = adjusting ? '' : view?.partial ?? '';
  const waiting = busy && !['waiting_approval', 'retry_wait'].includes(view?.run.status ?? current?.status ?? '');

  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    void api(`/threads/${selected.id}/messages`, history, { signal: abort.signal }).then((incoming) => {
      setHistoryLoaded(true);
      setState((previous) => ({ items: mergeTimeline(previous.items, incoming.items), cursor: previous.cursor ?? incoming.cursor }));
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => abort.abort();
  }, [selected?.id, view?.run.status]);

  const syncKey = threadSyncKey(selected, runs);

  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    void Promise.all([
      api(`/threads/${selected.id}/subagents`, subagent.array(), { signal: abort.signal }),
      api(`/threads/${selected.id}/messages`, history, { signal: abort.signal }),
    ]).then(([children, incoming]) => {
      if (abort.signal.aborted) return;
      const newlyDelivered = children.filter((item) => item.delivered && !delivered.current.has(item.childRunId));
      if (initialized.current && newlyDelivered.length) setBackgroundNotice(newlyDelivered.map((item) => item.title));
      for (const child of children) if (child.delivered) delivered.current.add(child.childRunId);
      initialized.current = true;
      setChildren(children);
      setHistoryLoaded(true);
      setState((previous) => ({ items: mergeTimeline(previous.items, incoming.items), cursor: previous.cursor ?? incoming.cursor }));
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => abort.abort();
  }, [selected?.id, syncKey]);

  async function loadEarlier() {
    if (!selected || !state.cursor) return;
    setLoadingEarlier(true);
    try {
      const incoming = await api(`/threads/${selected.id}/messages?before=${encodeURIComponent(state.cursor)}`, history);
      setState((previous) => ({ items: mergeTimeline(incoming.items, previous.items), cursor: incoming.cursor }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setLoadingEarlier(false); }
  }

  const items = mergeTimeline(state.items, view?.items ?? []);
  const messages = items.filter((item) => item.kind === 'message').map((item) =>
    adjusting && item.kind === 'message' && item.role === 'assistant' && item.runId === current?.id ? { ...item, superseded: true } : item);
  const mailPlacement = placeMailDrafts(messages, mail.drafts, {
    activeRunId: current?.id, hasPartial: Boolean(partial), historyLoaded,
  });
  const renderMailDrafts = (drafts: readonly MailDraft[] | undefined) => drafts?.map((draft) => <MailDraftCard key={`${draft.id}:${draft.version}`}
    draft={draft} reviewEnabled={mail.reviewEnabled} refresh={refresh} />);
  useEffect(() => {
    const area = conversation.current;
    if (area && followBottom.current) area.scrollTop = area.scrollHeight;
  }, [view?.partial, view?.items, state.items, waiting, mail.drafts.length]);
  useEffect(() => {
    const area = conversation.current;
    const layer = composerLayer.current;
    if (!area || !layer) return;
    const resize = () => {
      area.style.setProperty('--composer-height', `${layer.getBoundingClientRect().height}px`);
      if (followBottom.current) area.scrollTop = area.scrollHeight;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(layer);
    const timeline = area.querySelector('.timeline');
    if (timeline) observer.observe(timeline);
    return () => observer.disconnect();
  }, [selected?.id, current?.id]);
  const editor = useRef<EditMessage>(null);
  const onEdit = useCallback<EditMessage>((text, attachments) => editor.current?.(text, attachments), []);
  const composer = <Composer ref={editor} selected={selected} current={view?.run ?? current} busy={busy}
    sending={sending} setSending={setSending} refresh={refresh} error={error || viewError} setError={setError}
    incomingDraft={incomingDraft} onConsumeDraft={onConsumeDraft} onSubmitted={(item) => {
      setLocalRun(item);
      setState((previous) => ({ ...previous, items: mergeTimeline(previous.items.map((entry) =>
        busy && entry.kind === 'message' && entry.role === 'assistant' && entry.runId === item.id ? { ...entry, superseded: true } : entry), [item.message]) }));
    }} />;
  if (!selected && !current) return <div className="chat chat-home">{composer}</div>;

  return <div className="chat chat-active">
    <div className="conversation" ref={conversation} onScroll={(event) => {
      const area = event.currentTarget;
      followBottom.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
    }}>
      {state.cursor && <button className="button subtle" disabled={loadingEarlier} onClick={() => void loadEarlier()}>{t('加载较早消息')}</button>}
      <div className="sr-only" role="status" aria-live="polite">{backgroundNotice.length > 0 && t('{titles}的后台结果已送达。', { titles: backgroundNotice.join(', ') })}</div>
      <Timeline items={messages} partial={partial}
        afterItem={(_item, index) => renderMailDrafts(mailPlacement.afterIndex.get(index))}
        afterPartial={renderMailDrafts(mailPlacement.afterPartial)}
        onEdit={onEdit} />
      <SubagentActivity items={children} refresh={refresh} />
      {waiting && <div className="typing-indicator" role="status">
        {adjusting ? <span>{t('正在根据新要求调整…')}</span> : <><span className="sr-only">{connection === 'reconnecting' ? t('正在重新连接任务进度…') : t('Halo 正在回复…')}</span>
          <span className="typing-dots" aria-hidden="true"><span /><span /><span /></span></>}
      </div>}
      {view?.run.status === 'waiting_approval' && <div className="chat-approval-notice" role="status"><span>{t('等待你确认')}</span><button type="button" className="button subtle" onClick={showApprovals}>{t('查看审批')}</button></div>}
      {view?.run.status !== 'waiting_approval' && mailPlacement.earlierPendingCount > 0
        && <div className="chat-approval-notice" role="status"><span>{t('前面有 {count} 封邮件待审批', { count: mailPlacement.earlierPendingCount })}</span><button type="button" className="button subtle" onClick={showApprovals}>{t('查看审批')}</button></div>}
      {view && (!busy || view.run.status === 'waiting_approval' || view.run.status === 'retry_wait') && (view.artifacts.length > 0 || view.run.error || view.run.retryCount > 0) && <RunSummary view={view} refresh={refresh} />}
      {view && !busy && view.artifacts.length === 0 && !view.run.error && view.run.retryCount === 0
        && <div className="chat-run-actions"><RunControls item={view.run} refresh={refresh} /></div>}
    </div>
    <div className="composer-layer" ref={composerLayer}>
      {composer}
    </div>
  </div>;
}

function Composer({ ref, selected, current, busy, sending, setSending, refresh, error, setError, incomingDraft, onConsumeDraft, onSubmitted }:
  Pick<ChatProps, 'selected' | 'refresh' | 'incomingDraft' | 'onConsumeDraft'> & {
    ref: Ref<EditMessage>; current?: Run; busy: boolean; sending: boolean; setSending: (value: boolean) => void;
    error: string; setError: (value: string) => void; onSubmitted: (item: Run & { message: TimelineItem }) => void;
  }) {
  const [message, setMessage] = useState('');
  const [draftConflict, setDraftConflict] = useState<{ id: string; text: string } | null>(null);
  const consumedDraftId = useRef<string | null>(null);
  useEffect(() => {
    if (!incomingDraft || consumedDraftId.current === incomingDraft.id) return;
    consumedDraftId.current = incomingDraft.id;
    if (!message.trim()) {
      setMessage(incomingDraft.text);
      onConsumeDraft?.();
      requestAnimationFrame(() => composer.current?.focus());
    } else {
      setDraftConflict(incomingDraft);
    }
  }, [incomingDraft, message, onConsumeDraft]);
  const [files, setFiles] = useState<File[]>([]);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const submitting = useRef(false);
  const pending = useRef<{ text: string; key: string; threadId: string; files: File[] }>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const speech = useSpeechInput({ onChange: setMessage, onFinish: () => requestAnimationFrame(() => composer.current?.focus()) });
  useImperativeHandle(ref, () => async (text, attachments: Attachment[] = []) => {
    if (sending || preparingFiles) return;
    speech.cancel();
    setError('');
    setMessage(text);
    setFiles([]);
    composer.current?.focus();
    if (!attachments.length) return;
    setPreparingFiles(true);
    try {
      const originals = await Promise.all(attachments.map(async (file) => {
        const response = await fetch(`/api/attachments/${file.id}`);
        if (!response.ok) throw new Error('Attachment unavailable');
        return new File([await response.blob()], file.name, { type: file.mediaType });
      }));
      setFiles(originals);
    } catch { setError('无法加载原消息的附件，请重新添加后发送。'); }
    finally { setPreparingFiles(false); requestAnimationFrame(() => composer.current?.focus()); }
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = message.trim() || (files.length ? t('请阅读上传的文件。') : '');
    if (!text || submitting.current || preparingFiles || modelSaving || speech.active) return;
    submitting.current = true;
    setSending(true);
    setError('');
    try {
      if (pending.current?.text !== text || pending.current.files.length !== files.length || pending.current.files.some((file, index) => file !== files[index])) {
        const target = selected ?? await api('/threads', thread, {
          method: 'POST', body: { title: [...(message.trim() || files[0]?.name || text)].slice(0, 42).join('') },
        });
        pending.current = { text, key: crypto.randomUUID(), threadId: target.id, files };
      }
      const submission = pending.current;
      const item = await api(`/threads/${submission.threadId}/runs`, runSubmission, {
        method: 'POST', body: { key: submission.key, prompt: text, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, files: await Promise.all(files.map(encodeFile)) },
      });
      onSubmitted(item);
      pending.current = undefined;
      setMessage('');
      setFiles([]);
      refresh();
      if (!selected) navigate(`/?thread=${submission.threadId}`);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { submitting.current = false; setSending(false); requestAnimationFrame(() => composer.current?.focus()); }
  }

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.repeat || submitting.current || preparingFiles || modelSaving || speech.active || (!message.trim() && !files.length)) return;
    event.currentTarget.form?.requestSubmit();
  }

  if (!selected && !current) return <>
    <form className={`composer${speech.active ? ' speech-active' : ''}`} onSubmit={(event) => void submit(event)}>
      {speech.active ? <SpeechInputSession speech={speech} /> : <>
      <FilePicker files={files} onChange={setFiles} onError={setError} disabled={sending} />
      <label className="sr-only" htmlFor="message">{t('任务内容')}</label>
      <textarea ref={composer} id="message" rows={1} placeholder={t('描述你的任务…')} value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={sendOnEnter} maxLength={MESSAGE_LIMIT} required={!files.length} disabled={sending} readOnly={speech.active} />
      <div className="composer-bottom">
        <ComposerModelInfo onSavingChange={setModelSaving} />
        <SpeechInputButton speech={speech} disabled={sending || modelSaving} start={() => speech.start(message)} />
        <button className="icon-button primary" type="submit" disabled={(!message.trim() && !files.length) || sending || modelSaving || speech.active} aria-label={t('提交任务')}><ArrowUp size={20} aria-hidden /></button>
      </div>
      </>}
    </form>
    <Notice error={error} />
  </>;
  return <>
    {draftConflict && (
      <div className="chat-draft-banner" role="status">
        <span>{t('输入框已有未发送草稿，要如何载入关注摘要？')}</span>
        <div className="actions">
          <button type="button" className="button secondary" onClick={() => {
            setMessage((prev) => `${prev.trimEnd()}\n\n${draftConflict.text}`);
            setDraftConflict(null);
            onConsumeDraft?.();
            requestAnimationFrame(() => composer.current?.focus());
          }}>{t('追加到末尾')}</button>
          <button type="button" className="button primary" onClick={() => {
            setMessage(draftConflict.text);
            setDraftConflict(null);
            onConsumeDraft?.();
            requestAnimationFrame(() => composer.current?.focus());
          }}>{t('替换草稿')}</button>
          <button type="button" className="button subtle" onClick={() => {
            setDraftConflict(null);
            onConsumeDraft?.();
          }}>{t('忽略')}</button>
        </div>
      </div>
    )}
    <form className={`composer followup${speech.active ? ' speech-active' : ''}`} onSubmit={(event) => void submit(event)}>
      {speech.active ? <SpeechInputSession speech={speech} /> : <>
      {preparingFiles && <p className="attachment-upload-status" role="status">{t('正在准备原消息附件…')}</p>}
      <FilePicker files={files} onChange={setFiles} onError={setError} disabled={sending || preparingFiles} />
      <label className="sr-only" htmlFor="followup">{t('追问内容')}</label>
      <textarea ref={composer} id="followup" placeholder={busy ? t('补充要求或调整方向…') : current ? t('继续追问') : t('描述你的任务…')} value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={sendOnEnter} enterKeyHint="send" maxLength={MESSAGE_LIMIT} required={!files.length} disabled={sending || preparingFiles} readOnly={speech.active} />
      <div className="composer-bottom"><span>{busy ? t('可以继续发送消息') : t('发送到当前会话')}</span>
        <ComposerModelInfo onSavingChange={setModelSaving} />
        <SpeechInputButton speech={speech} disabled={sending || preparingFiles || modelSaving} start={() => speech.start(message)} />
        {busy && current && <RunControls item={current} refresh={refresh} compact />}
        {(!busy || message.trim() || files.length > 0) && <button className="icon-button primary" type="submit" disabled={(!message.trim() && !files.length) || sending || preparingFiles || modelSaving || speech.active} aria-label={t('发送消息')}><ArrowUp size={20} aria-hidden /></button>}
      </div>
      </>}
    </form>
    <Notice error={error} />
  </>;
}
