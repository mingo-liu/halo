import { useState } from 'react';
import { accessRequest } from '../../../packages/contracts/index.ts';
import type { AccessRequest } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { dateText, Notice, toolNames } from '../ui.tsx';

const labels: Record<AccessRequest['status'], string> = {
  pending: '等待授权', approved: '已允许，等待执行', rejected: '已拒绝', expired: '已过期', applied: '已执行', cancelled: '已停止',
};

export function AccessRequestCard({ item, refresh }: { item: AccessRequest; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<AccessRequest>();
  const [error, setError] = useState('');
  const current = item.status === 'pending' && local ? local : item;
  async function decide(decision: 'approved' | 'rejected') {
    setBusy(true);
    setError('');
    try {
      setLocal(await api(`/access-requests/${item.id}/decision`, accessRequest, { method: 'POST', body: { decision } }));
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <article className="approval-card">
    <div className="row between"><h3>{toolNames[item.tool]}</h3><span className="tag">{labels[current.status]}</span></div>
    <p className="muted">截止 {dateText(item.expiresAt)} · 仅授权本次工具调用</p>
    <pre className="preserve permission-scope">{item.scope}</pre>
    {item.group === 'github' && <p className="muted">读取结果可能含私有信息，将发送给当前模型服务。</p>}
    {current.status === 'pending' && <div className="actions">
      <button className="button primary" disabled={busy} onClick={() => void decide('approved')}>允许本次操作</button>
      <button className="button secondary" disabled={busy} onClick={() => void decide('rejected')}>拒绝</button>
    </div>}
    <Notice error={error} />
  </article>;
}
