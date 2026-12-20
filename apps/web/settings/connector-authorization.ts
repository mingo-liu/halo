import {
  connectorAuthorizeResponse,
  connectorOAuthResult,
  connectorView,
} from '../../../packages/contracts/connectors.ts';
import type { ConnectorAuthorizeRequest, ConnectorView } from '../../../packages/contracts/connectors.ts';
import { api, ApiError, success } from '../shared/api.ts';
import { t } from '../i18n/index.ts';

export const googleAuthorizationMessages: Record<string, string> = {
  denied: 'Google 授权已取消或未授予所需权限，请重新连接。',
  expired: 'Google 授权已过期或校验失败，请重新连接。',
  changed: 'Google 连接已更改。请使用已连接的账号，或断开所有 Google 服务后再换账号。',
  failed: 'Google 授权失败，请检查配置后重新连接。',
};

export const githubAuthorizationMessages: Record<string, string> = {
  denied: 'GitHub 授权已取消。',
  expired: 'GitHub 授权已过期或校验失败，请重新连接。',
  failed: 'GitHub 授权失败，请重新连接。',
};

export const figmaAuthorizationMessages: Record<string, string> = {
  denied: 'Figma 授权已取消。',
  expired: 'Figma 授权已过期或校验失败，请重新连接。',
  failed: 'Figma 授权失败，请重新连接。',
};

export const slackAuthorizationMessages: Record<string, string> = {
  denied: 'Slack 授权已取消。',
  expired: 'Slack 授权已过期或校验失败，请重新连接。',
  failed: 'Slack 授权失败，请重新连接。',
};

export const feishuAuthorizationMessages: Record<string, string> = {
  denied: '飞书授权已取消。',
  expired: '飞书授权已过期或校验失败，请重新连接。',
  failed: '飞书授权失败，请重新连接。',
};

export const googleAuthorizationChannel = (state: string) => `halo.google.oauth.${state}`;

export async function authorizeConnector(
  connector: ConnectorView,
  beforeConnect: () => Promise<boolean>,
  signal: AbortSignal,
  request?: ConnectorAuthorizeRequest,
): Promise<ConnectorView | undefined> {
  let popup: Window | null = null;
  if (connector.interactionMode === 'popup') {
    // Open synchronously while the click still carries browser user activation.
    popup = window.open('about:blank', '_blank', 'popup,width=540,height=720');
    if (!popup) throw new ApiError(0, '浏览器阻止了登录弹窗，请允许弹出窗口后重试。');
    popup.document.title = connector.name;
    popup.document.body.textContent = t('正在打开 {name} 登录…', { name: connector.name });
  }

  let channel: BroadcastChannel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closedTimer: ReturnType<typeof setInterval> | undefined;
  let onAbort = () => {};
  let state: string | undefined;
  let completed = false;

  try {
    if (!await beforeConnect()) return undefined;
    signal.throwIfAborted();
    const authorization = await api(`/connectors/${connector.id}/authorize`, connectorAuthorizeResponse, {
      method: 'POST',
      body: request ?? {},
    });

    // Keep the state for server-side cancellation even if the dialog closed during the request.
    if (authorization.kind === 'popup') state = authorization.state;
    signal.throwIfAborted();

    if (authorization.kind === 'form_post') {
      popup?.close();
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = authorization.url;
      for (const [name, value] of Object.entries(authorization.fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.append(input);
      }
      document.body.append(form);
      form.submit();
      form.remove();
      completed = true;
      return undefined;
    }

    if (authorization.kind === 'redirect') {
      popup?.close();
      location.assign(authorization.url);
      completed = true;
      return undefined;
    }

    if (!popup || popup.closed) throw new ApiError(0, 'Google 连接已取消。');
    channel = new BroadcastChannel(googleAuthorizationChannel(authorization.state));
    const outcome = new Promise<string>((resolve, reject) => {
      if (channel) {
        channel.onmessage = (event: MessageEvent<unknown>) => {
          const parsed = connectorOAuthResult.safeParse(event.data);
          if (parsed.success && parsed.data.state === state) resolve(parsed.data.result);
        };
      }
      onAbort = () => reject(new ApiError(0, 'Google 连接已取消。'));
      signal.addEventListener('abort', onAbort, { once: true });
      closedTimer = setInterval(() => { if (popup?.closed) onAbort(); }, 500);
      timer = setTimeout(() => reject(new ApiError(0, 'Google 授权已过期或校验失败，请重新连接。')), 10 * 60_000);
    });
    popup.location.replace(authorization.url);
    const result = await outcome;
    if (result !== 'connected') {
      throw new ApiError(0, googleAuthorizationMessages[result] ?? googleAuthorizationMessages.failed ?? '');
    }
    completed = true;
    const updated = await api(`/connectors/${connector.id}`, connectorView);
    if (updated.connection.status !== 'connected') {
      throw new ApiError(0, 'Google 授权失败，请检查配置后重新连接。');
    }
    return updated;
  } finally {
    signal.removeEventListener('abort', onAbort);
    clearTimeout(timer);
    clearInterval(closedTimer);
    channel?.close();
    popup?.close();
    if (state && !completed) {
      await api(`/connectors/${connector.id}/authorize/cancel`, success, {
        method: 'POST',
        body: { state },
      }).catch(() => undefined);
    }
  }
}
