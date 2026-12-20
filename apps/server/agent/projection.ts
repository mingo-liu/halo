import type { Context } from '@earendil-works/chord/context';
import type { Conversation, ConversationView, EntryId, EntryRecord, Harness } from '@earendil-works/pi-durable';
import { z } from 'zod';
import { attachment, executionAttempt, isTerminal, run, shellDetails } from '../../../packages/contracts/index.ts';
import type { History, RunView, TimelineItem } from '../../../packages/contracts/index.ts';
import type { Store, StoredAttempt, StoredInput, StoredRun } from '../storage/store.ts';

export const liveShape = z.object({
  run: z.object({ inputs: z.array(z.number()) }).optional(),
  generation: z.object({ message: z.object({ content: z.array(z.unknown()) }).optional() }).optional(),
  tools: z.array(z.object({
    callId: z.string(), name: z.string(), status: z.string(), output: z.string().optional(), details: z.unknown().optional(),
    droppedBytes: z.number().optional(), droppedLines: z.number().optional(),
  })).optional(),
});

const toolArguments = z.record(z.string(), z.json());
const backgroundTask = z.object({ id: z.uuid(), title: z.string(), childRunId: z.uuid() });

export const textShape = z.object({ type: z.literal('text'), text: z.string() });

export const entered = z.object({
  text: z.string(), attachments: attachment.array().optional(),
  input: z.object({ id: z.number(), after: z.number() }).optional(),
});

function isEntryId(value: number | null): value is EntryId {
  return value !== null && Number.isSafeInteger(value) && value > 0;
}

export function textOf(content: readonly unknown[]): string {
  return content.flatMap((part) => {
    const text = textShape.safeParse(part);
    return text.success ? [text.data.text] : [];
  }).join('');
}

export function timeline(entries: readonly EntryRecord[], live?: ConversationView, callEntries: readonly EntryRecord[] = []): TimelineItem[] {
  const items: TimelineItem[] = [];
  const parsed = liveShape.safeParse(live?.docs['pi.live']);
  const calls = new Map([...callEntries, ...entries].flatMap((entry) => (entry.model ?? []).flatMap((message) => message.role === 'assistant'
    ? message.content.flatMap((part) => part.type === 'toolCall' ? [[part.id, part] as const] : []) : [])));
  const settled = new Set(entries.flatMap((entry) => (entry.model ?? []).flatMap((message) => message.role === 'toolResult' ? [message.toolCallId] : [])));
  function metadata(callId: string, name: string, details: unknown) {
    const call = calls.get(callId);
    const args = call && toolArguments.safeParse(call.arguments);
    const shell = shellDetails.safeParse(details);
    const command = z.object({ command: z.string() }).safeParse(call?.arguments);
    return {
      ...(args?.success ? { arguments: args.data } : {}),
      ...(name === 'bash' ? { shell: {
        ...(command.success ? { command: command.data.command } : {}), ...(shell.success ? shell.data : {}),
      } } : {}),
    };
  }
  for (const entry of entries) {
    for (const message of entry.model ?? []) {
      if (entry.kind === 'halo.input' && message.role === 'user') {
        const input = entered.safeParse(entry.data);
        if (input.success) items.push({ kind: 'message', role: 'user', id: entry.id, text: input.data.text,
          ...(input.data.attachments?.length ? { attachments: input.data.attachments } : {}), ...(input.data.input ? { input: input.data.input } : {}) });
      }
      if ((entry.kind === 'pi.assistant' || entry.kind === 'halo.background-result') && message.role === 'assistant') {
        const text = textOf(message.content);
        const task = entry.kind === 'halo.background-result' ? backgroundTask.safeParse(entry.data) : undefined;
        if (text) items.push({ kind: 'message', role: 'assistant', id: entry.id, text,
          ...(task?.success ? { backgroundTask: task.data } : {}) });
        for (const call of message.content) {
          if (call.type !== 'toolCall' || settled.has(call.id)) continue;
          const progress = parsed.success ? parsed.data.tools?.find((tool) => tool.callId === call.id) : undefined;
          if (!progress || progress.status === 'done') continue;
          items.push({
            kind: 'tool', id: entry.id, callId: call.id, name: call.name,
            state: progress.status === 'sleeping' || progress.status === 'waiting' ? 'waiting' : 'running',
            text: progress.output ?? '', ...metadata(call.id, call.name, progress.details),
            outputTruncated: (progress.droppedBytes ?? 0) > 0 || (progress.droppedLines ?? 0) > 0,
          });
        }
      }
      if (message.role === 'toolResult') {
        const text = textOf(message.content);
        items.push({
          kind: 'tool', id: entry.id, callId: message.toolCallId, name: message.toolName,
          state: message.isError ? 'error' : 'done', text, ...metadata(message.toolCallId, message.toolName, message.details),
          outputTruncated: shellDetails.safeParse(message.details).data?.outputTruncated === true,
        });
      }
    }
  }
  return items;
}

export function inputMessage(store: Store, input: StoredInput, entryId: number | null = input.entryId,
  files = store.attachmentsForInput(input.id)): TimelineItem {
  return {
    kind: 'message', role: 'user', id: entryId ?? -input.id, text: input.prompt,
    runId: input.runId,
    input: { id: input.id, after: input.afterEntry }, ...(files.length ? { attachments: files } : {}),
  };
}

async function toolCallEntries(harness: Harness, conversation: Conversation, entries: readonly EntryRecord[], context: Context): Promise<EntryRecord[]> {
  const present = new Set(entries.flatMap((entry) => (entry.model ?? []).flatMap((message) => message.role === 'assistant'
    ? message.content.flatMap((part) => part.type === 'toolCall' ? [part.id] : []) : [])));
  const sources = new Map<number, EntryRecord>();
  for (const entry of entries) {
    if (entry.byTaskId === undefined || !(entry.model ?? []).some((message) => message.role === 'toolResult' && !present.has(message.toolCallId))) continue;
    const task = await harness.getTask(entry.byTaskId, context);
    const input = z.object({ kind: z.literal('model'), assistant: z.number() }).safeParse(task?.input);
    if (!input.success || !isEntryId(input.data.assistant) || sources.has(input.data.assistant)) continue;
    const source = (await conversation.entries({ minEntryId: input.data.assistant, maxEntryId: input.data.assistant }, 1, undefined, context)).items[0];
    if (source) sources.set(source.id, source);
  }
  return [...sources.values()];
}

function buildTimeline(
  store: Store,
  entries: readonly EntryRecord[],
  inputs: StoredInput[],
  attempts: (StoredAttempt & { runStatus: StoredRun['status']; runRevision: number })[],
  live?: ConversationView,
  callEntries: readonly EntryRecord[] = [],
): TimelineItem[] {
  const files = store.attachmentsForInputs(inputs.map((input) => input.id));
  const byEntry = new Map(inputs.filter((input) => input.entryId !== null).map((input) => [input.entryId, input]));
  const items = timeline(entries, live, callEntries).map((item) => {
    const input = item.kind === 'message' && item.role === 'user' ? byEntry.get(item.id) : undefined;
    if (input) return inputMessage(store, input, item.id, files.get(input.id) ?? []);
    if (item.kind !== 'message' || item.role !== 'assistant' || item.backgroundTask) return item;
    const attempt = attempts.findLast((entry) => item.id > entry.afterEntry && (entry.lastEntry === null || item.id <= entry.lastEntry));
    if (!attempt) return item;
    return {
      ...item, runId: attempt.runId,
      superseded: attempt.phase === 'superseded' || attempt.phase === 'superseding'
        || (!isTerminal(attempt.runStatus) && attempt.runRevision > attempt.revision),
    };
  });
  const shown = new Set(items.flatMap((item) => item.kind === 'message' && item.input ? [item.input.id] : []));
  for (const input of inputs) {
    if (input.entryId === null && !shown.has(input.id)) items.push(inputMessage(store, input, null, files.get(input.id) ?? []));
  }
  return items;
}

export async function projectHistory(
  harness: Harness,
  store: Store,
  conversation: Conversation | undefined,
  threadId: string,
  before: number | undefined,
  context: Context,
): Promise<History> {
  if (!conversation) return { items: buildTimeline(store, [], store.historyInputs(threadId, [], 0), []), cursor: null };
  const max = before === undefined ? null : before - 1;
  if (max !== null && max <= 0) return { items: [], cursor: null };
  const page = await conversation.entries(
    { maxEntryId: isEntryId(max) ? max : undefined }, 60, undefined, context,
  );
  const min = page.items.at(-1)?.id ?? 0;
  const inputs = store.historyInputs(threadId, page.items.map((entry) => entry.id), page.next ? min : 0, before);
  const attempts = store.historyAttempts(threadId, min, page.items[0]?.id ?? 0);
  return {
    items: buildTimeline(store, [...page.items].reverse(), inputs, attempts, undefined, await toolCallEntries(harness, conversation, page.items, context)),
    cursor: page.next ? String(page.items.at(-1)?.id ?? '') || null : null,
  };
}

export async function projectRunView(
  harness: Harness,
  store: Store,
  conversation: Conversation | undefined,
  item: StoredRun,
  observed: ConversationView | undefined,
  context: Context,
  before?: number,
): Promise<RunView> {
  const current = store.getRun(item.id) ?? item;
  // A watch can lag the final commit or hold a shorter window than a persisted page.
  const live = isTerminal(current.status) || before !== undefined ? undefined : observed;
  let entries: readonly EntryRecord[] = [];
  let cursor: string | null = null;
  if (conversation && isEntryId(current.firstEntry)) {
    const minEntryId = current.firstEntry;
    const max = before === undefined ? current.lastEntry : Math.min(before - 1, current.lastEntry ?? Infinity);
    if (live) {
      entries = live.entries.filter((entry) => entry.id >= minEntryId && (max === null || entry.id <= max));
      if (live.before !== undefined && live.before >= minEntryId && entries[0]) cursor = String(entries[0].id);
    } else if (max === null || max >= minEntryId) {
      const page = await conversation.entries({ minEntryId, maxEntryId: isEntryId(max) ? max : undefined }, 120, undefined, context);
      entries = [...page.items].reverse();
      if (page.next && entries[0]) cursor = String(entries[0].id);
    }
  }
  const latest = store.getRun(item.id) ?? current;
  if (!isTerminal(current.status) && isTerminal(latest.status)) {
    return projectRunView(harness, store, conversation, latest, undefined, context, before);
  }
  const inputs = store.inputsForRun(current.id);
  // Inputs still waiting for a Pi entry belong only on the latest page.
  const ids = new Set<number>(entries.map((entry) => entry.id));
  const pageInputs = inputs.filter((input) => input.entryId === null ? before === undefined : ids.has(input.entryId));
  const attempts = store.attemptsForRun(item.id);
  const attempt = attempts.find((entry) => entry.id === latest.attemptId);
  const children = store.childRunViews(item.id);
  const parsed = liveShape.safeParse(live?.docs['pi.live']);
  const partial = parsed.success && !isTerminal(latest.status) && latest.revision === latest.appliedRevision
    && attempt?.phase === 'running' && attempt.submissionId !== null && parsed.data.run?.inputs.includes(attempt.submissionId)
    ? textOf(parsed.data.generation?.message?.content ?? []) : '';
  return {
    run: run.parse(latest),
    items: buildTimeline(store, entries, pageInputs,
      attempts.map((entry) => ({ ...entry, runStatus: latest.status, runRevision: latest.revision })), live,
      conversation ? await toolCallEntries(harness, conversation, entries, context) : []),
    partial,
    adjusting: !isTerminal(latest.status) && inputs.length > 1
      && (latest.revision !== latest.appliedRevision || attempt?.phase === 'preparing' || attempt?.phase === 'superseding'),
    cursor,
    attempts: attempts.map((entry) => executionAttempt.parse(entry)),
    operations: store.operationsForRun(item.id),
    subagents: children.map((child) => store.subagentSummary(child, child.status)),
    delegation: (() => { const child = store.subagentForRun(item.id); return child ? store.subagentSummary(child) : null; })(),
    accessRequests: store.accessRequestsForRun(item.id),
    artifacts: [
      ...store.artifactsForRun(item.id),
      ...children
        .filter((child) => child.mode === 'foreground' && child.parentRevision === latest.revision && child.status === 'succeeded')
        .flatMap((child) => store.artifactsForRun(child.childRunId)),
    ].map(({ markdown: _markdown, ...artifact }) => artifact),
  };
}
