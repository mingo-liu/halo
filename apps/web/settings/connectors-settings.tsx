import { useState } from 'react';
import { t } from '../i18n/index.ts';
import { ConnectorDetail } from './connectors/connector-detail.tsx';
import { ConnectorDirectory } from './connectors/connector-directory.tsx';
import type { DirectoryTab } from './connectors/connector-directory.tsx';
import { useConnectors } from './connectors/use-connectors.ts';

export function ConnectorsSettings({ beforeConnect }: { beforeConnect: () => Promise<boolean> }) {
  const [tab, setTab] = useState<DirectoryTab>('available');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const actions = useConnectors(beforeConnect);
  const selected = actions.connectors?.find((item) => item.id === selectedId);
  const pending = actions.connectors?.some(item => item.providerId === 'google' && item.revocationPending);
  return <>
    {pending && (!selected || selected.providerId === 'google') && <div className="settings-row">
      <span>{t('Google 服务已在本地停用，远程授权尚未确认撤销。')}</span>
      <button type="button" className="button secondary" disabled={!!actions.busyId}
        onClick={() => void actions.revokeProvider('google')}>{t('重试撤销 Google 授权')}</button>
    </div>}
    {selected ? <ConnectorDetail selected={selected} actions={actions} back={() => {
      setSelectedId(null);
      actions.clearMessages();
    }} /> : <ConnectorDirectory actions={actions} tab={tab} setTab={setTab}
      query={query} setQuery={setQuery} select={setSelectedId} />}
  </>;
}
