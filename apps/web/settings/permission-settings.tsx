import { t } from '../i18n.ts';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { permissions } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Permissions } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { Notice } from '../ui.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';

export function PermissionSettings({ requests, refresh }: { requests: AccessRequest[]; refresh: () => void }) {
  const [value, setValue] = useState<Permissions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/permissions', permissions, { signal: controller.signal }).then(setValue)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setStatus('');
    try {
      setValue(await api('/permissions', permissions, { method: 'PUT', body: Object.fromEntries(new FormData(event.currentTarget)) }));
      setStatus('已保存');
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <section className="settings-section" aria-label={t('工具权限')}>
    {!value && !error && <p role="status">{t('正在加载权限…')}</p>}
    {value && <form onSubmit={(event) => void save(event)}>
      <div className="settings-card">
        <label className="settings-row">{t('公开搜索')}<select name="web" defaultValue={value.web}><option value="allow">{t('允许')}</option><option value="ask">{t('每次询问')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('GitHub 读取')}<select name="github" defaultValue={value.github}><option value="ask">{t('每次询问')}</option><option value="allow">{t('允许')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('覆盖笔记')}<select name="notes" defaultValue={value.notes}><option value="ask">{t('每次审批')}</option><option value="deny">{t('禁止')}</option></select></label>
      </div>
      <div className="settings-actions"><button className="button primary" disabled={busy}>{t('保存')}</button><span className="live-status" role="status">{t(status)}</span></div>
    </form>}
    <Notice error={error} />
    <details className="settings-help"><summary>{t('授权记录')}{requests.length > 0 ? `（${requests.length}）` : ''}</summary>
      {requests.length ? requests.slice(0, 20).map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />) : <p className="muted">{t('暂无记录')}</p>}
    </details>
  </section>;
}
