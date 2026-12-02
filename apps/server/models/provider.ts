import { createProvider, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import type { Config } from '../config.ts';
import type { ModelInfo, ReasoningLevel } from '../../../packages/contracts/model.ts';

function catalogModel(config: Extract<Config, { demo: false }>) {
  if (new URL(config.openai.baseUrl).hostname === 'api.deepseek.com') {
    return deepseekProvider().getModels().find((model) => model.id === config.model);
  }
  return config.openai.api === 'responses' ? openaiProvider().getModels().find((model) => model.id === config.model) : undefined;
}

export function currentModelInfo(config: Config, selected?: ReasoningLevel): ModelInfo {
  if (config.demo) return { id: 'faux-1', name: 'Demo', reasoning: 'unavailable', levels: [] };
  const known = catalogModel(config);
  const levels = known?.reasoning ? getSupportedThinkingLevels(known) : [];
  // Preserve the provider's previous behavior before the first explicit selection.
  const initial = known?.provider === 'deepseek' ? 'high'
    : !known ? 'default' : !known.reasoning ? 'unavailable' : known.thinkingLevelMap?.off === null ? 'default' : 'off';
  return { id: config.model, name: known?.name ?? config.model,
    reasoning: selected && levels.includes(selected) ? selected : initial, levels };
}

export function modelProvider(config: Extract<Config, { demo: false }>) {
  const { apiKey, baseUrl, api } = config.openai;
  const apiName = api === 'chat-completions' ? 'openai-completions' : 'openai-responses';
  const known = catalogModel(config);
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
      id: config.model, name: config.model,
      input: ['text', 'image'], reasoning: false, contextWindow: 32_768,
      // Custom endpoints do not provide a reliable price catalog. Token counts remain available.
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...known, provider: 'openai', api: apiName,
      maxTokens: config.openai.maxTokens ?? (known?.provider === 'deepseek' ? 16_384 : known?.maxTokens ?? 16_384), baseUrl,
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
