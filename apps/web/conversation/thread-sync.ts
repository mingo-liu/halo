import type { Run, Thread } from '../../../packages/contracts/index.ts';

type ThreadSyncTarget = Pick<Thread, 'id' | 'updatedAt'>;
type RunSyncSummary = Pick<Run, 'id' | 'threadId' | 'status' | 'revision' | 'updatedAt'>;

/**
 * Computes a stable primitive key for syncing a thread's subagents and messages.
 * Stays identical across polls when the thread and all runs are unchanged, while
 * changing whenever the selected thread updates, any run on that thread changes
 * state/revision/updatedAt, or any other run (such as a background subagent)
 * appears, disappears, or transitions status.
 */
export function threadSyncKey(selected: ThreadSyncTarget | undefined, runs: readonly RunSyncSummary[]): string {
  if (!selected) return '';
  const runSummary = runs
    .map((item) => item.threadId === selected.id
      ? `${item.id}:${item.status}:${item.revision}:${item.updatedAt}`
      : `${item.id}:${item.status}`)
    .join(',');
  return `${selected.id}:${selected.updatedAt}|${runSummary}`;
}
