import { z } from 'zod';
import { maxTimestamp } from './common.ts';

export const period = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('once'), at: z.number().int().positive().max(maxTimestamp) }),
    z.object({ kind: z.literal('monthly'), day: z.union([z.literal('last'), z.number().int().min(1).max(31)]) }),
    z.object({ kind: z.literal('weekdays'), days: z.array(z.number().int().min(1).max(7)).min(1).max(7).transform((days) => [...new Set(days)]) }),
    z.object({ kind: z.literal('daily') }),
    z.object({ kind: z.literal('weekly'), weekday: z.number().int().min(1).max(7) }),
  ]);
