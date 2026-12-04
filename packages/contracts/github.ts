import { z } from 'zod';

export const githubConnection = z.discriminatedUnion('status', [
  z.object({ status: z.literal('disconnected') }),
  z.object({ status: z.enum(['connected', 'error']), login: z.string(), checkedAt: z.number(), message: z.string() }),
]);
export const githubToken = z.object({ token: z.string().trim().min(1).max(500).regex(/^[A-Za-z0-9_]+$/, '令牌格式无效。') }).strict();
const segment = z.string().regex(/^[A-Za-z0-9_.-]+$/).max(100).refine((value) => value !== '.' && value !== '..');
export const githubRead = z.discriminatedUnion('resource', [
  z.object({ resource: z.literal('repositories'), page: z.number().int().min(1).max(100) }),
  z.object({ resource: z.literal('issues'), owner: segment, repository: segment, page: z.number().int().min(1).max(100) }),
]);
export type GitHubConnection = z.infer<typeof githubConnection>;
export const githubAuthorizationConfig = z.object({ configured: z.boolean() });
const githubAuthorizationUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.origin === 'https://github.com' && !url.username && !url.password
    && (url.pathname === '/login/oauth/authorize' || /^\/apps\/[a-z0-9-]+\/installations\/new$/.test(url.pathname));
});
export const githubAuthorization = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('oauth'), url: githubAuthorizationUrl }),
  z.object({ kind: z.literal('registration'), url: z.url().refine((value) => {
    const url = new URL(value);
    return url.origin === 'https://github.com' && !url.username && !url.password && url.pathname === '/settings/apps/new';
  }), manifest: z.string().min(1).max(6000) }),
]);
