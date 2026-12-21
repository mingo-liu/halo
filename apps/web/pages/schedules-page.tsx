import { FollowUpCard, FollowUpEditor } from './follow-ups.tsx';
import { t } from '../i18n/index.ts';
import {
  Bell,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  Clock3,
  History as HistoryIcon,
  ListFilter,
  Plus,
  Repeat2,
  Trash2,
} from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { run, schedule } from '../../../packages/contracts/index.ts';
import type { AutomationSummary, Schedule, Run } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate, useLocation } from '../shared/navigation.tsx';
import { Blank, Notice, PageTitle } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { useWatchControls } from './watches-panel.tsx';
import './schedules-page.css';
import { date, describe, formatted, labels, types } from './schedules/format.ts';
import { ScheduleEditor } from './schedules/schedule-editor.tsx';
import { AutomationHistory } from './automation-history.tsx';

export function Schedules({
  items = [],
  origin,
  refresh,
  demo,
  openSettings,
}: {
  items?: AutomationSummary[];
  origin?: Run;
  refresh: () => void;
  demo: boolean;
  openSettings: (section: SettingsSection) => void;
}) {
  const [target, setTarget] = useState<Schedule>();
  const dialog = useRef<HTMLDialogElement>(null);
  const deleting = target?.status === 'completed' || target?.status === 'cancelled';
  useLayoutEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);
  const params = useLocation().searchParams;
  const focusWatch = params.get('watch');
  const focusFollow = params.get('follow');
  const [creatingFollow, setCreatingFollow] = useState(false);
  const tab = params.get('tab');
  const kind = focusFollow || tab === 'follow_up' ? 'follow_up' : focusWatch || tab === 'watches' ? 'watches' : tab === 'agent' || tab === 'reminder' ? tab : '';
  function setKind(value: string) {
    const next = new URLSearchParams(params);
    next.delete('follow');
    next.delete('watch');
    next.delete('plan');
    if (value) next.set('tab', value);
    else next.delete('tab');
    navigate(next.size ? `/schedules?${next}` : '/schedules');
  }
  const [form, setForm] = useState<Schedule | 'new' | undefined>(origin ? 'new' : undefined);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(params.get('plan'));
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const focus = params.get('plan');
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const watches = useWatchControls({
    demo, openSettings, focusWatchId: focusWatch, refreshInbox: refresh,
    blockedCount: items.filter(row => row.kind === 'watch' && row.item.status === 'blocked').length,
  });
  const focused = (row: AutomationSummary) => row.item.id === (row.kind === 'watch' ? focusWatch : row.kind === 'follow_up' ? focusFollow : focus);
  const list = items
    .filter(row => (!kind || (row.kind === 'watch' ? 'watches' : row.kind === 'follow_up' ? 'follow_up' : row.item.kind) === kind)
      && (!filter || row.item.status === filter || (filter === 'review' && row.kind === 'follow_up'
        && row.item.status === 'active' && row.item.phase === 'needs_review')))
    .sort((a, b) => Number(focused(b)) - Number(focused(a)));
  return (
    <div className="page plans-page">
      <PageTitle
        title={t('自动化')}
        description={t('提醒直接送达收件箱，智能任务按时运行，持续关注在授权有效期间静默检查外部变化。')}
        action={
          <div className="automation-actions">
            {kind !== 'watches' && kind !== 'follow_up' && (
              <button className="button primary" disabled={watches.editing || creatingFollow} onClick={() => setForm('new')}>
                <Plus size={16} />{t('新建计划')}
              </button>
            )}
            {(!kind || kind === 'watches') && (
              <button className={kind ? 'button primary' : 'button secondary'} disabled={!!form || creatingFollow} onClick={watches.create}>
                <Plus size={16} />{t('新建关注')}
              </button>
            )}
            {(!kind || kind === 'follow_up') && (
              <button className={kind ? 'button primary' : 'button secondary'} disabled={!!form || watches.editing}
                onClick={() => setCreatingFollow(true)}><Plus size={16} />{t('新建跟进')}</button>
            )}
          </div>
        }
      />
      <div className="plan-toolbar">
        <div className="plan-tabs" role="group" aria-label={t('类型')}>
          {Object.entries({ '': '全部', ...types, watches: '持续关注', follow_up: '主动跟进' }).map(([key, label]) => (
            <button type="button" key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>
              {t(label)}
            </button>
          ))}
        </div>
        <label className="plan-filter">
          <ListFilter size={15} aria-hidden />
          <select aria-label={t('筛选')} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{t('全部状态')}</option>
            {Object.entries({ ...labels, blocked: '已阻塞', review: '待确认进展' }).map(([key, label]) => (
              <option key={key} value={key}>
                {t(label)}
              </option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden />
        </label>
      </div>
      {creatingFollow && <FollowUpEditor demo={demo} openSettings={openSettings} close={() => setCreatingFollow(false)} refresh={refresh} />}
      {watches.controls}
      {!target && <Notice error={error} />}
      <dialog ref={dialog} className="thread-dialog" aria-labelledby="plan-confirm-heading"
        aria-describedby="plan-confirm-description" onCancel={event => { if (busy) event.preventDefault(); }}
        onClose={() => { setTarget(undefined); setError(''); }}>
        {target && <form onSubmit={event => {
          event.preventDefault();
          if (busy) return;
          void perform(async () => {
            const path = '/schedules/' + target.id;
            if (deleting) await api(path, success, { method: 'DELETE' });
            else await api(path + '/cancel', schedule, { method: 'POST', body: { expectedVersion: target.version } });
            dialog.current?.close();
          });
        }}>
          <h1 id="plan-confirm-heading">{deleting ? t('删除计划？') : t('取消计划？')}</h1>
          <p id="plan-confirm-description" className="preserve">{deleting
            ? t('删除「{title}」后无法恢复。', { title: target.title })
            : t('取消后，「{title}」将不再触发。已开始的任务会继续执行。', { title: target.title })}</p>
          <Notice error={error} />
          <div className="actions">
            <button className="button secondary" type="button" autoFocus disabled={busy} onClick={() => dialog.current?.close()}>
              {deleting ? t('取消') : t('保留')}
            </button>
            <button className="button danger" type="submit" disabled={busy}>
              {deleting ? t('删除') : t('取消计划')}
            </button>
          </div>
        </form>}
      </dialog>
      {form && (
        <ScheduleEditor
          key={form === 'new' ? 'new' : form.id}
          initialKind={kind === 'agent' ? 'agent' : 'reminder'}
          old={form === 'new' ? undefined : form}
          origin={origin}
          close={() => {
            setForm(undefined);
            if (origin) navigate('/schedules');
          }}
          refresh={refresh}
        />
      )}
      {!items.length && !creatingFollow && !form && !watches.editing && (
        <Blank title={t('暂无自动化')} text={t('新建提醒、智能任务或持续关注，也可以在对话中提出要求。')} />
      )}
      {!!items.length && !list.length && (
        <div className="plan-empty">
          {t('没有符合筛选条件的自动化')}
          <button
            className="button subtle"
            onClick={() => {
              setKind('');
              setFilter('');
            }}
          >
            {t('清除筛选')}
          </button>
        </div>
      )}
      <div className="plan-list">
        {list.map(row => {
          if (row.kind === 'follow_up') return <FollowUpCard key={'follow:' + row.item.id} row={row} focused={focused(row)} refresh={refresh} />;
          if (row.kind === 'watch') return watches.renderWatch(row);
          const i = row.item;
          const path = '/schedules/' + i.id;
          const terminal = i.status === 'cancelled' || i.status === 'completed';
          const version = { expectedVersion: i.version };
          const removeButton = (
            <button
              disabled={busy}
              className="button subtle plan-delete"
              onClick={() => { setError(''); setTarget(i); }}
            >
              <Trash2 size={14} /> {t(terminal ? '删除' : '取消计划')}
            </button>
          );
          const open = expanded === i.id;
          const Icon = i.kind === 'agent' ? CalendarDays : Bell;
          const Timing = i.period.kind === 'once' ? Clock3 : Repeat2;
          return (
            <article className="plan-item" key={'schedule:' + i.id}>
              <button
                className="plan-summary"
                aria-expanded={open}
                aria-controls={'plan-' + i.id}
                onClick={() => setExpanded(open ? null : i.id)}
              >
                <span className="plan-icon" title={t(types[i.kind])}>
                  <Icon size={20} strokeWidth={1.75} />
                  <span className="sr-only">{t(types[i.kind])}</span>
                </span>
                <span className="plan-copy">
                  <strong>{i.title}</strong>
                  <span className="plan-time">
                    <Timing size={14} />
                    {describe(i)}
                  </span>
                  {row.next && i.period.kind !== 'once' && (
                    <span className="plan-next">
                      {t('下次执行')} {formatted(row.next.time, i.timezone)}
                    </span>
                  )}
                </span>
                <span className={'plan-state is-' + i.status}>
                  {i.status === 'completed' && i.kind === 'reminder' ? <CheckCircle2 size={15} /> : <span />}
                  {i.kind === 'agent' && i.status === 'completed' ? t('计划已结束') : t(labels[i.status])}
                </span>
                <ChevronDown className="plan-chevron" size={17} />
              </button>
              <div id={'plan-' + i.id} hidden={!open} className="plan-detail">
                {i.title !== i.prompt && <p className="preserve">{i.prompt}</p>}
                {i.endAt && (
                  <p>
                    {t('结束日期')} · {date(i.endAt, i.timezone)}
                  </p>
                )}
                {i.status === 'pending' && <p>{t('执行时会调用模型，可能产生费用。')}</p>}
                <div className="plan-history-heading row">
                  <h3><HistoryIcon size={15} />{t('执行历史')}</h3>
                  {terminal && removeButton}
                </div>
                {open && <AutomationHistory kind="schedule" timezone={i.timezone} id={i.id} key={i.version} />}
                {!terminal && (
                  <div className="actions">
                    {row.capabilities.includes('trial') && (
                      <button
                        disabled={busy}
                        className="button secondary"
                        onClick={() =>
                          void perform(async () => {
                            const r = await api(path + '/runs', run, {
                              method: 'POST',
                              body: { key: crypto.randomUUID() },
                            });
                            navigate('/runs?run=' + r.id);
                          })
                        }
                      >
                        {t('立即试跑')}
                      </button>
                    )}
                    <button
                      className="button subtle"
                      onClick={() => {
                        setForm(i);
                        document.querySelector('.page')?.scrollIntoView();
                      }}
                    >
                      {t('编辑')}
                    </button>
                    <button
                      disabled={busy}
                      className="button secondary"
                      onClick={() =>
                        void perform(async () => {
                          await api(path, schedule, { method: 'PATCH', body: { ...version, enabled: !i.enabled } });
                        })
                      }
                    >
                      {i.enabled ? t('暂停') : t('启用')}
                    </button>
                    {removeButton}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
