import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.ts';
import { HttpError } from './errors.ts';
import type { Store } from './store.ts';

const lifetime = 30 * 24 * 60 * 60;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionCookie = 'halo_session';

function readCookie(request: FastifyRequest): string | undefined {
  const cookies = request.headers.cookie?.split(';').map((cookie) => cookie.trim()) ?? [];
  const value = cookies.find((cookie) => cookie.startsWith(`${sessionCookie}=`))?.slice(sessionCookie.length + 1);
  return value && /^[a-f0-9]{64}$/.test(value) ? digest(value) : undefined;
}

export function createAuth(store: Store, config: Config) {
  const salt = randomBytes(16);
  const expected = scryptSync(config.password, salt, 32);
  const attempts = new Map<string, number[]>();
  const attributes = `; Path=/; HttpOnly; SameSite=Lax${config.origin?.startsWith('https:') ? '; Secure' : ''}`;

  return {
    authenticated(request: FastifyRequest) {
      const token = readCookie(request);
      return token !== undefined && store.hasSession(token);
    },
    checkWrite(request: FastifyRequest) {
      const expectedOrigin = config.origin ?? `${request.protocol}://${request.host}`;
      const origin = request.headers.origin;
      if (request.headers['x-halo-request'] !== '1' || (origin !== undefined && origin !== expectedOrigin)) {
        throw new HttpError(403, '请求来源无效。');
      }
    },
    login(request: FastifyRequest, reply: FastifyReply, password: string) {
      const now = Date.now();
      const recent = (attempts.get(request.ip) ?? []).filter((time) => now - time < 60_000);
      if (recent.length >= 8) throw new HttpError(429, '尝试次数过多，请稍后重试。');
      attempts.set(request.ip, [...recent, now]);
      if (attempts.size > 256) {
        for (const [ip, times] of attempts) {
          if (now - (times.at(-1) ?? 0) > 60_000) attempts.delete(ip);
        }
      }
      if (!timingSafeEqual(expected, scryptSync(password, salt, 32))) throw new HttpError(401, '密码不正确。');
      attempts.delete(request.ip);
      const oldToken = readCookie(request);
      if (oldToken) store.deleteSession(oldToken);
      const token = randomBytes(32).toString('hex');
      store.createSession(digest(token), now + lifetime * 1000);
      reply.header('set-cookie', `${sessionCookie}=${token}${attributes}; Max-Age=${lifetime}`);
    },
    logout(request: FastifyRequest, reply: FastifyReply) {
      const token = readCookie(request);
      if (token) store.deleteSession(token);
      reply.header('set-cookie', `${sessionCookie}=${attributes}; Max-Age=0`);
    },
  };
}
