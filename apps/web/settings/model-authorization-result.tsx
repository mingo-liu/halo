import { useEffect, useState } from 'react';
import { Check, CircleAlert, Clock3 } from 'lucide-react';
import { z } from 'zod';
import { authSession } from '../../../packages/contracts/providers.ts';
import type { AuthSession } from '../../../packages/contracts/providers.ts';
import { t, useLocale } from '../i18n/index.ts';
import { api } from '../shared/api.ts';
import { Mark } from '../shared/ui.tsx';
import './model-authorization-result.css';

const callback = z.object({ sessionId: z.uuid(), result: z.enum(['received', 'invalid']) });
type Result = AuthSession['status'] | 'invalid' | 'unavailable';
const messages: Record<Result, { title: string; description: string }> = {
  pending: { title: '正在完成连接…', description: '已收到 ChatGPT 授权，正在校验并保存连接信息。请保持原来的 Halo 页面打开。' },
  succeeded: { title: 'ChatGPT 已连接', description: '连接信息已保存。返回 Halo 后，选择模型并测试连接即可开始使用。' },
  failed: { title: '连接未完成', description: '认证失败，请检查账号权限、网络及回调地址后重试。' },
  cancelled: { title: '连接已取消', description: '此次连接已取消。如需使用 ChatGPT，请返回模型设置重新连接。' },
  invalid: { title: '授权校验失败', description: '授权回调无效或已取消。请返回原来的 Halo 页面，取消当前连接后重试。' },
  unavailable: { title: '无法确认连接结果', description: '登录会话已过期或暂时无法读取。请返回 Halo 查看连接状态，必要时重新连接。' },
};

export function ModelAuthorizationResult() {
  const locale = useLocale();
  const [parsed] = useState(() => {
    const parameters = new URLSearchParams(location.hash.slice(1));
    return callback.safeParse({ sessionId: parameters.get('modelOAuth'), result: parameters.get('result') });
  });
  const [status, setStatus] = useState<Result>(parsed.success && parsed.data.result === 'received' ? 'pending' : 'invalid');
  useEffect(() => {
    if (!parsed.success || parsed.data.result !== 'received') return;
    const id = parsed.data.sessionId;
    const controller = new AbortController();
    const source = new EventSource(`/api/provider-auth/${id}/events`);
    function update(session: AuthSession) {
      if (controller.signal.aborted) return;
      setStatus(session.providerId === 'openai-native' ? session.status : 'invalid');
      if (session.status !== 'pending' || session.providerId !== 'openai-native') source.close();
    }
    source.addEventListener('snapshot', (event: MessageEvent<string>) => {
      try { update(authSession.parse(JSON.parse(event.data))); }
      catch { setStatus('unavailable'); source.close(); }
    });
    source.onerror = () => {
      void api(`/provider-auth/${id}`, authSession, { signal: controller.signal }).then(update).catch(() => {
        if (!controller.signal.aborted) { setStatus('unavailable'); source.close(); }
      });
    };
    return () => { controller.abort(); source.close(); };
  }, [parsed]);
  const message = messages[status];
  useEffect(() => { document.title = `${t(message.title)} · Halo`; }, [message.title, locale]);
  const Icon = status === 'succeeded' ? Check : status === 'pending' ? Clock3 : CircleAlert;
  return <main className="connection-page model-authorization-page">
    <div className="connection-card model-authorization-card">
      <header className="model-authorization-brand"><Mark /><span>Halo</span></header>
      <p className="model-authorization-service">OpenAI · ChatGPT</p>
      <div className={`model-authorization-icon${status !== 'pending' && status !== 'succeeded' ? ' settings-danger' : ''}`}><Icon size={28} aria-hidden /></div>
      <div role="status" aria-atomic="true"><h1>{t(message.title)}</h1><p>{t(message.description)}</p></div>
      <a className="button primary" href="/settings?section=models">{t('返回 Halo')}</a>
      <p className="model-authorization-hint">{t('也可以关闭此页面，回到原来的 Halo 标签页。')}</p>
    </div>
  </main>;
}
