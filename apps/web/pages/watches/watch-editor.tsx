import { Temporal } from '@js-temporal/polyfill';
import { t } from '../../i18n/index.ts';
import { useState } from 'react';
import {
  calendarWatchCandidatesResponse,
  gmailWatchCandidatesResponse,
  parseGitHubIssueUrl,
  watchView,
} from '../../../../packages/contracts/index.ts';
import type {
  CalendarWatchCandidate,
  ConnectorView,
  FollowUpView,
  GmailWatchCandidate,
  Permissions,
  WatchInput,
  WatchIntervalMinutes,
  WatchRule,
  WatchView,
} from '../../../../packages/contracts/index.ts';
import { api, errorMessage } from '../../shared/api.ts';
import { Notice } from '../../shared/ui.tsx';
import type { SettingsSection } from '../../settings/settings-dialog.tsx';
import { describeRule, kindLabels } from './format.ts';

function localDateTimeParts(at: number | undefined, timezone: string): { date: string; time: string } {
  if (!at) return { date: '', time: '' };
  const date = new Date(at).toLocaleDateString('sv-SE', { timeZone: timezone });
  const time = new Date(at).toLocaleTimeString('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false });
  return { date, time };
}

export function WatchEditor({
  existing,
  duplicateFrom,
  connectors,
  perms,
  demo,
  close,
  saved,
  follow,
  openSettings,
}: {
  existing?: WatchView;
  duplicateFrom?: WatchView;
  connectors: ConnectorView[];
  perms: Permissions;
  demo: boolean;
  close: () => void;
  follow?: { kind: WatchRule['kind']; goal: string; save: (source: FollowUpView['source']) => Promise<void> };
  saved?: (item: WatchView, promptEnable: boolean) => void;
  openSettings: (section: SettingsSection) => void;
}) {
  const seed = existing ?? duplicateFrom;
  const timezone = seed?.input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [kind, setKind] = useState<WatchRule['kind']>(follow?.kind ?? seed?.input.rule.kind ?? 'github.issue_state');
  const [title, setTitle] = useState(seed?.input.title ?? '');
  const [intervalMinutes, setIntervalMinutes] = useState<WatchIntervalMinutes>(seed?.input.intervalMinutes ?? 15);

  // GitHub fields
  const [githubUrl, setGithubUrl] = useState('');
  const [owner, setOwner] = useState(seed?.input.rule.kind === 'github.issue_state' ? seed.input.rule.owner : '');
  const [repository, setRepository] = useState(seed?.input.rule.kind === 'github.issue_state' ? seed.input.rule.repository : '');
  const [issueNumber, setIssueNumber] = useState(seed?.input.rule.kind === 'github.issue_state' ? String(seed.input.rule.number) : '');

  // Gmail fields
  const [threadId, setThreadId] = useState(seed?.input.rule.kind === 'gmail.reply' ? seed.input.rule.threadId : '');
  const [sentMessageId, setSentMessageId] = useState(seed?.input.rule.kind === 'gmail.reply' ? seed.input.rule.sentMessageId : '');
  const [fromEmail, setFromEmail] = useState(seed?.input.rule.kind === 'gmail.reply' ? (seed.input.rule.from ?? '') : '');
  const originalDeadline = seed?.input.rule.kind === 'gmail.reply' ? seed.input.rule.deadlineAt : undefined;
  const initialDeadline = localDateTimeParts(originalDeadline, timezone);
  const [deadlineDate, setDeadlineDate] = useState(initialDeadline.date);
  const [deadlineTime, setDeadlineTime] = useState(initialDeadline.time);
  const [gmailCandidates, setGmailCandidates] = useState<GmailWatchCandidate[]>([]);
  const [gmailQuery, setGmailQuery] = useState('');
  const [loadingCandidates, setLoadingCandidates] = useState(false);

  // Calendar fields
  const [calendarId, setCalendarId] = useState(seed?.input.rule.kind === 'calendar.event_time' ? seed.input.rule.calendarId : '');
  const [eventId, setEventId] = useState(seed?.input.rule.kind === 'calendar.event_time' ? seed.input.rule.eventId : '');
  const [calendars, setCalendars] = useState<Array<{ id: string; summary: string; primary: boolean }>>([]);
  const [calendarCandidates, setCalendarCandidates] = useState<CalendarWatchCandidate[]>([]);

  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [requestKey] = useState(() => crypto.randomUUID());

  const serviceId = kind === 'github.issue_state' ? 'github' : kind === 'gmail.reply' ? 'gmail' : 'calendar';
  const connector = connectors.find((c) => c.id === serviceId);
  const connectedLabel = connector?.connection.status === 'connected' ? connector.connection.accountLabel : null;
  const permMode = perms[serviceId] ?? 'ask';

  function applyGitHubUrl(raw: string) {
    setGithubUrl(raw);
    if (!raw.trim()) return;
    const parsed = parseGitHubIssueUrl(raw);
    if (parsed) {
      setOwner(parsed.owner);
      setRepository(parsed.repository);
      setIssueNumber(String(parsed.number));
      if (!title.trim()) setTitle(`${parsed.owner}/${parsed.repository} #${parsed.number}`);
      setError('');
    }
  }

  async function loadGmailCandidates() {
    setLoadingCandidates(true);
    setError('');
    try {
      const qs = gmailQuery.trim() ? `?query=${encodeURIComponent(gmailQuery.trim())}` : '';
      const res = await api(`/watches/candidates/gmail${qs}`, gmailWatchCandidatesResponse);
      setGmailCandidates(res.items);
      if (res.items.length === 0) setError('未找到近期已发送邮件。');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingCandidates(false);
    }
  }

  async function loadCalendarCandidates(selectedCalId?: string) {
    setLoadingCandidates(true);
    setError('');
    try {
      const params = new URLSearchParams({ timezone });
      if (selectedCalId) params.set('calendarId', selectedCalId);
      const res = await api(`/watches/candidates/calendar?${params}`, calendarWatchCandidatesResponse);
      setCalendars(res.calendars);
      if (res.selectedCalendarId && !calendarId) setCalendarId(res.selectedCalendarId);
      setCalendarCandidates(res.items);
      if (res.items.length === 0) setError('该日历近期没有可关注的单次日程实例。');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingCandidates(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError('');

    let rule: WatchRule;
    if (kind === 'github.issue_state') {
      const num = Number(issueNumber.trim());
      if (!owner.trim() || !repository.trim() || !Number.isSafeInteger(num) || num <= 0) {
        setError('请填写有效的 GitHub 仓库与 Issue 编号，或粘贴标准 GitHub Issue 链接。');
        return;
      }
      rule = { kind: 'github.issue_state', owner: owner.trim(), repository: repository.trim(), number: num };
    } else if (kind === 'gmail.reply') {
      if (threadId.includes('mail.google.com') || sentMessageId.includes('mail.google.com')) {
        setError('请勿直接粘贴 Gmail 网页链接，请从候选已发邮件中选择或填写 API ID。');
        return;
      }
      if (!threadId.trim() || !sentMessageId.trim()) {
        setError('请选择已发邮件或填写 Gmail 线程 ID 与已发送邮件 ID。');
        return;
      }
      let deadlineAt: number | undefined;
      if (deadlineDate.trim()) {
        const timePart = deadlineTime.trim() || '09:00';
        try {
          // Preserve seconds and the exact instant in a repeated DST hour on unrelated edits.
          deadlineAt = deadlineDate === initialDeadline.date && deadlineTime === initialDeadline.time
            ? originalDeadline
            : Temporal.PlainDateTime.from(`${deadlineDate}T${timePart}`)
              .toZonedDateTime(timezone, { disambiguation: 'reject' }).epochMilliseconds;
        } catch {
          setError('请选择有效且无歧义的本地时间。');
          return;
        }
      }
      rule = {
        kind: 'gmail.reply',
        threadId: threadId.trim(),
        sentMessageId: sentMessageId.trim(),
        ...(fromEmail.trim() ? { from: fromEmail.trim().toLowerCase() } : {}),
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
      };
    } else {
      if (calendarId.includes('calendar.google.com') || eventId.includes('calendar.google.com')) {
        setError('请勿直接粘贴日历网页链接，请从候选日程中选择或填写结构化 ID。');
        return;
      }
      if (!calendarId.trim() || !eventId.trim()) {
        setError('请选择日程实例或填写日历 ID 与事件实例 ID。');
        return;
      }
      rule = { kind: 'calendar.event_time', calendarId: calendarId.trim(), eventId: eventId.trim() };
    }

    const input: WatchInput = {
      title: title.trim() || describeRule(rule).slice(0, 120),
      timezone,
      intervalMinutes,
      rule,
    };

    setSaving(true);
    try {
      if (follow) {
        if (rule.kind === 'github.issue_state') {
          const value = new FormData(event.currentTarget).get('deadline');
          const deadlineAt = value ? Temporal.PlainDateTime.from(String(value)).toZonedDateTime(timezone, { disambiguation: 'reject' }).epochMilliseconds : undefined;
          await follow.save({ ...rule, intervalMinutes, deadlineAt });
        } else if (rule.kind === 'gmail.reply') {
          if (!rule.deadlineAt) { setError('请选择未来的执行时间。'); return; }
          await follow.save({ ...rule, intervalMinutes, deadlineAt: rule.deadlineAt });
        } else await follow.save({ ...rule, intervalMinutes });
        return;
      }
      const result = existing
        ? await api(`/watches/${existing.id}`, watchView, {
          method: 'PATCH',
          body: { expectedVersion: existing.version, input },
        })
        : await api('/watches', watchView, {
          method: 'POST',
          body: { key: requestKey, input },
        });
      saved?.(result, !existing || result.status === 'pending');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="panel-form" onSubmit={(e) => void submit(e)} aria-labelledby="watch-form-heading">
      <h2 id="watch-form-heading">{follow ? t(kindLabels[kind]) : existing ? t('编辑持续关注') : t('新建持续关注')}</h2>
      <div className="watch-account-bar">
        <span>
          {t('服务账号')}：{connectedLabel ?? t('未连接')} · {t('当前权限')}：
          {permMode === 'allow' ? t('允许') : permMode === 'deny' ? t('禁止') : t('每次询问')}
        </span>
        {(!connectedLabel || permMode !== 'allow') && (
          <button type="button" className="button subtle" onClick={() => openSettings(connectedLabel ? 'permissions' : 'connectors')}>
            {!connectedLabel ? t('前往连接') : t('前往调整权限')}
          </button>
        )}
      </div>
      {demo && <small>{t('演示模式不连接真实外部账号，保存后仅作为待启用草案。')}</small>}
      {existing && <small>{t('修改对象或条件会清空基线并回到“等待确认”；仅修改标题或频率会保留基线。')}</small>}

      <div className="form-grid">
        {!follow && <>
        <label>
          {t('关注类型')}
          <select value={kind} onChange={(e) => { setKind(e.target.value as WatchRule['kind']); setError(''); }}>
            <option value="github.issue_state">{t(kindLabels['github.issue_state'])}</option>
            <option value="gmail.reply">{t(kindLabels['gmail.reply'])}</option>
            <option value="calendar.event_time">{t(kindLabels['calendar.event_time'])}</option>
          </select>
        </label>
        <label>
          {t('规则标题')}
          <input name="title" required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('例如：报价邮件回复提醒')} />
        </label>
        </>}
        {follow && kind === 'github.issue_state' && <label>{t('截止时间（可选）')} · {timezone}<input name="deadline" type="datetime-local" /></label>}
        <label>
          {t('检查频率')}
          <select value={intervalMinutes} onChange={(e) => setIntervalMinutes(Number(e.target.value) as WatchIntervalMinutes)}>
            <option value={5}>{t('约每 {n} 分钟检查', { n: 5 })}</option>
            <option value={15}>{t('约每 {n} 分钟检查', { n: 15 })}</option>
            <option value={30}>{t('约每 {n} 分钟检查', { n: 30 })}</option>
            <option value={60}>{t('约每 {n} 分钟检查', { n: 60 })}</option>
          </select>
        </label>
      </div>

      {kind === 'github.issue_state' && (
        <>
          <label>
            {t('GitHub Issue 链接（本地解析，可选）')}
            <input
              type="url"
              name="githubUrl"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={githubUrl}
              onChange={(e) => applyGitHubUrl(e.target.value)}
              placeholder="https://github.com/owner/repo/issues/123"
            />
          </label>
          <div className="form-grid">
            <label>
              {t('仓库所有者')}
              <input name="owner" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={owner} onChange={(e) => setOwner(e.target.value)} />
            </label>
            <label>
              {t('仓库名称')}
              <input name="repository" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={repository} onChange={(e) => setRepository(e.target.value)} />
            </label>
            <label>
              {t('Issue 编号')}
              <input name="number" required inputMode="numeric" pattern="[0-9]+" autoCorrect="off" autoCapitalize="none" spellCheck={false} value={issueNumber} onChange={(e) => setIssueNumber(e.target.value)} />
            </label>
          </div>
        </>
      )}

      {kind === 'gmail.reply' && (
        <>
          <div className="watch-candidate-box">
            <div className="form-grid">
              <label>
                {t('筛选最近已发邮件（可选）')}
                <input name="gmailQuery" value={gmailQuery} onChange={(e) => setGmailQuery(e.target.value)} placeholder={t('输入主题或收件人关键词')} />
              </label>
              <div className="actions">
                <button type="button" className="button secondary" disabled={loadingCandidates || !connectedLabel || permMode !== 'allow' || demo} onClick={() => void loadGmailCandidates()}>
                  {loadingCandidates ? t('正在加载…') : t('加载最近已发邮件')}
                </button>
              </div>
            </div>
            {gmailCandidates.length > 0 && (
              <div className="watch-candidates-list">
                {gmailCandidates.map((item) => (
                  <button
                    key={item.sentMessageId}
                    type="button"
                    className={`watch-candidate${sentMessageId === item.sentMessageId ? ' is-selected' : ''}`}
                    onClick={() => {
                      setThreadId(item.threadId);
                      setSentMessageId(item.sentMessageId);
                      if (!title.trim()) setTitle(item.subject.slice(0, 120));
                    }}
                  >
                    <strong>{item.subject}</strong>
                    <small>{item.to} · {item.date}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="form-grid">
            <label>
              {t('Gmail 线程 ID')}
              <input name="threadId" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={threadId} onChange={(e) => setThreadId(e.target.value)} />
            </label>
            <label>
              {t('已发送邮件 ID')}
              <input name="sentMessageId" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={sentMessageId} onChange={(e) => setSentMessageId(e.target.value)} />
            </label>
            <label>
              {t('限定回复发件人邮箱（可选）')}
              <input type="email" name="from" autoCorrect="off" autoCapitalize="none" spellCheck={false} value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} placeholder="client@example.com" />
            </label>
          </div>
          <div className="form-grid">
            <label>
              {t(follow ? '截止日期' : '截止日期（可选）')}
              <input type="date" required={!!follow} name="deadlineDate" value={deadlineDate} onChange={(e) => setDeadlineDate(e.target.value)} />
            </label>
            <label>
              {t('截止时间（可选）')} · {timezone}
              <input type="time" name="deadlineTime" value={deadlineTime} onChange={(e) => setDeadlineTime(e.target.value)} />
            </label>
          </div>
        </>
      )}

      {kind === 'calendar.event_time' && (
        <>
          <div className="watch-candidate-box">
            <div className="actions">
              <button type="button" className="button secondary" disabled={loadingCandidates || !connectedLabel || permMode !== 'allow' || demo} onClick={() => void loadCalendarCandidates(calendarId || undefined)}>
                {loadingCandidates ? t('正在加载…') : t('加载近期日程实例')}
              </button>
              {calendars.length > 0 && (
                <select
                  aria-label={t('选择日历')}
                  value={calendarId}
                  onChange={(e) => {
                    setCalendarId(e.target.value);
                    void loadCalendarCandidates(e.target.value);
                  }}
                >
                  {calendars.map((c) => (
                    <option key={c.id} value={c.id}>{c.summary || c.id}</option>
                  ))}
                </select>
              )}
            </div>
            {calendarCandidates.length > 0 && (
              <div className="watch-candidates-list">
                {calendarCandidates.map((item) => (
                  <button
                    key={item.eventId}
                    type="button"
                    className={`watch-candidate${eventId === item.eventId ? ' is-selected' : ''}`}
                    onClick={() => {
                      setCalendarId(item.calendarId);
                      setEventId(item.eventId);
                      if (!title.trim()) setTitle(item.summary.slice(0, 120));
                    }}
                  >
                    <strong>{item.summary}</strong>
                    <small>{item.start} – {item.end}</small>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="form-grid">
            <label>
              {t('日历 ID')}
              <input name="calendarId" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={calendarId} onChange={(e) => setCalendarId(e.target.value)} placeholder="primary" />
            </label>
            <label>
              {t('事件实例 ID')}
              <input name="eventId" required autoCorrect="off" autoCapitalize="none" spellCheck={false} value={eventId} onChange={(e) => setEventId(e.target.value)} />
            </label>
          </div>
        </>
      )}

      <Notice error={error} />
      <div className="actions">
        <button type="submit" className="button primary" disabled={saving || (!!follow && !follow.goal.trim())}>
          {existing ? t('保存修改') : t('保存为待启用草案')}
        </button>
        <button type="button" className="button subtle" onClick={close}>
          {t('取消')}
        </button>
      </div>
    </form>
  );
}
