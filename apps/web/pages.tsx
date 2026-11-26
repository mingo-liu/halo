import { ArrowUp, Bell, CalendarDays, Clock3, ListTodo, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import {
  history, isTerminal, note, preferences, run, schedule, scheduleInput, thread,
} from '../../packages/contracts/index.ts';
import type { AccessRequest, Attachment, History, InboxItem, Note, Preferences, Run, Schedule, Thread, TimelineItem } from '../../packages/contracts/index.ts';
import { api, errorMessage, success } from './api.ts';
import { Link, navigate } from './navigation.tsx';
import { RunControls, RunSummary, Timeline, useRunView } from './run-view.tsx';
import { Blank, dateText, Markdown, Notice, PageTitle, Status } from './ui.tsx';
import { encodeFile, FilePicker } from './file-picker.tsx';
import { AppearanceSettings } from './appearance-settings.tsx';
import { GitHubSettings } from './github-settings.tsx';
import { PermissionSettings } from './permission-settings.tsx';
import { AccessRequestCard } from './access-request-card.tsx';
import { DataSettings } from './data-settings.tsx';

const activeStatus = (run: Run) => !isTerminal(run.status);
const triggerNames: Record<Run['trigger'], string> = { manual: '对话', schedule: '定时', trial: '试跑' };

function mergeTimeline(base: TimelineItem[], live: TimelineItem[]): TimelineItem[] {
  const flattened = new Map<string, TimelineItem>();
  for (const item of [...base, ...live]) {
    flattened.set(item.kind === 'tool' ? `tool:${item.callId}` : `message:${item.id}`, item);
  }
  return [...flattened.values()].sort((left, right) => left.id - right.id);
}

export function Chat({ selected, runs, refresh }: { selected?: Thread; runs: Run[]; refresh: () => void }) {
  const latest = selected && runs.find((item) => item.threadId === selected.id);
  const [localRun, setLocalRun] = useState<Run>();
  const [message, setMessage] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const [state, setState] = useState<History>({ items: [], cursor: null });
  const [sending, setSending] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ text: string; key: string; threadId: string; files: File[] }>(undefined);
  const conversation = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const composerLayer = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const current = localRun && (!latest || localRun.createdAt >= latest.createdAt) ? localRun : latest;
  const { view, connection, error: viewError } = useRunView(current?.id);
  const busy = view?.run ? activeStatus(view.run) : Boolean(current && activeStatus(current));
  const waiting = busy && (view?.run.status ?? current?.status) !== 'waiting_approval';

  useEffect(() => {
    if (!selected) return;
    const abort = new AbortController();
    void api(`/threads/${selected.id}/messages`, history, { signal: abort.signal }).then((incoming) => {
      setState((previous) => ({ items: mergeTimeline(previous.items, incoming.items), cursor: previous.cursor ?? incoming.cursor }));
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => abort.abort();
  }, [selected?.id, view?.run.status]);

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
    const text = message.trim() || (files.length ? '请阅读上传的文件。' : '');
    if (!text || sending || busy || preparingFiles) return;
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
      const item = await api(`/threads/${submission.threadId}/runs`, run, {
        method: 'POST', body: { key: submission.key, prompt: text, files: await Promise.all(files.map(encodeFile)) },
      });
      setLocalRun(item);
      pending.current = undefined;
      setMessage('');
      setFiles([]);
      refresh();
      if (!selected) navigate(`/?thread=${submission.threadId}`);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setSending(false); }
  }

  function sendOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.repeat || sending || busy || preparingFiles || (!message.trim() && !files.length)) return;
    event.currentTarget.form?.requestSubmit();
  }

  const items = mergeTimeline(state.items, view?.items ?? []);
  const messages = items.filter((item) => item.kind === 'message');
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
    <form className="composer" onSubmit={(event) => void submit(event)}>
      <FilePicker files={files} onChange={setFiles} onError={setError} disabled={sending} />
      <label className="sr-only" htmlFor="message">任务内容</label>
      <textarea id="message" rows={1} placeholder="描述你的任务…" value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={sendOnEnter} maxLength={12000} required={!files.length} disabled={sending} />
      <div className="composer-bottom"><button className="icon-button primary" type="submit" disabled={(!message.trim() && !files.length) || sending} aria-label="提交任务"><ArrowUp size={20} aria-hidden /></button></div>
    </form>
    <Notice error={error} />
  </div>;

  return <div className="chat chat-active">
    <div className="conversation" ref={conversation} onScroll={(event) => {
      const area = event.currentTarget;
      followBottom.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
    }}>
      {state.cursor && <button className="button subtle" disabled={loadingEarlier} onClick={() => void loadEarlier()}>加载较早消息</button>}
      <Timeline items={messages} partial={view?.partial ?? ''} onEdit={async (text, attachments: Attachment[] = []) => {
        if (sending || preparingFiles) return;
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
      {waiting && <div className="typing-indicator" role="status">
        <span className="sr-only">{connection === 'reconnecting' ? '正在重新连接任务进度…' : 'Halo 正在回复…'}</span>
        <span className="typing-dots" aria-hidden="true"><span /><span /><span /></span>
      </div>}
      {view && (!busy || view.run.status === 'waiting_approval') && (view.artifacts.length > 0 || view.approvals.length > 0 || view.accessRequests.length > 0 || view.run.error) && <RunSummary view={view} refresh={refresh} />}
      {view && !busy && view.artifacts.length === 0 && view.approvals.length === 0 && !view.run.error
        && <div className="chat-run-actions"><RunControls item={view.run} refresh={refresh} /></div>}
    </div>
    <div className="composer-layer" ref={composerLayer}>
    <form className="composer followup" onSubmit={(event) => void submit(event)}>
      {preparingFiles && <p className="attachment-upload-status" role="status">正在准备原消息附件…</p>}
      <FilePicker files={files} onChange={setFiles} onError={setError} disabled={sending || preparingFiles} />
      <label className="sr-only" htmlFor="followup">追问内容</label>
      <textarea ref={composer} id="followup" placeholder={busy ? '可以先写下追问，当前任务结束后发送…' : '继续追问'} value={message} onChange={(event) => setMessage(event.target.value)} onKeyDown={sendOnEnter} maxLength={12000} required={!files.length} disabled={sending || preparingFiles} />
      <div className="composer-bottom"><span>{busy ? '等待当前任务结束' : '发送到当前会话'}</span>
        {busy && current ? <RunControls item={view?.run ?? current} refresh={refresh} compact />
          : <button className="icon-button primary" type="submit" disabled={(!message.trim() && !files.length) || sending || preparingFiles} aria-label="发送追问"><ArrowUp size={20} aria-hidden /></button>}
      </div>
    </form>
    <Notice error={error || viewError} />
    </div>
  </div>;
}

export function Tasks({ runs, selected, refresh }: { runs: Run[]; selected?: string; refresh: () => void }) {
  const { view, connection, error } = useRunView(selected);
  return <div className="page">
    <PageTitle title="任务" description="查看后台执行、结果与遇到的问题。" action={<Link className="button primary" href="/"><Plus size={16} aria-hidden />新建任务</Link>} />
    <Notice error={error} />
    {selected && view && <section className="selected-run">
      <div className="row between"><h2>{view.run.prompt}</h2><Link href={`/?thread=${view.run.threadId}`}>打开对话</Link></div>
      <Timeline items={view.items} partial={view.partial} />
      <RunSummary view={view} refresh={refresh} />
      <p className="live-status" role="status">{connection === 'reconnecting' && !isTerminal(view.run.status) ? '正在重新连接任务进度…' : ''}</p>
    </section>}
    {runs.length === 0 ? <Blank title="暂无任务" text="从对话发起一项任务后，它会出现在这里。" /> : (
      <ul className="entry-list">{runs.map((item) => <li key={item.id}>
        <Link className="entry" href={`/runs?run=${item.id}`} aria-current={selected === item.id ? 'true' : undefined}>
          <span className="entry-icon"><ListTodo size={18} aria-hidden /></span>
          <span className="entry-text"><strong>{item.prompt}</strong><small>{triggerNames[item.trigger]} · {dateText(item.createdAt)}</small></span>
          <Status run={item} />
        </Link>
      </li>)}</ul>
    )}
  </div>;
}

export function Inbox({ items, runs, requests, refresh }: { items: InboxItem[]; runs: Run[]; requests: AccessRequest[]; refresh: () => void }) {
  const [error, setError] = useState('');
  const labels: Record<InboxItem['kind'], string> = { approval: '等待你确认', result: '定时任务已完成', failure: '定时任务未完成', skipped: '已跳过' };
  async function read(item: InboxItem) {
    try {
      if (!item.read) await api(`/inbox/${item.id}`, success, { method: 'PATCH' });
      refresh();
      navigate(`/runs?run=${item.runId}`);
    } catch (cause) { setError(errorMessage(cause)); }
  }
  return <div className="page"><PageTitle title="收件箱" description="处理确认事项，查看定时任务交付。" />
    <Notice error={error} />
    {requests.filter((item) => item.status === 'pending').map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />)}
    {items.length === 0 && !requests.some((item) => item.status === 'pending') ? <Blank title="收件箱已清空" text="需要你确认的操作和定时任务结果会汇集在这里。" /> :
      <ul className="entry-list">{items.map((item) => <li key={item.id}><button className="entry" onClick={() => void read(item)}>
        <span className="entry-icon"><Bell size={18} aria-hidden /></span><span className="entry-text">
          <strong>{labels[item.kind]}{!item.read && <span className="unread" aria-label="未读" />}</strong>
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
    <h2>{previous ? '编辑执行计划' : '新建执行计划'}</h2>
    <label>计划名称<input name="title" defaultValue={previous?.title ?? (origin ? [...origin.prompt].slice(0, 42).join('') : '')} required maxLength={120} /></label>
    <label>任务内容<textarea name="prompt" defaultValue={previous?.prompt ?? origin?.prompt} required maxLength={12000} rows={4} /></label>
    <div className="form-grid">
      <label>重复频率<select value={cadence} onChange={(event) => setCadence(event.target.value === 'daily' ? 'daily' : 'weekly')}>
        <option value="daily">每日</option><option value="weekly">每周</option>
      </select></label>
      {cadence === 'weekly' && <label>执行日期<select name="weekday" defaultValue={previous?.period.kind === 'weekly' ? previous.period.weekday : 1}>
        {weekdays.map((day, index) => <option key={day} value={index + 1}>{day}</option>)}
      </select></label>}
      <label>本地时间<input type="time" name="time" defaultValue={previous?.time ?? '09:00'} required /></label>
      <label>时区<input name="timezone" defaultValue={previous?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} required /></label>
    </div>
    <Notice error={error} />
    <div className="actions"><button className="button primary" disabled={saving}>保存计划</button><button type="button" className="button secondary" onClick={onClose}>取消</button></div>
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
    <PageTitle title="定时任务" description="把重复的工作交给 Halo，结果会送到站内收件箱。"
      action={<button className="button primary" onClick={() => setForm('new')}><Plus size={16} aria-hidden />新建计划</button>} />
    {editing && <ScheduleForm key={editing === 'new' ? 'new' : editing.id} previous={editing === 'new' ? undefined : editing} origin={origin} onClose={closeForm} refresh={refresh} />}
    <Notice error={error} />
    {items.length === 0 && !editing && <Blank title="暂无执行计划" text="试跑一项任务，再为它设置每日或每周运行时间。" />}
    <div className="cards">{items.map((item) => <article key={item.id} className="schedule-card">
      <div className="row"><CalendarDays size={20} aria-hidden /><h2>{item.title}</h2><span className="tag">{item.enabled ? '已启用' : '已暂停'}</span></div>
      <p className="preserve">{item.prompt}</p>
      <p className="muted row"><Clock3 size={15} aria-hidden />{item.period.kind === 'daily' ? '每日' : weekdays[item.period.weekday - 1]} {item.time} · {item.timezone}</p>
      {item.nextRunAt !== null && <p className="muted">下次执行 {dateText(item.nextRunAt)}</p>}
      <div className="actions">
        <button className="button secondary" disabled={working === item.id} onClick={() => void change(item, 'trial')}>立即试跑</button>
        <button className="button subtle" onClick={() => setForm(item)}>编辑</button>
        <button className="button subtle" disabled={working === item.id} onClick={() => void change(item, 'toggle')}>{item.enabled ? '暂停' : '启用'}</button>
        {confirmDelete !== item.id ? <button className="button subtle" onClick={() => setConfirmDelete(item.id)}><Trash2 size={15} aria-hidden />删除</button>
          : <><button className="button danger" disabled={working === item.id} onClick={() => void change(item, 'delete')}>确认删除</button><button className="button subtle" onClick={() => setConfirmDelete('')}>保留</button></>}
      </div>
    </article>)}</div>
  </div>;
}

export function Settings({ value, notes, requests, refresh }: { value: Preferences; notes: Note[]; requests: AccessRequest[]; refresh: () => void }) {
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await api('/preferences', preferences, { method: 'PUT', body: Object.fromEntries(form) });
      refresh();
      setStatus('偏好已保存。');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  async function copy(id: string) {
    try { await navigator.clipboard.writeText(id); setStatus('笔记编号已复制。'); }
    catch { setStatus('可以选中笔记编号手动复制。'); }
  }
  return <div className="page">
    <PageTitle title="设置" />
    <nav className="settings-nav" aria-label="设置分类"><a href="#appearance-heading">外观</a><a href="#github-heading">第三方连接</a><a href="#permission-heading">权限中心</a><a href="#data-heading">数据管理</a><a href="#preferences-heading">回答偏好</a><a href="#notes-heading">笔记</a></nav>
    <AppearanceSettings />
    <GitHubSettings />
    <PermissionSettings requests={requests} refresh={refresh} />
    <DataSettings refresh={refresh} />
    <form key={JSON.stringify(value)} className="panel-form" onSubmit={(event) => void save(event)}>
      <h2 id="preferences-heading"><Sparkles size={18} aria-hidden />个人偏好</h2>
      <label>首选语言<input name="language" maxLength={60} defaultValue={value.language} /></label>
      <label>输出格式<textarea name="format" rows={2} maxLength={400} defaultValue={value.format} /></label>
      <label>关注主题<textarea name="topics" rows={2} maxLength={400} defaultValue={value.topics} /></label>
      <button className="button primary" disabled={busy}>保存偏好</button>
    </form>
    <Notice error={error} />
    <p className="live-status" role="status">{status}</p>
    <section className="cards"><h2 id="notes-heading">个人笔记</h2>
      {notes.length === 0 && <p className="muted">可以从任务详情将报告保存为笔记。</p>}
      {notes.map((item) => <details className="schedule-card" key={item.id}>
        <summary>{item.title} · 版本 {item.version}</summary>
        <Markdown>{item.markdown}</Markdown>
        <p className="muted">笔记编号 <code>{item.id}</code></p>
        <button className="button subtle" onClick={() => void copy(item.id)}>复制笔记编号</button>
      </details>)}
    </section>
  </div>;
}

export const schemas = { notes: note.array(), threads: thread.array(), runs: run.array(), schedules: schedule.array() };
