import { startVisibilityPolling } from '../shared/polling.ts';
import { t } from '../i18n/index.ts';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  GitPullRequest,
  History as HistoryIcon,
  Mail,
  Pause,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { connectorList, permissions as permissionsSchema, watchView } from '../../../packages/contracts/index.ts';
import type { ConnectorView, Permissions, AutomationSummary, WatchView } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Notice, dateText } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { describeRule, formatted, kindLabels, reasonLabels, statusLabels } from './watches/format.ts';
import { AutomationHistory } from './automation-history.tsx';
import { WatchEditor } from './watches/watch-editor.tsx';
import { WatchDialogs } from './watches/watch-dialogs.tsx';
import type { DangerTarget } from './watches/watch-dialogs.tsx';

export function useWatchControls({
  demo,
  focusWatchId,
  blockedCount,
  openSettings,
  refreshInbox,
}: {
  demo: boolean;
  blockedCount: number;
  focusWatchId: string | null;
  openSettings: (section: SettingsSection) => void;
  refreshInbox: () => void;
}) {
  const [connectors, setConnectors] = useState<ConnectorView[]>([]);
  const [perms, setPerms] = useState<Permissions>({});
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(focusWatchId);
  const [editor, setEditor] = useState<{ mode: 'new' } | { mode: 'edit'; item: WatchView } | { mode: 'duplicate'; item: WatchView }>();
  const [enableTarget, setEnableTarget] = useState<WatchView>();
  const [dangerTarget, setDangerTarget] = useState<DangerTarget>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editor) return;
    const controller = new AbortController();
    const { signal } = controller;
    const stop = startVisibilityPolling({
      intervalMs: 3500,
      poll: async () => {
        try {
          const [connections, permissions] = await Promise.all([
            api('/connectors', connectorList, { signal }),
            api('/permissions', permissionsSchema, { signal }),
          ]);
          setConnectors(connections);
          setPerms(permissions);
        } catch (cause) {
          if (!signal.aborted) setError(errorMessage(cause));
        }
      },
    });
    return () => { stop(); controller.abort(); };
  }, [editor]);

  async function runAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      refreshInbox();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const controls = (
    <>
      {blockedCount > 0 && (
        <div className="watch-alert" role="status">
          <AlertTriangle size={16} aria-hidden />
          <span>{t('有 {count} 条持续关注已阻塞，请检查服务连接、权限或目标对象后确认恢复。', { count: blockedCount })}</span>
          <button type="button" className="button subtle" onClick={() => openSettings('connectors')}>{t('检查连接')}</button>
        </div>
      )}

      {!enableTarget && !dangerTarget && <Notice error={error} />}

      <WatchDialogs
        enableTarget={enableTarget}
        dangerTarget={dangerTarget}
        busy={busy}
        error={error}
        runAction={runAction}
        openSettings={openSettings}
        onClose={() => { setEnableTarget(undefined); setDangerTarget(undefined); setError(''); }}
      />

      {editor && (
        <WatchEditor
          key={editor.mode === 'new' ? 'new' : `${editor.mode}:${editor.item.id}:${editor.item.version}`}
          existing={editor.mode === 'edit' ? editor.item : undefined}
          duplicateFrom={editor.mode === 'duplicate' ? editor.item : undefined}
          connectors={connectors}
          perms={perms}
          demo={demo}
          close={() => setEditor(undefined)}
          openSettings={openSettings}
          saved={(item, promptEnable) => {
            setEditor(undefined);
            setExpanded(item.id);
            refreshInbox();
            if (promptEnable) setEnableTarget(item);
          }}
        />
      )}

    </>
  );

  function renderWatch(row: Extract<AutomationSummary, { kind: 'watch' }>) {
    const { item, capabilities } = row;
    const open = expanded === item.id;
    const terminal = item.status === 'completed' || item.status === 'cancelled';
    const canDelete = capabilities.includes('delete');
    const Icon = item.input.rule.kind === 'gmail.reply'
      ? Mail
      : item.input.rule.kind === 'github.issue_state'
        ? GitPullRequest
        : CalendarClock;
    return (
      <article className="plan-item" key={'watch:' + item.id}>
        <button
          type="button"
          className="plan-summary"
          aria-expanded={open}
          aria-controls={`watch-${item.id}`}
          onClick={() => setExpanded(open ? null : item.id)}
        >
          <span className="plan-icon" title={t(kindLabels[item.input.rule.kind])}>
            <Icon size={20} strokeWidth={1.75} aria-hidden />
            <span className="sr-only">{t(kindLabels[item.input.rule.kind])}</span>
          </span>
          <span className="plan-copy">
            <strong>{item.input.title}</strong>
            <span className="plan-time">
              <Eye size={14} aria-hidden />
              {describeRule(item.input.rule)} · {t('约每 {n} 分钟检查', { n: item.input.intervalMinutes })}
            </span>
            {item.initializing && <span className="plan-next">{t('正在建立基线…')}</span>}
            {!item.initializing && row.next && (
              <span className="plan-next">{t('预计下次检查')} {formatted(row.next.check, item.input.timezone)}</span>
            )}
            {item.statusReason && reasonLabels[item.statusReason] && (
              <span className="plan-next">{t(reasonLabels[item.statusReason]!)}</span>
            )}
          </span>
          <span className={`plan-state is-${item.status}`}>
            {item.status === 'completed' ? <CheckCircle2 size={15} aria-hidden /> : <span />}
            {t(statusLabels[item.status])}
          </span>
          <ChevronDown className="plan-chevron" size={17} aria-hidden />
        </button>

        <div id={`watch-${item.id}`} hidden={!open} className="plan-detail">
          <p>
            {t('账号')}：{item.accountLabel ?? item.currentAccountLabel ?? t('未绑定')}
            {item.lastSuccessAt && <> · {t('上次成功')} {dateText(item.lastSuccessAt)}</>}
            {item.cooldownUntil && <> · {t('限流冷却至')} {formatted(item.cooldownUntil, item.input.timezone)}</>}
          </p>
          {item.failureCount > 0 && item.errorCode && (
            <p className="watch-warning">{t('最近连续失败 {n} 次（{code}），将自动退避重试。', { n: item.failureCount, code: item.errorCode })}</p>
          )}
          {item.sourceUrl && (
            <p>
              <a href={item.sourceUrl} target="_blank" rel="noreferrer noopener" className="watch-source-link">
                <ExternalLink size={13} aria-hidden /> {t('打开外部来源')}
              </a>
            </p>
          )}

          <div className="plan-history-heading row">
            <h3><HistoryIcon size={15} aria-hidden />{t('执行历史')}</h3>
            {canDelete && (
              <button
                type="button"
                disabled={busy}
                className="button subtle plan-delete"
                onClick={() => { setError(''); setDangerTarget({ item, action: 'delete' }); }}
              >
                <Trash2 size={14} aria-hidden /> {t('删除')}
              </button>
            )}
          </div>
          {open && <AutomationHistory kind="watch" id={item.id} timezone={item.input.timezone} key={`${item.version}:${item.lastEvent?.id ?? ''}`} />}

          <div className="actions">
            {(item.status === 'pending' || item.status === 'paused' || item.status === 'blocked') && (
              <button type="button" disabled={busy} className="button primary" onClick={() => { setError(''); setEnableTarget(item); }}>
                <Play size={14} aria-hidden /> {item.status === 'pending' ? t('启用并检查') : t('确认恢复')}
              </button>
            )}
            {capabilities.includes('check') && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  className="button secondary"
                  onClick={() => void runAction(async () => {
                    await api(`/watches/${item.id}/check`, watchView, { method: 'POST' });
                  })}
                >
                  <RefreshCw size={14} aria-hidden /> {t('立即检查')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className="button secondary"
                  onClick={() => void runAction(async () => {
                    await api(`/watches/${item.id}/pause`, watchView, {
                      method: 'POST',
                      body: { expectedVersion: item.version },
                    });
                  })}
                >
                  <Pause size={14} aria-hidden /> {t('暂停')}
                </button>
              </>
            )}
            {!terminal && (
              <button type="button" disabled={busy} className="button subtle" onClick={() => setEditor({ mode: 'edit', item })}>
                {t('编辑')}
              </button>
            )}
            {terminal && (
              <button type="button" disabled={busy} className="button secondary" onClick={() => setEditor({ mode: 'duplicate', item })}>
                <Copy size={14} aria-hidden /> {t('复制新建')}
              </button>
            )}
            {capabilities.includes('cancel') && (
              <button
                type="button"
                disabled={busy}
                className="button subtle plan-delete"
                onClick={() => { setError(''); setDangerTarget({ item, action: 'cancel' }); }}
              >
                <Trash2 size={14} aria-hidden /> {t('取消关注')}
              </button>
            )}
          </div>
        </div>
      </article>
    );
  }

  return { controls, renderWatch, editing: !!editor, create: () => setEditor({ mode: 'new' }) };
}
