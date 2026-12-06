import { t } from '../i18n/index.ts';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Ref } from 'react';
import { permissions } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Permissions } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';

export type PermissionSettingsHandle = { save: () => Promise<boolean> };

export function PermissionSettings({ ref, requests, refresh, onUnsavedChange }: {
  ref: Ref<PermissionSettingsHandle>; requests: AccessRequest[]; refresh: () => void; onUnsavedChange: (dirty: boolean) => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [value, setValue] = useState<Permissions>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { onUnsavedChange(dirty); }, [dirty, onUnsavedChange]);
  useImperativeHandle(ref, () => ({ save }));
  useEffect(() => {
    const controller = new AbortController();
    void api('/permissions', permissions, { signal: controller.signal }).then(setValue)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function save() {
    if (!dirty || !form.current) return true;
    setError('');
    try {
      setValue(await api('/permissions', permissions, { method: 'PUT', body: Object.fromEntries(new FormData(form.current)) }));
      setDirty(false);
      return true;
    } catch (cause) { setError(errorMessage(cause)); return false; }
  }
  return <section className="settings-section" aria-label={t('工具权限')}>
    {!value && !error && <p role="status">{t('正在加载权限…')}</p>}
    {value && <form ref={form} aria-label={t('工具权限')} onChange={() => setDirty(true)} onSubmit={(event) => event.preventDefault()}>
      <div className="settings-card">
        <label className="settings-row">{t('公开搜索')}<select name="web" defaultValue={value.web}><option value="allow">{t('允许')}</option><option value="ask">{t('每次询问')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('GitHub 读取')}<select name="github" defaultValue={value.github}><option value="ask">{t('每次询问')}</option><option value="allow">{t('允许')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('Gmail 读取')}<select name="gmail" defaultValue={value.gmail}><option value="ask">{t('每次询问')}</option><option value="allow">{t('允许')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('Google Calendar 读取')}<select name="calendar" defaultValue={value.calendar}><option value="ask">{t('每次询问')}</option><option value="allow">{t('允许')}</option><option value="deny">{t('禁止')}</option></select></label>
        <label className="settings-row">{t('覆盖笔记')}<select name="notes" defaultValue={value.notes}><option value="ask">{t('每次审批')}</option><option value="deny">{t('禁止')}</option></select></label>
      </div>
    </form>}
    <Notice error={error} />
    <details className="settings-help"><summary>{t('授权记录')}{requests.length > 0 ? `（${requests.length}）` : ''}</summary>
      {requests.length ? requests.slice(0, 20).map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />) : <p className="muted">{t('暂无记录')}</p>}
    </details>
  </section>;
}
