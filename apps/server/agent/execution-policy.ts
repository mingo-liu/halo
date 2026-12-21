import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { catalogTool } from '../connectors/catalog.ts';

export const MAX_RETRIES = 2;
export const EXECUTION_BUDGET_MS = 15 * 60_000;

export function retryDelay(count: number, jitter = Math.random()): number {
  return Math.round(Math.min(60_000, 5_000 * 4 ** count) * (1 + jitter * 0.2));
}

export function transientFailure(reason: string, message?: AssistantMessage): boolean {
  if (reason === 'interrupted') return true;
  if (reason !== 'model_error' || message === undefined) return false;
  // Pi's generic api_error match can include authentication failures. Trust the HTTP status prefix first.
  if (/^(?:[\w -]+ API error \((?:401|403)\):|(?:401|403)(?:\s|:|$))/i.test(message.errorMessage ?? '')) return false;
  return isRetryableAssistantError(message);
}

// Unlisted tools fail closed: a new extension must be reviewed before it can be replayed.
export function replayPolicy(tool: string): 'safe' | 'unsafe' {
  const connectorTool = catalogTool(tool);
  if (connectorTool) return connectorTool.replay;
  switch (tool) {
    case 'create_schedule':
    case 'update_schedule':
    case 'cancel_schedule':
    case 'snooze_reminder':
    case 'list_schedules':
    case 'subagent':
    case 'read':
    case 'search_web':
    case 'read_source':
    case 'read_attachment':
    case 'analyze_pdf':
    case 'reuse_operation':
    case 'create_report':
    case 'propose_email':
    case 'propose_follow_up':
    case 'propose_watch':
    case 'remember':
    case 'update_memory':
    case 'forget_memory':
    case 'search_memory':
    case 'read_memory': return 'safe';
    default: return 'unsafe';
  }
}

export function hasSideEffect(tool: string): boolean {
  const connectorTool = catalogTool(tool);
  if (connectorTool) return connectorTool.sideEffect || connectorTool.replay === 'unsafe';
  return ['create_schedule', 'update_schedule', 'cancel_schedule', 'snooze_reminder'].includes(tool)
    || tool === 'subagent' || tool === 'create_report' || tool === 'propose_email' || tool === 'propose_watch' || tool === 'propose_follow_up'
    || tool === 'remember' || tool === 'update_memory' || tool === 'forget_memory' || replayPolicy(tool) === 'unsafe';
}
