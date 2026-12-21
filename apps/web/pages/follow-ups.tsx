import { Temporal } from '@js-temporal/polyfill';
import { ChevronDown, ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  connectorList, followUpView, permissions, watchSourceUrl,
} from '../../../packages/contracts/index.ts';
import type {
  AutomationSummary, ConnectorView, FollowUpView, Permissions, WatchRule,
} from '../../../packages/contracts/index.ts';
import { t } from '../i18n/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate } from '../shared/navigation.tsx';
import { Notice } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';
import { AutomationHistory } from './automation-history.tsx';
import { date, days, describe, formatted } from './schedules/format.ts';
import { WatchEditor } from './watches/watch-editor.tsx';
import { describeRule, kindLabels, readFieldsDescription, statusLabels } from './watches/format.ts';

function instant(value: string, zone: string) {
  return Temporal.PlainDateTime.from(value).toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
}

export function FollowUpEditor({ demo, openSettings, close, refresh }: {
  demo: boolean;
  openSettings: (section: SettingsSection) => void;
  close: () => void;
  refresh: () => void;
}) {
  const [goal, setGoal] = useState('');
  const [kind, setKind] = useState<WatchRule['kind'] | 'check_in'>('check_in');
  const [frequency, setFrequency] = useState('once');
  const [connections, setConnections] = useState<ConnectorView[]>([]);
  const [perms, setPerms] = useState<Permissions>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID());
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    if (kind === 'check_in') return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([api('/connectors', connectorList, { signal }), api('/permissions', permissions, { signal })])
      .then(([list, access]) => { setConnections(list); setPerms(access); })
      .catch(cause => { if (!signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [kind]);

  async function save(source: FollowUpView['source']) {
    const result = await api('/follow-ups', followUpView, { method: 'POST', body: { key, goal, timezone, source } });
    close();
    refresh();
    navigate('/schedules?tab=follow_up&follow=' + result.id);
  }

  async function submit(form: HTMLFormElement) {
    const data = new FormData(form);
    const time = String(data.get('time'));
    setBusy(true);
    setError('');
    try {
      const period = frequency === 'once' ? { kind: 'once' as const, at: instant(data.get('date') + 'T' + time, timezone) }
        : frequency === 'weekly' ? { kind: 'weekly' as const, weekday: Number(data.get('weekday')) }
        : frequency === 'monthly' ? { kind: 'monthly' as const, day: Number(data.get('day')) }
        : { kind: 'daily' as const };
      if (period.kind === 'once' && period.at <= Date.now()) { setError(t('请选择未来的执行时间。')); return; }
      await save({ kind: 'check_in', period, time, question: String(data.get('question') ?? '') });
    } catch (cause) {
      setError(cause instanceof RangeError ? t('请选择有效且无歧义的本地时间。') : errorMessage(cause));
    } finally { setBusy(false); }
  }

  return <section>
    <h2>{t('新建跟进')}</h2>
    <div className="panel-form form-grid">
      <label>{t('跟进目标')}<input required maxLength={120} value={goal} onChange={e => setGoal(e.target.value)} /></label>
      <label>{t('进展来源')}
        <select value={kind} onChange={e => {
          const value = e.target.value;
          if (value === 'check_in' || value === 'gmail.reply' || value === 'github.issue_state' || value === 'calendar.event_time') setKind(value);
          setError('');
        }}>
          <option value="check_in">{t('定期问我')}</option>
          {Object.entries(kindLabels).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
        </select>
      </label>
    </div>
    <Notice error={error} />
    {kind === 'check_in' ? (
      <form className="panel-form" onSubmit={e => { e.preventDefault(); void submit(e.currentTarget); }}>
        <label>{t('回访问题（可选）')}<input name="question" maxLength={1000} /></label>
        <div className="form-grid">
          <label>{t('重复')}<select value={frequency} onChange={e => setFrequency(e.target.value)}>
            <option value="once">{t('一次')}</option><option value="daily">{t('每日')}</option>
            <option value="weekly">{t('每周')}</option><option value="monthly">{t('每月')}</option>
          </select></label>
          {frequency === 'once' && <label>{t('日期')}<input required type="date" name="date" defaultValue={date(Date.now(), timezone)} /></label>}
          {frequency === 'weekly' && <label>{t('每周')}<select name="weekday">
            {days.map((day, i) => <option key={day} value={i + 1}>{t(day)}</option>)}
          </select></label>}
          {frequency === 'monthly' && <label>{t('每月')}<input required name="day" type="number" min="1" max="31" defaultValue="1" /></label>}
          <label>{t('时间')} · {timezone}<input required type="time" name="time" defaultValue="09:00" /></label>
        </div>
        <p>{t('回访送达后等待你记录进度，确认继续才会安排下一次。')}</p>
        <div className="actions">
          <button className="button primary" disabled={busy || !goal.trim()}>{t('保存为待启用草案')}</button>
          <button type="button" className="button subtle" onClick={close}>{t('取消')}</button>
        </div>
      </form>
    ) : <WatchEditor key={kind} follow={{ kind, goal, save }} connectors={connections} perms={perms}
      demo={demo} openSettings={openSettings} close={close} />}
  </section>;
}

function description(item: FollowUpView) {
  const s = item.source;
  return s.kind === 'check_in' ? t('定期问我') + ' · ' + describe({ ...s, timezone: item.timezone })
    : describeRule(s) + ' · ' + t('约每 {n} 分钟检查', { n: s.intervalMinutes });
}

type Props = { item: FollowUpView; refresh: () => void };

export function FollowUpActions({ item, refresh }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [deadline, setDeadline] = useState('');
  const { source, account } = item;
  const review = item.phase === 'needs_review' && item.status === 'active';
  const terminal = item.status === 'completed' || item.status === 'cancelled';
  const available = !account || account.available;
  const needsDate = (source.kind === 'check_in' && source.period.kind === 'once')
    || (source.kind === 'gmail.reply' && source.deadlineAt <= Date.now());
  const deadlineAllowed = source.kind === 'check_in' ? source.period.kind === 'once' : source.kind !== 'calendar.event_time';
  async function act(action: 'enable' | 'pause' | 'cancel' | 'continue' | 'complete' | 'delete') {
    if (busy) return;
    if (action === 'delete' && !window.confirm(t('删除跟进及全部进度记录？'))) return;
    if (action === 'cancel' && !window.confirm(t('取消跟进？'))) return;
    setBusy(true);
    setError('');
    try {
      const path = '/follow-ups/' + item.id;
      const base = { key: crypto.randomUUID(), expectedVersion: item.version };
      if (action === 'delete') await api(path, success, { method: 'DELETE', body: base });
      else {
        const resolve = action === 'complete' || action === 'continue';
        await api(path + '/' + (resolve ? 'resolve' : action), followUpView, { method: 'POST', body: {
          ...base, ...(resolve ? { decision: action, note } : {}),
          ...((action === 'continue' || action === 'enable') && account?.revision ? { serviceRevision: account.revision } : {}),
          ...(action === 'continue' && deadline ? { deadlineAt: instant(deadline, item.timezone) } : {}),
        } });
      }
      refresh();
    } catch (cause) {
      setError(cause instanceof RangeError ? t('请选择有效且无歧义的本地时间。') : errorMessage(cause));
    } finally { setBusy(false); }
  }
  const button = (action: Parameters<typeof act>[0], label: string, disabled = false) =>
    <button type="button" className={'button ' + (action === 'continue' || action === 'enable' ? 'primary' : 'secondary')}
      disabled={busy || disabled} onClick={() => void act(action)}>{t(label)}</button>;
  return <>
    {review && <>
      <p>{t('等待你确认进展，期间暂停检查。')}</p>
      <div className="form-grid panel-form">
        <label>{t('进度备注')}<input value={note} maxLength={1000} onChange={e => setNote(e.target.value)} /></label>
        {item.canContinue && deadlineAllowed && <label>{t('下次期限')}{needsDate && ' *'} · {item.timezone}
          <input type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} />
        </label>}
      </div>
    </>}
    {account && !terminal && <p>{t('连接账号')} · {account.label || t('未连接')} · {t('当前权限')} ·
      {t(account.permission === 'allow' ? '允许' : account.permission === 'deny' ? '禁止' : '每次询问')}
      {!available && <span className="watch-warning"> {t(account.mismatch ? '账号已更换，请新建跟进。' : '请检查服务连接和读取权限。')}</span>}
    </p>}
    <Notice error={error} />
    <div className="actions">
      {!terminal && item.status !== 'active' && button('enable', item.status === 'pending' ? '启用' : '确认恢复', !available && item.phase !== 'needs_review')}
      {review && item.canContinue && button('continue', '继续跟进', !available || (needsDate && !deadline))}
      {!terminal && item.status !== 'pending' && button('complete', '确认完成')}
      {item.status === 'active' && button('pause', '暂停')}
      {!terminal && button('cancel', '取消跟进')}
      {(terminal || item.status === 'pending') && button('delete', '删除')}
    </div>
  </>;
}

export function FollowUpCard({ row, refresh, focused }: {
  row: Extract<AutomationSummary, { kind: 'follow_up' }>; refresh: () => void; focused: boolean;
}) {
  const [open, setOpen] = useState(focused);
  const { item } = row;
  const { source, timezone } = item;
  const url = source.kind !== 'check_in' && watchSourceUrl(source);
  return <article className="plan-item">
    <button className="plan-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="plan-icon"><ListChecks size={20} /></span>
      <span className="plan-copy">
        <strong>{item.goal}</strong>
        <span className="plan-time">{t('主动跟进')} · {description(item)}</span>
        {item.nextAt && <span className="plan-next">{t(source.kind === 'check_in' ? '下次回访' : '预计下次检查')} {formatted(item.nextAt, timezone)}</span>}
      </span>
      <span className={'plan-state is-' + item.status}><span />{t(item.status === 'active' && item.phase === 'needs_review' ? '待确认进展' : statusLabels[item.status])}</span>
      <ChevronDown size={17} />
    </button>
    {open && <div className="plan-detail">
      <p>{timezone} · {item.round > 0 && <>{t('第 {n} 轮', { n: item.round })} · </>}{t('确认完成或取消后停止。')}</p>
      {source.kind === 'check_in' ? <p>{source.question || item.goal}</p> : <>
        <p>{t(readFieldsDescription(source.kind))}</p>
        {source.kind !== 'calendar.event_time' && source.deadlineAt && <p>{t('截止时间')} · {formatted(source.deadlineAt, timezone)}</p>}
        {item.lastSuccessAt && <p>{t('上次成功')} · {formatted(item.lastSuccessAt, timezone)}</p>}
        {url && <a className="watch-source-link" href={url} target="_blank" rel="noreferrer noopener">{t('打开外部来源')}</a>}
      </>}
      <FollowUpActions key={item.version} item={item} refresh={refresh} />
      <h3>{t('执行历史')}</h3>
      <AutomationHistory key={item.id + item.version} kind="follow_up" id={item.id} timezone={timezone} />
    </div>}
  </article>;
}
