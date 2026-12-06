import { t } from '../i18n/index.ts';
import { CalendarDays, Clock3, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { run, schedule, scheduleInput } from '../../../packages/contracts/index.ts';
import type { Run, Schedule } from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { navigate } from '../shared/navigation.tsx';
import { Blank, dateText, Notice, PageTitle } from '../shared/ui.tsx';

const weekdays = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
function ScheduleForm({ previous, origin, onClose, refresh }: { previous?: Schedule; origin?: Run; onClose: () => void; refresh: () => void }) {
  const [cadence, setCadence] = useState(previous?.period.kind ?? 'weekly');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSaving(true);
    setError('');
    try {
      const input = scheduleInput.parse({
        title: form.get('title'), prompt: form.get('prompt'), time: form.get('time'), timezone: form.get('timezone'),
        enabled: previous?.enabled ?? true,
        period: cadence === 'daily' ? { kind: 'daily' } : { kind: 'weekly', weekday: Number(form.get('weekday')) },
      });
      await api(previous ? `/schedules/${previous.id}` : '/schedules', schedule, { method: previous ? 'PATCH' : 'POST', body: input });
      refresh();
      onClose();
    } catch (cause) { setError(cause instanceof Error && cause.name === 'ZodError' ? '请检查任务内容、执行时间和 IANA 时区。' : errorMessage(cause)); }
    finally { setSaving(false); }
  }
  return <form className="panel-form" onSubmit={(event) => void save(event)}>
    <h2>{previous ? t('编辑执行计划') : t('新建执行计划')}</h2>
    <label>{t('计划名称')}<input name="title" defaultValue={previous?.title ?? (origin ? [...origin.prompt].slice(0, 42).join('') : '')} required maxLength={120} /></label>
    <label>{t('任务内容')}<textarea name="prompt" defaultValue={previous?.prompt ?? origin?.prompt} required maxLength={12000} rows={4} /></label>
    <div className="form-grid">
      <label>{t('重复频率')}<select value={cadence} onChange={(event) => setCadence(event.target.value === 'daily' ? 'daily' : 'weekly')}>
        <option value="daily">{t('每日')}</option><option value="weekly">{t('每周')}</option>
      </select></label>
      {cadence === 'weekly' && <label>{t('执行日期')}<select name="weekday" defaultValue={previous?.period.kind === 'weekly' ? previous.period.weekday : 1}>
        {weekdays.map((day, index) => <option key={day} value={index + 1}>{t(day)}</option>)}
      </select></label>}
      <label>{t('本地时间')}<input type="time" name="time" defaultValue={previous?.time ?? '09:00'} required /></label>
      <label>{t('时区')}<input name="timezone" defaultValue={previous?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} required /></label>
    </div>
    <Notice error={error} />
    <div className="actions"><button className="button primary" disabled={saving}>{t('保存计划')}</button><button type="button" className="button secondary" onClick={onClose}>{t('取消')}</button></div>
  </form>;
}

export function Schedules({ items, origin, refresh }: { items: Schedule[]; origin?: Run; refresh: () => void }) {
  const [form, setForm] = useState<Schedule | 'new'>();
  const [working, setWorking] = useState('');
  const [confirmDelete, setConfirmDelete] = useState('');
  const [error, setError] = useState('');
  const editing = form ?? (origin ? 'new' : undefined);
  function closeForm() { setForm(undefined); if (origin) navigate('/schedules'); }
  async function change(item: Schedule, action: 'trial' | 'toggle' | 'delete') {
    setWorking(item.id);
    setError('');
    try {
      if (action === 'delete') await api(`/schedules/${item.id}`, success, { method: 'DELETE' });
      if (action === 'toggle') await api(`/schedules/${item.id}`, schedule, { method: 'PATCH', body: { enabled: !item.enabled } });
      if (action === 'trial') {
        const value = await api(`/schedules/${item.id}/runs`, run, { method: 'POST', body: { key: crypto.randomUUID() } });
        navigate(`/runs?run=${value.id}`);
      }
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setWorking(''); }
  }
  return <div className="page">
    <PageTitle title={t('定时任务')} description={t('把重复的工作交给 Halo，结果会送到站内收件箱。')}
      action={<button className="button primary" onClick={() => setForm('new')}><Plus size={16} aria-hidden />{t('新建计划')}</button>} />
    {editing && <ScheduleForm key={editing === 'new' ? 'new' : editing.id} previous={editing === 'new' ? undefined : editing} origin={origin} onClose={closeForm} refresh={refresh} />}
    <Notice error={error} />
    {items.length === 0 && !editing && <Blank title={t('暂无执行计划')} text={t('试跑一项任务，再为它设置每日或每周运行时间。')} />}
    <div className="cards">{items.map((item) => <article key={item.id} className="schedule-card">
      <div className="row"><CalendarDays size={20} aria-hidden /><h2>{item.title}</h2><span className="tag">{item.enabled ? t('已启用') : t('已暂停')}</span></div>
      <p className="preserve">{item.prompt}</p>
      <p className="muted row"><Clock3 size={15} aria-hidden />{item.period.kind === 'daily' ? t('每日') : t(weekdays[item.period.weekday - 1] ?? '')} {item.time} · {item.timezone}</p>
      {item.nextRunAt !== null && <p className="muted">{t('下次执行')} {dateText(item.nextRunAt)}</p>}
      <div className="actions">
        <button className="button secondary" disabled={working === item.id} onClick={() => void change(item, 'trial')}>{t('立即试跑')}</button>
        <button className="button subtle" onClick={() => setForm(item)}>{t('编辑')}</button>
        <button className="button subtle" disabled={working === item.id} onClick={() => void change(item, 'toggle')}>{item.enabled ? t('暂停') : t('启用')}</button>
        {confirmDelete !== item.id ? <button className="button subtle" onClick={() => setConfirmDelete(item.id)}><Trash2 size={15} aria-hidden />{t('删除')}</button>
          : <><button className="button danger" disabled={working === item.id} onClick={() => void change(item, 'delete')}>{t('确认删除')}</button><button className="button subtle" onClick={() => setConfirmDelete('')}>{t('保留')}</button></>}
      </div>
    </article>)}</div>
  </div>;
}
