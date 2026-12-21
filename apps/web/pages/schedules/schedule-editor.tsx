import { t } from '../../i18n/index.ts';
import { useState } from 'react';
import { z } from 'zod';
import { schedule } from '../../../../packages/contracts/index.ts';
import type { Schedule, Run } from '../../../../packages/contracts/index.ts';
import { api, errorMessage } from '../../shared/api.ts';
import { Notice } from '../../shared/ui.tsx';
import { date, days, formatted } from './format.ts';

export function ScheduleEditor({
  initialKind,
  old,
  origin,
  close,
  refresh,
}: {
  initialKind?: Schedule['kind'];
  old?: Schedule;
  origin?: Run;
  close: () => void;
  refresh: () => void;
}) {
  const p = old?.period;
  const [freq, setFreq] = useState<string>(p?.kind === 'weekly' ? 'weekdays' : (p?.kind ?? 'once'));
  const [kind, setKind] = useState(old?.kind ?? (origin ? 'agent' : initialKind ?? 'reminder'));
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
              key="date"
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
            <input key="through" type="date" name="through" defaultValue={old?.endAt ? date(old.endAt, old.timezone) : ''} />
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
