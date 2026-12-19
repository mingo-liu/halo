import { oauthMaxBytes, readBoundedJson } from './bounded-json.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { connectorAuthorizeRequest, connectorTokenInput, connectorView } from '../../../packages/contracts/connectors.ts';
import type { ConnectorAuthorizeResponse, ConnectorStatus, ConnectorView } from '../../../packages/contracts/connectors.ts';
import type { GmailPermission, GoogleService } from '../../../packages/contracts/google.ts';
import { HttpError, required } from '../errors.ts';
import type { MailSender } from '../storage/mail-drafts.ts';
import type { Store } from '../storage/store.ts';
import { FeishuOAuth, feishuCredential } from './auth/feishu-oauth.ts';
import type { FeishuOAuthConfig } from './auth/feishu-oauth.ts';
import { FigmaOAuth, figmaCredential } from './auth/figma-oauth.ts';
import type { FigmaOAuthConfig } from './auth/figma-oauth.ts';
import { GitHubOAuth, refreshableCredential } from './auth/github-oauth.ts';
import type { GitHubOAuthConfig } from './auth/github-oauth.ts';
import { GitHubRegistration, registeredGitHubApp } from './auth/github-registration.ts';
import { GoogleOAuth, googleCredential, googleScopes, grantsGmailSend } from './auth/google-oauth.ts';
import type { GoogleOAuthConfig } from './auth/google-oauth.ts';
import { SlackOAuth, slackCredential } from './auth/slack-oauth.ts';
import type { SlackOAuthConfig } from './auth/slack-oauth.ts';
import { catalogService, catalogTool, VISIBLE_CONNECTOR_CATALOG } from './catalog.ts';
import { ConnectorCredentials } from './connector-credentials.ts';
import { McpConnectorHost } from './mcp-host.ts';
import { feishuApiRequest, figmaApiRequest, githubApiRequest, googleApiRequest, slackApiRequest } from './servers/helpers.ts';
import type { WatchServiceId } from '../../../packages/contracts/watches.ts';
import type { WatchConnectorSnapshot } from '../storage/watches.ts';
import { fetchCalendarWatchCandidates, fetchGmailWatchCandidates, WatchSourceError } from '../watches/sources.ts';

const figmaUser = z.object({
  id: z.string().min(1),
  handle: z.string().optional(),
  email: z.string().optional(),
});
const githubUser = z.object({ login: z.string().min(1) });
const feishuUserInfo = z.object({
  open_id: z.string().min(1),
  name: z.string().optional(),
  en_name: z.string().optional(),
  email: z.string().optional(),
});
const googleAccountInfo = z.object({ sub: z.string().min(1), email: z.email(), email_verified: z.literal(true) });
const slackAuthTest = z.object({
  user_id: z.string().min(1),
  team_id: z.string().min(1),
  user: z.string().optional(),
  team: z.string().optional(),
});
const reviewerState = z.object({
  reviewer: z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number() }).optional(),
});

const googleServicesAvailable = ['gmail', 'calendar', 'gmailSend', 'drive', 'docs', 'sheets'] satisfies GoogleService[];
const gmailServices: GmailPermission[] = ['gmail', 'gmailSend'];
type GoogleMcpService = 'gmail' | 'calendar' | 'drive' | 'docs' | 'sheets';
const isGmailPermission = (name: GoogleService): name is GmailPermission => name === 'gmail' || name === 'gmailSend';
const reviewLifetime = 30 * 24 * 60 * 60;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export const googleOAuthNotConfigured = 'Google 连接尚未配置 OAuth 客户端。';
export const figmaOAuthNotConfigured = 'Figma 连接尚未配置 OAuth 客户端。';
export const slackOAuthNotConfigured = 'Slack 连接尚未配置 OAuth 客户端（需同时配置 HTTPS 的 HALO_ORIGIN）。';
export const feishuOAuthNotConfigured = '飞书连接尚未配置 OAuth 应用凭据。';

export type ConnectorManagerOptions = {
  github?: GitHubOAuthConfig;
  google?: GoogleOAuthConfig;
  figma?: FigmaOAuthConfig;
  slack?: SlackOAuthConfig;
  feishu?: FeishuOAuthConfig;
  origin?: string;
  mailEnabled?: boolean;
};

export type AuthorizeResult = ConnectorAuthorizeResponse & { cookie: string };

function shouldReportFailure(purpose: 'tool' | 'check', tokenReady: boolean, error: unknown): boolean {
  return purpose === 'check' || !tokenReady || (error instanceof HttpError && (error.statusCode === 401 || error.statusCode === 503));
}

export class ConnectorManager {
  readonly #store: Store;
  readonly #credentials: ConnectorCredentials;
  readonly #mcp: McpConnectorHost;
  #githubOAuth: GitHubOAuth | undefined;
  #githubApp: z.infer<typeof registeredGitHubApp> | undefined;
  readonly githubRegistration: GitHubRegistration;
  readonly googleOAuth: GoogleOAuth | undefined;
  readonly figmaOAuth: FigmaOAuth | undefined;
  readonly slackOAuth: SlackOAuth | undefined;
  readonly feishuOAuth: FeishuOAuth | undefined;
  readonly #mailEnabled: boolean;
  #githubGeneration = 0;
  #googleGeneration = 0;
  #figmaGeneration = 0;
  #slackGeneration = 0;
  #feishuGeneration = 0;
  #googleAuthorizationState: string | undefined;
  #googleProtectUntil = 0;
  #googleRevoking = false;
  #githubRefresh: { encryptedCredential: string; promise: Promise<string> } | undefined;
  #googleRefresh: { encryptedCredential: string; promise: Promise<string> } | undefined;
  #figmaRefresh: { encryptedCredential: string; promise: Promise<string> } | undefined;
  #slackRefresh: { encryptedCredential: string; promise: Promise<string> } | undefined;
  #feishuRefresh: { encryptedCredential: string; promise: Promise<string> } | undefined;

  constructor(store: Store, dataDir: string, options: ConnectorManagerOptions = {}) {
    this.#store = store;
    this.#credentials = new ConnectorCredentials(dataDir);
    const savedApp = !options.github ? store.connectors.getApp('github') : undefined;
    if (savedApp) {
      try {
        this.#githubApp = registeredGitHubApp.parse(JSON.parse(this.#credentials.decrypt(savedApp)));
      } catch {
        // Keep startup resilient if connector.key is missing or rotated; user can re-register or reconnect.
        this.#githubApp = undefined;
      }
    }
    const configuredGitHub = options.github ?? this.#githubApp;
    this.#githubOAuth = configuredGitHub ? new GitHubOAuth(configuredGitHub) : undefined;
    const origin = options.origin ?? 'http://127.0.0.1:8788';
    this.githubRegistration = new GitHubRegistration(configuredGitHub ? new URL(configuredGitHub.callbackUrl).origin : origin);
    this.googleOAuth = options.google ? new GoogleOAuth(options.google) : undefined;
    this.figmaOAuth = options.figma ? new FigmaOAuth(options.figma) : undefined;
    this.slackOAuth = options.slack ? new SlackOAuth(options.slack) : undefined;
    this.feishuOAuth = options.feishu ? new FeishuOAuth(options.feishu) : undefined;
    this.#mailEnabled = options.mailEnabled ?? options.google !== undefined;
    this.#mcp = new McpConnectorHost((serviceId, action) => this.withAccessToken(serviceId, action));
  }

  get githubOAuth() { return this.#githubOAuth; }
  get mcp() { return this.#mcp; }

  async close(): Promise<void> {
    await this.#mcp.close();
  }

  toolBinding(haloName: string) {
    return catalogTool(haloName);
  }

  serviceRevision(serviceId: string): string | null {
    return this.#store.connectors.getService(serviceId)?.revision ?? null;
  }

  async listMcpTools(serviceId: string) {
    return this.#mcp.listTools(serviceId);
  }

  async callTool(serviceId: string, mcpName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    return this.#mcp.callTool(serviceId, mcpName, args, signal);
  }

  listViews(): ConnectorView[] {
    return VISIBLE_CONNECTOR_CATALOG.map((spec) => this.view(spec.id));
  }

  view(connectorId: string): ConnectorView {
    const spec = catalogService(connectorId);
    if (!spec || !spec.uiVisible) throw new HttpError(404, '找不到该连接器。');
    if (spec.id === 'github') {
      const account = this.#store.connectors.getAccount('github');
      const service = this.#store.connectors.getService('github');
      const connection: ConnectorStatus = account && service
        ? { status: service.message ? 'error' : 'connected', accountLabel: account.label, checkedAt: service.checkedAt, message: service.message }
        : { status: 'disconnected' };
      return connectorView.parse({
        id: spec.id,
        providerId: spec.providerId,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        featured: spec.featured,
        icon: spec.icon,
        configured: true,
        interactionMode: spec.interactionMode,
        connection,
        tools: spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
        supportsTokenAuth: spec.supportsTokenAuth,
      });
    }

    if (spec.id === 'slack') {
      const account = this.#store.connectors.getAccount('slack');
      const service = this.#store.connectors.getService('slack');
      const configured = this.slackOAuth !== undefined;
      const message = !configured ? slackOAuthNotConfigured : service?.message ?? '';
      const connection: ConnectorStatus = account && service
        ? { status: message ? 'error' : 'connected', accountLabel: account.label, checkedAt: service.checkedAt, message }
        : { status: 'disconnected' };
      return connectorView.parse({
        id: spec.id,
        providerId: spec.providerId,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        featured: spec.featured,
        icon: spec.icon,
        configured,
        ...(configured ? {} : { unavailableReason: slackOAuthNotConfigured }),
        interactionMode: spec.interactionMode,
        connection,
        tools: spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
        supportsTokenAuth: spec.supportsTokenAuth,
      });
    }

    if (spec.id === 'feishu') {
      const configured = this.feishuOAuth !== undefined;
      const account = this.#store.connectors.getAccount('feishu');
      const service = this.#store.connectors.getService('feishu');
      const connection: ConnectorStatus = account && service
        ? {
          status: !configured || service.message ? 'error' : 'connected',
          accountLabel: account.label,
          checkedAt: service.checkedAt,
          message: !configured ? feishuOAuthNotConfigured : service.message,
        }
        : { status: 'disconnected' };
      return connectorView.parse({
        id: spec.id,
        providerId: spec.providerId,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        featured: spec.featured,
        icon: spec.icon,
        configured,
        ...(configured ? {} : { unavailableReason: feishuOAuthNotConfigured }),
        interactionMode: spec.interactionMode,
        connection,
        tools: spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
        supportsTokenAuth: spec.supportsTokenAuth,
      });
    }

    if (spec.id === 'figma') {
      const account = this.#store.connectors.getAccount('figma');
      const service = this.#store.connectors.getService('figma');
      const configured = this.figmaOAuth !== undefined;
      const message = !configured && service ? figmaOAuthNotConfigured : service?.message ?? '';
      const connection: ConnectorStatus = account && service
        ? { status: message ? 'error' : 'connected', accountLabel: account.label, checkedAt: service.checkedAt, message }
        : { status: 'disconnected' };
      return connectorView.parse({
        id: spec.id,
        providerId: spec.providerId,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        featured: spec.featured,
        icon: spec.icon,
        configured,
        ...(configured ? {} : { unavailableReason: figmaOAuthNotConfigured }),
        interactionMode: spec.interactionMode,
        connection,
        tools: spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
        supportsTokenAuth: spec.supportsTokenAuth,
      });
    }

    const googleServiceStatus = (name: GoogleService): ConnectorStatus => {
      const account = this.#store.connectors.getAccount('google');
      const service = this.#store.connectors.getService(name);
      if (!account || !service) return { status: 'disconnected' };
      const message = !this.googleOAuth
        ? googleOAuthNotConfigured
        : name === 'gmailSend' && !this.#mailEnabled
          ? '此实例未启用 Gmail 发信审批。'
          : service.message;
      return { status: message ? 'error' : 'connected', accountLabel: account.label, checkedAt: service.checkedAt, message };
    };

    const configured = this.googleOAuth !== undefined;
    if (spec.id === 'gmail') {
      const readStatus = googleServiceStatus('gmail');
      const sendStatus = googleServiceStatus('gmailSend');
      const connection = readStatus.status !== 'disconnected' ? readStatus : sendStatus;
      const capabilities = [
        { id: 'gmail', status: readStatus },
        ...(this.#mailEnabled || sendStatus.status !== 'disconnected' ? [{ id: 'gmailSend', status: sendStatus }] : []),
      ];
      return connectorView.parse({
        id: spec.id,
        providerId: spec.providerId,
        name: spec.name,
        description: spec.description,
        category: spec.category,
        featured: spec.featured,
        icon: spec.icon,
        configured,
        ...(configured ? {} : { unavailableReason: googleOAuthNotConfigured }),
        interactionMode: spec.interactionMode,
        connection,
        capabilities,
        tools: [
          ...spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
          ...(this.#mailEnabled ? [{ name: 'propose_email', mode: 'write' as const, description: '提交待人工审批的纯文本邮件草稿' }] : []),
        ],
        supportsTokenAuth: spec.supportsTokenAuth,
        mailApprovalAvailable: this.#mailEnabled,
      });
    }

    return connectorView.parse({
      id: spec.id,
      providerId: spec.providerId,
      name: spec.name,
      description: spec.description,
      category: spec.category,
      featured: spec.featured,
      icon: spec.icon,
      configured,
      ...(configured ? {} : { unavailableReason: googleOAuthNotConfigured }),
      interactionMode: spec.interactionMode,
      connection: googleServiceStatus(spec.id),
      tools: spec.tools.map((tool) => ({ name: tool.haloName, mode: tool.mode, description: tool.summary })),
      supportsTokenAuth: spec.supportsTokenAuth,
    });
  }

  // --- Authorization lifecycle ---

  beginAuthorize(connectorId: string, origin: string, body?: unknown): AuthorizeResult {
    const spec = catalogService(connectorId);
    if (!spec) throw new HttpError(404, '找不到该连接器。');

    if (spec.providerId === 'github') {
      if (this.githubRegistration.origin !== origin) {
        throw new HttpError(400, '请使用配置的 Halo 地址连接 GitHub。');
      }
      const generation = ++this.#githubGeneration;
      if (!this.#githubOAuth) return this.githubRegistration.begin(generation);
      if (this.#githubApp && !this.#githubApp.installed) return this.githubRegistration.install(this.#githubApp.slug, generation);
      return { kind: 'redirect', ...this.#githubOAuth.begin(generation) };
    }

    if (spec.providerId === 'slack') {
      if (!this.slackOAuth) throw new HttpError(503, slackOAuthNotConfigured);
      if (new URL(this.slackOAuth.config.callbackUrl).origin !== origin) {
        throw new HttpError(400, '请使用配置的 Halo 地址连接 Slack。');
      }
      return { kind: 'redirect', ...this.slackOAuth.begin(++this.#slackGeneration) };
    }

    if (spec.providerId === 'figma') {
      if (!this.figmaOAuth) throw new HttpError(503, figmaOAuthNotConfigured);
      if (new URL(this.figmaOAuth.config.callbackUrl).origin !== origin) {
        throw new HttpError(400, '请使用配置的 Halo 地址连接 Figma。');
      }
      const generation = ++this.#figmaGeneration;
      return { kind: 'redirect', ...this.figmaOAuth.begin(generation) };
    }

    if (spec.providerId === 'feishu') {
      if (!this.feishuOAuth) throw new HttpError(503, feishuOAuthNotConfigured);
      if (new URL(this.feishuOAuth.config.callbackUrl).origin !== origin) {
        throw new HttpError(400, '请使用配置的 Halo 地址连接飞书。');
      }
      const generation = ++this.#feishuGeneration;
      return { kind: 'redirect', ...this.feishuOAuth.begin(generation) };
    }

    if (!this.googleOAuth) throw new HttpError(503, googleOAuthNotConfigured);
    if (new URL(this.googleOAuth.config.callbackUrl).origin !== origin) {
      throw new HttpError(400, '请使用配置的 Halo 地址连接 Google。');
    }
    const parsed = connectorAuthorizeRequest.parse(body);
    let selection: GoogleService | readonly GmailPermission[];
    let chooseOnGoogle = false;
    if (parsed?.gmailPermissions) {
      selection = parsed.gmailPermissions;
    } else if (parsed?.service) {
      selection = parsed.service;
      chooseOnGoogle = parsed.service === 'gmail' && parsed.granular === true;
    } else if (spec.id === 'gmail') {
      selection = 'gmail';
      chooseOnGoogle = parsed?.granular ?? true;
    } else if (spec.id === 'gmailSend' || spec.id === 'calendar' || spec.id === 'drive' || spec.id === 'docs' || spec.id === 'sheets') {
      selection = spec.id;
    } else {
      throw new HttpError(404, '找不到该连接器。');
    }
    return this.#beginGoogleAuthorization(selection, chooseOnGoogle);
  }

  #beginGoogleAuthorization(selection: GoogleService | readonly GmailPermission[], chooseOnGoogle = false): AuthorizeResult {
    if (!this.googleOAuth) throw new HttpError(503, googleOAuthNotConfigured);
    const granularGmail = chooseOnGoogle && this.#mailEnabled;
    const selected: readonly GoogleService[] = granularGmail ? gmailServices : typeof selection === 'string' ? [selection] : selection;
    const sending = selected.includes('gmailSend');
    if (sending && !this.#mailEnabled) throw new HttpError(403, '此实例未启用 Gmail 发信。');
    if (this.#googleRevoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    if (sending && !this.protectsSendCredentials() && this.#store.activeRuns().length) {
      throw new HttpError(409, '请先等待或停止正在执行的任务，再连接 Gmail 发信。');
    }
    const account = this.#store.connectors.getAccount('google');
    const existingServices = new Set(this.#store.connectors.listServices('google').map((item) => item.serviceId));
    const replaceGmail = granularGmail || typeof selection !== 'string';
    const enabled = googleServicesAvailable.filter((name) => existingServices.has(name));
    const requested = googleServicesAvailable.filter(
      (name) => selected.includes(name) || (enabled.includes(name) && (!replaceGmail || !isGmailPermission(name))),
    );
    const authorization = this.googleOAuth.begin(
      selected,
      replaceGmail,
      granularGmail,
      ++this.#googleGeneration,
      requested.flatMap((name) => googleScopes[name]),
      enabled.length ? account?.label : undefined,
    );
    this.#googleAuthorizationState = authorization.state;
    // Cover the consent window plus bounded token exchange and account lookup.
    this.#googleProtectUntil = sending ? Date.now() + 11 * 60_000 : 0;
    return { kind: 'popup', ...authorization };
  }

  cancelAuthorization(connectorId: string, state: string): void {
    const spec = catalogService(connectorId);
    if (!spec) throw new HttpError(404, '找不到该连接器。');
    if (spec.providerId !== 'google') return;
    if (this.#googleAuthorizationState !== state) return;
    this.#googleGeneration += 1;
    this.#googleAuthorizationState = undefined;
    this.#googleProtectUntil = 0;
    this.googleOAuth?.cancel(state);
  }

  async connectWithToken(connectorId: string, input: unknown): Promise<ConnectorView> {
    const spec = catalogService(connectorId);
    if (!spec || !spec.supportsTokenAuth) throw new HttpError(400, '该连接器不支持手动令牌连接。');
    const { token } = connectorTokenInput.parse(input);
    const generation = ++this.#githubGeneration;
    const account = await githubApiRequest('/user', token, githubUser);
    if (generation !== this.#githubGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const now = Date.now();
    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'github',
        accountKey: 'default',
        subject: account.login,
        label: account.login,
        encryptedCredential: this.#credentials.encrypt(token),
        metadata: { authKind: 'pat' },
        updatedAt: now,
      },
      [{
        serviceId: 'github',
        providerId: 'github',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      }],
      [],
      ['github'],
    );
    return this.view('github');
  }

  async completeGitHubRegistration(query: unknown, cookies: string | undefined) {
    const { app, generation } = await this.githubRegistration.complete(query, cookies);
    if (this.#githubOAuth || generation !== this.#githubGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    this.#store.connectors.saveApp('github', this.#credentials.encrypt(JSON.stringify(app)));
    this.#githubApp = app;
    this.#githubOAuth = new GitHubOAuth(app);
    return this.githubRegistration.install(app.slug, generation);
  }

  completeGitHubInstallation(query: unknown, cookies: string | undefined) {
    const generation = this.githubRegistration.installed(query, cookies);
    if (!this.#githubOAuth || !this.#githubApp || generation !== this.#githubGeneration) {
      throw new HttpError(409, '连接操作已被新的操作取代。');
    }
    const app = { ...this.#githubApp, installed: true };
    this.#store.connectors.saveApp('github', this.#credentials.encrypt(JSON.stringify(app)));
    this.#githubApp = app;
    return this.#githubOAuth.begin(generation);
  }

  async completeGitHubAuthorization(query: unknown, cookies: string | undefined): Promise<void> {
    if (!this.#githubOAuth) throw new HttpError(503, 'GitHub 网页授权尚未配置，请联系部署者。');
    const { credential, generation } = await this.#githubOAuth.complete(query, cookies);
    if (generation !== this.#githubGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const token = typeof credential === 'string' ? credential : credential.accessToken;
    const account = await githubApiRequest('/user', token, githubUser);
    if (generation !== this.#githubGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const now = Date.now();
    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'github',
        accountKey: 'default',
        subject: account.login,
        label: account.login,
        encryptedCredential: this.#credentials.encrypt(typeof credential === 'string' ? credential : JSON.stringify(credential)),
        metadata: { authKind: 'oauth' },
        updatedAt: now,
      },
      [{
        serviceId: 'github',
        providerId: 'github',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      }],
      [],
      ['github'],
    );
  }

  async completeGoogleAuthorization(query: unknown, cookies: string | undefined): Promise<string | undefined> {
    if (!this.googleOAuth) throw new HttpError(503, googleOAuthNotConfigured);
    const oauth = this.googleOAuth;
    const { token, services: requested, replaceGmail, granularGmail, generation } = await oauth.complete(query, cookies);
    if (generation !== this.#googleGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    // Resolve identity through Google's authenticated endpoint; never trust an unverified ID-token payload.
    const identity = await googleApiRequest('https://openidconnect.googleapis.com/v1/userinfo', token.access_token, googleAccountInfo);
    if (generation !== this.#googleGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');

    const savedAccount = this.#store.connectors.getAccount('google');
    const savedServices = new Map(this.#store.connectors.listServices('google').map((item) => [item.serviceId, item]));
    const sameAccount = savedAccount?.subject === identity.sub ? savedAccount : undefined;
    if (!sameAccount && savedServices.size > 0) {
      throw new HttpError(409, '请使用已连接的 Google 账号，更换账号前请断开所有 Google 服务。');
    }

    let previous: z.infer<typeof googleCredential> | undefined;
    if (sameAccount) {
      try {
        previous = googleCredential.parse(JSON.parse(this.#credentials.decrypt(sameAccount.encryptedCredential)));
      } catch {
        previous = undefined;
      }
    }
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? [];
    const granted = (name: GoogleService) => googleScopes[name].every((scope) => scopes.includes(scope));
    const selected = granularGmail ? requested.filter(granted) : requested;
    if (selected.length === 0) throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');

    const sendCapable = grantsGmailSend(scopes)
      || previous?.sendCapable === true
      || grantsGmailSend(previous?.scopes ?? [])
      || sameAccount?.metadata.sendCapable === true;
    if (sendCapable && !this.protectsSendCredentials()) throw new HttpError(403, '请从 Gmail 权限设置中单独授权发信。');

    const disabled = replaceGmail ? gmailServices.filter((name) => !selected.includes(name) && savedServices.has(name)) : [];
    for (const name of googleServicesAvailable) {
      if ((selected.includes(name) || (savedServices.has(name) && !disabled.includes(name as GmailPermission))) && !granted(name)) {
        throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');
      }
    }

    const refreshToken = token.refresh_token ?? (previous?.clientId === oauth.config.clientId ? previous.refreshToken : undefined);
    if (!refreshToken) throw new HttpError(401, 'Google 未返回离线访问凭据，请重新授权。');

    const credential = googleCredential.parse({
      accessToken: token.access_token,
      refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000,
      scopes,
      clientId: oauth.config.clientId,
      sendCapable,
      refreshExpiresAt: token.refresh_token_expires_in
        ? Date.now() + token.refresh_token_expires_in * 1000
        : token.refresh_token
          ? null
          : previous?.refreshExpiresAt ?? null,
    });

    const reviewToken = selected.includes('gmailSend') ? randomBytes(32).toString('base64url') : undefined;
    const now = Date.now();
    const toSave = [];
    const invalidated: GoogleService[] = [...disabled];

    for (const name of selected) {
      const existing = savedServices.get(name);
      const sameSend = name === 'gmailSend' && sameAccount?.label === identity.email && existing;
      toSave.push({
        serviceId: name,
        providerId: 'google',
        accountKey: 'default',
        revision: sameSend ? existing.revision : randomUUID(),
        checkedAt: now,
        message: '',
        state: name === 'gmailSend' && reviewToken
          ? { reviewer: { digest: digest(reviewToken), expiresAt: now + reviewLifetime * 1000 } }
          : {},
      });
      if (!sameSend && name !== 'gmailSend') invalidated.push(name);
      if (name === 'gmailSend' && existing && !sameSend) invalidated.push(name);
    }

    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'google',
        accountKey: 'default',
        subject: identity.sub,
        label: identity.email,
        encryptedCredential: this.#credentials.encrypt(JSON.stringify(credential)),
        metadata: { sendCapable },
        updatedAt: now,
      },
      toSave,
      disabled,
      invalidated,
    );

    this.#googleAuthorizationState = undefined;
    this.#googleProtectUntil = 0;
    return reviewToken ? oauth.reviewCookie(reviewToken, reviewLifetime) : undefined;
  }

  async completeSlackAuthorization(query: unknown, cookies: string | undefined): Promise<void> {
    if (!this.slackOAuth) throw new HttpError(503, slackOAuthNotConfigured);
    const { credential, teamName, generation } = await this.slackOAuth.complete(query, cookies);
    if (generation !== this.#slackGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const identity = await slackApiRequest('auth.test', credential.accessToken, slackAuthTest, { method: 'POST' });
    if (generation !== this.#slackGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const resolvedTeam = identity.team ?? teamName;
    const resolvedUser = identity.user;
    const label = resolvedTeam && resolvedUser
      ? `${resolvedTeam} (${resolvedUser})`
      : resolvedTeam || resolvedUser || `${identity.team_id}:${identity.user_id}`;
    const savedCredential = slackCredential.parse({
      ...credential,
      teamId: identity.team_id,
      userId: identity.user_id,
    });
    const now = Date.now();
    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'slack',
        accountKey: 'default',
        subject: `${identity.team_id}:${identity.user_id}`,
        label,
        encryptedCredential: this.#credentials.encrypt(JSON.stringify(savedCredential)),
        metadata: {
          teamId: identity.team_id,
          userId: identity.user_id,
          ...(resolvedTeam ? { teamName: resolvedTeam } : {}),
          ...(resolvedUser ? { userName: resolvedUser } : {}),
        },
        updatedAt: now,
      },
      [{
        serviceId: 'slack',
        providerId: 'slack',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      }],
      [],
      ['slack'],
    );
  }

  async completeFigmaAuthorization(query: unknown, cookies: string | undefined): Promise<void> {
    if (!this.figmaOAuth) throw new HttpError(503, figmaOAuthNotConfigured);
    const oauth = this.figmaOAuth;
    const { token, generation } = await oauth.complete(query, cookies);
    if (generation !== this.#figmaGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const account = await figmaApiRequest('/v1/me', token.access_token, figmaUser);
    if (generation !== this.#figmaGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const label = account.handle?.trim() || account.email?.trim() || account.id;
    const credential = figmaCredential.parse({
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: Date.now() + token.expires_in * 1000,
      clientId: oauth.config.clientId,
    });
    const now = Date.now();
    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'figma',
        accountKey: 'default',
        subject: account.id,
        label,
        encryptedCredential: this.#credentials.encrypt(JSON.stringify(credential)),
        metadata: { authKind: 'oauth' },
        updatedAt: now,
      },
      [{
        serviceId: 'figma',
        providerId: 'figma',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      }],
      [],
      ['figma'],
    );
  }

  async completeFeishuAuthorization(query: unknown, cookies: string | undefined): Promise<void> {
    if (!this.feishuOAuth) throw new HttpError(503, feishuOAuthNotConfigured);
    const oauth = this.feishuOAuth;
    const { token, generation } = await oauth.complete(query, cookies);
    if (generation !== this.#feishuGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    if (!token.refreshToken) throw new HttpError(401, '飞书未返回离线访问凭据，请重新授权。');
    const identity = await feishuApiRequest('/open-apis/authen/v1/user_info', token.accessToken, feishuUserInfo);
    if (generation !== this.#feishuGeneration) throw new HttpError(409, '连接操作已被新的操作取代。');
    const accountLabel = identity.name?.trim() || identity.email?.trim() || identity.en_name?.trim() || identity.open_id;
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? [];
    const now = Date.now();
    const credential = feishuCredential.parse({
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: now + token.expiresIn * 1000,
      refreshExpiresAt: token.refreshExpiresIn ? now + token.refreshExpiresIn * 1000 : null,
      scopes,
      appId: oauth.config.appId,
    });
    this.#store.connectors.saveAccountAndServices(
      {
        providerId: 'feishu',
        accountKey: 'default',
        subject: identity.open_id,
        label: accountLabel,
        encryptedCredential: this.#credentials.encrypt(JSON.stringify(credential)),
        metadata: { authKind: 'oauth' },
        updatedAt: now,
      },
      [{
        serviceId: 'feishu',
        providerId: 'feishu',
        accountKey: 'default',
        revision: randomUUID(),
        checkedAt: now,
        message: '',
        state: {},
      }],
      [],
      ['feishu'],
    );
  }

  // --- Disconnect / Check ---

  disconnectService(connectorId: string): ConnectorView {
    const spec = catalogService(connectorId);
    if (!spec) throw new HttpError(404, '找不到该连接器。');
    if (spec.id === 'github') {
      this.#githubGeneration += 1;
      this.#store.connectors.deleteAccount('github');
      return this.view('github');
    }
    if (spec.id === 'slack') {
      this.#slackGeneration += 1;
      this.#store.connectors.deleteAccount('slack');
      return this.view('slack');
    }
    if (spec.id === 'figma') {
      this.#figmaGeneration += 1;
      this.#store.connectors.deleteAccount('figma');
      return this.view('figma');
    }
    if (spec.id === 'feishu') {
      this.#feishuGeneration += 1;
      this.#store.connectors.deleteAccount('feishu');
      return this.view('feishu');
    }
    this.#googleGeneration += 1;
    this.#googleAuthorizationState = undefined;
    this.#googleProtectUntil = 0;
    const targets: GoogleService[] = spec.id === 'gmail' ? ['gmail', 'gmailSend'] : [spec.id];
    this.#store.connectors.deleteServices(targets);
    return this.view(spec.id === 'gmailSend' ? 'gmail' : spec.id);
  }

  async disconnectProvider(providerId: string): Promise<ConnectorView[]> {
    if (providerId === 'github') {
      this.disconnectService('github');
      return this.listViews();
    }
    if (providerId === 'slack') {
      this.disconnectService('slack');
      return this.listViews();
    }
    if (providerId === 'figma') {
      this.disconnectService('figma');
      return this.listViews();
    }
    if (providerId === 'feishu') {
      this.disconnectService('feishu');
      return this.listViews();
    }
    if (providerId !== 'google') throw new HttpError(404, '找不到该服务提供商。');
    if (this.#googleRevoking) throw new HttpError(409, '正在撤销 Google 授权，请稍后重试。');
    this.#googleGeneration += 1;
    this.#googleAuthorizationState = undefined;
    this.#googleProtectUntil = 0;
    this.#store.connectors.deleteServices(googleServicesAvailable);
    const saved = this.#store.connectors.getAccount('google');
    if (!saved) return this.listViews();
    this.#googleRevoking = true;
    try {
      let credential: z.infer<typeof googleCredential>;
      try {
        credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      } catch {
        // Local credential is unreadable (e.g. connector.key missing or rotated); remove local record so user can reconnect.
        this.#store.connectors.deleteAccount('google');
        return this.listViews();
      }
      const response = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: credential.refreshToken }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      const alreadyRevoked = response.status === 400
        && z.object({ error: z.literal('invalid_token') }).safeParse(await readBoundedJson(response, oauthMaxBytes)).success;
      if (response.status !== 400) await response.body?.cancel();
      if (!response.ok && !alreadyRevoked) throw new Error('Revocation failed');
      this.#store.connectors.deleteAccount('google');
      return this.listViews();
    } catch {
      throw new HttpError(502, 'Google 授权撤销失败，服务已停用，请重试或在 Google 账号设置中撤销。');
    } finally {
      this.#googleRevoking = false;
    }
  }

  async check(connectorId: string): Promise<ConnectorView> {
    const spec = catalogService(connectorId);
    if (!spec) throw new HttpError(404, '找不到该连接器。');
    if (spec.id === 'github') {
      await this.#checkAccessToken('github', (token) => githubApiRequest('/user', token, githubUser));
      return this.view('github');
    }
    if (spec.id === 'slack') {
      await this.#checkAccessToken('slack', (token) => slackApiRequest('auth.test', token, slackAuthTest, { method: 'POST' }));
      return this.view('slack');
    }
    if (spec.id === 'figma') {
      await this.#checkAccessToken('figma', (token) => figmaApiRequest('/v1/me', token, figmaUser));
      return this.view('figma');
    }
    if (spec.id === 'feishu') {
      await this.#checkAccessToken('feishu', (token) => feishuApiRequest('/open-apis/authen/v1/user_info', token, feishuUserInfo));
      return this.view('feishu');
    }
    if (spec.id === 'gmailSend') {
      await this.mailToken(this.mailSender());
      return this.view('gmail');
    }
    if (spec.id === 'gmail') {
      const hasRead = this.serviceRevision('gmail') !== null;
      const hasSend = this.serviceRevision('gmailSend') !== null;
      if (!hasRead && hasSend) {
        await this.mailToken(this.mailSender());
        return this.view('gmail');
      }
      await this.#checkAccessToken('gmail', (token) =>
        googleApiRequest('https://gmail.googleapis.com/gmail/v1/users/me/profile', token, z.object({ emailAddress: z.email() })).then(() => undefined));
      if (hasSend && this.#mailEnabled) await this.mailToken(this.mailSender());
      return this.view('gmail');
    }
    if (spec.id === 'calendar') {
      await this.#checkAccessToken('calendar', (token) =>
        googleApiRequest('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=1', token, z.object({ items: z.unknown().array().optional() })).then(() => undefined));
      return this.view('calendar');
    }
    if (spec.id === 'drive') {
      await this.#checkAccessToken('drive', (token) =>
        googleApiRequest('https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)', token, z.object({ files: z.unknown().array().optional() })).then(() => undefined));
      return this.view('drive');
    }
    if (spec.id === 'docs' || spec.id === 'sheets') {
      await this.#checkAccessToken(spec.id, (token) =>
        googleApiRequest('https://openidconnect.googleapis.com/v1/userinfo', token, googleAccountInfo).then(() => undefined));
      return this.view(spec.id);
    }
    throw new HttpError(404, '找不到该连接器。');
  }

  // --- Token supply & refresh ---

  #checkAccessToken<T>(serviceId: string, action: (token: string) => Promise<T>) {
    return this.withAccessToken(serviceId, action, 'check');
  }

  async withAccessToken<T>(serviceId: string, action: (token: string) => Promise<T>, purpose: 'tool' | 'check' = 'tool'): Promise<T> {
    if (serviceId === 'github') return this.#withGitHubToken(action, purpose);
    if (serviceId === 'slack') return this.#withSlackToken(action, purpose);
    if (serviceId === 'figma') return this.#withFigmaToken(action, purpose);
    if (serviceId === 'feishu') return this.#withFeishuToken(action, purpose);
    if (serviceId === 'gmail' || serviceId === 'calendar' || serviceId === 'drive' || serviceId === 'docs' || serviceId === 'sheets') {
      return this.#withGoogleToken(serviceId, action, purpose);
    }
    throw new HttpError(404, '找不到该连接器服务。');
  }

  async #withSlackToken<T>(action: (token: string) => Promise<T>, purpose: 'tool' | 'check'): Promise<T> {
    const initialService = required(this.#store.connectors.getService('slack'), '请先在设置中连接 Slack。');
    const revision = initialService.revision;
    const updateStatus = (message: string) => {
      const current = this.#store.connectors.getService('slack');
      if (current?.revision === revision) {
        this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
      }
    };
    let tokenReady = false;
    try {
      const token = await this.#currentSlackToken();
      if (this.serviceRevision('slack') !== revision) throw new HttpError(409, 'Slack 连接已更改，请重试。');
      tokenReady = true;
      const result = await action(token);
      if (this.serviceRevision('slack') !== revision) throw new HttpError(409, 'Slack 连接已更改，请重试。');
      if (purpose === 'check') updateStatus('');
      return result;
    } catch (error) {
      if (shouldReportFailure(purpose, tokenReady, error)) updateStatus(error instanceof HttpError ? error.message : 'Slack 操作失败。');
      throw error;
    }
  }

  async #currentSlackToken(): Promise<string> {
    const saved = required(this.#store.connectors.getAccount('slack'), '请先在设置中连接 Slack。');
    const credential = slackCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!this.slackOAuth || credential.clientId !== this.slackOAuth.config.clientId) {
      throw new HttpError(401, 'Slack 授权配置已更改，请重新连接。');
    }
    if (credential.expiresAt === null || credential.expiresAt > Date.now() + 60_000) return credential.accessToken;
    if (this.#slackRefresh?.encryptedCredential === saved.encryptedCredential) return this.#slackRefresh.promise;
    const promise = this.#refreshSlackToken(saved.encryptedCredential, credential);
    this.#slackRefresh = { encryptedCredential: saved.encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#slackRefresh?.promise === promise) this.#slackRefresh = undefined; }
  }

  async #refreshSlackToken(encryptedCredential: string, credential: z.infer<typeof slackCredential>): Promise<string> {
    if (!this.slackOAuth || !credential.refreshToken) {
      throw new HttpError(401, 'Slack 授权已过期，请重新连接。');
    }
    const refreshed = await this.slackOAuth.refresh(credential.refreshToken);
    const saved = this.#store.connectors.getAccount('slack');
    if (!saved || saved.encryptedCredential !== encryptedCredential) {
      throw new HttpError(409, 'Slack 连接已更改，请重试。');
    }
    const next = slackCredential.parse({
      ...credential,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? credential.refreshToken,
      expiresAt: refreshed.expiresAt,
      scopes: refreshed.scopes ?? credential.scopes,
    });
    this.#store.connectors.saveAccount({
      ...saved,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(next)),
      updatedAt: Date.now(),
    });
    return next.accessToken;
  }

  async #withFigmaToken<T>(action: (token: string) => Promise<T>, purpose: 'tool' | 'check'): Promise<T> {
    const initialService = required(this.#store.connectors.getService('figma'), '请先在设置中连接 Figma。');
    const revision = initialService.revision;
    const updateStatus = (message: string) => {
      const current = this.#store.connectors.getService('figma');
      if (current?.revision === revision) {
        this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
      }
    };
    let tokenReady = false;
    try {
      const token = await this.#currentFigmaToken();
      if (this.serviceRevision('figma') !== revision) throw new HttpError(409, 'Figma 连接已更改，请重试。');
      tokenReady = true;
      const result = await action(token);
      if (this.serviceRevision('figma') !== revision) throw new HttpError(409, 'Figma 连接已更改，请重试。');
      if (purpose === 'check') updateStatus('');
      return result;
    } catch (error) {
      if (shouldReportFailure(purpose, tokenReady, error)) updateStatus(error instanceof HttpError ? error.message : 'Figma 请求失败。');
      throw error;
    }
  }

  async #currentFigmaToken(): Promise<string> {
    const saved = required(this.#store.connectors.getAccount('figma'), '请先在设置中连接 Figma。');
    const credential = figmaCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!this.figmaOAuth || credential.clientId !== this.figmaOAuth.config.clientId) {
      throw new HttpError(401, 'Figma 授权配置已更改，请重新连接。');
    }
    if (credential.expiresAt > Date.now() + 60_000) return credential.accessToken;
    if (this.#figmaRefresh?.encryptedCredential === saved.encryptedCredential) return this.#figmaRefresh.promise;
    const promise = this.#refreshFigmaToken(saved.encryptedCredential, credential);
    this.#figmaRefresh = { encryptedCredential: saved.encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#figmaRefresh?.promise === promise) this.#figmaRefresh = undefined; }
  }

  async #refreshFigmaToken(encryptedCredential: string, credential: z.infer<typeof figmaCredential>): Promise<string> {
    if (!this.figmaOAuth) throw new HttpError(401, 'Figma 授权已失效，请重新连接。');
    const token = await this.figmaOAuth.exchange({
      grant_type: 'refresh_token',
      refresh_token: credential.refreshToken,
    });
    const saved = this.#store.connectors.getAccount('figma');
    if (!saved || saved.encryptedCredential !== encryptedCredential) throw new HttpError(409, 'Figma 连接已更改，请重试。');
    const next = figmaCredential.parse({
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? credential.refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000,
      clientId: credential.clientId,
    });
    this.#store.connectors.saveAccount({
      ...saved,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(next)),
      updatedAt: Date.now(),
    });
    return next.accessToken;
  }

  async #withGitHubToken<T>(action: (token: string) => Promise<T>, purpose: 'tool' | 'check'): Promise<T> {
    const initialAccount = required(this.#store.connectors.getAccount('github'), '请先在设置中连接 GitHub。');
    const initialService = required(this.#store.connectors.getService('github'), '请先在设置中连接 GitHub。');
    const revision = initialService.revision;
    const updateStatus = (message: string) => {
      const current = this.#store.connectors.getService('github');
      if (current?.revision === revision) {
        this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
      }
    };
    let tokenReady = false;
    try {
      const encryptedCredential = await this.#currentGitHubCredential(initialAccount.encryptedCredential);
      if (this.serviceRevision('github') !== revision) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
      const decrypted = this.#credentials.decrypt(encryptedCredential);
      const token = decrypted.startsWith('{') ? refreshableCredential.parse(JSON.parse(decrypted)).accessToken : decrypted;
      tokenReady = true;
      const result = await action(token);
      if (this.serviceRevision('github') !== revision) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
      if (purpose === 'check') updateStatus('');
      return result;
    } catch (error) {
      if (shouldReportFailure(purpose, tokenReady, error)) updateStatus(error instanceof HttpError ? error.message : 'GitHub 读取失败。');
      throw error;
    }
  }

  async #currentGitHubCredential(encryptedCredential: string): Promise<string> {
    const decrypted = this.#credentials.decrypt(encryptedCredential);
    if (!decrypted.startsWith('{')) return encryptedCredential;
    const credential = refreshableCredential.parse(JSON.parse(decrypted));
    if (credential.expiresAt > Date.now() + 60_000) return encryptedCredential;
    if (this.#githubRefresh?.encryptedCredential === encryptedCredential) return this.#githubRefresh.promise;
    const promise = this.#refreshGitHubCredential(encryptedCredential, credential);
    this.#githubRefresh = { encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#githubRefresh?.promise === promise) this.#githubRefresh = undefined; }
  }

  async #refreshGitHubCredential(encryptedCredential: string, credential: z.infer<typeof refreshableCredential>): Promise<string> {
    if (!this.#githubOAuth || credential.refreshExpiresAt <= Date.now()) {
      throw new HttpError(401, 'GitHub 授权已过期，请重新连接。');
    }
    const next = await this.#githubOAuth.exchange({ grant_type: 'refresh_token', refresh_token: credential.refreshToken });
    const saved = this.#store.connectors.getAccount('github');
    if (saved?.encryptedCredential !== encryptedCredential) throw new HttpError(409, 'GitHub 连接已更改，请重试。');
    const encrypted = this.#credentials.encrypt(typeof next === 'string' ? next : JSON.stringify(next));
    this.#store.connectors.saveAccount({ ...saved, encryptedCredential: encrypted, updatedAt: Date.now() });
    return encrypted;
  }

  async #withGoogleToken<T>(service: GoogleMcpService, action: (token: string) => Promise<T>, purpose: 'tool' | 'check'): Promise<T> {
    const revision = this.serviceRevision(service);
    if (!revision) throw new HttpError(409, '请先在设置中连接所需 Google 服务。');
    const updateStatus = (message: string) => {
      const current = this.#store.connectors.getService(service);
      if (current?.revision === revision) {
        this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
      }
    };
    let tokenReady = false;
    try {
      const token = await this.#currentGoogleToken();
      if (this.serviceRevision(service) !== revision) throw new HttpError(409, 'Google 连接已更改，请重试。');
      const saved = required(this.#store.connectors.getAccount('google'));
      const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      if (!googleScopes[service].every((scope) => credential.scopes.includes(scope))) {
        throw new HttpError(403, 'Google 未授予所需权限，请重新连接并允许所选服务。');
      }
      tokenReady = true;
      const result = await action(token);
      if (this.serviceRevision(service) !== revision) throw new HttpError(409, 'Google 连接已更改，请重试。');
      if (purpose === 'check') updateStatus('');
      return result;
    } catch (error) {
      if (shouldReportFailure(purpose, tokenReady, error)) updateStatus(error instanceof HttpError ? error.message : 'Google 请求失败。');
      throw error;
    }
  }

  async #currentGoogleToken(): Promise<string> {
    const saved = required(this.#store.connectors.getAccount('google'), '请先在设置中连接 Google 服务。');
    const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!this.googleOAuth || credential.clientId !== this.googleOAuth.config.clientId) {
      throw new HttpError(401, 'Google 授权配置已更改，请重新连接。');
    }
    if (credential.expiresAt > Date.now() + 60_000) return credential.accessToken;
    if (this.#googleRefresh?.encryptedCredential === saved.encryptedCredential) return this.#googleRefresh.promise;
    const promise = this.#refreshGoogleToken(saved.encryptedCredential, credential);
    this.#googleRefresh = { encryptedCredential: saved.encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#googleRefresh?.promise === promise) this.#googleRefresh = undefined; }
  }

  async #refreshGoogleToken(encryptedCredential: string, credential: z.infer<typeof googleCredential>): Promise<string> {
    if (!this.googleOAuth || (credential.refreshExpiresAt !== null && credential.refreshExpiresAt <= Date.now())) {
      throw new HttpError(401, 'Google 授权已失效，请重新连接。');
    }
    const token = await this.googleOAuth.exchange({ grant_type: 'refresh_token', refresh_token: credential.refreshToken });
    const saved = this.#store.connectors.getAccount('google');
    if (!saved || saved.encryptedCredential !== encryptedCredential) throw new HttpError(409, 'Google 连接已更改，请重试。');
    const scopes = token.scope?.split(/\s+/).filter(Boolean) ?? credential.scopes;
    if (grantsGmailSend(scopes) && !this.protectsSendCredentials()) throw new HttpError(403, '请从 Gmail 权限设置中单独授权发信。');
    const next = {
      ...credential,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? credential.refreshToken,
      expiresAt: Date.now() + token.expires_in * 1000,
      scopes,
      refreshExpiresAt: token.refresh_token_expires_in
        ? Date.now() + token.refresh_token_expires_in * 1000
        : credential.refreshExpiresAt,
    };
    this.#store.connectors.saveAccount({
      ...saved,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(next)),
      updatedAt: Date.now(),
    });
    return next.accessToken;
  }

  async #withFeishuToken<T>(action: (token: string) => Promise<T>, purpose: 'tool' | 'check'): Promise<T> {
    const initialService = required(this.#store.connectors.getService('feishu'), '请先在设置中连接飞书。');
    const revision = initialService.revision;
    const updateStatus = (message: string) => {
      const current = this.#store.connectors.getService('feishu');
      if (current?.revision === revision) {
        this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
      }
    };
    let tokenReady = false;
    try {
      const token = await this.#currentFeishuToken();
      if (this.serviceRevision('feishu') !== revision) throw new HttpError(409, '飞书连接已更改，请重试。');
      tokenReady = true;
      const result = await action(token);
      if (this.serviceRevision('feishu') !== revision) throw new HttpError(409, '飞书连接已更改，请重试。');
      if (purpose === 'check') updateStatus('');
      return result;
    } catch (error) {
      if (shouldReportFailure(purpose, tokenReady, error)) updateStatus(error instanceof HttpError ? error.message : '飞书操作失败。');
      throw error;
    }
  }

  async #currentFeishuToken(): Promise<string> {
    const saved = required(this.#store.connectors.getAccount('feishu'), '请先在设置中连接飞书。');
    const credential = feishuCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!this.feishuOAuth || credential.appId !== this.feishuOAuth.config.appId) {
      throw new HttpError(401, '飞书授权配置已更改，请重新连接。');
    }
    if (credential.expiresAt > Date.now() + 60_000) return credential.accessToken;
    // Feishu refresh tokens are single-use: deduplicate concurrent refreshes in flight.
    if (this.#feishuRefresh?.encryptedCredential === saved.encryptedCredential) return this.#feishuRefresh.promise;
    const promise = this.#refreshFeishuToken(saved.encryptedCredential, credential);
    this.#feishuRefresh = { encryptedCredential: saved.encryptedCredential, promise };
    try { return await promise; }
    finally { if (this.#feishuRefresh?.promise === promise) this.#feishuRefresh = undefined; }
  }

  async #refreshFeishuToken(encryptedCredential: string, credential: z.infer<typeof feishuCredential>): Promise<string> {
    if (!this.feishuOAuth || (credential.refreshExpiresAt !== null && credential.refreshExpiresAt <= Date.now())) {
      throw new HttpError(401, '飞书授权已失效，请重新连接。');
    }
    const token = await this.feishuOAuth.exchange({
      grant_type: 'refresh_token',
      refresh_token: credential.refreshToken,
    });
    const saved = this.#store.connectors.getAccount('feishu');
    if (!saved || saved.encryptedCredential !== encryptedCredential) throw new HttpError(409, '飞书连接已更改，请重试。');
    if (!token.refreshToken) throw new HttpError(401, '飞书未返回新的刷新凭据，请重新连接。');
    const now = Date.now();
    const next = feishuCredential.parse({
      ...credential,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: now + token.expiresIn * 1000,
      scopes: token.scope?.split(/\s+/).filter(Boolean) ?? credential.scopes,
      refreshExpiresAt: token.refreshExpiresIn
        ? now + token.refreshExpiresIn * 1000
        : credential.refreshExpiresAt,
    });
    this.#store.connectors.saveAccount({
      ...saved,
      encryptedCredential: this.#credentials.encrypt(JSON.stringify(next)),
      updatedAt: now,
    });
    return next.accessToken;
  }

  // --- Mail draft / review / dispatch boundary ---

  protectsSendCredentials(): boolean {
    if (this.#googleProtectUntil > Date.now()) return true;
    const saved = this.#store.connectors.getAccount('google');
    if (!saved) return false;
    if (this.#store.connectors.getService('gmailSend')) return true;
    try {
      const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
      return credential.sendCapable === true || grantsGmailSend(credential.scopes);
    } catch {
      return true;
    }
  }

  canReviewMail(cookies: string | undefined): boolean {
    if (!this.#mailEnabled) return false;
    const state = this.#store.connectors.getService('gmailSend')?.state;
    const parsed = state ? reviewerState.safeParse(state) : undefined;
    const reviewer = parsed?.success ? parsed.data.reviewer : undefined;
    const token = this.googleOAuth?.reviewToken(cookies);
    return !!(reviewer && token && reviewer.expiresAt > Date.now()
      && timingSafeEqual(Buffer.from(reviewer.digest, 'hex'), Buffer.from(digest(token), 'hex')));
  }

  mailSender(): MailSender {
    const account = this.#store.connectors.getAccount('google');
    const gmail = this.#store.connectors.getService('gmail');
    const gmailSend = this.#store.connectors.getService('gmailSend');
    if (!account || (!gmail && !gmailSend)) throw new HttpError(409, '请先在设置中连接 Gmail。');
    return {
      from: account.label,
      account: account.subject,
      grant: this.#mailEnabled ? gmailSend?.revision ?? null : null,
    };
  }

  async mailToken(expected: MailSender): Promise<string> {
    const token = await this.#currentGoogleToken();
    const current = this.mailSender();
    if (!expected.grant || current.grant !== expected.grant || current.account !== expected.account || current.from !== expected.from) {
      throw new HttpError(409, 'Gmail 发信账号或授权已更改，请重新准备草稿。');
    }
    const saved = required(this.#store.connectors.getAccount('google'));
    const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
    if (!googleScopes.gmailSend.every((scope) => credential.scopes.includes(scope))) {
      throw new HttpError(403, '请重新授权 Gmail 发信。');
    }
    return token;
  }

  // --- Watch dedicated read channel (isolated from MCP health status) ---

  watchConnectorSnapshots(demo: boolean) {
    return this.#store.connectors.watchSnapshots(demo, this.googleOAuth !== undefined);
  }

  watchConnectorSnapshot(serviceId: WatchServiceId, demo = false): WatchConnectorSnapshot {
    return required(this.watchConnectorSnapshots(demo).get(serviceId));
  }

  markWatchAuthFailure(serviceId: WatchServiceId, expectedRevision: string, message: string): void {
    const current = this.#store.connectors.getService(serviceId);
    if (current && current.revision === expectedRevision) {
      this.#store.connectors.saveService({ ...current, checkedAt: Date.now(), message });
    }
  }

  async withWatchAccessToken<T>(
    serviceId: WatchServiceId,
    expected: { subject: string; serviceRevision: string },
    action: (token: string) => Promise<T>,
  ): Promise<T> {
    const verifyBinding = () => {
      const snapshot = this.watchConnectorSnapshot(serviceId);
      if (
        snapshot.permissionMode !== 'allow'
        || !snapshot.binding
        || snapshot.binding.subject !== expected.subject
        || snapshot.binding.serviceRevision !== expected.serviceRevision
      ) {
        throw new WatchSourceError({
          kind: 'transient',
          code: 'connection_changed',
          message: '连接状态或权限已更改。',
        });
      }
      return snapshot.binding;
    };

    verifyBinding();

    let token: string;
    try {
      if (serviceId === 'github') {
        const account = required(this.#store.connectors.getAccount('github'), '请先在设置中连接 GitHub。');
        const encryptedCredential = await this.#currentGitHubCredential(account.encryptedCredential);
        const decrypted = this.#credentials.decrypt(encryptedCredential);
        token = decrypted.startsWith('{') ? refreshableCredential.parse(JSON.parse(decrypted)).accessToken : decrypted;
      } else {
        token = await this.#currentGoogleToken();
        const saved = required(this.#store.connectors.getAccount('google'), '请先在设置中连接 Google 服务。');
        const credential = googleCredential.parse(JSON.parse(this.#credentials.decrypt(saved.encryptedCredential)));
        if (!googleScopes[serviceId].every((scope) => credential.scopes.includes(scope))) {
          throw new WatchSourceError({
            kind: 'auth_invalid',
            code: 'missing_scope',
            message: 'Google 未授予所需权限，请重新连接并允许所选服务。',
          });
        }
      }
    } catch (error) {
      if (error instanceof WatchSourceError) throw error;
      if (error instanceof HttpError) {
        if (error.statusCode === 401 || error.statusCode === 403) {
          throw new WatchSourceError({ kind: 'auth_invalid', code: 'auth_invalid', message: error.message });
        }
        if (error.statusCode === 429) {
          throw new WatchSourceError({ kind: 'rate_limited', code: 'rate_limited', message: error.message, retryAfterAt: Date.now() + 60_000 });
        }
        throw new WatchSourceError({ kind: 'transient', code: `http_${error.statusCode}`, message: error.message });
      }
      throw new WatchSourceError({ kind: 'transient', code: 'token_error', message: '无法获取服务访问凭据。' });
    }

    verifyBinding();
    const result = await action(token);
    verifyBinding();
    return result;
  }

  async listGmailWatchCandidates(options: { query?: string; signal?: AbortSignal; demo?: boolean } = {}) {
    const snapshot = this.watchConnectorSnapshot('gmail', options.demo);
    if (snapshot.demo) throw new HttpError(409, '演示模式不支持读取外部 Gmail 邮件。');
    if (snapshot.permissionMode === 'deny') throw new HttpError(403, '权限中心已禁止 Gmail 访问。');
    if (snapshot.permissionMode !== 'allow') throw new HttpError(409, '请先将 Gmail 权限设为“允许”后再加载候选邮件。');
    if (!snapshot.binding) throw new HttpError(409, '请先在设置中连接 Gmail。');
    try {
      const items = await this.withWatchAccessToken('gmail', snapshot.binding, (token) =>
        fetchGmailWatchCandidates(token, { query: options.query, signal: options.signal }));
      return { items };
    } catch (error) {
      if (error instanceof WatchSourceError) {
        if (error.kind === 'auth_invalid') {
          this.markWatchAuthFailure('gmail', snapshot.binding.serviceRevision, error.userMessage);
          throw new HttpError(401, error.userMessage);
        }
        if (error.kind === 'rate_limited') throw new HttpError(429, error.userMessage);
        if (error.kind === 'blocked') throw new HttpError(403, error.userMessage);
        throw new HttpError(502, error.userMessage);
      }
      throw error;
    }
  }

  async listCalendarWatchCandidates(options: { calendarId?: string; timezone: string; daysAhead?: number; signal?: AbortSignal; demo?: boolean }) {
    const snapshot = this.watchConnectorSnapshot('calendar', options.demo);
    if (snapshot.demo) throw new HttpError(409, '演示模式不支持读取外部日历。');
    if (snapshot.permissionMode === 'deny') throw new HttpError(403, '权限中心已禁止 Google Calendar 访问。');
    if (snapshot.permissionMode !== 'allow') throw new HttpError(409, '请先将 Google Calendar 权限设为“允许”后再加载候选日程。');
    if (!snapshot.binding) throw new HttpError(409, '请先在设置中连接 Google Calendar。');
    try {
      return await this.withWatchAccessToken('calendar', snapshot.binding, (token) =>
        fetchCalendarWatchCandidates(token, {
          calendarId: options.calendarId,
          timezone: options.timezone,
          daysAhead: options.daysAhead,
          signal: options.signal,
        }));
    } catch (error) {
      if (error instanceof WatchSourceError) {
        if (error.kind === 'auth_invalid') {
          this.markWatchAuthFailure('calendar', snapshot.binding.serviceRevision, error.userMessage);
          throw new HttpError(401, error.userMessage);
        }
        if (error.kind === 'rate_limited') throw new HttpError(429, error.userMessage);
        if (error.kind === 'blocked') throw new HttpError(403, error.userMessage);
        throw new HttpError(502, error.userMessage);
      }
      throw error;
    }
  }
}
