import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { HttpError } from '../errors.ts';
import { catalogService, CONNECTOR_CATALOG } from './catalog.ts';
import type { TokenExecutor } from './servers/helpers.ts';

type ConnectedEndpoint = {
  client: Client;
  server?: McpServer;
};

const statusMeta = z.object({ haloStatusCode: z.number().int().min(400).max(599) });
const textBlock = z.object({ type: z.literal('text'), text: z.string() });

export class McpConnectorHost {
  readonly #withToken: TokenExecutor;
  readonly #endpoints = new Map<string, Promise<ConnectedEndpoint>>();
  #closed = false;

  constructor(withToken: TokenExecutor) {
    this.#withToken = withToken;
  }

  async #endpoint(serviceId: string): Promise<ConnectedEndpoint> {
    if (this.#closed) throw new HttpError(503, '连接器服务已关闭。');
    const existing = this.#endpoints.get(serviceId);
    if (existing) return existing;
    const spec = catalogService(serviceId);
    if (!spec?.transport) throw new HttpError(404, '找不到该连接器的 MCP 服务。');
    if (spec.transport.kind !== 'in-process') {
      throw new HttpError(501, '暂不支持远程 MCP 传输。');
    }
    const createServer = spec.transport.createServer;
    const connecting = (async (): Promise<ConnectedEndpoint> => {
      const server = createServer(this.#withToken);
      const client = new Client({ name: 'halo', version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(serverTransport);
        await client.connect(clientTransport);
      } catch (error) {
        await Promise.allSettled([client.close(), server.close()]);
        throw error;
      }
      return { client, server };
    })();
    this.#endpoints.set(serviceId, connecting);
    try {
      return await connecting;
    } catch (error) {
      this.#endpoints.delete(serviceId);
      throw error;
    }
  }

  async listTools(serviceId: string) {
    const { client } = await this.#endpoint(serviceId);
    const response = await client.listTools();
    return response.tools;
  }

  async callTool(serviceId: string, mcpName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const { client } = await this.#endpoint(serviceId);
    let result;
    try {
      result = await client.callTool(
        { name: mcpName, arguments: args },
        undefined,
        signal ? { signal } : undefined,
      );
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (signal?.aborted) throw new HttpError(409, '连接器读取已取消。');
      throw new HttpError(502, error instanceof Error ? error.message : '连接器 MCP 调用失败。');
    }

    const content = Array.isArray(result.content) ? result.content : [];
    const text = content
      .map((item) => textBlock.safeParse(item))
      .filter((parsed) => parsed.success)
      .map((parsed) => parsed.data.text)
      .join('\n');

    if (result.isError) {
      const parsedMeta = statusMeta.safeParse(result._meta);
      throw new HttpError(parsedMeta.success ? parsedMeta.data.haloStatusCode : 502, text || '连接器工具执行失败。');
    }

    return text;
  }

  async warmupInProcess(): Promise<void> {
    for (const spec of CONNECTOR_CATALOG) {
      if (spec.transport?.kind === 'in-process') {
        await this.#endpoint(spec.id);
      }
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    const pending = [...this.#endpoints.values()];
    this.#endpoints.clear();
    await Promise.allSettled(pending.map(async (entry) => {
      const endpoint = await entry;
      await Promise.allSettled([endpoint.client.close(), endpoint.server?.close()]);
    }));
  }
}
