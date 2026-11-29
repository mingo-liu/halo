import { t } from '../i18n.ts';
import { ArrowDownToLine, Check, ExternalLink, FileText, RotateCcw, Square, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { approval, isTerminal, note, run, runView } from '../../../packages/contracts/index.ts';
import type { Approval, Attachment, Run, RunView, TimelineItem } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { Link, navigate } from '../navigation.tsx';
import { dateText, Markdown, Notice, Status } from '../ui.tsx';
import { ToolCall } from './tool-call.tsx';
import { UserMessage } from './user-message.tsx';
import { MessageActions } from './message-actions.tsx';
import { SubagentActivity } from './subagents.tsx';
import { AccessRequestCard } from './access-request-card.tsx';

export function useRunView(id: string | undefined, minimumRevision = 0) {
  const [view, setView] = useState<RunView>();
  const [connection, setConnection] = useState<'connected' | 'reconnecting' | 'connecting'>('connecting');
  const [error, setError] = useState('');
  const revision = useRef(minimumRevision);
  revision.current = minimumRevision;
  useEffect(() => {
    setView(undefined);
    setError('');
    setConnection('connecting');
    if (!id) return;
    const abort = new AbortController();
    let receivedLive = false;
    let newestRevision = 0;
    let newestAttempt = 0;
    function accept(data: RunView): boolean {
      if (data.run.revision < Math.max(revision.current, newestRevision) || (data.run.attemptId ?? 0) < newestAttempt) return false;
      newestRevision = data.run.revision;
      newestAttempt = data.run.attemptId ?? 0;
      setView(data);
      return true;
    }
    const events = new EventSource(`/api/runs/${id}/events`);
    const finish = () => events.close();
    events.addEventListener('snapshot', (event: MessageEvent<string>) => {
      try {
        const data = runView.parse(JSON.parse(event.data));
        if (!accept(data)) return;
        receivedLive = true;
        setError('');
        setConnection('connected');
        if (isTerminal(data.run.status)) finish();
      } catch { setError('暂时无法读取任务进度。'); }
    });
    events.addEventListener('error', () => setConnection('reconnecting'));
    void api(`/runs/${id}`, runView, { signal: abort.signal }).then((data) => {
      if (!receivedLive && accept(data) && isTerminal(data.run.status)) finish();
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => { abort.abort(); events.close(); };
  }, [id]);
  return { view: view?.run.id === id ? view : undefined, connection, error };
}

function AssistantMessage({ text, expanded, toggle, backgroundTask }: { text: string; expanded: boolean; toggle: () => void; backgroundTask?: { title: string; childRunId: string } }) {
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
}

export function Timeline({ items, partial, onEdit }: { items: TimelineItem[]; partial: string; onEdit?: (text: string, attachments?: Attachment[]) => void }) {
  const [expanded, setExpanded] = useState<string>();
  useEffect(() => {
    if (expanded === undefined) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.user-message, .assistant-message')) setExpanded(undefined);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [expanded]);
  return <div className="timeline">
    {items.map((item) => {
      const key = item.kind === 'message' && item.input ? `input:${item.input.id}` : `message:${item.id}`;
      return item.kind === 'message'
      && item.superseded ? <details className="superseded-message" key={key}>
        <summary>{t('已被新要求替换的回复')}</summary><Markdown>{item.text}</Markdown>
      </details> : item.kind === 'message'
      ? item.role === 'user'
        ? <UserMessage key={key} text={item.text} attachments={item.attachments} expanded={expanded === key}
          toggle={() => setExpanded((previous) => previous === key ? undefined : key)}
          onEdit={onEdit ? (text) => { onEdit(text, item.attachments); setExpanded(undefined); } : undefined} />
        : <AssistantMessage key={key} text={item.text} backgroundTask={item.backgroundTask} expanded={expanded === key}
          toggle={() => setExpanded((previous) => previous === key ? undefined : key)} />
      : <ToolCall key={`tool:${item.callId}`} item={item} />;
    })}
    {partial && <article className="message assistant"><h2 className="sr-only">Halo</h2><Markdown>{partial}</Markdown></article>}
  </div>;
}

const approvalStatus: Record<Approval['status'], string> = {
  pending: '待确认', approved: '已批准，等待执行', rejected: '已拒绝', expired: '已过期',
  applied: '已更新笔记', conflict: '版本冲突', cancelled: '已停止',
};

export function ApprovalCard({ item, refresh }: { item: Approval; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<Approval['status']>();
  const [error, setError] = useState('');
  async function decide(decision: 'approved' | 'rejected') {
    setBusy(true);
    setError('');
    try {
      const update = await api(`/approvals/${item.id}/decision`, approval, { method: 'POST', body: { decision } });
      setLocal(update.status);
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  const status = item.status === 'pending' ? (local ?? item.status) : item.status;
  return <article className="approval-card">
    <div className="row between"><h3>{t('更新「{title}」', { title: item.noteTitle })}</h3><span className="tag">{t(approvalStatus[status])}</span></div>
    <p className="muted">{t('当前版本 {version} · 截止 {expires}', { version: item.version, expires: dateText(item.expiresAt) })}</p>
    <details open={status === 'pending'}>
      <summary>{t('查看覆盖内容')}</summary>
      <div className="comparison">
        <div><h4>{t('现有内容')}</h4><pre>{item.before}</pre></div>
        <div><h4>{t('拟更新内容')}</h4><pre>{item.after}</pre></div>
      </div>
    </details>
    {status === 'pending' && <div className="actions">
      <button className="button primary" disabled={busy} onClick={() => void decide('approved')}><Check size={16} aria-hidden />{t('批准修改')}</button>
      <button className="button secondary" disabled={busy} onClick={() => void decide('rejected')}><X size={16} aria-hidden />{t('拒绝')}</button>
    </div>}
    <Notice error={error} />
  </article>;
}

function ReportCard({ item }: { item: RunView['artifacts'][number] }) {
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  async function save() {
    setBusy(true);
    setError('');
    try { await api('/notes', note, { method: 'POST', body: { artifactId: item.id } }); setSaved(true); }
    catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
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
      <button className="button subtle" onClick={() => void save()} disabled={busy || saved}>{saved ? t('已存入笔记') : t('存为笔记')}</button>
    </div>
    <Notice error={error} />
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
        {attempt.error && ` · ${attempt.error}`}
      </li>)}</ul>
    </details>}
    <Notice error={view.run.status === 'retry_wait' ? '' : view.run.error ?? ''} />
    {view.accessRequests.map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />)}
    {view.approvals.map((item) => <ApprovalCard key={item.id} item={item} refresh={refresh} />)}
    {view.artifacts.map((item) => <ReportCard key={item.id} item={item} />)}
  </section>;
}
