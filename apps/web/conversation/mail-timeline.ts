import type { TimelineItem } from '../../../packages/contracts/index.ts';
import type { MailDraft } from '../../../packages/contracts/mail.ts';

export type MailPlacementOptions = {
  activeRunId?: string;
  hasPartial?: boolean;
  historyLoaded?: boolean;
};

export type MailPlacement = {
  afterIndex: Map<number, MailDraft[]>;
  afterPartial: MailDraft[];
  earlierPendingCount: number;
};

/**
 * Anchors a thread's mail drafts right after the last visible message of each
 * draft's originating run. Drafts within a run are ordered chronologically
 * (reversing the server's active-first / newest-first order).
 */
export function placeMailDrafts(
  items: readonly TimelineItem[],
  drafts: readonly MailDraft[],
  options: MailPlacementOptions = {},
): MailPlacement {
  const afterIndex = new Map<number, MailDraft[]>();
  const afterPartial: MailDraft[] = [];
  if (drafts.length === 0) return { afterIndex, afterPartial, earlierPendingCount: 0 };

  const byRun = new Map<string, MailDraft[]>();
  for (const draft of [...drafts].reverse()) {
    const group = byRun.get(draft.runId);
    if (group) group.push(draft);
    else byRun.set(draft.runId, [draft]);
  }

  const lastIndexByRun = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    if (item.kind === 'message' && item.runId) lastIndexByRun.set(item.runId, index);
  }

  const streamingActiveRun = Boolean(options.hasPartial && options.activeRunId);
  for (const [runId, runDrafts] of byRun) {
    if (streamingActiveRun && runId === options.activeRunId) {
      afterPartial.push(...runDrafts);
      continue;
    }
    const anchor = lastIndexByRun.get(runId);
    if (anchor !== undefined) afterIndex.set(anchor, runDrafts);
  }

  let earlierPendingCount = 0;
  for (const draft of drafts) {
    if (draft.state !== 'pending') continue;
    if (streamingActiveRun && draft.runId === options.activeRunId) continue;
    const anchor = lastIndexByRun.get(draft.runId);
    if (anchor === undefined) {
      if (options.historyLoaded || items.length > 0) earlierPendingCount += 1;
      continue;
    }
    if (options.hasPartial || anchor < items.length - 1) earlierPendingCount += 1;
  }

  return { afterIndex, afterPartial, earlierPendingCount };
}
