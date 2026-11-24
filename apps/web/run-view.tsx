import { ArrowDownToLine, CalendarClock, Check, ExternalLink, FileText, RotateCcw, Square, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { approval, isTerminal, note, run, runView } from '../../packages/contracts/index.ts';
import type { Approval, Run, RunView, TimelineItem } from '../../packages/contracts/index.ts';
import { api, errorMessage } from './api.ts';
import { Link, navigate } from './navigation.tsx';
import { dateText, Markdown, Notice, Status, toolNames } from './ui.tsx';

export function useRunView(id: string | undefined) {
  const [view, setView] = useState<RunView>();
  const [connection, setConnection] = useState<'connected' | 'reconnecting' | 'connecting'>('connecting');
  const [error, setError] = useState('');
  useEffect(() => {
    setView(undefined);
    setError('');
    setConnection('connecting');
    if (!id) return;
    const abort = new AbortController();
    let receivedLive = false;
    const events = new EventSource(`/api/runs/${id}/events`);
    const finish = () => events.close();
    events.addEventListener('snapshot', (event: MessageEvent<string>) => {
      try {
        const data = runView.parse(JSON.parse(event.data));
        receivedLive = true;
        setError('');
        setConnection('connected');
        setView(data);
        if (isTerminal(data.run.status)) finish();
      } catch { setError('暂时无法读取任务进度。'); }
    });
    events.addEventListener('error', () => setConnection('reconnecting'));
    void api(`/runs/${id}`, runView, { signal: abort.signal }).then((data) => {
      if (!receivedLive) setView(data);
      if (isTerminal(data.run.status)) finish();
    }).catch((cause: unknown) => { if (!abort.signal.aborted) setError(errorMessage(cause)); });
    return () => { abort.abort(); events.close(); };
  }, [id]);
  return { view: view?.run.id === id ? view : undefined, connection, error };
}

export function Timeline({ items, partial }: { items: TimelineItem[]; partial: string }) {
  return <div className="timeline">
    {items.map((item) => item.kind === 'message'
      ? <article key={`message:${item.id}`} className={`message ${item.role}`}>
        <h2 className="sr-only">{item.role === 'user' ? '你' : 'Halo'}</h2>
        {item.role === 'user' ? <p className="preserve">{item.text}</p> : <Markdown>{item.text}</Markdown>}
      </article>
      : <div className={`tool-line tool-${item.state}`} key={`tool:${item.id}:${item.callId}`}>
        <span className="tool-dot" aria-hidden />
        {item.text && item.state === 'error'
          ? <details><summary>{toolNames[item.name] ?? item.name}</summary><p className="preserve">{item.text}</p></details>
          : <span>{toolNames[item.name] ?? item.name}</span>}
        <span className="muted">{item.state === 'done' ? '完成' : item.state === 'error' ? '未完成' : item.state === 'waiting' ? '等待确认' : '进行中'}</span>
      </div>)}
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
    <div className="row between"><h3>更新「{item.noteTitle}」</h3><span className="tag">{approvalStatus[status]}</span></div>
    <p className="muted">当前版本 {item.version} · 截止 {dateText(item.expiresAt)}</p>
    <details open={status === 'pending'}>
      <summary>查看覆盖内容</summary>
      <div className="comparison">
        <div><h4>现有内容</h4><pre>{item.before}</pre></div>
        <div><h4>拟更新内容</h4><pre>{item.after}</pre></div>
      </div>
    </details>
    {status === 'pending' && <div className="actions">
      <button className="button primary" disabled={busy} onClick={() => void decide('approved')}><Check size={16} aria-hidden />批准修改</button>
      <button className="button secondary" disabled={busy} onClick={() => void decide('rejected')}><X size={16} aria-hidden />拒绝</button>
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
      <summary>{item.sources.length} 个公开来源</summary>
      <ul className="sources">{item.sources.map(({ title, url, accessedAt }) => <li key={url}>
        <a href={url} target="_blank" rel="noreferrer noopener">{title}<ExternalLink size={13} aria-hidden /></a>
        <time dateTime={new Date(accessedAt).toISOString()}>{dateText(accessedAt)}</time>
      </li>)}</ul>
    </details>}
    <div className="actions">
      <a className="button secondary" href={`/api/artifacts/${item.id}`} download><ArrowDownToLine size={16} aria-hidden />下载 Markdown</a>
      <button className="button subtle" onClick={() => void save()} disabled={busy || saved}>{saved ? '已存入笔记' : '存为笔记'}</button>
    </div>
    <Notice error={error} />
  </article>;
}

export function RunControls({ item, refresh }: { item: Run; refresh: () => void }) {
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
      {!isTerminal(item.status) && <button className="button secondary" disabled={working || item.cancelRequested} onClick={() => void change('cancel')}><Square size={15} aria-hidden />停止任务</button>}
      {(item.status === 'failed' || item.status === 'cancelled') && <button className="button secondary" disabled={working} onClick={() => void change('retry')}><RotateCcw size={15} aria-hidden />重试</button>}
      {item.status === 'succeeded' && <Link className="button secondary" href={`/schedules?from=${item.id}`}><CalendarClock size={15} aria-hidden />设为定时任务</Link>}
    </div>
    <Notice error={error} />
  </>;
}

export function RunSummary({ view, refresh }: { view: RunView; refresh: () => void }) {
  return <section className="run-summary">
    <div className="row between summary-heading"><h2>任务详情</h2><Status run={view.run} /></div>
    <RunControls key={view.run.id} item={view.run} refresh={refresh} />
    <Notice error={view.run.error ?? ''} />
    {view.approvals.map((item) => <ApprovalCard key={item.id} item={item} refresh={refresh} />)}
    {view.artifacts.map((item) => <ReportCard key={item.id} item={item} />)}
  </section>;
}
