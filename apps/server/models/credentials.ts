import { z } from 'zod';
import type { AuthOperationOptions, Credential, CredentialStore } from '@earendil-works/pi-ai';
import { ConnectorCredentials } from '../connectors/connector-credentials.ts';
import type { Store } from '../storage/store.ts';

const credential = z.discriminatedUnion('type', [
  z.object({ type: z.literal('api_key'), key: z.string().optional(), env: z.record(z.string(), z.string()).optional() }),
  z.object({ type: z.literal('oauth'), access: z.string().min(1), refresh: z.string(), expires: z.number().finite() }).passthrough(),
]);

export class ModelCredentials implements CredentialStore {
  readonly #store: Store;
  readonly #cipher: ConnectorCredentials;
  readonly #chains = new Map<string, Promise<unknown>>();
  constructor(store: Store, dataDir: string) { this.#store = store; this.#cipher = new ConnectorCredentials(dataDir); }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return this.readCurrent(providerId);
  }
  readCurrent(providerId: string): Credential | undefined {
    const value = this.#store.modelData(`credential:${providerId}`);
    return value === undefined ? undefined : credential.parse(JSON.parse(this.#cipher.decrypt(value)));
  }
  async list(options?: AuthOperationOptions) {
    const result: { providerId: string; type: Credential['type'] }[] = [];
    for (const key of this.#store.modelDataKeys().filter((key) => key.startsWith('credential:'))) {
      const providerId = key.slice('credential:'.length);
      const value = await this.read(providerId, options);
      if (value) result.push({ providerId, type: value.type });
    }
    return result;
  }
  async #locked<T>(id: string, operation: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const next = (this.#chains.get(id) ?? Promise.resolve()).catch(() => undefined).then(() => {
      options?.signal?.throwIfAborted();
      return operation();
    });
    this.#chains.set(id, next);
    try { return await next; }
    finally { if (this.#chains.get(id) === next) this.#chains.delete(id); }
  }
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.#locked(providerId, async () => {
      const current = await this.read(providerId);
      const next = await fn(current);
      // Once refresh rotates a token, persistence must finish even if its caller cancels.
      if (next !== undefined) this.#store.writeModelData(`credential:${providerId}`, this.#cipher.encrypt(JSON.stringify(credential.parse(next))));
      return next ?? current;
    }, options);
  }
  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    await this.remove(providerId, () => undefined, options);
  }
  async replace(providerId: string, next: Credential, guard: () => void, options?: AuthOperationOptions) {
    await this.#locked(providerId, async () => {
      guard();
      this.#store.writeModelData(`credential:${providerId}`, this.#cipher.encrypt(JSON.stringify(credential.parse(next))));
    }, options);
  }
  async remove(providerId: string, guard: () => void, options?: AuthOperationOptions) {
    await this.#locked(providerId, async () => { guard(); this.#store.deleteModelData(`credential:${providerId}`); }, options);
  }
  async drain() { await Promise.allSettled(this.#chains.values()); }
}
