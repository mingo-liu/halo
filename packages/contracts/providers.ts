import { z } from 'zod';

export const providerId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const modelSelection = z.object({ providerId, modelId: z.string().trim().min(1).max(200) }).strict();
export type ModelSelection = z.infer<typeof modelSelection>;
export const modelDefaults = z.object({ chat: modelSelection.nullable(), tools: modelSelection.nullable() }).strict();
export const toolDefaultUpdate = modelDefaults.pick({ tools: true });
export const executionModel = z.object({ chat: modelSelection, tools: modelSelection.nullable() });
export const providerField = z.object({ name: z.string(), label: z.string(), required: z.boolean(), secret: z.boolean() });
export const providerConfiguration = z.object({ values: z.record(z.string(), z.string().max(4096)).default({}) }).strict();
export const endpointUrl = z.url().refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash
    && (url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}, '地址须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。');
export const customProviderInput = z.object({
  name: z.string().trim().min(1).max(100), baseUrl: endpointUrl,
  api: z.enum(['responses', 'chat-completions']),
  modelIds: z.array(z.string().trim().min(1).max(200)).min(1).max(100).refine((ids) => new Set(ids).size === ids.length, '模型 ID 不能重复。'),
  images: z.boolean().default(false), maxTokens: z.number().int().min(256).max(262144).default(16384),
  apiKey: z.string().trim().max(16384).default(''),
}).strict();
export const availableModel = z.object({ id: z.string(), name: z.string(), images: z.boolean(), reasoning: z.boolean(), toolCompatible: z.boolean() });
export const providerDescription = z.object({
  id: providerId, name: z.string(), custom: z.boolean(),
  status: z.enum(['configured', 'unconfigured', 'error']),
  source: z.string(), authType: z.enum(['api_key', 'oauth']).nullable(),
  expiresAt: z.number().nullable(), testedAt: z.number().nullable(), message: z.string(),
  methods: z.array(z.object({ type: z.enum(['api_key', 'oauth']), label: z.string(), subscription: z.boolean() })),
  fields: providerField.array(), values: z.record(z.string(), z.string()), modelCount: z.number(),
});
export type ProviderDescription = z.infer<typeof providerDescription>;
export const providerCatalog = z.object({ providers: providerDescription.array(), defaults: modelDefaults });
export type ProviderCatalog = z.infer<typeof providerCatalog>;
export const authPrompt = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), message: z.string(), placeholder: z.string().optional() }),
  z.object({ type: z.literal('secret'), message: z.string(), placeholder: z.string().optional() }),
  z.object({ type: z.literal('manual_code'), message: z.string(), placeholder: z.string().optional() }),
  z.object({ type: z.literal('select'), message: z.string(), options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() })) }),
]);
const safeLink = z.url({ protocol: /^https?$/ });
export const authEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('info'), message: z.string(), links: z.array(z.object({ url: safeLink, label: z.string().optional() })).optional() }),
  z.object({ type: z.literal('auth_url'), url: safeLink, instructions: z.string().optional() }),
  z.object({ type: z.literal('device_code'), userCode: z.string(), verificationUri: safeLink, expiresInSeconds: z.number().optional() }),
  z.object({ type: z.literal('progress'), message: z.string() }),
]);
export const authSession = z.object({
  id: z.uuid(), providerId, status: z.enum(['pending', 'succeeded', 'failed', 'cancelled']),
  expiresAt: z.number(), events: authEvent.array(),
  prompt: z.object({ id: z.uuid(), value: authPrompt }).nullable(), message: z.string(),
});
export type AuthSession = z.infer<typeof authSession>;
export const authAnswer = z.object({ promptId: z.uuid(), value: z.string().max(32768) }).strict();
