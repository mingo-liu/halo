import { t, useLocale } from '../i18n/index.ts';
import { useCallback, useEffect, useState } from 'react';
import { api, appConfig, errorMessage } from '../shared/api.ts';
import { Mark, Notice } from '../shared/ui.tsx';
import { Workspace } from './workspace.tsx';

export function App() {
  useLocale();
  const [config, setConfig] = useState<{ demo: boolean }>();
  const [error, setError] = useState('');
  const connect = useCallback(async () => {
    setError('');
    try { setConfig(await api('/config', appConfig)); }
    catch (cause) { setError(errorMessage(cause)); }
  }, []);
  useEffect(() => { void connect(); }, [connect]);
  if (!config) return <main className="connection-page"><div className="connection-card">
    <Mark size={58} />
    <h1>Halo</h1>
    <Notice error={error} />
    {error ? <button className="button primary" onClick={() => void connect()}>{t('重试连接')}</button>
      : <p role="status">{t('正在连接工作台…')}</p>}
  </div></main>;
  return <Workspace demo={config.demo} />;
}
