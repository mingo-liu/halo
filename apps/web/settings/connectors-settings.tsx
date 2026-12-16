import { ArrowLeft, CheckCircle2, CircleAlert, Search } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { connectorList, connectorView } from '../../../packages/contracts/connectors.ts';
import type { ConnectorCategory, ConnectorView } from '../../../packages/contracts/connectors.ts';
import { t } from '../i18n/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { dateText, Notice } from '../shared/ui.tsx';
import {
  authorizeConnector,
  githubAuthorizationMessages,
  googleAuthorizationMessages,
} from './connector-authorization.ts';
import { GitHubIcon, GmailIcon, GoogleCalendarIcon } from './connector-icons.tsx';

type DirectoryTab = 'available' | 'connected';

const categoryTitles: Record<ConnectorCategory, string> = {
  productivity: '效率工具',
  developer: '开发工具',
};

const categoryOrder: readonly ConnectorCategory[] = ['productivity', 'developer'];

const capabilityTitles: Record<string, string> = {
  gmail: '读取邮件（MCP）',
  gmailSend: '发送邮件（审批后派发）',
};

function ConnectorIcon({ icon }: { icon: ConnectorView['icon'] }) {
  switch (icon) {
    case 'github': return <GitHubIcon />;
    case 'gmail': return <GmailIcon />;
    case 'calendar': return <GoogleCalendarIcon />;
  }
}

export function ConnectorsSettings({ beforeConnect }: { beforeConnect: () => Promise<boolean> }) {
  const [connectors, setConnectors] = useState<ConnectorView[]>();
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<DirectoryTab>('available');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'connect' | 'disconnect' | 'check' | 'token' | 'revoke' | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [statusMessage, setStatusMessage] = useState(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('github') === 'connected') return 'GitHub 已连接。';
    if (params.get('google') === 'connected') return 'Google 服务已连接。';
    return '';
  });
  const [error, setError] = useState(() => {
    const params = new URLSearchParams(location.search);
    const github = params.get('github') ?? '';
    if (Object.hasOwn(githubAuthorizationMessages, github)) return githubAuthorizationMessages[github] ?? '';
    const google = params.get('google') ?? '';
    if (Object.hasOwn(googleAuthorizationMessages, google)) return googleAuthorizationMessages[google] ?? '';
    return '';
  });
  const authorization = useRef<AbortController | undefined>(undefined);
  const availableTabRef = useRef<HTMLButtonElement>(null);
  const connectedTabRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const availableTabId = `${baseId}-tab-available`;
  const connectedTabId = `${baseId}-tab-connected`;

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
    if (url.searchParams.has('github') || url.searchParams.has('google')) {
      url.searchParams.delete('github');
      url.searchParams.delete('google');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return () => { controller.abort(); authorization.current?.abort(); };
  }, []);

  const filtered = useMemo(() => {
    const items = connectors ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      item.name.toLowerCase().includes(needle)
      || t(item.description).toLowerCase().includes(needle)
      || item.description.toLowerCase().includes(needle)
      || (item.connection.status !== 'disconnected' && item.connection.accountLabel.toLowerCase().includes(needle)));
  }, [connectors, query]);

  const connectedItems = useMemo(
    () => filtered.filter((item) => item.connection.status !== 'disconnected'),
    [filtered],
  );
  const totalConnected = useMemo(
    () => (connectors ?? []).filter((item) => item.connection.status !== 'disconnected').length,
    [connectors],
  );
  const featuredItems = useMemo(
    () => filtered.filter((item) => item.featured),
    [filtered],
  );
  const selected = useMemo(
    () => (connectors ?? []).find((item) => item.id === selectedId) ?? null,
    [connectors, selectedId],
  );

  function handleTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const next: DirectoryTab = event.key === 'Home'
        ? 'available'
        : event.key === 'End'
          ? 'connected'
          : tab === 'available' ? 'connected' : 'available';
      setTab(next);
      (next === 'available' ? availableTabRef : connectedTabRef).current?.focus();
    }
  }

  async function startConnect(item: ConnectorView) {
    if (busyId) return;
    if (!item.configured) {
      setError(item.unavailableReason ?? '该连接器尚未完成服务端配置。');
      return;
    }
    setBusyId(item.id);
    setBusyAction('connect');
    setError('');
    setStatusMessage(t('正在连接 {name}…', { name: item.name }));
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
        setStatusMessage(t('{name} 已连接。', { name: item.name }));
      } else {
        setStatusMessage('');
      }
    } catch (cause) {
      setError(errorMessage(cause));
      setStatusMessage('');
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
    setStatusMessage(t('正在断开 {name}…', { name: item.name }));
    try {
      await api(`/connectors/${item.id}`, connectorView, { method: 'DELETE' });
      await reload();
      setStatusMessage(t('已断开 {name}。', { name: item.name }));
    } catch (cause) {
      setError(errorMessage(cause));
      setStatusMessage('');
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
    setStatusMessage(t('正在撤销授权…'));
    try {
      const list = await api(`/connectors/providers/${providerId}`, connectorList, { method: 'DELETE' });
      setConnectors(list);
      setStatusMessage(t('已撤销授权并断开连接。'));
    } catch (cause) {
      setError(errorMessage(cause));
      setStatusMessage('');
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
    setStatusMessage(t('正在检测 {name} 连接…', { name: item.name }));
    try {
      await api(`/connectors/${item.id}/check`, connectorView, { method: 'POST' });
      await reload();
      setStatusMessage(t('{name} 连接正常。', { name: item.name }));
    } catch (cause) {
      setError(errorMessage(cause));
      setStatusMessage('');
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
    setStatusMessage(t('正在验证令牌…'));
    try {
      await api(`/connectors/${item.id}/token`, connectorView, { method: 'PUT', body: { token: tokenInput.trim() } });
      setTokenInput('');
      await reload();
      setStatusMessage(t('{name} 已连接。', { name: item.name }));
    } catch (cause) {
      setError(errorMessage(cause));
      setStatusMessage('');
    } finally {
      setBusyId(null);
      setBusyAction(null);
    }
  }

  if (selected) {
    const isConnected = selected.connection.status !== 'disconnected';
    const isCancelling = busyId === selected.id && busyAction === 'connect' && selected.interactionMode === 'popup';
    return <div className="connectors-detail">
      <div className="connectors-detail-nav">
        <button type="button" className="button subtle" disabled={!!busyId && !isCancelling} onClick={() => { setSelectedId(null); setError(''); setStatusMessage(''); }}>
          <ArrowLeft size={16} aria-hidden />
          {t('返回连接器列表')}
        </button>
      </div>

      <section className="settings-section">
        <div className="settings-card connectors-detail-hero">
          <div className="connectors-detail-title">
            <span className="connector-icon-box"><ConnectorIcon icon={selected.icon} /></span>
            <div>
              <h3>{selected.name}</h3>
              <p className="muted">{t(selected.description)}</p>
            </div>
          </div>
          <div className="connectors-detail-actions">
            {isCancelling ? (
              <button type="button" className="button subtle" onClick={() => authorization.current?.abort()}>{t('取消连接')}</button>
            ) : !isConnected ? (
              <button type="button" className="button primary" disabled={!selected.configured || !!busyId} aria-busy={busyId === selected.id} onClick={() => void startConnect(selected)}>
                {t(busyId === selected.id ? '正在连接…' : '连接')}
              </button>
            ) : <>
              {selected.id === 'gmail' && <button type="button" className="button subtle" disabled={!!busyId} onClick={() => void startConnect(selected)}>{t('管理权限')}</button>}
              <button type="button" className="button subtle" disabled={!!busyId} onClick={() => void checkConnection(selected)}>{t(busyId === selected.id && busyAction === 'check' ? '正在检测…' : '检测连接')}</button>
              <button type="button" className="button subtle settings-danger" disabled={!!busyId} onClick={() => void disconnect(selected)}>{t(busyId === selected.id && busyAction === 'disconnect' ? '正在断开…' : '断开')}</button>
            </>}
          </div>
        </div>
      </section>

      {!selected.configured && selected.unavailableReason && <Notice error={selected.unavailableReason} />}
      {selected.connection.status === 'error' && <Notice error={selected.connection.message} />}
      <Notice error={error} />
      {statusMessage && !error && <p className="live-status muted" role="status">{statusMessage}</p>}

      {selected.connection.status !== 'disconnected' && <section className="settings-section" aria-labelledby="connector-account-heading">
        <h3 id="connector-account-heading">{t('连接状态')}</h3>
        <div className="settings-card">
          <div className="settings-row">
            <span>{t('当前账号')}</span>
            <span className="settings-connection-account" title={selected.connection.accountLabel}>{selected.connection.accountLabel}</span>
          </div>
          <div className="settings-row">
            <span>{t('最近检查')}</span>
            <span className="muted">{dateText(selected.connection.checkedAt)}</span>
          </div>
          {selected.capabilities?.map((cap) => (
            <div className="settings-row" key={cap.id}>
              <span>{t(capabilityTitles[cap.id] ?? cap.id)}</span>
              <span className="muted">{t(cap.status.status === 'connected' ? '已授权' : cap.status.status === 'error' ? '连接异常' : '未授权')}</span>
            </div>
          ))}
        </div>
      </section>}

      <section className="settings-section" aria-labelledby="connector-tools-heading">
        <h3 id="connector-tools-heading">{t('可用 MCP 工具')}</h3>
        <div className="settings-card">
          {selected.tools.map((tool) => (
            <div className="settings-row connector-tool-row" key={tool.name}>
              <div className="connector-tool-meta">
                <code>{tool.name}</code>
                <span className="muted">{t(tool.description)}</span>
              </div>
              <span className="tag">{t(tool.mode === 'read' ? '只读' : '写入（需审批）')}</span>
            </div>
          ))}
        </div>
      </section>

      {selected.supportsTokenAuth && <details className="settings-help">
        <summary>{t('使用个人访问令牌（高级）')}</summary>
        <form className="settings-token-form" onSubmit={(event) => { event.preventDefault(); void submitToken(selected); }}>
          <label>
            {t('访问令牌')}
            <input type="password" value={tokenInput} onChange={(event) => setTokenInput(event.target.value)} placeholder="ghp_..." autoComplete="off" disabled={!!busyId} />
          </label>
          <div className="settings-actions">
            <span className="muted">{t('令牌将在服务端使用 AES-256-GCM 加密保存。')}</span>
            <button type="submit" className="button primary" disabled={!!busyId || !tokenInput.trim()}>{t(busyId === selected.id && busyAction === 'token' ? '正在验证…' : '保存令牌')}</button>
          </div>
        </form>
      </details>}

      {selected.providerId === 'google' && isConnected && <details className="settings-help">
        <summary>{t('Google 账号授权管理')}</summary>
        <p>{t('断开单个服务仅停用 Halo 中的读取/发信能力；如需彻底撤销并更换 Google 账号，可撤销整个 Google 授权。')}</p>
        <div className="settings-actions">
          <button type="button" className="button subtle settings-danger" disabled={!!busyId} onClick={() => void revokeProvider('google')}>
            {t(busyId === 'google' && busyAction === 'revoke' ? '正在撤销…' : '撤销整个 Google 授权')}
          </button>
        </div>
      </details>}
    </div>;
  }

  return <div className="connectors-directory">
    <div className="connectors-search">
      <Search size={16} aria-hidden />
      <input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('搜索连接器')}
        aria-label={t('搜索连接器')}
      />
    </div>

    <div className="connectors-tabs" role="tablist" aria-label={t('连接器筛选')} onKeyDown={handleTabKeyDown}>
      <button
        ref={availableTabRef}
        type="button"
        role="tab"
        id={availableTabId}
        aria-selected={tab === 'available'}
        tabIndex={tab === 'available' ? 0 : -1}
        onClick={() => setTab('available')}
      >
        {t('可用')}
      </button>
      <button
        ref={connectedTabRef}
        type="button"
        role="tab"
        id={connectedTabId}
        aria-selected={tab === 'connected'}
        tabIndex={tab === 'connected' ? 0 : -1}
        onClick={() => setTab('connected')}
      >
        {totalConnected > 0 ? t('已连接（{count}）', { count: totalConnected }) : t('已连接')}
      </button>
    </div>

    <Notice error={error} />
    {statusMessage && !error && <p className="live-status muted" role="status">{statusMessage}</p>}

    {loading ? (
      <p className="muted" role="status">{t('正在加载…')}</p>
    ) : <>
      <div role="tabpanel" aria-labelledby={availableTabId} hidden={tab !== 'available'}>
        <div className="connectors-panel-body">
          {filtered.length === 0 ? (
            <p className="settings-empty">{t('没有匹配的连接器')}</p>
          ) : <>
            {featuredItems.length > 0 && <section className="settings-section" aria-labelledby="connectors-featured-heading">
              <h3 id="connectors-featured-heading">{t('精选')}</h3>
              <div className="connectors-featured-grid">
                {featuredItems.map((item) => {
                  const connected = item.connection.status !== 'disconnected';
                  const isBusy = busyId === item.id;
                  return <button
                    key={item.id}
                    type="button"
                    className="connector-featured-card"
                    disabled={!!busyId && !isBusy}
                    aria-busy={isBusy}
                    onClick={() => {
                      if (connected || !item.configured) setSelectedId(item.id);
                      else void startConnect(item);
                    }}
                  >
                    <div className="connector-featured-top">
                      <span className="connector-icon-box"><ConnectorIcon icon={item.icon} /></span>
                      {connected && (item.connection.status === 'error'
                        ? <CircleAlert size={16} className="settings-danger" aria-label={t('连接异常')} />
                        : <CheckCircle2 size={16} className="connector-connected-mark" aria-label={t('已连接')} />)}
                    </div>
                    <strong>{item.name}</strong>
                    <span className="muted connector-featured-desc">{t(item.description)}</span>
                  </button>;
                })}
              </div>
            </section>}

            {categoryOrder.map((category) => {
              const items = filtered.filter((item) => item.category === category);
              if (!items.length) return null;
              return <section key={category} className="settings-section" aria-labelledby={`connectors-cat-${category}`}>
                <h3 id={`connectors-cat-${category}`}>{t(categoryTitles[category])}</h3>
                <div className="settings-card">
                  {items.map((item) => {
                    const connected = item.connection.status !== 'disconnected';
                    const isBusy = busyId === item.id;
                    const canCancel = isBusy && busyAction === 'connect' && item.interactionMode === 'popup';
                    return <div className="settings-row settings-connection-row" key={item.id}>
                      <div className="connector-list-info">
                        <span className="connector-icon-box small"><ConnectorIcon icon={item.icon} /></span>
                        <div className="connector-list-text">
                          <span className="connector-list-name">{item.name}</span>
                          <span className="muted connector-list-sub">
                            {item.connection.status !== 'disconnected'
                              ? item.connection.status === 'error'
                                ? `${item.connection.accountLabel} · ${t('连接异常')}`
                                : item.connection.accountLabel
                              : !item.configured && item.unavailableReason
                                ? t(item.unavailableReason)
                                : t(item.description)}
                          </span>
                        </div>
                      </div>
                      <div className="settings-connection-actions">
                        {canCancel ? (
                          <button type="button" className="button subtle" onClick={() => authorization.current?.abort()}>{t('取消连接')}</button>
                        ) : connected ? (
                          <button type="button" className="button subtle" disabled={!!busyId} onClick={() => setSelectedId(item.id)}>{t('查看')}</button>
                        ) : item.configured ? (
                          <button type="button" className="button connector-connect-btn" disabled={!!busyId} aria-busy={isBusy} onClick={() => void startConnect(item)}>
                            {t(isBusy ? '正在连接…' : '连接')}
                          </button>
                        ) : (
                          <button type="button" className="button subtle" disabled={!!busyId} onClick={() => setSelectedId(item.id)}>{t('查看')}</button>
                        )}
                      </div>
                    </div>;
                  })}
                </div>
              </section>;
            })}
          </>}
        </div>
      </div>

      <div role="tabpanel" aria-labelledby={connectedTabId} hidden={tab !== 'connected'}>
        <div className="connectors-panel-body">
          {connectedItems.length === 0 ? (
            <div className="settings-card connectors-empty-card">
              <p className="settings-empty">{query.trim() ? t('没有匹配的已连接服务') : t('尚未连接任何外部服务。可在“可用”列表中点击连接登录账号。')}</p>
              {!query.trim() && <button type="button" className="button subtle" onClick={() => setTab('available')}>{t('浏览可用连接器')}</button>}
            </div>
          ) : (
            <div className="settings-card">
              {connectedItems.map((item) => (
                <div className="settings-row settings-connection-row" key={item.id}>
                  <div className="connector-list-info">
                    <span className="connector-icon-box small"><ConnectorIcon icon={item.icon} /></span>
                    <div className="connector-list-text">
                      <span className="connector-list-name">{item.name}</span>
                      <span className="muted connector-list-sub">
                        {item.connection.status !== 'disconnected'
                          ? item.connection.status === 'error'
                            ? `${item.connection.accountLabel} · ${t('连接异常')}`
                            : item.connection.accountLabel
                          : ''}
                      </span>
                    </div>
                  </div>
                  <div className="settings-connection-actions">
                    <button type="button" className="button subtle" disabled={!!busyId} onClick={() => setSelectedId(item.id)}>{t('查看')}</button>
                    <button type="button" className="button subtle settings-danger" disabled={!!busyId} aria-busy={busyId === item.id && busyAction === 'disconnect'} onClick={() => void disconnect(item)}>
                      {t(busyId === item.id && busyAction === 'disconnect' ? '正在断开…' : '断开')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>}
  </div>;
}
