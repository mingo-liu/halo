import { z } from 'zod';
import { isModelType } from '@earendil-works/pi-ai/models';
import type { ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from '@earendil-works/pi-ai';
import type { Store } from '../storage/store.ts';
import { ConnectorCredentials } from '../connectors/connector-credentials.ts';

const chatModel = z.object({
  type: z.literal('chat').optional(), id: z.string(), name: z.string(), provider: z.string(), api: z.string(), baseUrl: z.string(),
  input: z.array(z.enum(['text', 'image'])), reasoning: z.boolean(), contextWindow: z.number().positive(), maxTokens: z.number().positive(),
  cost: z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() }),
}).passthrough();
const catalog = z.object({ models: chatModel.array(), checkedAt: z.number().optional(), lastModified: z.number().optional(), etag: z.string().optional() });

// Persist the chat catalog Halo executes. Other operation catalogs remain owned by their provider.
export class ModelCatalogStore implements ModelsStore {
  readonly #store: Store;
  readonly #cipher: ConnectorCredentials;
  constructor(store: Store, dataDir: string) { this.#store = store; this.#cipher = new ConnectorCredentials(dataDir); }
  async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
    options?.signal?.throwIfAborted();
    const raw = this.#store.modelData(`catalog:${providerId}`);
    return raw ? catalog.parse(JSON.parse(this.#cipher.decrypt(raw))) : undefined;
  }
  async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions) {
    options?.signal?.throwIfAborted();
    const value = catalog.parse({ ...entry, models: entry.models.filter((model) => isModelType(model, 'chat')) });
    this.#store.writeModelData(`catalog:${providerId}`, this.#cipher.encrypt(JSON.stringify(value)));
  }
  async delete(providerId: string, options?: ModelsStoreOperationOptions) {
    options?.signal?.throwIfAborted(); this.#store.deleteModelData(`catalog:${providerId}`);
  }
}
