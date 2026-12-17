import { t } from '../i18n/index.ts';
import { useEffect, useState } from 'react';
import { accessRequest, runView } from '../../../packages/contracts/index.ts';
import type { AccessRequest } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { dateText, Notice, toolNames } from '../shared/ui.tsx';
import { accessRequestSummary, gmailMessageId, gmailMessageMetadata } from './access-request-summary.ts';
import type { GmailMessageMetadata } from './access-request-summary.ts';

const labels: Record<AccessRequest['status'], string> = {
  pending: '等待授权', approved: '已允许，等待执行', rejected: '已拒绝', expired: '已过期', applied: '已执行', cancelled: '已停止',
};

const writeTools = new Set(['figma__post_comment']);

export function AccessRequestCard({ item, refresh }: { item: AccessRequest; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<AccessRequest>();
  const [error, setError] = useState('');
  const [mail, setMail] = useState<{ requestId: string; metadata: GmailMessageMetadata }>();
  const current = item.status === 'pending' && local ? local : item;
  const pending = current.status === 'pending';
  const writeApproval = writeTools.has(item.tool);
  const actionApproval = item.group === 'sandbox' || item.group === 'pdf' || writeApproval;
  const messageId = gmailMessageId(item);
  const metadata = mail?.requestId === item.id ? mail.metadata : undefined;
  const summary = accessRequestSummary(item);
  useEffect(() => {
    if (!messageId || item.status !== 'pending') return;
    const controller = new AbortController();
    // Use only saved results from this run; never read Gmail to populate an approval.
    void api(`/runs/${item.runId}`, runView, { signal: controller.signal }).then((view) => {
      const metadata = gmailMessageMetadata(messageId, view.items);
      if (!controller.signal.aborted && metadata) setMail({ requestId: item.id, metadata });
    }).catch(() => { /* Optional metadata must not prevent the permission decision. */ });
    return () => controller.abort();
  }, [item.id, item.runId, item.status, messageId]);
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
    <div className="row between"><h3>{messageId ? summary : t(toolNames[item.tool] ?? item.tool)}</h3><span className="tag">{t(labels[current.status])}</span></div>
    {!messageId && <p className="approval-summary muted">{summary}</p>}
    {metadata && <dl className="approval-mail">
      {metadata.subject && <div><dt>{t('主题')}</dt><dd>{metadata.subject}</dd></div>}
      {metadata.from && <div><dt>{t('发件人')}</dt><dd>{metadata.from}</dd></div>}
    </dl>}
    {pending && writeApproval && <p className="muted">{t('仅限本次写入操作')}</p>}
    {pending && !actionApproval && <p className="muted">{item.group === 'web' ? t('仅限本次读取') : t('仅限本次读取 · 内容将交给当前模型处理')}</p>}
    <details className="approval-details" open={actionApproval || undefined}>
      <summary>{t('详情')}</summary>
      <p className="muted">{t('截止 {expires} · 仅授权本次工具调用', { expires: dateText(item.expiresAt) })}</p>
      <pre className="preserve permission-scope">{item.scope}</pre>
      {item.group !== 'web' && item.group !== 'sandbox' && !writeApproval && <p className="muted">{t('内容将交给当前模型处理')}</p>}
    </details>
    {pending && <div className="actions">
      <button type="button" className="button primary" disabled={busy} onClick={() => void decide('approved')}>{t(actionApproval ? '允许本次操作' : '允许读取')}</button>
      <button type="button" className="button secondary" disabled={busy} onClick={() => void decide('rejected')}>{t('拒绝')}</button>
    </div>}
    <Notice error={error} />
  </article>;
}
