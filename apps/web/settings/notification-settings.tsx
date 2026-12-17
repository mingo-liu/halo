import { useEffect, useState } from 'react';
import { z } from 'zod';
import { t } from '../i18n/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';

export function NotificationSettings() {
  const supported = 'PushManager' in window && 'Notification' in window && 'serviceWorker' in navigator;
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supported) return;
    void navigator.serviceWorker.getRegistration()
      .then(registration => registration?.pushManager.getSubscription())
      .then(subscription => setEnabled(!!subscription))
      .catch(cause => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  }, [supported]);

  async function toggle(checked: boolean) {
    setBusy(true);
    setError('');
    try {
      if (checked) {
        if (await Notification.requestPermission() !== 'granted') {
          setError(t('请先允许浏览器通知。'));
          return;
        }
        await navigator.serviceWorker.register('/halo-sw.js');
        const manager = (await navigator.serviceWorker.ready).pushManager;
        const { key } = await api('/push', z.object({ key: z.string() }));
        const sub = await manager.subscribe({ applicationServerKey: key, userVisibleOnly: true });
        try {
          await api('/push', success, { method: 'POST', body: sub.toJSON() });
        } catch (cause) {
          await sub.unsubscribe();
          throw cause;
        }
      } else {
        const registration = await navigator.serviceWorker.getRegistration();
        const sub = await registration?.pushManager.getSubscription();
        if (sub) {
          await api('/push', success, { method: 'DELETE', body: { endpoint: sub.endpoint } });
          await sub.unsubscribe();
        }
      }
      setEnabled(checked);
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  if (!supported) return null;
  return <section className="settings-section" aria-labelledby="notifications-heading">
    <h3 id="notifications-heading">{t('通知')}</h3>
    <div className="settings-card">
      <label className="settings-row memory-switch-row">
        <span>
          <strong id="device-notifications-label">{t('设备通知')}</strong>
          <small id="device-notifications-help" className="muted">{t('在此设备上接收提醒和任务结果通知。')}</small>
        </span>
        <input type="checkbox" role="switch" className="memory-switch" checked={enabled} disabled={busy}
          aria-labelledby="device-notifications-label" aria-describedby="device-notifications-help"
          onChange={event => void toggle(event.target.checked)} />
      </label>
    </div>
    <Notice error={error} />
  </section>;
}
