import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../../errors.ts';

const lifetime = 10 * 60_000;

export function callbackUrlSchema(path: string, provider: string, httpsOnly = false) {
  return z.url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === path
      && (url.protocol === 'https:' || (!httpsOnly && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
  }, httpsOnly
    ? `${provider} OAuth callback must use HTTPS (set HALO_ORIGIN=https://...) and the Halo callback path.`
    : `${provider} callback must use HTTPS or loopback HTTP and the Halo callback path.`);
}

export function matchesStateCookie(cookies: string | undefined, prefix: string, state: string): boolean {
  const matches = cookies?.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix));
  if (matches?.length !== 1 || !matches[0]) return false;
  const actual = Buffer.from(matches[0].slice(prefix.length));
  const expected = Buffer.from(state);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

type Options = {
  provider: string;
  callbackUrl: string;
  maxCodeLength?: number;
  busy: string;
  expired: string;
  denied: string;
};

export class OAuthStateStore<T> {
  readonly #pending = new Map<string, { payload: T; expiresAt: number }>();
  readonly #options: Options;
  readonly #secure: boolean;
  readonly #name: string;
  readonly #callback;

  constructor(options: Options) {
    this.#options = options;
    this.#secure = options.callbackUrl.startsWith('https:');
    this.#name = `${this.#secure ? '__Host-' : ''}halo_${options.provider}_oauth=`;
    this.#callback = z.object({
      state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      code: z.string().min(1).max(options.maxCodeLength ?? 4000).optional(),
      error: z.string().max(100).optional(),
    });
  }

  cookie(state: string, maxAge = lifetime / 1000) {
    return `${this.#name}${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.#secure ? '; Secure' : ''}`;
  }

  begin(payload: T) {
    const now = Date.now();
    for (const [key, value] of this.#pending) if (value.expiresAt <= now) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new HttpError(429, this.#options.busy);
    const state = randomBytes(32).toString('base64url');
    this.#pending.set(state, { payload, expiresAt: now + lifetime });
    return state;
  }

  cancel(state: string) { this.#pending.delete(state); }

  consume(query: unknown, cookies: string | undefined) {
    const parsed = this.#callback.safeParse(query);
    if (!parsed.success || !matchesStateCookie(cookies, this.#name, parsed.data.state)) {
      throw new HttpError(400, this.#options.expired);
    }
    const { state, code, error } = parsed.data;
    const entry = this.#pending.get(state);
    this.#pending.delete(state);
    if (!entry || entry.expiresAt <= Date.now()) throw new HttpError(400, this.#options.expired);
    if (error) throw new HttpError(403, this.#options.denied);
    if (!code) throw new HttpError(400, this.#options.expired);
    return { pending: entry.payload, code };
  }
}
