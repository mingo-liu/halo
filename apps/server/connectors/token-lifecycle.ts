import { HttpError } from '../errors.ts';
import type { Store } from '../storage/store.ts';

export class TokenRefresh<T> {
  readonly #pending = new Map<string, Promise<T>>();

  run(encryptedCredential: string, refresh: () => Promise<T>): Promise<T> {
    const pending = this.#pending.get(encryptedCredential);
    if (pending) return pending;
    const promise = refresh().finally(() => this.#pending.delete(encryptedCredential));
    this.#pending.set(encryptedCredential, promise);
    return promise;
  }
}

type ServiceToken = {
  missing: string;
  missingStatus?: 404 | 409;
  changed: string;
  failed: string;
  load: () => Promise<string | { accessToken: string; scopes: string[] }>;
  requiredScopes?: readonly string[];
};

export async function withServiceToken<T>(
  connectors: Store['connectors'],
  serviceId: string,
  purpose: 'tool' | 'check',
  action: (token: string) => Promise<T>,
  source: ServiceToken,
): Promise<T> {
  const service = connectors.getService(serviceId);
  if (!service) throw new HttpError(source.missingStatus ?? 404, source.missing);
  const { revision } = service;
  function verify() {
    if (connectors.getService(serviceId)?.revision !== revision) throw new HttpError(409, source.changed);
  }
  function updateStatus(message: string) {
    const current = connectors.getService(serviceId);
    if (current?.revision === revision) connectors.saveService({ ...current, checkedAt: Date.now(), message });
  }
  let tokenReady = false;
  try {
    const token = await source.load();
    verify();
    if (source.requiredScopes && (typeof token === 'string' || !source.requiredScopes.every((scope) => token.scopes.includes(scope)))) {
      throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');
    }
    tokenReady = true;
    const result = await action(typeof token === 'string' ? token : token.accessToken);
    verify();
    if (purpose === 'check') updateStatus('');
    return result;
  } catch (error) {
    if (purpose === 'check' || !tokenReady || (error instanceof HttpError && (error.statusCode === 401 || error.statusCode === 503))) {
      updateStatus(error instanceof HttpError ? error.message : source.failed);
    }
    throw error;
  }
}
