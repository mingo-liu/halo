import { ArrowLeft } from 'lucide-react';
import type { ConnectorView } from '../../../../packages/contracts/connectors.ts';
import { t } from '../../i18n/index.ts';
import { dateText, Notice } from '../../shared/ui.tsx';
import { ConnectorIcon } from './connector-icon.tsx';
import type { ConnectorActions } from './use-connectors.ts';

const capabilityTitles: Record<string, string> = {
  gmail: '读取邮件（MCP）',
  gmailSend: '发送邮件（审批后派发）',
};

export function ConnectorDetail({ selected, actions, back }: {
  selected: ConnectorView;
  actions: ConnectorActions;
  back: () => void;
}) {
  const {
    busyId, busyAction, error, statusMessage, tokenInput, setTokenInput,
    startConnect, disconnect, revokeProvider, checkConnection, submitToken, cancel,
  } = actions;
  const isConnected = selected.connection.status !== 'disconnected';
  const isCancelling = busyId === selected.id && busyAction === 'connect' && selected.interactionMode === 'popup';
  return <div className="connectors-detail">
    <div className="connectors-detail-nav">
      <button type="button" className="button subtle" disabled={!!busyId && !isCancelling} onClick={back}>
        <ArrowLeft size={16} aria-hidden />
        {t('返回连接器列表')}
      </button>
    </div>

    <section className="settings-section">
      <div className="settings-card connectors-detail-hero">
        <div className="connectors-detail-title">
          <span className="connector-icon-box"><ConnectorIcon icon={selected.icon} /></span>
          <div>
            <h3>{t(selected.name)}</h3>
            <p className="muted">{t(selected.description)}</p>
          </div>
        </div>
        <div className="connectors-detail-actions">
          {isCancelling ? (
            <button type="button" className="button subtle" onClick={cancel}>{t('取消连接')}</button>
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
