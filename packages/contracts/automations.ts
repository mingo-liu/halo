import { followUpView } from './follow-ups.ts';
import { z } from 'zod';
import { watchView } from './watches.ts';
import { schedule } from './index.ts';

const capabilities = z.array(z.enum([
  'edit', 'enable', 'pause', 'cancel', 'delete', 'complete', 'continue', 'duplicate', 'check', 'trial',
]));

// Keep the source record for the existing editors and versioned commands.
export const automationSummary = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('schedule'),
    item: z.lazy(() => schedule),
    trigger: z.literal('time'),
    action: z.enum(['notify', 'agent']),
    delivery: z.literal('inbox'),
    next: z.object({ time: z.number() }).nullable(),
    capabilities,
  }),
  z.object({
    kind: z.literal('follow_up'), item: followUpView, capabilities,
    trigger: z.enum(['time', 'poll']), action: z.literal('follow_up'), delivery: z.literal('on_review'),
    next: z.union([z.object({ time: z.number() }), z.object({ check: z.number() })]).nullable(),
  }),
  z.object({
    kind: z.literal('watch'),
    item: watchView,
    trigger: z.literal('poll'),
    action: z.literal('check'),
    delivery: z.literal('on_change'),
    next: z.object({ check: z.number() }).nullable(),
    capabilities,
  }),
]);
export type AutomationSummary = z.infer<typeof automationSummary>;
