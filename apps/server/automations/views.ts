import type { AutomationSummary, Schedule, WatchView } from '../../../packages/contracts/index.ts';

export function listAutomations(plans: Schedule[], watches: WatchView[]): AutomationSummary[] {
  const rows: AutomationSummary[] = [];
  for (const item of plans) {
    const terminal = item.status === 'completed' || item.status === 'cancelled';
    const capabilities: AutomationSummary['capabilities'] = terminal
      ? ['delete']
      : ['edit', item.enabled ? 'pause' : 'enable', 'cancel'];
    if (!terminal && item.kind === 'agent') capabilities.push('trial');
    rows.push({
      kind: 'schedule', item, capabilities, trigger: 'time', delivery: 'inbox',
      action: item.kind === 'agent' ? 'agent' : 'notify',
      next: item.nextRunAt === null ? null : { time: item.nextRunAt },
    });
  }
  for (const item of watches) {
    const terminal = item.status === 'completed' || item.status === 'cancelled';
    const capabilities: AutomationSummary['capabilities'] = terminal
      ? ['duplicate', 'delete']
      : ['edit', item.status === 'pending' ? 'delete' : 'cancel'];
    if (item.status === 'active') capabilities.push('pause', 'check');
    else if (!terminal && item.canEnable) capabilities.push('enable');
    rows.push({
      kind: 'watch', item, capabilities, trigger: 'poll', action: 'check', delivery: 'on_change',
      next: item.nextCheckAt === null ? null : { check: item.nextCheckAt },
    });
  }
  return rows.sort((a, b) => b.item.updatedAt - a.item.updatedAt
    || a.kind.localeCompare(b.kind) || a.item.id.localeCompare(b.item.id));
}
