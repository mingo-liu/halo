import { Temporal } from '@js-temporal/polyfill';
import { getLocale, t } from '../i18n/index.ts';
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
  ListFilter,
  Mail,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  calendarWatchCandidatesResponse,
  connectorList,
  gmailWatchCandidatesResponse,
  parseGitHubIssueUrl,
  permissions as permissionsSchema,
  watchEventsPage,
  watchView,
} from '../../../packages/contracts/index.ts';
import type {
  CalendarWatchCandidate,
  ConnectorView,
  GmailWatchCandidate,
  Permissions,
  WatchEvent,
  WatchInput,
  WatchIntervalMinutes,
  WatchRule,
  WatchStatus,
  WatchView,
} from '../../../packages/contracts/index.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { startVisibilityPolling } from '../shared/polling.ts';
import { Blank, Notice, dateText } from '../shared/ui.tsx';
import type { SettingsSection } from '../settings/settings-dialog.tsx';

const statusLabels: Record<WatchStatus, string> = {
  pending: '等待确认',
  active: '运行中',
  paused: '已暂停',
  blocked: '已阻塞',
  completed: '已完成',
  cancelled: '已取消',
};

const kindLabels: Record<WatchRule['kind'], string> = {
  'github.issue_state': 'GitHub Issue 状态',
  'gmail.reply': 'Gmail 邮件回复',
  'calendar.event_time': 'Google Calendar 日程变化',
};

const reasonLabels: Record<string, string> = {
  already_cancelled: '关注对象已取消，已自动完成。',
  already_ended: '关注对象已结束，已自动完成。',
  reply_received: '已收到符合条件的回复，关注已完成。',
  late_reply_received: '截止后收到回复，关注已完成。',
  deadline_timeout: '到达截止时间未发现符合条件的回复，关注已完成。',
  event_cancelled: '日程已取消，关注已完成。',
  event_ended: '日程已超过结束时间，关注已完成。',
  backup_restored: '从备份恢复后已自动暂停，请核对后重新启用。',
  permission_changed: '对应服务权限已不再是“允许”，已暂停自动检查。',
  connector_disconnected: '对应服务连接已断开，请重新连接并确认恢复。',
  connector_reauthorized: '对应服务已重新授权，请确认后恢复检查。',
  account_changed: '连接账号已更换，不能沿用旧目标和基线，请编辑目标后重新确认。',
  auth_invalid: '服务授权已失效，请在设置中重新连接后再恢复。',
  target_not_found: '找不到目标对象或无权访问，已停止检查。',
  target_moved: '目标地址已转移，请核对新目标后重新启用。',
  pull_request_unsupported: '该编号为 Pull Request，首版仅支持 Issue。',
  recurring_master_unsupported: '不支持关注整个重复日程系列，请选择具体某一场实例。',
  thread_too_large: '邮件线程消息过多或过大，首版暂不支持持续关注。',
  anchor_invalid: '找不到原发件锚点或邮件时间缺失，已停止检查。',
  ambiguous_timestamp: '存在同毫秒边界邮件，无法可靠判定回复顺序。',
  incomplete_data: '线程部分元数据不完整，无法可靠判定超时。',
  identity_changed: '目标资源身份发生变化，已停止检查。',
  user_paused: '已手动暂停检查。',
  user_cancelled: '已手动取消关注。',
};

const eventKindLabels: Record<WatchEvent['kind'], string> = {
  reply: '收到回复',
  late_reply: '截止后回复',
  timeout: '截止未回复',
  issue_state: 'Issue 状态变更',
  rescheduled: '日程改期',
  cancelled: '日程取消',
  blocked: '检查已阻塞',
  degraded: '检查暂时异常',
};

const formatted = (at: number, zone: string) =>
  new Date(at).toLocaleString(getLocale(), { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });

function describeRule(rule: WatchRule): string {
  switch (rule.kind) {
    case 'github.issue_state':
      return `${rule.owner}/${rule.repository} #${rule.number}`;
    case 'gmail.reply':
      return rule.from
        ? t('Gmail 线程 {threadId} · 发件人 {from}', { threadId: rule.threadId, from: rule.from })
        : t('Gmail 线程 {threadId}', { threadId: rule.threadId });
    case 'calendar.event_time':
      return t('日历 {calendarId} · 事件 {eventId}', { calendarId: rule.calendarId, eventId: rule.eventId });
  }
}

function readFieldsDescription(kind: WatchRule['kind']): string {
  switch (kind) {
    case 'github.issue_state':
      return '仅读取单个 Issue 的资源 ID、编号和 open/closed 状态，不读取正文和评论。';
    case 'gmail.reply':
      return '仅读取线程内邮件的 ID、时间戳、标签与 From 头，不下载正文、附件和摘要。';
    case 'calendar.event_time':
      return '仅读取单个事件实例的状态、标题与起止时间，不读取其他日程。';
  }
}

function stopConditionDescription(rule: WatchRule, timezone: string): string {
  switch (rule.kind) {
    case 'github.issue_state':
      return t('持续关注，直到你手动暂停或取消。');
    case 'gmail.reply':
      return rule.deadlineAt !== undefined
        ? t('收到符合条件的来信，或到达截止时间（{time}）后自动完成。', { time: formatted(rule.deadlineAt, timezone) })
        : t('无截止时间，将持续检查直到收到符合条件的来信或你手动停止。');
    case 'calendar.event_time':
      return t('确认日程取消或超过最新结束时间后自动完成。');
  }
}

function localDateTimeParts(at: number | undefined, timezone: string): { date: string; time: string } {
  if (!at) return { date: '', time: '' };
  const date = new Date(at).toLocaleDateString('sv-SE', { timeZone: timezone });
  const time = new Date(at).toLocaleTimeString('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false });
  return { date, time };
}

function WatchHistory({ watchId, timezone }: { watchId: string; timezone: string }) {
  const [items, setItems] = useState<WatchEvent[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api(`/watches/${watchId}/events`, watchEventsPage, { signal: controller.signal })
      .then((page) => {
        setItems(page.items);
        setNextCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [watchId]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api(`/watches/${watchId}/events?cursor=${encodeURIComponent(nextCursor)}`, watchEventsPage);
      setItems((prev) => [...(prev ?? []), ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="plan-history">
      {items === null && !error && <small>{t('正在加载…')}</small>}
      <Notice error={error} />
      {items?.length === 0 && <small>{t('暂无变化记录')}</small>}
      {items?.map((ev) => (
        <p key={ev.id}>
          <strong>{t(eventKindLabels[ev.kind])}</strong> · {formatted(ev.observedAt, timezone)}
          {ev.sourceAt !== null && <> · {t('来源时间')} {formatted(ev.sourceAt, timezone)}</>}
          <br />
          <span>{ev.delta.summary}</span>
          {ev.delta.gap && (
            <>
              <br />
              <small>{t('检查中断区间')}：{formatted(ev.delta.gap.from, timezone)} – {formatted(ev.delta.gap.to, timezone)}</small>
            </>
          )}
        </p>
      ))}
      {nextCursor && (
        <button type="button" className="button subtle" disabled={loadingMore} onClick={() => void loadMore()}>
          {loadingMore ? t('正在加载…') : t('加载更早记录')}
        </button>
      )}
    </div>
  );
}

function WatchEditor({
  existing,
  duplicateFrom,
  connectors,
  perms,
  demo,
  close,
  saved,
  openSettings,
}: {
  existing?: WatchView;
  duplicateFrom?: WatchView;
  connectors: ConnectorView[];
  perms: Permissions;
  demo: boolean;
  close: () => void;
  saved: (item: WatchView, promptEnable: boolean) => void;
  openSettings: (section: SettingsSection) => void;
}) {
  const seed = existing ?? duplicateFrom;
  const timezone = seed?.input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [kind, setKind] = useState<WatchRule['kind']>(seed?.input.rule.kind ?? 'github.issue_state');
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
      const result = existing
        ? await api(`/watches/${existing.id}`, watchView, {
          method: 'PATCH',
          body: { expectedVersion: existing.version, input },
        })
        : await api('/watches', watchView, {
          method: 'POST',
          body: { key: requestKey, input },
        });
      saved(result, !existing || result.status === 'pending');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="panel-form" onSubmit={(e) => void submit(e)} aria-labelledby="watch-form-heading">
      <h2 id="watch-form-heading">{existing ? t('编辑持续关注') : t('新建持续关注')}</h2>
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
              {t('截止日期（可选）')}
              <input type="date" name="deadlineDate" value={deadlineDate} onChange={(e) => setDeadlineDate(e.target.value)} />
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
        <button type="submit" className="button primary" disabled={saving}>
          {existing ? t('保存修改') : t('保存为待启用草案')}
        </button>
        <button type="button" className="button subtle" onClick={close}>
          {t('取消')}
        </button>
      </div>
    </form>
  );
}

export function WatchesPanel({
  demo,
  focusWatchId,
  openSettings,
  refreshInbox,
}: {
  demo: boolean;
  focusWatchId: string | null;
  openSettings: (section: SettingsSection) => void;
  refreshInbox: () => void;
}) {
  const [items, setItems] = useState<WatchView[]>([]);
  const [connectors, setConnectors] = useState<ConnectorView[]>([]);
  const [perms, setPerms] = useState<Permissions>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [expanded, setExpanded] = useState<string | null>(focusWatchId);
  const [editor, setEditor] = useState<{ mode: 'new' } | { mode: 'edit'; item: WatchView } | { mode: 'duplicate'; item: WatchView }>();
  const [enableTarget, setEnableTarget] = useState<WatchView>();
  const [dangerTarget, setDangerTarget] = useState<{ item: WatchView; action: 'cancel' | 'delete' }>();
  const [busy, setBusy] = useState(false);

  const enableDialog = useRef<HTMLDialogElement>(null);
  const dangerDialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    if (enableTarget) enableDialog.current?.showModal();
  }, [enableTarget]);

  useLayoutEffect(() => {
    if (dangerTarget) dangerDialog.current?.showModal();
  }, [dangerTarget]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const [watchesData, connectorsData, permsData] = await Promise.all([
        api('/watches', watchView.array(), { signal }),
        api('/connectors', connectorList, { signal }),
        api('/permissions', permissionsSchema, { signal }),
      ]);
      setItems(watchesData);
      setConnectors(connectorsData);
      setPerms(permsData);
      setLoaded(true);
      setError('');
    } catch (cause) {
      if (signal?.aborted) return;
      setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const stop = startVisibilityPolling({
      intervalMs: 3500,
      poll: () => load(controller.signal),
    });
    return () => {
      stop();
      controller.abort();
    };
  }, [load]);

  useEffect(() => {
    if (focusWatchId) setExpanded(focusWatchId);
  }, [focusWatchId]);

  async function runAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await load();
      refreshInbox();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const blockedCount = items.filter((item) => item.status === 'blocked').length;
  const filtered = items
    .filter((item) => !statusFilter || item.status === statusFilter)
    .sort((a, b) =>
      Number(b.id === focusWatchId) - Number(a.id === focusWatchId)
      || Number(b.status === 'pending') - Number(a.status === 'pending')
      || Number(b.status === 'blocked') - Number(a.status === 'blocked'),
    );

  const enableDeadlinePast = enableTarget?.input.rule.kind === 'gmail.reply'
    && enableTarget.input.rule.deadlineAt !== undefined
    && enableTarget.input.rule.deadlineAt <= Date.now();

  return (
    <div className="watches-panel">
      <div className="watch-subtoolbar">
        <label className="plan-filter">
          <ListFilter size={15} aria-hidden />
          <select aria-label={t('筛选')} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">{t('全部状态')}</option>
            {(Object.entries(statusLabels) as [WatchStatus, string][]).map(([key, label]) => (
              <option key={key} value={key}>{t(label)}</option>
            ))}
          </select>
          <ChevronDown size={14} aria-hidden />
        </label>
        <button type="button" className="button primary" onClick={() => setEditor({ mode: 'new' })}>
          <Plus size={16} aria-hidden />
          {t('新建关注')}
        </button>
      </div>

      {blockedCount > 0 && (
        <div className="watch-alert" role="status">
          <AlertTriangle size={16} aria-hidden />
          <span>{t('有 {count} 条持续关注已阻塞，请检查服务连接、权限或目标对象后确认恢复。', { count: blockedCount })}</span>
          <button type="button" className="button subtle" onClick={() => openSettings('connectors')}>{t('检查连接')}</button>
        </div>
      )}

      {!enableTarget && !dangerTarget && <Notice error={error} />}

      {/* Enable confirmation dialog */}
      <dialog
        ref={enableDialog}
        className="thread-dialog"
        aria-labelledby="watch-enable-heading"
        onCancel={(event) => { if (busy) event.preventDefault(); }}
        onClose={() => { setEnableTarget(undefined); setError(''); }}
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
        onClose={() => { setDangerTarget(undefined); setError(''); }}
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
            void load();
            if (promptEnable) setEnableTarget(item);
          }}
        />
      )}

      {loaded && items.length === 0 && !editor && (
        <Blank title={t('暂无持续关注')} text={t('在对话中让 Halo 关注邮件回复、Issue 状态或日程变更，或在这里新建关注。')} />
      )}

      {items.length > 0 && filtered.length === 0 && (
        <div className="plan-empty">
          {t('没有符合筛选条件的持续关注')}
          <button type="button" className="button subtle" onClick={() => setStatusFilter('')}>
            {t('清除筛选')}
          </button>
        </div>
      )}

      <div className="plan-list">
        {filtered.map((item) => {
          const open = expanded === item.id;
          const terminal = item.status === 'completed' || item.status === 'cancelled';
          const canDelete = terminal || item.status === 'pending';
          const Icon = item.input.rule.kind === 'gmail.reply'
            ? Mail
            : item.input.rule.kind === 'github.issue_state'
              ? GitPullRequest
              : CalendarClock;
          return (
            <article className="plan-item" key={item.id}>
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
                  {!item.initializing && item.status === 'active' && item.nextCheckAt && (
                    <span className="plan-next">{t('预计下次检查')} {formatted(item.nextCheckAt, item.input.timezone)}</span>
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
                  <h3><HistoryIcon size={15} aria-hidden />{t('变化历史')}</h3>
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
                {open && <WatchHistory watchId={item.id} timezone={item.input.timezone} key={`${item.version}:${item.lastEvent?.id ?? ''}`} />}

                <div className="actions">
                  {(item.status === 'pending' || item.status === 'paused' || item.status === 'blocked') && (
                    <button type="button" disabled={busy} className="button primary" onClick={() => { setError(''); setEnableTarget(item); }}>
                      <Play size={14} aria-hidden /> {item.status === 'pending' ? t('启用并检查') : t('确认恢复')}
                    </button>
                  )}
                  {item.status === 'active' && (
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
                  {!terminal && item.status !== 'pending' && (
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
        })}
      </div>
    </div>
  );
}
