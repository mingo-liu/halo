import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGitHubIssueUrl } from '../packages/contracts/watches.ts';
import type { WatchInput } from '../packages/contracts/watches.ts';
import { allDayEndInstant } from '../apps/server/storage/watches.ts';
import { evaluateWatch, parseSingleEmailAddress, transientBackoffMs } from '../apps/server/watches/evaluate.ts';

const tz = 'Asia/Singapore';
const t0 = Date.parse('2026-12-14T01:00:00Z'); // Mon 09:00 SGT

test('parseGitHubIssueUrl validates strict GitHub Issue URLs and rejects PRs or untrusted hosts', () => {
  assert.deepEqual(parseGitHubIssueUrl('https://github.com/octocat/hello-world/issues/42'), {
    owner: 'octocat',
    repository: 'hello-world',
    number: 42,
  });
  assert.equal(parseGitHubIssueUrl('https://github.com/octocat/hello-world/pull/42'), null);
  assert.equal(parseGitHubIssueUrl('http://github.com/octocat/hello-world/issues/42'), null);
  assert.equal(parseGitHubIssueUrl('https://evil.example/octocat/hello-world/issues/42'), null);
  assert.equal(parseGitHubIssueUrl('https://user:pass@github.com/octocat/hello-world/issues/42'), null);
  assert.equal(parseGitHubIssueUrl('https://github.com/../repo/issues/1'), null);
});

test('parseSingleEmailAddress handles RFC 5322 formats and rejects multiple or malformed addresses', () => {
  assert.equal(parseSingleEmailAddress('Alice <ALICE@Example.COM>'), 'alice@example.com');
  assert.equal(parseSingleEmailAddress('"Alice, Inc." <alice@example.com>'), 'alice@example.com');
  assert.equal(parseSingleEmailAddress('alice@example.com (Work)'), 'alice@example.com');
  assert.equal(parseSingleEmailAddress('a@example.com, b@example.com'), null);
  assert.equal(parseSingleEmailAddress('a@example.com; b@example.com'), null);
  assert.equal(parseSingleEmailAddress('Alice <a@example.com> extra'), null);
  assert.equal(parseSingleEmailAddress('not-an-email'), null);
});

test('Gmail watch evaluates existing replies, ignores SENT/DRAFT/TRASH/SPAM, handles deadline boundaries and late replies', () => {
  const deadline = t0 + 3 * 86_400_000;
  const input: WatchInput = {
    title: '报价回复',
    timezone: tz,
    intervalMinutes: 15,
    rule: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      sentMessageId: 'msg_anchor',
      from: 'client@example.com',
      deadlineAt: deadline,
    },
  };

  // Existing reply already present on first check -> immediate reply completion.
  const firstReply = evaluateWatch({
    input,
    baseline: null,
    etag: null,
    startedAt: t0 + 3_600_000,
    observedAt: t0 + 3_600_500,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [
        { id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' },
        { id: 'msg_self', threadId: 'th_1', internalDate: t0 + 1000, labelIds: ['SENT'], fromRaw: 'client@example.com' },
        { id: 'msg_draft', threadId: 'th_1', internalDate: t0 + 2000, labelIds: ['DRAFT'], fromRaw: 'client@example.com' },
        { id: 'msg_trash', threadId: 'th_1', internalDate: t0 + 3000, labelIds: ['TRASH'], fromRaw: 'client@example.com' },
        { id: 'msg_spam', threadId: 'th_1', internalDate: t0 + 4000, labelIds: ['SPAM'], fromRaw: 'client@example.com' },
        { id: 'msg_other', threadId: 'th_1', internalDate: t0 + 5000, labelIds: ['INBOX'], fromRaw: 'other@example.com' },
        { id: 'msg_reply_2', threadId: 'th_1', internalDate: t0 + 9000, labelIds: ['INBOX'], fromRaw: 'Client <CLIENT@example.com>' },
        { id: 'msg_reply_1', threadId: 'th_1', internalDate: t0 + 7000, labelIds: ['INBOX'], fromRaw: 'Client <client@example.com>' },
      ],
    },
  });
  assert.equal(firstReply.nextStatus, 'completed');
  assert.equal(firstReply.event?.kind, 'reply');
  assert.equal(firstReply.event?.sourceAt, t0 + 7000);

  // Request started before deadline and returned empty AFTER deadline -> must re-check, NOT timeout.
  const crossDeadline = evaluateWatch({
    input,
    baseline: { kind: 'gmail.reply', anchorSentAt: t0 },
    etag: null,
    startedAt: deadline - 1000,
    observedAt: deadline + 500,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [{ id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' }],
    },
  });
  assert.equal(crossDeadline.nextStatus, 'active');
  assert.equal(crossDeadline.event, null);
  assert.equal(crossDeadline.nextCheckAt, deadline + 500);

  // Downtime recovery: reply arrived AFTER deadline -> merged into single late_reply, no timeout.
  const lateReply = evaluateWatch({
    input,
    baseline: { kind: 'gmail.reply', anchorSentAt: t0 },
    etag: null,
    startedAt: deadline + 1_200_000,
    observedAt: deadline + 1_200_500,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [
        { id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' },
        { id: 'msg_late', threadId: 'th_1', internalDate: deadline + 600_000, labelIds: ['INBOX'], fromRaw: 'client@example.com' },
      ],
    },
  });
  assert.equal(lateReply.nextStatus, 'completed');
  assert.equal(lateReply.event?.kind, 'late_reply');
  assert.equal(lateReply.event?.sourceAt, deadline + 600_000);

  // Started at/after deadline with no matching reply -> timeout.
  const timedOut = evaluateWatch({
    input,
    baseline: { kind: 'gmail.reply', anchorSentAt: t0 },
    etag: null,
    startedAt: deadline,
    observedAt: deadline + 200,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [{ id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' }],
    },
  });
  assert.equal(timedOut.nextStatus, 'completed');
  assert.equal(timedOut.event?.kind, 'timeout');

  // Same-millisecond boundary blocks timeout rather than issuing false chase reminder.
  const ambiguous = evaluateWatch({
    input,
    baseline: { kind: 'gmail.reply', anchorSentAt: t0 },
    etag: null,
    startedAt: deadline,
    observedAt: deadline + 200,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [
        { id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' },
        { id: 'msg_same', threadId: 'th_1', internalDate: t0, labelIds: ['INBOX'], fromRaw: 'client@example.com' },
      ],
    },
  });
  assert.equal(ambiguous.nextStatus, 'blocked');
  assert.equal(ambiguous.statusReason, 'ambiguous_timestamp');

  // Missing anchor or unparseable From blocks rather than timing out.
  const missingAnchor = evaluateWatch({
    input,
    baseline: null,
    etag: null,
    startedAt: deadline,
    observedAt: deadline + 200,
    jitter: 0,
    observation: { kind: 'gmail.reply', threadId: 'th_1', messages: [] },
  });
  assert.equal(missingAnchor.nextStatus, 'blocked');
  assert.equal(missingAnchor.statusReason, 'anchor_invalid');

  const badFrom = evaluateWatch({
    input,
    baseline: { kind: 'gmail.reply', anchorSentAt: t0 },
    etag: null,
    startedAt: deadline,
    observedAt: deadline + 200,
    jitter: 0,
    observation: {
      kind: 'gmail.reply',
      threadId: 'th_1',
      messages: [
        { id: 'msg_anchor', threadId: 'th_1', internalDate: t0, labelIds: ['SENT'], fromRaw: 'me@example.com' },
        { id: 'msg_bad_from', threadId: 'th_1', internalDate: t0 + 1000, labelIds: ['INBOX'], fromRaw: 'broken header' },
      ],
    },
  });
  assert.equal(badFrom.nextStatus, 'blocked');
  assert.equal(badFrom.statusReason, 'incomplete_data');
});

test('GitHub issue state watch supports silent baseline, open/closed round-trips, 304 ETag, and identity mismatch', () => {
  const input: WatchInput = {
    title: 'Issue #1',
    timezone: tz,
    intervalMinutes: 15,
    rule: { kind: 'github.issue_state', owner: 'octo', repository: 'halo', number: 1 },
  };
  const r1 = evaluateWatch({
    input,
    baseline: null,
    etag: null,
    startedAt: t0,
    observedAt: t0 + 100,
    jitter: 0,
    observation: { kind: 'github.issue_state', resourceId: 'I_1', state: 'open', stateReason: null, updatedAt: t0, etag: '"e1"' },
  });
  assert.equal(r1.event, null);
  assert.equal(r1.etag, '"e1"');

  // 304 Not Modified keeps baseline and produces no event.
  const r304 = evaluateWatch({
    input,
    baseline: r1.baseline,
    etag: r1.etag,
    startedAt: t0 + 900_000,
    observedAt: t0 + 900_100,
    jitter: 0,
    observation: { kind: 'github.not_modified' },
  });
  assert.equal(r304.event, null);
  assert.deepEqual(r304.baseline, r1.baseline);

  // open -> closed -> open -> closed produces 3 distinct events.
  const rClosed1 = evaluateWatch({
    input, baseline: r1.baseline, etag: r1.etag, startedAt: t0 + 1_800_000, observedAt: t0 + 1_800_100, jitter: 0,
    observation: { kind: 'github.issue_state', resourceId: 'I_1', state: 'closed', stateReason: 'completed', updatedAt: t0 + 1_700_000, etag: '"e2"' },
  });
  assert.equal(rClosed1.event?.kind, 'issue_state');
  const rReopen = evaluateWatch({
    input, baseline: rClosed1.baseline, etag: rClosed1.etag, startedAt: t0 + 2_700_000, observedAt: t0 + 2_700_100, jitter: 0,
    observation: { kind: 'github.issue_state', resourceId: 'I_1', state: 'open', stateReason: 'reopened', updatedAt: t0 + 2_600_000, etag: '"e3"' },
  });
  assert.equal(rReopen.event?.kind, 'issue_state');
  const rClosed2 = evaluateWatch({
    input, baseline: rReopen.baseline, etag: rReopen.etag, startedAt: t0 + 3_600_000, observedAt: t0 + 3_600_100, jitter: 0,
    observation: { kind: 'github.issue_state', resourceId: 'I_1', state: 'closed', stateReason: 'not_planned', updatedAt: t0 + 3_500_000, etag: '"e4"' },
  });
  assert.equal(rClosed2.event?.kind, 'issue_state');

  // Resource ID changed -> blocked.
  const rIdentity = evaluateWatch({
    input, baseline: rClosed2.baseline, etag: rClosed2.etag, startedAt: t0 + 4_500_000, observedAt: t0 + 4_500_100, jitter: 0,
    observation: { kind: 'github.issue_state', resourceId: 'I_DIFFERENT', state: 'closed', stateReason: null, updatedAt: t0 + 4_400_000, etag: '"e5"' },
  });
  assert.equal(rIdentity.nextStatus, 'blocked');
  assert.equal(rIdentity.statusReason, 'identity_changed');
});

test('Calendar event watch handles same instant across timezones, all-day dates, reschedule extension, cancellation, and initial already-ended', () => {
  const input: WatchInput = {
    title: '架构评审',
    timezone: 'America/New_York',
    intervalMinutes: 15,
    rule: { kind: 'calendar.event_time', calendarId: 'primary', eventId: 'ev_1_20261218T150000Z' },
  };
  const startMs = Date.parse('2026-12-18T15:00:00Z');
  const endMs = Date.parse('2026-12-18T16:00:00Z');

  // Initial already ended completes silently with statusReason.
  const initialEnded = evaluateWatch({
    input, baseline: null, etag: null, startedAt: endMs + 1000, observedAt: endMs + 1100, jitter: 0,
    observation: { kind: 'calendar.event_time', cancelled: false, allDay: false, startMs, endMs, summary: '架构评审', updatedAt: startMs },
  });
  assert.equal(initialEnded.nextStatus, 'completed');
  assert.equal(initialEnded.statusReason, 'already_ended');
  assert.equal(initialEnded.event, null);

  // Silent baseline before event ends.
  const base = evaluateWatch({
    input, baseline: null, etag: null, startedAt: startMs - 3_600_000, observedAt: startMs - 3_599_900, jitter: 0,
    observation: { kind: 'calendar.event_time', cancelled: false, allDay: false, startMs, endMs, summary: '架构评审', updatedAt: startMs - 4_000_000 },
  });
  assert.equal(base.nextStatus, 'active');
  assert.equal(base.event, null);

  // Same instant represented identically -> no false positive.
  const sameInstant = evaluateWatch({
    input, baseline: base.baseline, etag: null, startedAt: startMs, observedAt: startMs + 100, jitter: 0,
    observation: { kind: 'calendar.event_time', cancelled: false, allDay: false, startMs, endMs, summary: '架构评审', updatedAt: startMs },
  });
  assert.equal(sameInstant.event, null);

  // At original end time, event was moved to all-day next day -> emits rescheduled and keeps watching until all-day end!
  const allDayEnd = allDayEndInstant('2026-12-20', input.timezone);
  const movedAllDay = evaluateWatch({
    input, baseline: base.baseline, etag: null, startedAt: endMs, observedAt: endMs + 100, jitter: 0,
    observation: {
      kind: 'calendar.event_time', cancelled: false, allDay: true,
      startDate: '2026-12-19', endDate: '2026-12-20', endMs: allDayEnd, summary: '架构评审', updatedAt: endMs - 1000,
    },
  });
  assert.equal(movedAllDay.nextStatus, 'active');
  assert.equal(movedAllDay.event?.kind, 'rescheduled');

  // Minimal cancellation response without start/end/summary -> uses baseline summary and completes.
  const cancelled = evaluateWatch({
    input, baseline: movedAllDay.baseline, etag: null, startedAt: endMs + 900_000, observedAt: endMs + 900_100, jitter: 0,
    observation: { kind: 'calendar.event_time', cancelled: true, summary: null, updatedAt: endMs + 800_000 },
  });
  assert.equal(cancelled.nextStatus, 'completed');
  assert.equal(cancelled.event?.kind, 'cancelled');
  assert.match(cancelled.event?.delta.summary ?? '', /架构评审/);
});

test('transientBackoffMs uses exponential backoff 1,2,4,8 capped at 60m', () => {
  assert.equal(transientBackoffMs(1, 0), 60_000);
  assert.equal(transientBackoffMs(2, 0), 120_000);
  assert.equal(transientBackoffMs(3, 0), 240_000);
  assert.equal(transientBackoffMs(4, 0), 480_000);
  assert.equal(transientBackoffMs(10, 0), 3_600_000);
});
