import { z } from 'zod';
import { watchSourceUrl } from '../../../packages/contracts/watches.ts';
import type { WatchEventKind, WatchGap, WatchInput } from '../../../packages/contracts/watches.ts';
import { formatWatchInstant } from '../storage/watches.ts';
import type { WatchBaseline, WatchCommitEvent } from '../storage/watches.ts';

export type GmailThreadMessage = {
  id: string;
  threadId: string;
  internalDate: number | null;
  labelIds: string[];
  fromRaw: string | null;
};

export type GmailObservation = {
  kind: 'gmail.reply';
  threadId: string;
  messages: GmailThreadMessage[];
};

export type GitHubObservation =
  | { kind: 'github.not_modified' }
  | {
    kind: 'github.issue_state';
    resourceId: string;
    state: 'open' | 'closed';
    stateReason: string | null;
    updatedAt: number | null;
    etag: string | null;
  };

export type CalendarObservation =
  | {
    kind: 'calendar.event_time';
    cancelled: true;
    summary: string | null;
    updatedAt: number | null;
  }
  | {
    kind: 'calendar.event_time';
    cancelled: false;
    allDay: false;
    startMs: number;
    endMs: number;
    summary: string;
    updatedAt: number | null;
  }
  | {
    kind: 'calendar.event_time';
    cancelled: false;
    allDay: true;
    startDate: string;
    endDate: string;
    endMs: number;
    summary: string;
    updatedAt: number | null;
  };

export type WatchObservation = GmailObservation | GitHubObservation | CalendarObservation;

export type WatchEvaluationResult = {
  nextStatus: 'active' | 'blocked' | 'completed';
  statusReason: string | null;
  baseline: WatchBaseline | null;
  etag: string | null;
  nextCheckAt: number | null;
  event: WatchCommitEvent | null;
};

const EXCLUDED_GMAIL_LABELS = new Set(['SENT', 'DRAFT', 'TRASH', 'SPAM']);

export function parseSingleEmailAddress(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return null;

  // Reject multiple addresses separated by unquoted commas or semicolons.
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let cleaned = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      if (commentDepth === 0) cleaned += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && (inQuotes || commentDepth > 0)) {
      escaped = true;
      if (commentDepth === 0) cleaned += ch;
      continue;
    }
    if (!inQuotes && ch === '(') {
      commentDepth += 1;
      continue;
    }
    if (!inQuotes && ch === ')') {
      if (commentDepth === 0) return null;
      commentDepth -= 1;
      continue;
    }
    if (commentDepth > 0) continue;
    if (ch === '"') {
      inQuotes = !inQuotes;
      cleaned += ch;
      continue;
    }
    if (!inQuotes && (ch === ',' || ch === ';')) return null;
    cleaned += ch;
  }
  if (inQuotes || commentDepth !== 0) return null;

  const angleMatches = [...cleaned.matchAll(/<([^<>]+)>/g)];
  let candidate: string;
  if (angleMatches.length > 1) {
    return null;
  } else if (angleMatches.length === 1) {
    const match = angleMatches[0]!;
    const after = cleaned.slice((match.index ?? 0) + match[0].length).trim();
    if (after.length > 0) return null;
    candidate = match[1]!.trim();
  } else {
    if (cleaned.includes('<') || cleaned.includes('>')) return null;
    candidate = cleaned.trim();
  }

  const parsed = z.email().safeParse(candidate);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

export function transientBackoffMs(failureCount: number, jitter = Math.random()): number {
  const baseMinutes = Math.min(60, 2 ** Math.max(0, failureCount - 1));
  const clampedJitter = Math.max(0, Math.min(1, jitter));
  return Math.round(baseMinutes * 60_000 * (1 + clampedJitter * 0.15));
}

export function regularCheckDelayMs(intervalMinutes: number, jitter = Math.random()): number {
  const baseMs = intervalMinutes * 60_000;
  const clampedJitter = Math.max(0, Math.min(1, jitter));
  return Math.round(baseMs + clampedJitter * Math.min(30_000, baseMs * 0.05));
}

function makeEvent(
  input: WatchInput,
  kind: WatchEventKind,
  summary: string,
  observedAt: number,
  sourceAt: number | null,
  enqueuePush: boolean,
  gap?: WatchGap,
  details?: Record<string, unknown>,
): WatchCommitEvent {
  return {
    kind,
    observedAt,
    sourceAt,
    enqueuePush,
    delta: {
      title: input.title,
      summary,
      sourceUrl: watchSourceUrl(input.rule),
      ...(gap ? { gap } : {}),
      ...(details ? { details } : {}),
    },
  };
}

function formatRange(
  state: { allDay: false; startMs: number; endMs: number } | { allDay: true; startDate: string; endDate: string },
  timezone: string,
): string {
  if (state.allDay) {
    return `全天 ${state.startDate} 至 ${state.endDate}（不含结束日）`;
  }
  return `${formatWatchInstant(state.startMs, timezone)} - ${formatWatchInstant(state.endMs, timezone)}`;
}

type EvaluationInput = {
  // undefined identifies an independent watch. A follow-up can have no deadline.
  followUpDeadline?: number | null;
  input: WatchInput;
  baseline: WatchBaseline | null;
  etag: string | null;
  observation: WatchObservation;
  startedAt: number;
  observedAt: number;
  gap?: WatchGap;
  jitter?: number;
};

export function evaluateWatch(params: EvaluationInput): WatchEvaluationResult {
  const result = evaluateObservation(params);
  const { followUpDeadline, input, observation, observedAt, startedAt, gap } = params;
  if (followUpDeadline === undefined || result.nextStatus === 'blocked') return result;
  if (observation.kind === 'github.issue_state') {
    if (!params.baseline && observation.state === 'closed') {
      const reason = observation.stateReason ? ` (${observation.stateReason})` : '';
      result.event = makeEvent(input, 'issue_state', `Issue 当前已关闭${reason}。`, observedAt, observation.updatedAt, true, gap);
    }
    if (!result.event && followUpDeadline !== null && startedAt >= followUpDeadline) {
      result.event = makeEvent(input, 'timeout', `已到复查时间，Issue 状态为 ${observation.state}。`, observedAt, observation.updatedAt, true, gap);
    }
    if (result.event && followUpDeadline !== null && startedAt >= followUpDeadline && result.event.kind === 'issue_state') {
      result.event.delta.summary += ' 已到复查时间。';
    }
  }
  if (observation.kind === 'github.not_modified' && followUpDeadline && startedAt >= followUpDeadline) {
    throw new Error('Full issue state required at deadline');
  }
  if (observation.kind === 'calendar.event_time' && result.nextStatus === 'completed') {
    if (observation.cancelled && !result.event) {
      result.event = makeEvent(input, 'cancelled', '日程已取消。', observedAt, observation.updatedAt, true, gap);
    } else if (result.event?.kind === 'rescheduled') result.event.delta.summary += ' 日程已结束。';
  }
  if (result.event) return { ...result, nextStatus: 'completed', nextCheckAt: null };
  if (followUpDeadline && result.nextCheckAt) result.nextCheckAt = Math.min(result.nextCheckAt, followUpDeadline);
  return result;
}

function evaluateObservation(params: EvaluationInput): WatchEvaluationResult {
  const { input, baseline, etag, observation, startedAt, observedAt, gap, jitter = Math.random() } = params;
  const regularNext = observedAt + regularCheckDelayMs(input.intervalMinutes, jitter);

  if (input.rule.kind === 'gmail.reply') {
    if (observation.kind !== 'gmail.reply') {
      throw new Error('Observation kind does not match gmail.reply rule.');
    }
    const rule = input.rule;
    const anchor = observation.messages.find((msg) => msg.id === rule.sentMessageId);
    if (
      !anchor
      || anchor.threadId !== rule.threadId
      || !anchor.labelIds.includes('SENT')
      || anchor.labelIds.includes('TRASH')
      || anchor.internalDate === null
    ) {
      return {
        nextStatus: 'blocked',
        statusReason: 'anchor_invalid',
        baseline,
        etag: null,
        nextCheckAt: null,
        event: makeEvent(
          input,
          'blocked',
          '找不到已发送锚点邮件或邮件时间字段缺失，已暂停自动检查。',
          observedAt,
          null,
          true,
          undefined,
          { reason: 'anchor_invalid' },
        ),
      };
    }

    const seen = new Set(baseline?.kind === 'gmail.reply' ? baseline.seen : []);
    const candidates = observation.messages.filter(
      (msg) => msg.id !== anchor.id && !seen.has(msg.id) && !msg.labelIds.some((label) => EXCLUDED_GMAIL_LABELS.has(label)),
    );

    let incompleteTimestamp = false;
    let unparseableFrom = false;
    let sameTimestampBoundary = false;
    const matches: Array<{ id: string; internalDate: number; sender: string | null }> = [];

    for (const msg of candidates) {
      if (msg.internalDate === null) {
        incompleteTimestamp = true;
        continue;
      }
      const sender = parseSingleEmailAddress(msg.fromRaw);
      if (rule.from !== undefined) {
        if (sender === null) {
          unparseableFrom = true;
          continue;
        }
        if (sender !== rule.from) continue;
      }
      if (msg.internalDate === anchor.internalDate) {
        sameTimestampBoundary = true;
        continue;
      }
      if (msg.internalDate > anchor.internalDate) {
        matches.push({ id: msg.id, internalDate: msg.internalDate, sender });
      }
    }

    matches.sort((a, b) => a.internalDate - b.internalDate || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const winner = matches[0];
    const nextBaseline: WatchBaseline = { kind: 'gmail.reply', anchorSentAt: anchor.internalDate };

    if (params.followUpDeadline !== undefined) {
      for (const msg of matches) seen.add(msg.id);
      if (seen.size > 2000 || incompleteTimestamp || unparseableFrom || sameTimestampBoundary) {
        return { nextStatus: 'blocked', statusReason: 'incomplete_data', baseline, etag: null, nextCheckAt: null,
          event: makeEvent(input, 'blocked', '无法可靠核对全部回复，请人工检查邮件。', observedAt, null, true, gap) };
      }
      nextBaseline.seen = [...seen];
    }
    if (winner) {
      const isLate = rule.deadlineAt !== undefined && winner.internalDate > rule.deadlineAt;
      const sourceText = formatWatchInstant(winner.internalDate, input.timezone);
      const fromSuffix = winner.sender ? `，发件人：${winner.sender}` : '';
      const summary = isLate
        ? `截止后收到新来信（来源时间：${sourceText}${fromSuffix}）。`
        : `线程收到新来信（来源时间：${sourceText}${fromSuffix}）。`;
      return {
        nextStatus: 'completed',
        statusReason: isLate ? 'late_reply_received' : 'reply_received',
        baseline: nextBaseline,
        etag: null,
        nextCheckAt: null,
        event: makeEvent(
          input,
          isLate ? 'late_reply' : 'reply',
          params.followUpDeadline !== undefined && matches.length > 1 ? summary + ` 共 ${matches.length} 封。` : summary,
          observedAt,
          winner.internalDate,
          true,
          gap,
          { messageId: winner.id, ...(winner.sender ? { from: winner.sender } : {}) },
        ),
      };
    }

    if (rule.deadlineAt !== undefined && startedAt >= rule.deadlineAt) {
      if (sameTimestampBoundary) {
        return {
          nextStatus: 'blocked',
          statusReason: 'ambiguous_timestamp',
          baseline: nextBaseline,
          etag: null,
          nextCheckAt: null,
          event: makeEvent(
            input,
            'blocked',
            '存在与原发件时间完全相同的线程来信，无法可靠确认先后顺序，已停止超时判定。',
            observedAt,
            null,
            true,
            undefined,
            { reason: 'ambiguous_timestamp' },
          ),
        };
      }
      if (incompleteTimestamp || unparseableFrom) {
        return {
          nextStatus: 'blocked',
          statusReason: 'incomplete_data',
          baseline: nextBaseline,
          etag: null,
          nextCheckAt: null,
          event: makeEvent(
            input,
            'blocked',
            '线程中部分邮件缺少时间字段或发件人无法解析，无法可靠判定未回复。',
            observedAt,
            null,
            true,
            undefined,
            { reason: 'incomplete_data' },
          ),
        };
      }
      const checkedText = formatWatchInstant(observedAt, input.timezone);
      return {
        nextStatus: 'completed',
        statusReason: 'deadline_timeout',
        baseline: nextBaseline,
        etag: null,
        nextCheckAt: null,
        event: makeEvent(
          input,
          'timeout',
          `截至 ${checkedText} 检查，未发现符合条件的回复。`,
          observedAt,
          null,
          true,
          gap,
          { deadlineAt: rule.deadlineAt },
        ),
      };
    }

    let nextCheckAt = regularNext;
    if (rule.deadlineAt !== undefined) {
      nextCheckAt = startedAt < rule.deadlineAt && observedAt >= rule.deadlineAt
        ? observedAt
        : Math.min(regularNext, rule.deadlineAt);
    }
    return {
      nextStatus: 'active',
      statusReason: null,
      baseline: nextBaseline,
      etag: null,
      nextCheckAt,
      event: null,
    };
  }

  if (input.rule.kind === 'github.issue_state') {
    const rule = input.rule;
    if (observation.kind === 'github.not_modified') {
      if (!baseline || baseline.kind !== 'github.issue_state') {
        throw new Error('Received 304 without existing GitHub baseline.');
      }
      return {
        nextStatus: 'active',
        statusReason: null,
        baseline,
        etag,
        nextCheckAt: regularNext,
        event: null,
      };
    }
    if (observation.kind !== 'github.issue_state') {
      throw new Error('Observation kind does not match github.issue_state rule.');
    }
    const nextBaseline: WatchBaseline = {
      kind: 'github.issue_state',
      resourceId: observation.resourceId,
      state: observation.state,
      stateReason: observation.stateReason,
    };
    const nextEtag = observation.etag ?? etag;

    if (!baseline || baseline.kind !== 'github.issue_state') {
      return {
        nextStatus: 'active',
        statusReason: null,
        baseline: nextBaseline,
        etag: nextEtag,
        nextCheckAt: regularNext,
        event: null,
      };
    }

    if (baseline.resourceId !== observation.resourceId) {
      return {
        nextStatus: 'blocked',
        statusReason: 'identity_changed',
        baseline,
        etag: null,
        nextCheckAt: null,
        event: makeEvent(
          input,
          'blocked',
          `GitHub Issue #${rule.number} 的资源身份已变化，已停止检查，请核对目标。`,
          observedAt,
          observation.updatedAt,
          true,
          undefined,
          { reason: 'identity_changed' },
        ),
      };
    }

    if (baseline.state !== observation.state) {
      const reasonSuffix = observation.state === 'closed' && observation.stateReason
        ? `（${observation.stateReason === 'completed' ? '已完成' : observation.stateReason === 'not_planned' ? '不计划处理' : observation.stateReason}）`
        : '';
      const summary = observation.state === 'closed'
        ? `${rule.owner}/${rule.repository} #${rule.number} 状态变为已关闭${reasonSuffix}。`
        : `${rule.owner}/${rule.repository} #${rule.number} 状态变为重新打开。`;
      return {
        nextStatus: 'active',
        statusReason: null,
        baseline: nextBaseline,
        etag: nextEtag,
        nextCheckAt: regularNext,
        event: makeEvent(
          input,
          'issue_state',
          summary,
          observedAt,
          observation.updatedAt,
          true,
          gap,
          { previousState: baseline.state, state: observation.state, stateReason: observation.stateReason },
        ),
      };
    }

    return {
      nextStatus: 'active',
      statusReason: null,
      baseline: nextBaseline,
      etag: nextEtag,
      nextCheckAt: regularNext,
      event: null,
    };
  }

  // calendar.event_time
  if (observation.kind !== 'calendar.event_time') {
    throw new Error('Observation kind does not match calendar.event_time rule.');
  }

  if (!baseline || baseline.kind !== 'calendar.event_time') {
    if (observation.cancelled) {
      return {
        nextStatus: 'completed',
        statusReason: 'already_cancelled',
        baseline: null,
        etag: null,
        nextCheckAt: null,
        event: null,
      };
    }
    const nextBaseline: WatchBaseline = observation.allDay
      ? {
        kind: 'calendar.event_time',
        allDay: true,
        startDate: observation.startDate,
        endDate: observation.endDate,
        endMs: observation.endMs,
        summary: observation.summary,
      }
      : {
        kind: 'calendar.event_time',
        allDay: false,
        startMs: observation.startMs,
        endMs: observation.endMs,
        summary: observation.summary,
      };
    if (startedAt >= observation.endMs) {
      return {
        nextStatus: 'completed',
        statusReason: 'already_ended',
        baseline: nextBaseline,
        etag: null,
        nextCheckAt: null,
        event: null,
      };
    }
    const nextCheckAt = startedAt < observation.endMs && observedAt >= observation.endMs
      ? observedAt
      : Math.min(regularNext, observation.endMs);
    return {
      nextStatus: 'active',
      statusReason: null,
      baseline: nextBaseline,
      etag: null,
      nextCheckAt,
      event: null,
    };
  }

  if (observation.cancelled) {
    const label = observation.summary || baseline.summary || input.title;
    return {
      nextStatus: 'completed',
      statusReason: 'event_cancelled',
      baseline,
      etag: null,
      nextCheckAt: null,
      event: makeEvent(
        input,
        'cancelled',
        `日程「${label}」已取消。`,
        observedAt,
        observation.updatedAt,
        true,
        gap,
        { previousTime: formatRange(baseline, input.timezone) },
      ),
    };
  }

  const changed = baseline.allDay !== observation.allDay
    || (baseline.allDay && observation.allDay && (baseline.startDate !== observation.startDate || baseline.endDate !== observation.endDate))
    || (!baseline.allDay && !observation.allDay && (baseline.startMs !== observation.startMs || baseline.endMs !== observation.endMs));

  const nextBaseline: WatchBaseline = observation.allDay
    ? {
      kind: 'calendar.event_time',
      allDay: true,
      startDate: observation.startDate,
      endDate: observation.endDate,
      endMs: observation.endMs,
      summary: observation.summary,
    }
    : {
      kind: 'calendar.event_time',
      allDay: false,
      startMs: observation.startMs,
      endMs: observation.endMs,
      summary: observation.summary,
    };

  const ended = startedAt >= observation.endMs;
  const nextCheckAt = ended
    ? null
    : startedAt < observation.endMs && observedAt >= observation.endMs
      ? observedAt
      : Math.min(regularNext, observation.endMs);

  if (changed) {
    const beforeText = formatRange(baseline, input.timezone);
    const afterText = formatRange(nextBaseline, input.timezone);
    const label = observation.summary || baseline.summary || input.title;
    return {
      nextStatus: ended ? 'completed' : 'active',
      statusReason: ended ? 'event_ended' : null,
      baseline: nextBaseline,
      etag: null,
      nextCheckAt,
      event: makeEvent(
        input,
        'rescheduled',
        `日程「${label}」时间已调整：${beforeText} → ${afterText}。`,
        observedAt,
        observation.updatedAt,
        true,
        gap,
        { before: beforeText, after: afterText },
      ),
    };
  }

  return {
    nextStatus: ended ? 'completed' : 'active',
    statusReason: ended ? 'event_ended' : null,
    baseline: nextBaseline,
    etag: null,
    nextCheckAt,
    event: null,
  };
}
