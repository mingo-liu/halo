import { getLocale, t, useLocale } from '../i18n/index.ts';
import { ArrowDownToLine, ExternalLink, FileText, RotateCcw, Square } from 'lucide-react';
import { memo, useCallback, createContext, useContext, Fragment, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { isTerminal, run, runView } from '../../../packages/contracts/index.ts';
import type { Schedule, Attachment, Run, RunView, TimelineItem } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Link, navigate } from '../shared/navigation.tsx';
import { dateText, Markdown, Notice, Status } from '../shared/ui.tsx';
import { schedule } from '../../../packages/contracts/index.ts';
import { ToolCall } from './tool-call.tsx';
import { UserMessage } from './user-message.tsx';
import { MessageActions } from './message-actions.tsx';
import { SubagentActivity } from './subagents.tsx';

export function useRunView(id: string | undefined, minimumRevision = 0, terminal = false) {
  const [view, setView] = useState<RunView>();
  const [connection, setConnection] = useState<'connected' | 'reconnecting' | 'connecting'>('connecting');
  const [error, setError] = useState('');
  const revision = useRef(minimumRevision);
  revision.current = minimumRevision;
  useEffect(() => {
    setView((previous) => previous?.run.id === id ? previous : undefined);
    setError('');
    setConnection('connecting');
    if (!id) return;
    const abort = new AbortController();
    let events: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let newestRevision = 0;
    let newestAttempt = 0;
    function accept(data: RunView): boolean {
      if (data.run.revision < Math.max(revision.current, newestRevision) || (data.run.attemptId ?? 0) < newestAttempt) return false;
      newestRevision = data.run.revision;
      newestAttempt = data.run.attemptId ?? 0;
      setView(data);
      return true;
    }
    function connect() {
      if (abort.signal.aborted) return;
      const source = new EventSource(`/api/runs/${id}/events`);
      events = source;
      source.addEventListener('snapshot', (event: MessageEvent<string>) => {
        if (abort.signal.aborted) return;
        try {
          const data = runView.parse(JSON.parse(event.data));
          if (!accept(data)) return;
          setError('');
          setConnection('connected');
          if (isTerminal(data.run.status)) source.close();
        } catch { setError('暂时无法读取任务进度。'); }
      });
      source.addEventListener('error', () => {
        if (abort.signal.aborted) return;
        setConnection('reconnecting');
        // CONNECTING retries automatically. CLOSED needs a fresh status check.
        if (source.readyState === EventSource.CLOSED) retry = setTimeout(load, 3200);
      });
    }
    async function load() {
      try {
        const data = await api(`/runs/${id}`, runView, { signal: abort.signal });
        if (abort.signal.aborted) return;
        if (accept(data) && isTerminal(data.run.status)) {
          setConnection('connected');
          setError('');
          return;
        }
      } catch (cause) {
        if (!abort.signal.aborted) setError(errorMessage(cause));
      }
      if (!terminal) connect();
    }
    void load();
    return () => { abort.abort(); clearTimeout(retry); events?.close(); };
  }, [id, terminal]);
  return { view: view?.run.id === id ? view : undefined, connection, error };
}

const AssistantMessage = memo(function AssistantMessage({ text, expanded, messageKey, onToggle, backgroundTask }: { text: string; expanded: boolean; messageKey: string; onToggle: (key: string) => void; backgroundTask?: { title: string; childRunId: string } }) {
  useLocale();
  const toggle = () => onToggle(messageKey);
  const id = useId();
  const disclosure = useRef<HTMLButtonElement>(null);
  return <article className="assistant-message" onKeyDown={(event) => {
    if (event.key === 'Escape' && expanded) { event.stopPropagation(); disclosure.current?.focus(); toggle(); }
  }}>
    <h2 className="sr-only">Halo</h2>
    {backgroundTask && <Link className="background-result-origin" href={`/runs?run=${backgroundTask.childRunId}`}>{t('后台结果 ·')} {backgroundTask.title} {t('· 查看任务')}</Link>}
    <div id={id} className="message assistant" onClick={(event) => {
      if (!(event.target instanceof Element) || window.getSelection()?.isCollapsed === false) return;
      const control = event.target.closest('a, button, input, textarea, select, summary, [tabindex]');
      if (control && event.currentTarget.contains(control)) return;
      toggle();
    }}><Markdown>{text}</Markdown></div>
    <button ref={disclosure} type="button" className="sr-only message-disclosure" aria-expanded={expanded} aria-controls={`${id}-actions`} onClick={toggle}>{t('Halo 回复操作')}</button>
    <MessageActions text={text} targetId={id} hidden={!expanded} />
  </article>;
});

export function Timeline({ items, partial, onEdit, afterItem, afterPartial }: {
  items: TimelineItem[]; partial: string; onEdit?: (text: string, attachments?: Attachment[]) => void;
  afterItem?: (item: TimelineItem, index: number) => ReactNode; afterPartial?: ReactNode;
}) {
  const [expanded, setExpanded] = useState<string>();
  const toggle = useCallback((key: string) => setExpanded((previous) => previous === key ? undefined : key), []);
  useEffect(() => {
    if (expanded === undefined) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.user-message, .assistant-message')) setExpanded(undefined);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [expanded]);
  return <div className="timeline">
    {items.map((item, index) => {
      const key = item.kind === 'tool' ? `tool:${item.callId}` : item.input ? `input:${item.input.id}` : `message:${item.id}`;
      return <Fragment key={key}>
        {item.kind === 'message'
          && item.superseded ? <details className="superseded-message">
            <summary>{t('已被新要求替换的回复')}</summary><Markdown>{item.text}</Markdown>
          </details> : item.kind === 'message'
          ? item.role === 'user'
            ? <UserMessage text={item.text} attachments={item.attachments} expanded={expanded === key}
              messageKey={key} onToggle={toggle}
              onEdit={onEdit} />
            : <AssistantMessage text={item.text} backgroundTask={item.backgroundTask} expanded={expanded === key}
              messageKey={key} onToggle={toggle} />
          : <><ToolCall item={item} /><PlanReceipt name={item.name} text={item.text}/></>}
        {afterItem?.(item, index)}
      </Fragment>;
    })}
    {partial && <article className="message assistant"><h2 className="sr-only">Halo</h2><Markdown>{partial}</Markdown></article>}
    {afterPartial}
  </div>;
}

function ReportCard({ item }: { item: RunView['artifacts'][number] }) {
  return <article className="report-card">
    <div className="row"><FileText size={20} aria-hidden /><h3>{item.title}</h3></div>
    {item.sources.length > 0 && <details>
      <summary>{t('{count} 个公开来源', { count: item.sources.length })}</summary>
      <ul className="sources">{item.sources.map(({ title, url, accessedAt }) => <li key={url}>
        <a href={url} target="_blank" rel="noreferrer noopener">{title}<ExternalLink size={13} aria-hidden /></a>
        <time dateTime={new Date(accessedAt).toISOString()}>{dateText(accessedAt)}</time>
      </li>)}</ul>
    </details>}
    <div className="actions">
      <a className="button secondary" href={`/api/artifacts/${item.id}`} download><ArrowDownToLine size={16} aria-hidden />{t('下载 Markdown')}</a>
    </div>
  </article>;
}

export function RunControls({ item, refresh, compact = false }: { item: Run; refresh: () => void; compact?: boolean }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  async function change(type: 'cancel' | 'retry') {
    setWorking(true);
    setError('');
    try {
      const result = await api(`/runs/${item.id}/${type}`, run, {
        method: 'POST', body: type === 'retry' ? { key: crypto.randomUUID() } : undefined,
      });
      refresh();
      if (type === 'retry') navigate(`/runs?run=${result.id}`);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(false); }
  }
  return <>
    <div className="actions">
      {!isTerminal(item.status) && <button type="button" className={compact ? 'icon-button secondary' : 'button secondary'} disabled={working || item.cancelRequested} onClick={() => void change('cancel')}><Square size={15} aria-hidden /><span className={compact ? 'sr-only' : undefined}>{t('停止任务')}</span></button>}
      {(item.status === 'failed' || item.status === 'cancelled') && <button type="button" className="button secondary" disabled={working} onClick={() => void change('retry')}><RotateCcw size={15} aria-hidden />{t('重试')}</button>}
    </div>
    <Notice error={error} />
  </>;
}

export function RunSummary({ view, refresh }: { view: RunView; refresh: () => void }) {
  return <section className="run-summary">
    <div className="row between summary-heading"><h2>{t('任务详情')}</h2><Status run={view.run} /></div>
    {view.delegation && <p className="muted">{view.delegation.mode === 'background' ? t('后台') : t('前台')}{' '}{t('子代理 ·')} <Link href={`/?thread=${view.delegation.parentThreadId}`}>{t('返回原会话')}</Link></p>}
    <SubagentActivity items={view.subagents} refresh={refresh} />
    {view.delegation && view.delegation.childRunId !== view.run.id && <Link href={`/runs?run=${view.delegation.childRunId}`}>{t('打开最新重试任务')}</Link>}
    {!(view.delegation && (view.delegation.childRunId !== view.run.id || (view.delegation.mode === 'foreground' && isTerminal(view.run.status)))) && <RunControls key={view.run.id} item={view.run} refresh={refresh} />}
    {(view.run.retryCount > 0 || view.run.status === 'retry_wait') && <p className="muted" role="status">
      {t('自动重试')} {view.run.retryCount}/{view.run.maxRetries}
      {view.run.nextRetryAt !== null && t(' · 预计 {v0} 继续，可随时停止或补充要求。', { v0: dateText(view.run.nextRetryAt) })}
    </p>}
    {view.attempts.length > 1 && <details><summary>{t('执行记录（{count} 次）', { count: view.attempts.length })}</summary>
      <ul>{view.attempts.map((attempt) => <li key={attempt.id}>
        {dateText(attempt.createdAt)} · {attempt.reason === 'retry' ? t('自动重试') : attempt.reason === 'correction' ? t('根据新要求调整') : t('首次执行')}
        {attempt.error && ` · ${t(attempt.error)}`}
      </li>)}</ul>
    </details>}
    <Notice error={view.run.status === 'retry_wait' ? '' : view.run.error ?? ''} />
    {view.artifacts.map((item) => <ReportCard key={item.id} item={item} />)}
  </section>;
}

export const CurrentSchedules = createContext<Schedule[]>([]);

function PlanReceipt({ name, text }: { name: string; text: string }) {
  const plans = useContext(CurrentSchedules);
  if (!['create_schedule', 'update_schedule', 'snooze_reminder', 'cancel_schedule'].includes(name)) return null;
  let receipt: Schedule;
  try { receipt = schedule.parse(JSON.parse(text)); }
  catch { return null; }
  const plan = plans.find(item => item.id === receipt.id);
  if (!plan) return null;
  const labels = { pending: '等待确认', paused: '已暂停', cancelled: '已取消', active: '已启用', completed: '已完成' };
  return <article className="schedule-card">
    <strong>{plan.title}</strong>
    <p>{plan.nextRunAt ? new Date(plan.nextRunAt).toLocaleString(getLocale(), { timeZone: plan.timezone }) : t(labels[plan.status])}</p>
    <Link href={'/schedules?plan=' + plan.id}>{t('查看计划')}</Link>
  </article>;
}
