import { createProvider } from '@earendil-works/pi-ai/models';
import type { ApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import type { z } from 'zod';
import type { customProviderInput } from '../../../packages/contracts/providers.ts';

export function modelProvider(id: string, config: Omit<z.infer<typeof customProviderInput>, 'apiKey'>, auth: ApiKeyAuth) {
  const catalog = new URL(config.baseUrl).hostname === 'api.deepseek.com' ? deepseekProvider().getModels()
    : config.api === 'responses' ? openaiProvider().getModels() : [];
  const provider = createProvider({ id, name: config.name, baseUrl: config.baseUrl, auth: { apiKey: auth },
    models: config.modelIds.map((modelId) => {
      const known = catalog.find((model) => model.id === modelId);
      return { id: modelId, name: modelId, reasoning: false, contextWindow: 32768, ...known,
        provider: id, api: config.api === 'responses' ? 'openai-responses' : 'openai-completions',
        baseUrl: config.baseUrl, input: config.images ? ['text' as const, 'image' as const] : ['text' as const],
        maxTokens: config.maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    }),
    api: config.api === 'responses' ? openAIResponsesApi() : openAICompletionsApi(),
  });
  return { ...provider, streamSimple(model, transcript, options) {
    return provider.streamSimple(model, transcript, { ...options, maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens) });
  } } satisfies typeof provider;
}
