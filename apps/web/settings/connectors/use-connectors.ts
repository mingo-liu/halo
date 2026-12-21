import { useEffect, useRef, useState } from 'react';
import { connectorList, connectorView } from '../../../../packages/contracts/connectors.ts';
import type { ConnectorView } from '../../../../packages/contracts/connectors.ts';
import { t } from '../../i18n/index.ts';
import { api, ApiError, errorMessage } from '../../shared/api.ts';
import {
  authorizeConnector,
  feishuAuthorizationMessages,
  figmaAuthorizationMessages,
  githubAuthorizationMessages,
  googleAuthorizationMessages,
  slackAuthorizationMessages,
} from '../connector-authorization.ts';

export function useConnectors(beforeConnect: () => Promise<boolean>) {
  const [connectors, setConnectors] = useState<ConnectorView[]>();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'connect' | 'disconnect' | 'check' | 'token' | 'revoke' | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [status, setStatus] = useState<{ key: string; name?: string } | null>(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('github') === 'connected') return { key: 'GitHub 已连接。' };
    if (params.get('google') === 'connected') return { key: 'Google 服务已连接。' };
    if (params.get('figma') === 'connected') return { key: 'Figma 已连接。' };
    if (params.get('slack') === 'connected') return { key: 'Slack 已连接。' };
    if (params.get('feishu') === 'connected') return { key: '飞书已连接。' };
    return null;
  });
  const statusMessage = status ? t(status.key, { name: t(status.name ?? '') }) : '';
  const [error, setError] = useState(() => {
    const params = new URLSearchParams(location.search);
    const github = params.get('github') ?? '';
    if (Object.hasOwn(githubAuthorizationMessages, github)) return githubAuthorizationMessages[github] ?? '';
    const google = params.get('google') ?? '';
    if (Object.hasOwn(googleAuthorizationMessages, google)) return googleAuthorizationMessages[google] ?? '';
    const figma = params.get('figma') ?? '';
    if (Object.hasOwn(figmaAuthorizationMessages, figma)) return figmaAuthorizationMessages[figma] ?? '';
    const slack = params.get('slack') ?? '';
    if (Object.hasOwn(slackAuthorizationMessages, slack)) return slackAuthorizationMessages[slack] ?? '';
    const feishu = params.get('feishu') ?? '';
    if (Object.hasOwn(feishuAuthorizationMessages, feishu)) return feishuAuthorizationMessages[feishu] ?? '';
    return '';
  });
  const authorization = useRef<AbortController | undefined>(undefined);
  async function reload(signal?: AbortSignal) {
    const list = await api('/connectors', connectorList, signal ? { signal } : undefined);
    setConnectors(list);
    return list;
  }

  useEffect(() => {
    const controller = new AbortController();
    void reload(controller.signal)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    const url = new URL(location.href);
    if (url.searchParams.has('github') || url.searchParams.has('google') || url.searchParams.has('figma') || url.searchParams.has('slack') || url.searchParams.has('feishu')) {
      url.searchParams.delete('github');
      url.searchParams.delete('google');
      url.searchParams.delete('figma');
      url.searchParams.delete('slack');
      url.searchParams.delete('feishu');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return () => { controller.abort(); authorization.current?.abort(); };
  }, []);

  async function startConnect(item: ConnectorView) {
    if (busyId) return;
    if (!item.configured) {
      setError(item.unavailableReason ?? '该连接器尚未完成服务端配置。');
      return;
    }
    setBusyId(item.id);
    setBusyAction('connect');
    setError('');
    setStatus({ key: '正在连接 {name}…', name: item.name });
    const controller = new AbortController();
    authorization.current = controller;
    try {
      const updated = await authorizeConnector(
        item,
        beforeConnect,
        controller.signal,
        item.id === 'gmail' ? { granular: true } : undefined,
      );
      if (updated) {
        await reload();
        setStatus({ key: '{name} 已连接。', name: item.name });
      } else {
        setStatus(null);
      }
    } catch (cause) {
      setError(errorMessage(cause));
      setStatus(null);
      try { await reload(); } catch {}
    } finally {
      authorization.current = undefined;
      setBusyId(null);
      setBusyAction(null);
    }
  }

  async function disconnect(item: ConnectorView) {
    if (busyId) return;
    setBusyId(item.id);
    setBusyAction('disconnect');
    setError('');
    setStatus({ key: '正在断开 {name}…', name: item.name });
    try {
      await api(`/connectors/${item.id}`, connectorView, { method: 'DELETE' });
      await reload();
      setStatus({ key: '已断开 {name}。', name: item.name });
    } catch (cause) {
      setError(errorMessage(cause));
      setStatus(null);
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  }

  async function revokeProvider(providerId: string) {
    if (busyId) return;
    setBusyId(providerId);
    setBusyAction('revoke');
    setError('');
    setStatus({ key: '正在撤销授权…' });
    try {
      const list = await api(`/connectors/providers/${providerId}`, connectorList, { method: 'DELETE' });
      setConnectors(list);
      setStatus({ key: '已撤销授权并断开连接。' });
    } catch (cause) {
      setError(errorMessage(cause));
      setStatus(null);
      if (cause instanceof ApiError && cause.status === 410) {
        try { await reload(); } catch {}
      }
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  }

  async function checkConnection(item: ConnectorView) {
    if (busyId) return;
    setBusyId(item.id);
    setBusyAction('check');
    setError('');
    setStatus({ key: '正在检测 {name} 连接…', name: item.name });
    try {
      await api(`/connectors/${item.id}/check`, connectorView, { method: 'POST' });
      await reload();
      setStatus({ key: '{name} 连接正常。', name: item.name });
    } catch (cause) {
      setError(errorMessage(cause));
      setStatus(null);
      try { await reload(); } catch {}
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  }

  async function submitToken(item: ConnectorView) {
    if (busyId || !tokenInput.trim()) return;
    setBusyId(item.id);
    setBusyAction('token');
    setError('');
    setStatus({ key: '正在验证令牌…' });
    try {
      await api(`/connectors/${item.id}/token`, connectorView, { method: 'PUT', body: { token: tokenInput.trim() } });
      setTokenInput('');
      await reload();
      setStatus({ key: '{name} 已连接。', name: item.name });
    } catch (cause) {
      setError(errorMessage(cause));
      setStatus(null);
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  }

  return {
    connectors, loading, busyId, busyAction, error, statusMessage, tokenInput, setTokenInput,
    startConnect, disconnect, revokeProvider, checkConnection, submitToken,
    cancel: () => authorization.current?.abort(),
    clearMessages: () => { setError(''); setStatus(null); },
  };
}

export type ConnectorActions = ReturnType<typeof useConnectors>;
