import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { Api, AssistantMessageEventStream, Model, Provider, TranscriptContext } from '@earendil-works/pi-ai';

function canonicalTranscript(transcript: TranscriptContext): TranscriptContext {
  return { ...transcript, messages: transcript.messages.map((message) => {
    if (message.role !== 'assistant') return message;
    if (message.provider === 'openai-native') return { ...message, provider: 'openai' };
    if (message.provider === 'openai') return { ...message, provider: 'halo-legacy-openai' };
    return message;
  }) };
}

function aliasEvents(source: AssistantMessageEventStream, model: Model<Api>): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === 'done') event.message.provider = 'openai-native';
        else if (event.type === 'error') event.error.provider = 'openai-native';
        else event.partial.provider = 'openai-native';
        output.push(event);
      }
    } catch {
      output.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: model.api,
        provider: 'openai-native', model: model.id, stopReason: 'error', errorMessage: 'OpenAI stream interrupted', timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
    } finally { output.end(); }
  })();
  return output;
}

// Preserve OpenAI's canonical wire behavior while separating historical "openai" transcripts.
export function aliasOpenAI(provider: Provider): Provider {
  return { ...provider, id: 'openai-native',
    getModels: () => provider.getModels().map((model) => ({ ...model, provider: 'openai-native' })),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map((model) => ({ ...model, provider: 'openai-native' })),
    stream: (model, transcript, options) => aliasEvents(provider.stream({ ...model, provider: 'openai' }, canonicalTranscript(transcript), options), model),
    streamSimple: (model, transcript, options) => aliasEvents(provider.streamSimple({ ...model, provider: 'openai' }, canonicalTranscript(transcript), options), model),
  };
}
