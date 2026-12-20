import { Search } from 'lucide-react';
import { useId, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import type { ConnectorCategory } from '../../../../packages/contracts/connectors.ts';
import { t, translate, useLocale } from '../../i18n/index.ts';
import { Notice } from '../../shared/ui.tsx';
import { ConnectorIcon } from './connector-icon.tsx';
import type { ConnectorActions } from './use-connectors.ts';

export type DirectoryTab = 'available' | 'connected';

const categoryTitles: Record<ConnectorCategory, string> = {
  productivity: '效率工具',
  communication: '通讯协作',
  developer: '开发工具',
  design: '设计工具',
};

const categoryOrder: readonly ConnectorCategory[] = ['productivity', 'communication', 'developer', 'design'];

export function ConnectorDirectory({ actions, tab, setTab, query, setQuery, select }: {
  actions: ConnectorActions;
  tab: DirectoryTab;
  setTab: (tab: DirectoryTab) => void;
  query: string;
  setQuery: (query: string) => void;
  select: (id: string) => void;
}) {
  const { connectors, loading, busyId, busyAction, error, statusMessage, startConnect, disconnect, cancel } = actions;
  const locale = useLocale();
  const availableTabRef = useRef<HTMLButtonElement>(null);
  const connectedTabRef = useRef<HTMLButtonElement>(null);
  const baseId = useId();
  const availableTabId = `${baseId}-tab-available`;
  const connectedTabId = `${baseId}-tab-connected`;

  const filtered = useMemo(() => {
    const items = connectors ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return items;
    return items.filter((item) =>
      item.name.toLowerCase().includes(needle)
      || translate(locale, item.name).toLowerCase().includes(needle)
      || translate(locale, item.description).toLowerCase().includes(needle)
      || item.description.toLowerCase().includes(needle)
      || (item.connection.status !== 'disconnected' && item.connection.accountLabel.toLowerCase().includes(needle)));
  }, [connectors, query, locale]);

  const connectedItems = useMemo(
    () => filtered.filter((item) => item.connection.status !== 'disconnected'),
    [filtered],
  );
  const totalConnected = useMemo(
    () => (connectors ?? []).filter((item) => item.connection.status !== 'disconnected').length,
    [connectors],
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
          ) : categoryOrder.map((category) => {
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
                        <span className="connector-list-name">{t(item.name)}</span>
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
                        <button type="button" className="button subtle" onClick={cancel}>{t('取消连接')}</button>
                      ) : connected ? (
                        <button type="button" className="button subtle" disabled={!!busyId} onClick={() => select(item.id)}>{t('查看')}</button>
                      ) : item.configured ? (
                        <button type="button" className="button connector-connect-btn" disabled={!!busyId} aria-busy={isBusy} onClick={() => void startConnect(item)}>
                          {t(isBusy ? '正在连接…' : '连接')}
                        </button>
                      ) : (
                        <button type="button" className="button subtle" disabled={!!busyId} onClick={() => select(item.id)}>{t('查看')}</button>
                      )}
                    </div>
                  </div>;
                })}
              </div>
            </section>;
          })}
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
                      <span className="connector-list-name">{t(item.name)}</span>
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
                    <button type="button" className="button subtle" disabled={!!busyId} onClick={() => select(item.id)}>{t('查看')}</button>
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
