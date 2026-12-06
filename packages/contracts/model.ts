import { z } from 'zod';

export const reasoningLevel = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningLevel = z.infer<typeof reasoningLevel>;
export const modelUpdate = z.object({ id: z.string(), reasoning: reasoningLevel, providerId: z.string().optional() }).strict();
export const modelInfo = z.object({
  id: z.string(),
  name: z.string(),
  reasoning: z.union([reasoningLevel, z.enum(['default', 'unavailable'])]),
  levels: reasoningLevel.array(),
  providerId: z.string().optional(),
});
export type ModelInfo = z.infer<typeof modelInfo>;
