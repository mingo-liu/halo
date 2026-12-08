import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { mailDraft } from '../../../packages/contracts/mail.ts';
import type { MailDraft } from '../../../packages/contracts/mail.ts';
import { t } from '../i18n/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { dateText, Notice } from '../shared/ui.tsx';

const labels: Record<MailDraft['state'], string> = {
  pending: '待审批', queued: '等待发送', sending: '正在提交给 Gmail', submitted: 'Gmail 已受理',
  rejected: '已拒绝', expired: '已过期', stale: '草稿已失效', failed: '发送失败', unknown: '发送结果待核实',
};

export function MailDraftCard({ draft, reviewEnabled, refresh }: {
  draft: MailDraft; reviewEnabled: boolean; refresh: () => void;
}) {
  const titleId = useId();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<MailDraft>();
  const current = saved && saved.updatedAt > draft.updatedAt ? saved : draft;
  const pending = current.state === 'pending';
  const actionsVisible = reviewEnabled && (pending || current.state === 'queued');
  const path = `/mail-drafts/${draft.id}`;
  const formPath = editing ? path : `${path}/decision`;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
    const fields = new FormData(form, submitter);
    const version = current.version;
    if (!editing && !['approve', 'reject'].includes(String(fields.get('decision')))) return;
    setBusy(true);
    setError('');
    try {
      const result = await api(formPath, mailDraft, editing
        ? { method: 'PATCH', body: { version, content: {
          to: String(fields.get('to') ?? '').split(',').map((value) => value.trim()),
          subject: fields.get('subject'), body: fields.get('body'),
        } } }
        : { method: 'POST', body: { version, decision: fields.get('decision') } });
      setSaved(result);
      setEditing(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
      refresh();
    }
  }

  const content = <>
    <dl className="approval-mail preserve">
      <div><dt>{t('发件人')}</dt><dd>{current.from}</dd></div>
      <div><dt>{t('收件人')}</dt><dd>{current.to.join(', ')}</dd></div>
    </dl>
    <p className="preserve">{current.body}</p>
  </>;

  return <article className="approval-card" aria-labelledby={titleId}>
    <div className="row between">
      <h3 id={titleId}>{current.subject}</h3>
      <span className="tag" role="status">{t(labels[current.state])}</span>
    </div>
    {pending || current.state === 'queued' ? content : <details className="approval-details">
      <summary>{t('邮件内容')}</summary>
      {content}
    </details>}
    {pending && <p className="muted">{t('审批截止 {expires}', { expires: dateText(current.expiresAt) })}</p>}
    {current.messageId && <p className="muted preserve">{t('Gmail 邮件编号 {id}', { id: current.messageId })}</p>}
    {current.state === 'unknown' && <p>{t('请在 Gmail 已发送邮件中核实。Halo 不会自动重发。')}</p>}
    {actionsVisible && <form className="panel-form" method="post" action={`/api${formPath}`} aria-labelledby={titleId} onSubmit={(event) => void submit(event)}>
      {editing && pending && <>
        <label>{t('收件人')}<input type="email" name="to" multiple required defaultValue={current.to.join(', ')} /></label>
        <label>{t('主题')}<input name="subject" required maxLength={200} defaultValue={current.subject} /></label>
        <label>{t('邮件正文')}<textarea name="body" required rows={5} maxLength={16_000} defaultValue={current.body} /></label>
      </>}
      <div className="actions">
        {editing && pending ? <>
          <button className="button primary" type="submit" disabled={busy}>{t('保存新版本')}</button>
          <button className="button subtle" type="button" disabled={busy} onClick={() => setEditing(false)}>{t('取消')}</button>
        </> : <>
          {pending && <>
            <button className="button primary" type="submit" name="decision" value="approve" disabled={busy}>{t('批准并发送')}</button>
            <button className="button subtle" type="button" disabled={busy} onClick={() => setEditing(true)}>{t('编辑草稿')}</button>
          </>}
          <button className="button subtle" type="submit" name="decision" value="reject" disabled={busy}>{t(pending ? '拒绝' : '取消发送')}</button>
        </>}
      </div>
    </form>}
    <Notice error={error || current.error || ''} />
  </article>;
}
