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
import type { Schedule, Run } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate, useLocation } from '../shared/navigation.tsx';
import { Blank, Notice, PageTitle } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { WatchesPanel } from './watches-panel.tsx';
import './schedules-page.css';
import { date, describe, formatted, labels, types } from './schedules/format.ts';
import { ScheduleEditor } from './schedules/schedule-editor.tsx';
import { ScheduleHistory } from './schedules/schedule-history.tsx';

export function Schedules({
  items,
  origin,
  refresh,
  demo,
  openSettings,
}: {
  items: Schedule[];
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
  const tab = params.get('tab');
  const kind = focusWatch || tab === 'watches' ? 'watches' : tab === 'agent' || tab === 'reminder' ? tab : '';
  function setKind(value: string) {
    const next = new URLSearchParams(params);
    next.delete('watch');
    next.delete('plan');
    if (value) next.set('tab', value);
    else next.delete('tab');
    navigate(next.size ? `/schedules?${next}` : '/schedules');
  }
  const [form, setForm] = useState<Schedule | 'new' | undefined>(origin ? 'new' : undefined);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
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
  const list = items
    .filter((i) => (!kind || i.kind === kind) && (!filter || i.status === filter))
    .sort(
      (a, b) =>
        Number(b.id === focus) - Number(a.id === focus) ||
        Number(b.status === 'pending') - Number(a.status === 'pending'),
    );
  return (
    <div className="page plans-page">
      <PageTitle
        title={t('提醒与计划')}
        description={t('提醒直接送达收件箱，智能任务按时运行，持续关注在授权有效期间静默检查外部变化。')}
        action={
          kind !== 'watches' ? (
            <button type="button" className="button primary" onClick={() => setForm('new')}>
              <Plus size={16} />
              {t('新建计划')}
            </button>
          ) : undefined
        }
      />
      <div className="plan-toolbar">
        <div className="plan-tabs" role="group" aria-label={t('类型')}>
          {Object.entries({ '': '全部', ...types, watches: '持续关注' }).map(([key, label]) => (
            <button type="button" key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>
              {t(label)}
            </button>
          ))}
        </div>
        {kind !== 'watches' && (
          <label className="plan-filter">
            <ListFilter size={15} aria-hidden />
            <select aria-label={t('筛选')} value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">{t('全部状态')}</option>
              {Object.entries(labels).map(([key, label]) => (
                <option key={key} value={key}>
                  {t(label)}
                </option>
              ))}
            </select>
            <ChevronDown size={14} aria-hidden />
          </label>
        )}
      </div>
      {kind === 'watches' ? (
        <WatchesPanel demo={demo} focusWatchId={focusWatch} openSettings={openSettings} refreshInbox={refresh} />
      ) : (<>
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
          old={form === 'new' ? undefined : form}
          origin={origin}
          close={() => {
            setForm(undefined);
            if (origin) navigate('/schedules');
          }}
          refresh={refresh}
        />
      )}
      {!items.length && !form && (
        <Blank title={t('暂无执行计划')} text={t('在对话中告诉 Halo 何时提醒你，或在这里新建计划。')} />
      )}
      {!!items.length && !list.length && (
        <div className="plan-empty">
          {t('没有符合筛选条件的计划')}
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
        {list.map((i) => {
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
            <article className="plan-item" key={i.id}>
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
                  {i.nextRunAt && i.period.kind !== 'once' && (
                    <span className="plan-next">
                      {t('下次执行')} {formatted(i.nextRunAt, i.timezone)}
                    </span>
                  )}
                </span>
                <span className={'plan-state is-' + i.status}>
                  {i.status === 'completed' ? <CheckCircle2 size={15} /> : <span />}
                  {t(labels[i.status])}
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
                  <h3><HistoryIcon size={15} />{t('触发记录')}</h3>
                  {terminal && removeButton}
                </div>
                {open && <ScheduleHistory id={i.id} key={i.version} />}
                {!terminal && (
                  <div className="actions">
                    {i.kind === 'agent' && (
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
      </>)}
    </div>
  );
}
