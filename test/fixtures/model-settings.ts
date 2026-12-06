import assert from 'node:assert/strict';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { customProviderInput } from '../../packages/contracts/providers.ts';
import { modelDefaults } from '../../packages/contracts/providers.ts';

export async function configureModel(server: FastifyInstance, input: Partial<z.infer<typeof customProviderInput>> & { model: string; baseUrl: string; tools?: boolean }) {
  const headers = { 'x-halo-request': '1' };
  const create = async (api = input.api ?? 'chat-completions') => {
    const response = await server.inject({ method: 'POST', url: '/api/providers/custom', headers, payload: {
      name: 'Fixture model', modelIds: [input.model], baseUrl: input.baseUrl, api,
      apiKey: input.apiKey ?? 'fixture-key', images: input.images ?? true, maxTokens: input.maxTokens ?? 16384,
    } });
    assert.equal(response.statusCode, 201, response.body);
    return { providerId: z.object({ id: z.string() }).parse(response.json()).id, modelId: input.model };
  };
  const chat = await create();
  const tools = input.tools ? await create('responses') : null;
  const saved = await server.inject({ method: 'PUT', url: '/api/providers/defaults', headers, payload: { chat, tools } });
  assert.equal(saved.statusCode, 200, saved.body);
  const selected = modelDefaults.parse(saved.json()).chat;
  assert.ok(selected);
  return selected;
}
