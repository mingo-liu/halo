import { z } from 'zod';

export const reasoningLevel = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export type ReasoningLevel = z.infer<typeof reasoningLevel>;
export const modelUpdate = z.object({ id: z.string(), reasoning: reasoningLevel }).strict();
export const modelInfo = z.object({
  id: z.string(),
  name: z.string(),
  reasoning: z.union([reasoningLevel, z.enum(['default', 'unavailable'])]),
  levels: reasoningLevel.array(),
});
export type ModelInfo = z.infer<typeof modelInfo>;
