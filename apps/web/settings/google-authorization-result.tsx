import { useEffect, useState } from 'react';
import { googleAuthorizationResult } from '../../../packages/contracts/google.ts';
import { t, useLocale } from '../i18n/index.ts';
import { Mark } from '../shared/ui.tsx';
import { googleAuthorizationChannel, googleAuthorizationMessages } from './connector-authorization.ts';

export function GoogleAuthorizationResult() {
  useLocale();
  const [parsed] = useState(() => {
    const parameters = new URLSearchParams(location.hash.slice(1));
    return googleAuthorizationResult.safeParse({ state: parameters.get('googleOAuth'), result: parameters.get('result') });
  });
  const state = parsed.success ? parsed.data.state : '';
  const result = parsed.success ? parsed.data.result : 'failed';
  useEffect(() => {
    history.replaceState(null, '', '/settings?section=connectors');
    if (!state) return;
    const channel = new BroadcastChannel(googleAuthorizationChannel(state));
    channel.postMessage({ state, result });
    const timer = setTimeout(() => window.close(), 150);
    return () => { clearTimeout(timer); channel.close(); };
  }, [state, result]);
  return <main className="connection-page"><div className="connection-card">
    <Mark size={58} /><h1>Google</h1>
    <p role="status">{t(result === 'connected' ? 'Google 服务已连接，可以关闭此窗口。' : googleAuthorizationMessages[result] ?? '')}</p>
    <a className="button primary" href="/settings?section=connectors">{t('返回连接设置')}</a>
  </div></main>;
}
