import { useState } from 'react';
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
  if (selected) {
    return <ConnectorDetail selected={selected} actions={actions} back={() => {
      setSelectedId(null);
      actions.clearMessages();
    }} />;
  }
  return <ConnectorDirectory actions={actions} tab={tab} setTab={setTab}
    query={query} setQuery={setQuery} select={setSelectedId} />;
}
