import { t } from './i18n.ts';
import { ArrowUp, Bell, CalendarDays, Clock3, ListTodo, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import {
  history, isTerminal, note, run, runSubmission, schedule, scheduleInput, subagent, thread,
} from '../../packages/contracts/index.ts';
import type { AccessRequest, Attachment, History, InboxItem, Run, Schedule, Subagent, Thread, TimelineItem } from '../../packages/contracts/index.ts';
import { api, errorMessage, success } from './api.ts';
import { Link, navigate } from './navigation.tsx';
import { SubagentActivity } from './conversation/subagents.tsx';
import { RunControls, RunSummary, Timeline, useRunView } from './conversation/run-view.tsx';
import { Blank, dateText, Notice, PageTitle, Status } from './ui.tsx';
import { encodeFile, FilePicker } from './conversation/file-picker.tsx';
import { AccessRequestCard } from './conversation/access-request-card.tsx';
import { MESSAGE_LIMIT, useSpeechInput } from './speech/use-speech-input.ts';
import { SpeechInputButton, SpeechInputSession } from './speech/speech-input-button.tsx';
import { ComposerModelInfo } from './conversation/model-info.tsx';

const activeStatus = (run: Run) => !isTerminal(run.status);
const triggerNames: Record<Run['trigger'], string> = { manual: '对话', schedule: '定时', trial: '试跑' };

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

export function Chat({ selected, runs, refresh, showApprovals }: { selected?: Thread; runs: Run[]; refresh: () => void; showApprovals: () => void }) {
  const latest = selected && runs.find((item) => item.threadId === selected.id);
  const [children, setChildren] = useState<Subagent[]>([]);
  const [backgroundNotice, setBackgroundNotice] = useState<string[]>([]);
  const delivered = useRef(new Set<string>());
  const initialized = useRef(false);
  const [localRun, setLocalRun] = useState<Run>();
  const [message, setMessage] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const [state, setState] = useState<History>({ items: [], cursor: null });
  const [sending, setSending] = useState(false);
  const [modelSaving, setModelSaving] = useState(false);
  const submitting = useRef(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ text: string; key: string; threadId: string; files: File[] }>(undefined);
  const conversation = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const speech = useSpeechInput({ onChange: setMessage, onFinish: () => requestAnimationFrame(() => composer.current?.focus()) });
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
      setState((previous) => ({ items: mergeTimeline(previous.items, incoming.items), cursor: previous.cursor ?? incoming.cursor }));
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => abort.abort();
  }, [selected?.id, view?.run.status]);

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
      setState((previous) => ({ items: mergeTimeline(previous.items, incoming.items), cursor: previous.cursor ?? incoming.cursor }));
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => abort.abort();
  }, [selected?.id, runs]);

  async function loadEarlier() {
    if (!selected || !state.cursor) return;
    setLoadingEarlier(true);
    try {
      const incoming = await api(`/threads/${selected.id}/messages?before=${encodeURIComponent(state.cursor)}`, history);
      setState((previous) => ({ items: mergeTimeline(incoming.items, previous.items), cursor: incoming.cursor }));
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setLoadingEarlier(false); }
  }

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
        method: 'POST', body: { key: submission.key, prompt: text, files: await Promise.all(files.map(encodeFile)) },
      });
      setLocalRun(item);
      setState((previous) => ({ ...previous, items: mergeTimeline(previous.items.map((entry) =>
        busy && entry.kind === 'message' && entry.role === 'assistant' && entry.runId === item.id ? { ...entry, superseded: true } : entry), [item.message]) }));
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

  const items = mergeTimeline(state.items, view?.items ?? []);
  const messages = items.filter((item) => item.kind === 'message').map((item) =>
    adjusting && item.kind === 'message' && item.role === 'assistant' && item.runId === current?.id ? { ...item, superseded: true } : item);
  useEffect(() => {
    const area = conversation.current;
    if (area && followBottom.current) area.scrollTop = area.scrollHeight;
  }, [view?.partial, view?.items, state.items, waiting]);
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
    return () => observer.disconnect();
  }, [selected?.id, current?.id]);
  if (!selected && !current) return <div className="chat chat-home">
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
  </div>;

  return <div className="chat chat-active">
    <div className="conversation" ref={conversation} onScroll={(event) => {
      const area = event.currentTarget;
      followBottom.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
    }}>
      {state.cursor && <button className="button subtle" disabled={loadingEarlier} onClick={() => void loadEarlier()}>{t('加载较早消息')}</button>}
      <div className="sr-only" role="status" aria-live="polite">{backgroundNotice.length > 0 && t('{titles}的后台结果已送达。', { titles: backgroundNotice.join(', ') })}</div>
      <Timeline items={messages} partial={partial} onEdit={async (text, attachments: Attachment[] = []) => {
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
      }} />
      <SubagentActivity items={children} refresh={refresh} />
      {waiting && <div className="typing-indicator" role="status">
        {adjusting ? <span>{t('正在根据新要求调整…')}</span> : <><span className="sr-only">{connection === 'reconnecting' ? t('正在重新连接任务进度…') : t('Halo 正在回复…')}</span>
          <span className="typing-dots" aria-hidden="true"><span /><span /><span /></span></>}
      </div>}
      {view?.run.status === 'waiting_approval' && <div className="chat-approval-notice" role="status"><span>{t('等待你确认')}</span><button type="button" className="button subtle" onClick={showApprovals}>{t('查看审批')}</button></div>}
      {view && (!busy || view.run.status === 'waiting_approval' || view.run.status === 'retry_wait') && (view.artifacts.length > 0 || view.approvals.length > 0 || view.run.error || view.run.retryCount > 0) && <RunSummary view={view} refresh={refresh} />}
      {view && !busy && view.artifacts.length === 0 && view.approvals.length === 0 && !view.run.error && view.run.retryCount === 0
        && <div className="chat-run-actions"><RunControls item={view.run} refresh={refresh} /></div>}
    </div>
    <div className="composer-layer" ref={composerLayer}>
    <form className={`composer followup${speech.active ? ' speech-active' : ''}`} onSubmit={(event) => void submit(event)}>
      {speech.active ? <SpeechInputSession speech={speech} /> : <>
      {preparingFiles && <p className="attachment-upload-status" role="status">{t('正在准备原消息附件…')}</p>}
      <FilePicker files={files} onChange={setFiles} onError={setError} disabled={sending || preparingFiles} />
      <label className="sr-only" htmlFor="followup">{t('追问内容')}</label>
      <textarea ref={composer} id="followup" placeholder={busy ? t('补充要求或调整方向…') : current ? t('继续追问') : t('描述你的任务…')} value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={sendOnEnter} enterKeyHint="send" maxLength={MESSAGE_LIMIT} required={!files.length} disabled={sending || preparingFiles} readOnly={speech.active} />
      <div className="composer-bottom"><span>{busy ? t('可以继续发送消息') : t('发送到当前会话')}</span>
        <ComposerModelInfo onSavingChange={setModelSaving} />
        <SpeechInputButton speech={speech} disabled={sending || preparingFiles || modelSaving} start={() => speech.start(message)} />
        {busy && current && <RunControls item={view?.run ?? current} refresh={refresh} compact />}
        {(!busy || message.trim() || files.length > 0) && <button className="icon-button primary" type="submit" disabled={(!message.trim() && !files.length) || sending || preparingFiles || modelSaving || speech.active} aria-label={t('发送消息')}><ArrowUp size={20} aria-hidden /></button>}
      </div>
      </>}
    </form>
    <Notice error={error || viewError} />
    </div>
  </div>;
}

export function Tasks({ runs, selected, refresh, showApprovals }: { runs: Run[]; selected?: string; refresh: () => void; showApprovals: () => void }) {
  const { view, connection, error } = useRunView(selected);
  return <div className="page">
    <PageTitle title={t('任务')} description={t('查看后台执行、结果与遇到的问题。')} action={<Link className="button primary" href="/?new=1"><Plus size={16} aria-hidden />{t('新建任务')}</Link>} />
    <Notice error={error} />
    {selected && view && <section className="selected-run">
      <div className="row between"><h2>{view.run.prompt}</h2><Link href={`/?thread=${(view.delegation?.parentThreadId ?? view.run.threadId)}`}>{t('打开对话')}</Link></div>
      <Timeline items={view.items} partial={view.partial} />
      <RunSummary view={view} refresh={refresh} />
      {view.accessRequests.length > 0 && <button type="button" className="button subtle" onClick={showApprovals}>{t('查看审批')}</button>}
      <p className="live-status" role="status">{connection === 'reconnecting' && !isTerminal(view.run.status) ? t('正在重新连接任务进度…') : ''}</p>
    </section>}
    {runs.length === 0 ? <Blank title={t('暂无任务')} text={t('从对话发起一项任务后，它会出现在这里。')} /> : (
      <ul className="entry-list">{runs.map((item) => <li key={item.id}>
        <Link className="entry" href={`/runs?run=${item.id}`} aria-current={selected === item.id ? 'true' : undefined}>
          <span className="entry-icon"><ListTodo size={18} aria-hidden /></span>
          <span className="entry-text"><strong>{item.prompt}</strong><small>{t(triggerNames[item.trigger])} · {dateText(item.createdAt)}</small></span>
          <Status run={item} />
        </Link>
      </li>)}</ul>
    )}
  </div>;
}

export function Inbox({ items, runs, requests, refresh }: { items: InboxItem[]; runs: Run[]; requests: AccessRequest[]; refresh: () => void }) {
  const [error, setError] = useState('');
  const labels: Record<InboxItem['kind'], string> = { approval: '等待你确认', result: '任务已完成', failure: '任务未完成', skipped: '已跳过' };
  async function read(item: InboxItem) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      navigate(`/runs?run=${item.runId}`);
    } catch (cause) { setError(errorMessage(cause)); }
  }
  return <div className="page"><PageTitle title={t('收件箱')} description={t('处理确认事项，查看后台与定时任务交付。')} />
    <Notice error={error} />
    {requests.filter((item) => item.status === 'pending').map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />)}
    {items.length === 0 && !requests.some((item) => item.status === 'pending') ? <Blank title={t('收件箱已清空')} text={t('需要你确认的操作和后台任务结果会汇集在这里。')} /> :
      <ul className="entry-list">{items.map((item) => <li key={item.id}><button className="entry" onClick={() => void read(item)}>
        <span className="entry-icon"><Bell size={18} aria-hidden /></span><span className="entry-text">
          <strong>{t(labels[item.kind])}{!item.read && <span className="unread" aria-label={t('未读')} />}</strong>
          <small>{runs.find((run) => run.id === item.runId)?.prompt ?? dateText(item.time)}</small>
        </span><time dateTime={new Date(item.time).toISOString()}>{dateText(item.time)}</time>
      </button></li>)}</ul>}
  </div>;
}

const weekdays = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
function ScheduleForm({ previous, origin, onClose, refresh }: { previous?: Schedule; origin?: Run; onClose: () => void; refresh: () => void }) {
  const [cadence, setCadence] = useState(previous?.period.kind ?? 'weekly');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError('');
    try {
      const input = scheduleInput.parse({
        title: form.get('title'), prompt: form.get('prompt'), time: form.get('time'), timezone: form.get('timezone'),
        enabled: previous?.enabled ?? true,
        period: cadence === 'daily' ? { kind: 'daily' } : { kind: 'weekly', weekday: Number(form.get('weekday')) },
      });
      await api(previous ? `/schedules/${previous.id}` : '/schedules', schedule, { method: previous ? 'PATCH' : 'POST', body: input });
      refresh();
      onClose();
    } catch (cause) { setError(cause instanceof Error && cause.name === 'ZodError' ? '请检查任务内容、执行时间和 IANA 时区。' : errorMessage(cause)); }
    finally { setSaving(false); }
  }
  return <form className="panel-form" onSubmit={(event) => void save(event)}>
    <h2>{previous ? t('编辑执行计划') : t('新建执行计划')}</h2>
    <label>{t('计划名称')}<input name="title" defaultValue={previous?.title ?? (origin ? [...origin.prompt].slice(0, 42).join('') : '')} required maxLength={120} /></label>
    <label>{t('任务内容')}<textarea name="prompt" defaultValue={previous?.prompt ?? origin?.prompt} required maxLength={12000} rows={4} /></label>
    <div className="form-grid">
      <label>{t('重复频率')}<select value={cadence} onChange={(event) => setCadence(event.target.value === 'daily' ? 'daily' : 'weekly')}>
        <option value="daily">{t('每日')}</option><option value="weekly">{t('每周')}</option>
      </select></label>
      {cadence === 'weekly' && <label>{t('执行日期')}<select name="weekday" defaultValue={previous?.period.kind === 'weekly' ? previous.period.weekday : 1}>
        {weekdays.map((day, index) => <option key={day} value={index + 1}>{t(day)}</option>)}
      </select></label>}
      <label>{t('本地时间')}<input type="time" name="time" defaultValue={previous?.time ?? '09:00'} required /></label>
      <label>{t('时区')}<input name="timezone" defaultValue={previous?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} required /></label>
    </div>
    <Notice error={error} />
    <div className="actions"><button className="button primary" disabled={saving}>{t('保存计划')}</button><button type="button" className="button secondary" onClick={onClose}>{t('取消')}</button></div>
  </form>;
}

export function Schedules({ items, origin, refresh }: { items: Schedule[]; origin?: Run; refresh: () => void }) {
  const [form, setForm] = useState<Schedule | 'new'>();
  const [working, setWorking] = useState('');
  const [confirmDelete, setConfirmDelete] = useState('');
  const [error, setError] = useState('');
  const editing = form ?? (origin ? 'new' : undefined);
  function closeForm() { setForm(undefined); if (origin) navigate('/schedules'); }
  async function change(item: Schedule, action: 'trial' | 'toggle' | 'delete') {
    setWorking(item.id);
    setError('');
    try {
      if (action === 'delete') await api(`/schedules/${item.id}`, success, { method: 'DELETE' });
      if (action === 'toggle') await api(`/schedules/${item.id}`, schedule, { method: 'PATCH', body: { enabled: !item.enabled } });
      if (action === 'trial') {
        const value = await api(`/schedules/${item.id}/runs`, run, { method: 'POST', body: { key: crypto.randomUUID() } });
        navigate(`/runs?run=${value.id}`);
      }
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(''); }
  }
  return <div className="page">
    <PageTitle title={t('定时任务')} description={t('把重复的工作交给 Halo，结果会送到站内收件箱。')}
      action={<button className="button primary" onClick={() => setForm('new')}><Plus size={16} aria-hidden />{t('新建计划')}</button>} />
    {editing && <ScheduleForm key={editing === 'new' ? 'new' : editing.id} previous={editing === 'new' ? undefined : editing} origin={origin} onClose={closeForm} refresh={refresh} />}
    <Notice error={error} />
    {items.length === 0 && !editing && <Blank title={t('暂无执行计划')} text={t('试跑一项任务，再为它设置每日或每周运行时间。')} />}
    <div className="cards">{items.map((item) => <article key={item.id} className="schedule-card">
      <div className="row"><CalendarDays size={20} aria-hidden /><h2>{item.title}</h2><span className="tag">{item.enabled ? t('已启用') : t('已暂停')}</span></div>
      <p className="preserve">{item.prompt}</p>
      <p className="muted row"><Clock3 size={15} aria-hidden />{item.period.kind === 'daily' ? t('每日') : t(weekdays[item.period.weekday - 1] ?? '')} {item.time} · {item.timezone}</p>
      {item.nextRunAt !== null && <p className="muted">{t('下次执行')} {dateText(item.nextRunAt)}</p>}
      <div className="actions">
        <button className="button secondary" disabled={working === item.id} onClick={() => void change(item, 'trial')}>{t('立即试跑')}</button>
        <button className="button subtle" onClick={() => setForm(item)}>{t('编辑')}</button>
        <button className="button subtle" disabled={working === item.id} onClick={() => void change(item, 'toggle')}>{item.enabled ? t('暂停') : t('启用')}</button>
        {confirmDelete !== item.id ? <button className="button subtle" onClick={() => setConfirmDelete(item.id)}><Trash2 size={15} aria-hidden />{t('删除')}</button>
          : <><button className="button danger" disabled={working === item.id} onClick={() => void change(item, 'delete')}>{t('确认删除')}</button><button className="button subtle" onClick={() => setConfirmDelete('')}>{t('保留')}</button></>}
      </div>
    </article>)}</div>
  </div>;
}

export const schemas = { notes: note.array(), threads: thread.array(), runs: run.array(), schedules: schedule.array() };
