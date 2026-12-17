import { t } from '../i18n/index.ts';
import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { Ref } from 'react';
import { connectorList, permissions } from '../../../packages/contracts/index.ts';
import type { AccessRequest, ConnectorView, Permissions } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';
import { AccessRequestCard } from '../conversation/access-request-card.tsx';

export type PermissionSettingsHandle = { save: () => Promise<boolean> };

const builtInGroupLabels: Record<string, string> = {
  web: '公开搜索',
  github: 'GitHub 读取',
  gmail: 'Gmail 读取',
  calendar: 'Google Calendar 读取',
  drive: 'Google Drive 读取',
  docs: 'Google Docs 读取',
  sheets: 'Google Sheets 读取',
  figma: 'Figma 读取（写入始终询问）',
  slack: 'Slack 读取',
  feishu: '飞书读取（写入始终需审批）',
};

export function PermissionSettings({ ref, requests, refresh, onUnsavedChange }: {
  ref: Ref<PermissionSettingsHandle>; requests: AccessRequest[]; refresh: () => void; onUnsavedChange: (dirty: boolean) => void;
}) {
  const form = useRef<HTMLFormElement>(null);
  const [value, setValue] = useState<Permissions>();
  const [connectors, setConnectors] = useState<ConnectorView[]>([]);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => { onUnsavedChange(dirty); }, [dirty, onUnsavedChange]);
  useImperativeHandle(ref, () => ({ save }));
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api('/permissions', permissions, { signal: controller.signal }),
      api('/connectors', connectorList, { signal: controller.signal }).catch(() => [] as ConnectorView[]),
    ]).then(([loadedPermissions, loadedConnectors]) => {
      if (controller.signal.aborted) return;
      setValue(loadedPermissions);
      setConnectors(loadedConnectors);
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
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

  const orderedGroups = value
    ? ['web', ...connectors.map((item) => item.id), ...Object.keys(value)]
      .filter((group, index, array) => Object.hasOwn(value, group) && array.indexOf(group) === index)
    : [];
  const labelFor = (group: string) => {
    const known = builtInGroupLabels[group];
    if (known) return t(known);
    const match = connectors.find((item) => item.id === group);
    return match ? t('{name} 读取', { name: match.name }) : group;
  };

  return <section className="settings-section" aria-label={t('工具权限')}>
    {!value && !error && <p role="status">{t('正在加载权限…')}</p>}
    {value && <form ref={form} aria-label={t('工具权限')} onChange={() => setDirty(true)} onSubmit={(event) => event.preventDefault()}>
      <div className="settings-card">
        {orderedGroups.map((group) => (
          <label className="settings-row" key={group}>
            {labelFor(group)}
            <select name={group} defaultValue={value[group] ?? 'ask'}>
              <option value="ask">{t('每次询问')}</option>
              <option value="allow">{t('允许')}</option>
              <option value="deny">{t('禁止')}</option>
            </select>
          </label>
        ))}
      </div>
    </form>}
    <Notice error={error} />
    <details className="settings-help"><summary>{t('授权记录')}{requests.length > 0 ? `（${requests.length}）` : ''}</summary>
      {requests.length ? requests.slice(0, 20).map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />) : <p className="muted">{t('暂无记录')}</p>}
    </details>
  </section>;
}
