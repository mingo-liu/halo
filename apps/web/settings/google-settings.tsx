import { useEffect, useRef, useState } from 'react';
import { googleConnections } from '../../../packages/contracts/google.ts';
import type { GoogleAuthorizationRequest, GoogleConnections } from '../../../packages/contracts/google.ts';
import { api, errorMessage } from '../shared/api.ts';
import { t } from '../i18n/index.ts';
import { Notice } from '../shared/ui.tsx';
import { authorizeGoogle, googleAuthorizationMessages } from './google-authorization.ts';
import { GmailIcon, GoogleCalendarIcon } from './connector-icons.tsx';

const services = [
  { id: 'gmail', name: 'Gmail', icon: GmailIcon },
  { id: 'calendar', name: 'Google Calendar', icon: GoogleCalendarIcon },
] as const;
type Service = typeof services[number]['id'];

export function GoogleSettings({ beforeConnect }: { beforeConnect: () => Promise<boolean> }) {
  const authorization = useRef<AbortController | undefined>(undefined);
  const [pending, setPending] = useState<{ action: 'connect' | 'disconnect'; service: Service }>();
  const [value, setValue] = useState<GoogleConnections>();
  const [error, setError] = useState(() => {
    const result = new URLSearchParams(location.search).get('google') ?? '';
    return Object.hasOwn(googleAuthorizationMessages, result) ? googleAuthorizationMessages[result] ?? '' : '';
  });
  const [status, setStatus] = useState(() => new URLSearchParams(location.search).get('google') === 'connected' ? 'Google 服务已连接。' : '');
  useEffect(() => {
    const controller = new AbortController();
    void api('/connectors/google', googleConnections, { signal: controller.signal }).then(setValue)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    const url = new URL(location.href);
    if (url.searchParams.has('google')) {
      url.searchParams.delete('google');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return () => { controller.abort(); authorization.current?.abort(); };
  }, []);

  async function change(action: 'connect' | 'disconnect', service: Service) {
    if (pending) return;
    setPending({ action, service }); setError(''); setStatus('正在处理 Google 连接…');
    try {
      if (action === 'connect') {
        const controller = new AbortController();
        authorization.current = controller;
        const request: GoogleAuthorizationRequest = service === 'gmail' ? { service, granular: true } : { service };
        const connections = await authorizeGoogle(request, beforeConnect, controller.signal);
        if (connections) setValue(connections);
        setStatus(connections ? 'Google 服务已连接。' : '');
        return;
      }
      setValue(await api(`/connectors/google/${service === 'gmail' ? 'gmail-permissions' : service}`, googleConnections, { method: 'DELETE' }));
      setStatus('已断开');
    } catch (cause) {
      setError(errorMessage(cause)); setStatus('');
      try { setValue(await api('/connectors/google', googleConnections)); } catch {}
    } finally { authorization.current = undefined; setPending(undefined); }
  }

  return <>
    {services.map(({ id, name, icon: Icon }) => {
      const gmail = id === 'gmail';
      const connection = gmail && value?.gmail.status === 'disconnected' ? value.gmailSend ?? value.gmail : value?.[id];
      const active = connection && connection.status !== 'disconnected';
      const canCancel = pending?.service === id && pending.action === 'connect';
      const disconnecting = pending?.service === id && pending.action === 'disconnect';
      const label = canCancel ? '取消连接' : gmail ? active ? '管理权限' : '连接' : disconnecting ? '正在断开…' : active ? '断开' : '连接';
      return <section key={id} className="settings-section" aria-labelledby={`${id}-heading`}>
        <div className="settings-card">
          <div className="settings-row settings-connection-row">
            <h3 id={`${id}-heading`} className="settings-service"><Icon />{t(name)}</h3>
            <div className="settings-connection-actions">
              {active && <span className="muted settings-connection-account" title={connection.email}>{connection.email}</span>}
              <button type="button" className={`button ${active && !gmail ? 'subtle settings-danger' : active || canCancel ? 'subtle' : 'primary'}`}
                disabled={pending !== undefined && !canCancel} aria-busy={disconnecting} aria-labelledby={`${id}-action ${id}-heading`}
                onClick={() => canCancel ? authorization.current?.abort() : void change(!gmail && active ? 'disconnect' : 'connect', id)}>
                <span id={`${id}-action`}>{t(label)}</span>
              </button>
              {gmail && active && <button type="button" className="button subtle settings-danger" disabled={!!pending}
                onClick={() => void change('disconnect', 'gmail')}>{t(disconnecting ? '正在断开…' : '断开')}</button>}
            </div>
          </div>
        </div>
        <Notice error={connection?.status === 'error' ? connection.message : ''} />
      </section>;
    })}
    <p role="status" className="sr-only">{t(status)}</p>
    <Notice error={error} />
  </>;
}
