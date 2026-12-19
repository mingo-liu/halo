import './schedules-page.css';
import { getLocale, t } from '../i18n/index.ts';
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
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { run, schedule, occurrence } from '../../../packages/contracts/index.ts';
import type { Schedule, Run } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate, Link, useLocation } from '../shared/navigation.tsx';
import { Blank, Notice, PageTitle, dateText } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { WatchesPanel } from './watches-panel.tsx';

const days = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
const labels = { active: '已启用', paused: '已暂停', completed: '已完成', cancelled: '已取消', pending: '等待确认' };
const types = { reminder: '提醒', agent: '智能任务' };
const formatted = (at: number, zone: string) =>
  new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });
const date = (at: number, zone: string) => new Date(at).toLocaleDateString('sv-SE', { timeZone: zone });
function describe(item: Schedule) {
  const p = item.period;
  if (p.kind === 'once') return formatted(p.at, item.timezone);
  const rule =
    p.kind === 'daily'
      ? t('每日')
      : p.kind === 'monthly'
        ? t('每月') + ' ' + (p.day === 'last' ? t('最后一天') : p.day)
        : (p.kind === 'weekly' ? [p.weekday] : p.days).map((n) => t(days[n - 1]!)).join(', ');
  return rule + ' · ' + item.time;
}

function Editor({
  old,
  origin,
  close,
  refresh,
}: {
  old?: Schedule;
  origin?: Run;
  close: () => void;
  refresh: () => void;
}) {
  const p = old?.period;
  const [freq, setFreq] = useState<string>(p?.kind === 'weekly' ? 'weekdays' : (p?.kind ?? 'once'));
  const [kind, setKind] = useState(old?.kind ?? (origin ? 'agent' : 'reminder'));
  const [times, setTimes] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  const selected = p?.kind === 'weekly' ? [p.weekday] : p?.kind === 'weekdays' ? p.days : [1, 2, 3, 4, 5];
  async function submit(form: HTMLFormElement, preview: boolean) {
    const data = new FormData(form);
    const day = data.get('day');
    const timezone = old?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const body = {
      key,
      kind,
      title: data.get('title'),
      prompt: data.get('prompt') || data.get('title'),
      timezone,
      time: data.get('time'),
      expectedVersion: old?.version,
      enabled: old?.status !== 'paused',
      through: data.get('through') || undefined,
      endAt: null,
      period:
        freq === 'once'
          ? { kind: 'local', date: data.get('date') }
          : freq === 'weekdays'
            ? { kind: freq, days: data.getAll('days').map(Number) }
            : freq === 'monthly'
              ? { kind: freq, day: day === 'last' ? day : Number(day) }
              : { kind: freq },
    };
    setSaving(true);
    setError('');
    try {
      if (preview) {
        const at = await api('/schedules/preview', z.array(z.number()), { method: 'POST', body });
        setTimes(at.length ? at.map((v) => formatted(v, timezone)) : [t('没有未来的执行时间')]);
      } else {
        await api(old ? '/schedules/' + old.id : '/schedules', schedule, { method: old ? 'PATCH' : 'POST', body });
        refresh();
        close();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <form
      className="panel-form"
      onChange={() => setTimes([])}
      onSubmit={(e) => {
        e.preventDefault();
        void submit(
          e.currentTarget,
          e.nativeEvent instanceof SubmitEvent && e.nativeEvent.submitter?.getAttribute('value') === 'preview',
        );
      }}
    >
      <h2>{old ? t('编辑执行计划') : t('新建计划')}</h2>
      <div className="form-grid">
        <label>
          {t('类型')}
          <select
            disabled={!!old}
            value={kind}
            onChange={(e) => setKind(e.target.value === 'agent' ? 'agent' : 'reminder')}
          >
            <option value="reminder">{t('提醒')}</option>
            <option value="agent">{t('智能任务')}</option>
          </select>
        </label>
        <label>
          {t('计划名称')}
          <input name="title" required maxLength={120} defaultValue={old?.title ?? origin?.prompt.slice(0, 42)} />
        </label>
      </div>
      <label>
        {kind === 'agent' ? t('任务内容') : t('提醒内容（可选）')}
        <textarea
          name="prompt"
          rows={3}
          required={kind === 'agent'}
          defaultValue={old?.prompt ?? origin?.prompt}
          maxLength={12000}
        />
      </label>
      {kind === 'agent' && <small>{t('执行时会调用模型，可能产生费用。')}</small>}
      <div className="form-grid">
        <label>
          {t('重复频率')}
          <select value={freq} onChange={(e) => setFreq(e.target.value)}>
            <option value="once">{t('一次性')}</option>
            <option value="daily">{t('每日')}</option>
            <option value="weekdays">{t('每周')}</option>
            <option value="monthly">{t('每月')}</option>
          </select>
        </label>
        {freq === 'once' ? (
          <label>
            {t('执行日期')}
            <input
              type="date"
              name="date"
              required
              defaultValue={date(
                p?.kind === 'once' ? p.at : Date.now(),
                old?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
              )}
            />
          </label>
        ) : (
          <label>
            {t('结束日期（可选）')}
            <input type="date" name="through" defaultValue={old?.endAt ? date(old.endAt, old.timezone) : ''} />
          </label>
        )}
        {freq === 'monthly' && (
          <label>
            {t('执行日期')}
            <select name="day" defaultValue={p?.kind === 'monthly' ? p.day : 1}>
              {Array.from({ length: 31 }, (_, i) => (
                <option key={i}>{i + 1}</option>
              ))}
              <option value="last">{t('最后一天')}</option>
            </select>
          </label>
        )}
        <label>
          {t('本地时间')}
          <input name="time" type="time" required defaultValue={old?.time ?? '09:00'} />
        </label>
      </div>
      {freq === 'weekdays' && (
        <div className="actions">
          {days.map((d, i) => (
            <label key={d}>
              <input type="checkbox" name="days" value={i + 1} defaultChecked={selected.includes(i + 1)} />
              {t(d)}
            </label>
          ))}
        </div>
      )}
      <Notice error={error} />
      {times.map((v) => (
        <small key={v}>{v}</small>
      ))}
      <div className="actions">
        <button className="button primary" disabled={saving}>
          {t('保存计划')}
        </button>
        <button className="button secondary" value="preview" disabled={saving}>
          {t('预览时间')}
        </button>
        <button className="button subtle" type="button" onClick={close}>
          {t('取消')}
        </button>
      </div>
    </form>
  );
}

function History({ id }: { id: string }) {
  const [rows, setRows] = useState<z.infer<typeof occurrence>[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/schedules/' + id + '/occurrences', occurrence.array(), { signal: controller.signal })
      .then(setRows)
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [id]);
  return (
    <div className="plan-history">
      {rows === null && !error && <small>{t('正在加载…')}</small>}
      <Notice error={error} />
      {rows?.length === 0 && <small>{t('暂无记录')}</small>}
      {rows?.map((r) => (
        <p key={r.dueAt}>
          {dateText(r.dueAt)} ·{' '}
          {r.runId ? (
            <Link href={'/runs?run=' + r.runId}>{t('查看任务')}</Link>
          ) : r.status === 'skipped' ? (
            t('已跳过')
          ) : (
            t('已送达')
          )}
        </p>
      ))}
    </div>
  );
}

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
        <Editor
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
                {open && <History id={i.id} key={i.version} />}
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
