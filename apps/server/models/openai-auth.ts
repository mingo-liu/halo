import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { z } from 'zod';
import type { Credential, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';

const resource = 'https://api.openai.com/v1';
const issuer = 'https://auth.openai.com';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const tokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive(), scope: z.string(), id_token: z.string().min(1) });
const registration = z.object({ clientId: z.string().min(1), idToken: z.string().optional(), subject: z.string().optional() });

export async function validateOpenAIIdentity(token: string, clientId: string, nonce: string, signal: AbortSignal) {
  const [headerPart, claimsPart, signaturePart, extra] = token.split('.');
  if (!headerPart || !claimsPart || !signaturePart || extra) throw new Error('Invalid identity token');
  const header = z.object({ alg: z.literal('RS256'), kid: z.string().min(1) }).parse(JSON.parse(Buffer.from(headerPart, 'base64url').toString()));
  const response = await fetch(`${issuer}/.well-known/jwks.json`, { signal, redirect: 'error' });
  if (!response.ok) throw new Error('Unable to verify identity');
  const keys = z.object({ keys: z.array(z.object({ kty: z.literal('RSA'), kid: z.string(), n: z.string(), e: z.string(), use: z.string().optional(), alg: z.string().optional() })) }).parse(await response.json());
  const key = keys.keys.find((key) => key.kid === header.kid && (!key.use || key.use === 'sig') && (!key.alg || key.alg === 'RS256'));
  if (!key || !verify('RSA-SHA256', Buffer.from(`${headerPart}.${claimsPart}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signaturePart, 'base64url'))) throw new Error('Invalid identity signature');
  const claims = z.object({ iss: z.literal(issuer), sub: z.string().min(1), aud: z.union([z.string(), z.string().array()]), azp: z.string().optional(),
    exp: z.number(), iat: z.number(), nonce: z.literal(nonce) }).parse(JSON.parse(Buffer.from(claimsPart, 'base64url').toString()));
  const audiences = typeof claims.aud === 'string' ? [claims.aud] : claims.aud;
  const now = Date.now() / 1000;
  if (!audiences.includes(clientId) || audiences.length > 1 && claims.azp !== clientId || claims.azp && claims.azp !== clientId
    || claims.exp <= now || claims.iat > now + 60) throw new Error('Invalid identity claims');
  return claims.sub;
}

async function loginChatGPT(interaction: ProviderAuthInteraction, hostId: string, previous?: OAuthCredential, returnUrl?: string): Promise<OAuthCredential> {
  const saved = registration.safeParse(previous);
  const clientId = saved.success ? saved.data.clientId : 'dynamic_agent_client';
  const state = randomBytes(32).toString('base64url');
  const nonce = randomBytes(32).toString('base64url');
  const verifier = randomBytes(48).toString('base64url');
  let redirectUri = '';
  function parseCallback(input: string) {
    const url = new URL(input);
    if (url.origin + url.pathname !== redirectUri || url.searchParams.get('state') !== state || url.searchParams.has('error')) throw new Error('Invalid callback');
    const code = z.string().min(1).parse(url.searchParams.get('code'));
    const issued = saved.success ? saved.data.clientId : z.string().min(1).parse(url.searchParams.get('client_id'));
    if (issued === 'dynamic_agent_client' || saved.success && url.searchParams.has('client_id') && url.searchParams.get('client_id') !== issued) throw new Error('Invalid client registration');
    return { code, clientId: issued };
  }
  let accept: (value: ReturnType<typeof parseCallback>) => void = () => undefined;
  const callback = new Promise<ReturnType<typeof parseCallback>>((resolve) => { accept = resolve; });
  const server = createServer((request, response) => {
    response.setHeader('cache-control', 'no-store'); response.setHeader('referrer-policy', 'no-referrer');
    if (request.method !== 'GET' || request.url?.split('?')[0] !== '/auth/callback') { response.statusCode = 404; response.end(); return; }
    let result: 'received' | 'invalid' = 'received';
    try { accept(parseCallback(new URL(request.url, redirectUri).href)); }
    catch { result = 'invalid'; }
    if (returnUrl) {
      const target = new URL(returnUrl);
      const parameters = new URLSearchParams(target.hash.slice(1));
      parameters.set('result', result); target.hash = parameters.toString();
      response.writeHead(303, { location: target.href }); response.end(); return;
    }
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.statusCode = result === 'received' ? 200 : 400;
    response.end(result === 'received' ? '已收到授权，请返回 Halo 查看连接结果。' : '回调校验失败，请返回 Halo 重新连接。');
  });
  const manual = new AbortController();
  try {
    interaction.signal.throwIfAborted();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal: interaction.signal });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No callback listener');
    redirectUri = `http://127.0.0.1:${address.port}/auth/callback`;
    const url = new URL(`${issuer}/api/accounts/authorize`);
    url.search = new URLSearchParams({ client_id: clientId, ext_agent_host_id: `urn:uuid:${hostId}`, response_type: 'code',
      redirect_uri: redirectUri, resource, scope, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(saved.success ? saved.data.idToken ? { id_token_hint: saved.data.idToken } : {} : { agent_name_hint: 'Halo' }),
    }).toString();
    interaction.notify({ type: 'auth_url', url: url.href, instructions: '在浏览器完成授权。远程或 Docker 部署时，若回调页面无法打开，请复制地址栏中的完整回调地址并粘贴到下方。' });
    const answer = interaction.prompt({ type: 'manual_code', message: '完整回调地址（自动完成时无需填写）', placeholder: redirectUri,
      signal: AbortSignal.any([interaction.signal, manual.signal]) }).then(parseCallback);
    const result = await Promise.race([callback, answer]);
    interaction.notify({ type: 'progress', message: '正在校验 ChatGPT 授权…' });
    const response = await fetch(`${issuer}/api/accounts/oauth/token`, { method: 'POST', redirect: 'error',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: result.clientId, code: result.code, code_verifier: verifier, redirect_uri: redirectUri, resource }),
      signal: interaction.signal,
    });
    if (!response.ok) throw new Error('Token exchange failed');
    const token = tokenResponse.parse(await response.json());
    const scopes = token.scope.trim().split(/\s+/);
    if (!scopes.includes('chatgpt.tokens.use.direct')) throw new Error('ChatGPT plan permission was not granted');
    const subject = await validateOpenAIIdentity(token.id_token, result.clientId, nonce, interaction.signal);
    if (saved.success && saved.data.subject && saved.data.subject !== subject) throw new Error('Account changed during reauthorization');
    return { type: 'oauth', access: token.access_token, refresh: token.refresh_token, expires: Date.now() + token.expires_in * 1000 - 30000,
      clientId: result.clientId, idToken: token.id_token, subject, scopes };
  } finally { manual.abort(); server.close(); server.closeAllConnections(); }
}

export function chatGPTOAuth(read: () => Promise<Credential | undefined>, deviceId: () => string, returnUrl?: string): OAuthAuth {
  const original = openaiProvider().auth.oauth;
  if (!original) throw new Error('Missing OpenAI OAuth implementation');
  return { name: original.name, isSubscription: true, loginLabel: 'Continue with ChatGPT',
    async login(interaction) {
      const current = await read();
      return loginChatGPT(interaction, deviceId(), current?.type === 'oauth' ? current : undefined, returnUrl);
    },
    async refresh(credential, signal) {
      const refreshed = await original.refresh(credential, signal);
      return { ...credential, ...refreshed };
    },
    toAuth: (credential) => original.toAuth(credential),
  };
}
