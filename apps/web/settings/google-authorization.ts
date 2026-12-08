import { googleAuthorization, googleAuthorizationResult, googleConnections } from '../../../packages/contracts/google.ts';
import type { GoogleAuthorizationRequest } from '../../../packages/contracts/google.ts';
import { api, ApiError, success } from '../shared/api.ts';
import { t } from '../i18n/index.ts';

export const googleAuthorizationMessages: Record<string, string> = {
  denied: 'Google 授权已取消或未授予所需权限，请重新连接。',
  expired: 'Google 授权已过期或校验失败，请重新连接。',
  changed: 'Google 连接已更改。请使用已连接的账号，或断开所有 Google 服务后再换账号。',
  failed: 'Google 授权失败，请检查配置后重新连接。',
};
export const googleAuthorizationChannel = (state: string) => `halo.google.oauth.${state}`;

export async function authorizeGoogle(request: GoogleAuthorizationRequest, beforeConnect: () => Promise<boolean>, signal: AbortSignal) {
  // Open synchronously while the click still carries browser user activation.
  const popup = window.open('about:blank', '_blank', 'popup,width=540,height=720');
  if (!popup) throw new ApiError(0, '浏览器阻止了登录弹窗，请允许弹出窗口后重试。');
  popup.document.title = 'Google';
  popup.document.body.textContent = t('正在打开 Google 登录…');
  let channel: BroadcastChannel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  let state: string | undefined;
  let completed = false;
  try {
    if (!await beforeConnect()) return undefined;
    signal.throwIfAborted();
    const authorization = await api('/connectors/google/oauth', googleAuthorization, { method: 'POST', body: request });
    state = authorization.state;
    signal.throwIfAborted();
    channel = new BroadcastChannel(googleAuthorizationChannel(state));
    const outcome = new Promise<string>((resolve, reject) => {
      if (channel) channel.onmessage = (event: MessageEvent<unknown>) => {
        const parsed = googleAuthorizationResult.safeParse(event.data);
        if (parsed.success && parsed.data.state === state) resolve(parsed.data.result);
      };
      onAbort = () => reject(new ApiError(0, 'Google 连接已取消。'));
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => reject(new ApiError(0, 'Google 授权已过期或校验失败，请重新连接。')), 10 * 60_000);
    });
    popup.location.replace(authorization.url);
    const result = await outcome;
    if (result !== 'connected') throw new ApiError(0, googleAuthorizationMessages[result] ?? googleAuthorizationMessages.failed ?? '');
    completed = true;
    const connections = await api('/connectors/google', googleConnections);
    const connected = (service: 'gmail' | 'gmailSend' | 'calendar') => connections[service]?.status === 'connected';
    const authorized = 'granular' in request ? connected('gmail') || connected('gmailSend')
      : 'service' in request ? connected(request.service) : request.gmailPermissions.every(connected);
    if (!authorized) throw new ApiError(0, 'Google 授权失败，请检查配置后重新连接。');
    return connections;
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    channel?.close();
    popup.close();
    if (state && !completed) await api('/connectors/google/oauth/cancel', success, { method: 'POST', body: { state } }).catch(() => undefined);
  }
}
