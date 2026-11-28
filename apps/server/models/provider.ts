import { createProvider } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { Config } from '../config.ts';

export function modelProvider(config: Extract<Config, { demo: false }>) {
  const { apiKey, baseUrl, api } = config.openai;
  const apiName = api === 'chat-completions' ? 'openai-completions' : 'openai-responses';
  const known = api === 'responses' ? openaiProvider().getModels().find((model) => model.id === config.model) : undefined;
  const provider = createProvider({
    id: 'openai',
    baseUrl,
    auth: {
      apiKey: {
        name: 'Model API key',
        async resolve() { return { auth: { apiKey, baseUrl }, source: 'OPENAI_API_KEY' }; },
      },
    },
    models: [{
      id: config.model, name: config.model, provider: 'openai', api: apiName,
      input: ['text', 'image'], reasoning: false, contextWindow: 32_768, maxTokens: 16_384,
      // Custom endpoints do not provide a reliable price catalog. Token counts remain available.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...known, ...(config.openai.maxTokens === undefined ? {} : { maxTokens: config.openai.maxTokens }), baseUrl,
    }],
    api: api === 'chat-completions' ? openAICompletionsApi() : openAIResponsesApi(),
  });
  const limited: typeof provider = {
    ...provider,
    streamSimple(model, transcript, options) {
      return provider.streamSimple(model, transcript, { ...options, maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens) });
    },
  };
  return limited;
}
