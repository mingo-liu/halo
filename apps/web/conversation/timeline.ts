import type { TimelineItem } from '../../../packages/contracts/index.ts';

export function timelineKey(item: TimelineItem): string {
  return item.kind === 'tool' ? `tool:${item.callId}` : item.input ? `input:${item.input.id}` : `message:${item.id}`;
}

export function mergeTimeline(base: readonly TimelineItem[], live: readonly TimelineItem[]): TimelineItem[] {
  const flattened = new Map<string, TimelineItem>();
  for (const item of [...base, ...live]) {
    const key = timelineKey(item);
    const previous = flattened.get(key);
    if (!previous || item.id > 0 || previous.id <= 0) {
      flattened.set(key, item.kind === 'message' && previous?.kind === 'message' && previous.superseded ? { ...item, superseded: true } : item);
    }
  }
  return [...flattened.values()].sort((left, right) => {
    const a = left.kind === 'message' ? left.input : undefined;
    const b = right.kind === 'message' ? right.input : undefined;
    return (a?.after ?? left.id) - (b?.after ?? right.id) || Number(Boolean(a)) - Number(Boolean(b)) || (a?.id ?? left.id) - (b?.id ?? right.id);
  });
}
