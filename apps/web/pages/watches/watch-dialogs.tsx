import { t } from '../../i18n/index.ts';
import { useLayoutEffect, useRef } from 'react';
import { watchView } from '../../../../packages/contracts/index.ts';
import type { WatchView } from '../../../../packages/contracts/index.ts';
import { api, success } from '../../shared/api.ts';
import { Notice } from '../../shared/ui.tsx';
import type { SettingsSection } from '../../settings/settings-dialog.tsx';
import { describeRule, readFieldsDescription, stopConditionDescription } from './format.ts';

export type DangerTarget = { item: WatchView; action: 'cancel' | 'delete' };

export function WatchDialogs({ enableTarget, dangerTarget, busy, error, onClose, openSettings, runAction }: {
  enableTarget?: WatchView;
  dangerTarget?: DangerTarget;
  busy: boolean;
  error: string;
  onClose: () => void;
  openSettings: (section: SettingsSection) => void;
  runAction: (action: () => Promise<void>) => Promise<void>;
}) {
  const enableDialog = useRef<HTMLDialogElement>(null);
  const dangerDialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    if (enableTarget) enableDialog.current?.showModal();
  }, [enableTarget]);

  useLayoutEffect(() => {
    if (dangerTarget) dangerDialog.current?.showModal();
  }, [dangerTarget]);

  const enableDeadlinePast = enableTarget?.input.rule.kind === 'gmail.reply'
    && enableTarget.input.rule.deadlineAt !== undefined
    && enableTarget.input.rule.deadlineAt <= Date.now();

  return (
    <>
      {/* Enable confirmation dialog */}
      <dialog
        ref={enableDialog}
        className="thread-dialog"
        aria-labelledby="watch-enable-heading"
        onCancel={(event) => { if (busy) event.preventDefault(); }}
        onClose={onClose}
      >
        {enableTarget && (
          <form onSubmit={(event) => {
            event.preventDefault();
            if (busy || !enableTarget.canEnable || !enableTarget.currentServiceRevision) return;
            const revision = enableTarget.currentServiceRevision;
            void runAction(async () => {
              await api(`/watches/${enableTarget.id}/enable`, watchView, {
                method: 'POST',
                body: { expectedVersion: enableTarget.version, serviceRevision: revision },
              });
              enableDialog.current?.close();
            });
          }}>
            <h1 id="watch-enable-heading">{t('确认启用持续关注')}</h1>
            <dl className="watch-confirm-list">
              <dt>{t('规则标题')}</dt><dd>{enableTarget.input.title}</dd>
              <dt>{t('关注对象')}</dt><dd>{describeRule(enableTarget.input.rule)}</dd>
              <dt>{t('连接账号')}</dt><dd>{enableTarget.currentAccountLabel ?? t('未连接')}</dd>
              <dt>{t('读取范围')}</dt><dd>{t(readFieldsDescription(enableTarget.input.rule.kind))}</dd>
              <dt>{t('检查频率')}</dt><dd>{t('约每 {n} 分钟检查', { n: enableTarget.input.intervalMinutes })}</dd>
              <dt>{t('停止条件')}</dt><dd>{stopConditionDescription(enableTarget.input.rule, enableTarget.input.timezone)}</dd>
              <dt>{t('通知与模型')}</dt><dd>{t('仅确定性比对元数据，不调用模型；变化送达收件箱（及已订阅的浏览器推送）。')}</dd>
            </dl>
            {enableDeadlinePast && (
              <p className="watch-warning">{t('提示：截止时间已早于当前时间，启用后会立即核对一次。')}</p>
            )}
            {enableTarget.permissionMode !== 'allow' && (
              <p className="watch-warning">
                {t('持续关注需要将该服务权限设为“允许”。切换到“允许”也会放宽该服务的其他只读请求；你也可以保持“每次询问”并放弃启用。')}
              </p>
            )}
            {enableTarget.enableBlockReason && <p className="watch-warning">{t(enableTarget.enableBlockReason)}</p>}
            <Notice error={error} />
            <div className="actions">
              <button type="button" className="button secondary" autoFocus disabled={busy} onClick={() => enableDialog.current?.close()}>
                {t('取消')}
              </button>
              {enableTarget.permissionMode !== 'allow' && (
                <button type="button" className="button subtle" onClick={() => { enableDialog.current?.close(); openSettings('permissions'); }}>
                  {t('前往权限设置')}
                </button>
              )}
              {!enableTarget.currentAccountLabel && (
                <button type="button" className="button subtle" onClick={() => { enableDialog.current?.close(); openSettings('connectors'); }}>
                  {t('前往连接服务')}
                </button>
              )}
              <button type="submit" className="button primary" disabled={busy || !enableTarget.canEnable}>
                {t('启用并检查')}
              </button>
            </div>
          </form>
        )}
      </dialog>

      {/* Cancel / Delete confirmation dialog */}
      <dialog
        ref={dangerDialog}
        className="thread-dialog"
        aria-labelledby="watch-danger-heading"
        aria-describedby="watch-danger-desc"
        onCancel={(event) => { if (busy) event.preventDefault(); }}
        onClose={onClose}
      >
        {dangerTarget && (
          <form onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            void runAction(async () => {
              if (dangerTarget.action === 'delete') {
                await api(`/watches/${dangerTarget.item.id}`, success, { method: 'DELETE' });
              } else {
                await api(`/watches/${dangerTarget.item.id}/cancel`, watchView, {
                  method: 'POST',
                  body: { expectedVersion: dangerTarget.item.version },
                });
              }
              dangerDialog.current?.close();
            });
          }}>
            <h1 id="watch-danger-heading">{dangerTarget.action === 'delete' ? t('删除持续关注？') : t('取消持续关注？')}</h1>
            <p id="watch-danger-desc" className="preserve">
              {dangerTarget.action === 'delete'
                ? t('删除「{title}」将同时清理其变化历史和推送队列，且无法恢复。', { title: dangerTarget.item.input.title })
                : t('取消后，「{title}」将停止后台检查，已有历史记录会保留。', { title: dangerTarget.item.input.title })}
            </p>
            <Notice error={error} />
            <div className="actions">
              <button type="button" className="button secondary" autoFocus disabled={busy} onClick={() => dangerDialog.current?.close()}>
                {dangerTarget.action === 'delete' ? t('取消') : t('保留')}
              </button>
              <button type="submit" className="button danger" disabled={busy}>
                {dangerTarget.action === 'delete' ? t('删除') : t('取消关注')}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </>
  );
}
