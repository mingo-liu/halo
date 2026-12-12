import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createModels, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { defaultProviderAuthContext } from '@earendil-works/pi-ai';
import type { Api, AuthContext, Model, Provider } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { customProviderInput, modelDefaults, modelSelection } from '../../../packages/contracts/providers.ts';
import type { ModelSelection, ProviderDescription } from '../../../packages/contracts/providers.ts';
import type { ModelInfo, ReasoningLevel } from '../../../packages/contracts/model.ts';
import type { Config } from '../config.ts';
import type { Store, StoredRun } from '../storage/store.ts';
import { HttpError, required } from '../errors.ts';
import { ConnectorCredentials } from '../connectors/connector-credentials.ts';
import { modelProvider } from './provider.ts';
import type { ModelEndpointConfig } from './endpoint.ts';
import { createDemoProvider } from './demo.ts';
import { ModelCredentials } from './credentials.ts';
import { ModelAuthSessions } from './auth-sessions.ts';
import { chatGPTOAuth } from './openai-auth.ts';
import { ModelCatalogStore } from './catalog-store.ts';
import { aliasOpenAI } from './openai-alias.ts';

const valuesSchema = z.record(z.string(), z.string());
const customConfig = customProviderInput.omit({ apiKey: true });
const chatGPTCatalog = z.array(z.object({ slug: z.string().min(1), display_name: z.string(), visibility: z.string() }));
const field = (name: string, label: string, required = false, secret = false) => ({ name, label, required, secret });
const fields: Record<string, ReturnType<typeof field>[]> = {
  azure: [field('AZURE_OPENAI_BASE_URL', 'Azure API 地址', true), field('AZURE_OPENAI_API_VERSION', 'API 版本（可选）'), field('AZURE_OPENAI_DEPLOYMENT_NAME_MAP', '模型与部署映射（model=deployment，可选）')],
  'amazon-bedrock': [field('AWS_REGION', 'AWS 区域', true)],
};
const notices: Record<string, string> = {
  anthropic: 'Claude 使用 API Key 接入。Anthropic 当前不允许第三方应用提供 Claude.ai 订阅登录。',
  'openai-native': 'ChatGPT 登录适用于符合官方条件的开源、本地托管实例；远程托管需核对接入条件。订阅与 API Key 的模型和工具权限不同。',
  'openai-codex': '旧版 Codex 订阅端点。新接入建议使用 OpenAI 的 Continue with ChatGPT。',
  'github-copilot': '兼容设备码登录；账号须具备 Copilot 权限。此适配与 GitHub 官方 Copilot SDK 集成不同。',
  'kimi-coding': '支持 Kimi Code 套餐 Key 和兼容设备码登录，使用范围及额度由提供商决定。',
  meta: '兼容 Meta 设备码登录。身份凭据失效后需要重新登录。',
  xai: '支持 API Key 和兼容 SuperGrok / X Premium 设备码登录。',
  openrouter: '账号授权会生成用户 API Key，按 OpenRouter 余额计费。',
  radius: 'Radius 网关账号连接；可用模型由网关配置决定。',
  typesafe: '此提供商仅提供分类模型，不能设为对话模型。',
};

function toolIncompatibility(providerId: string, api: Api, oauth: boolean) {
  if (oauth) return '当前订阅连接不支持此原生搜索或 PDF 工具，请在设置中指定支持 Responses API 的工具模型。';
  if (api !== 'openai-responses' && providerId !== 'deepseek') return '当前模型不支持此原生工具，请在设置中指定支持 Responses API 的工具模型。';
  return undefined;
}

export class ModelService {
  readonly credentials: ModelCredentials;
  readonly sessions = new ModelAuthSessions();
  readonly models;
  readonly #store: Store;
  readonly #config: Config;
  readonly #cipher: ConnectorCredentials;
  readonly #builtins = new Map<string, Provider>();

  constructor(store: Store, config: Config, providers = builtinProviders()) {
    this.#store = store; this.#config = config;
    this.#cipher = new ConnectorCredentials(config.dataDir);
    this.credentials = new ModelCredentials(store, config.dataDir);
    this.models = createModels({ credentials: this.credentials, modelsStore: new ModelCatalogStore(store, config.dataDir),
      authContext: { env: async () => undefined, fileExists: defaultProviderAuthContext().fileExists },
      identity: { attribution: null } });
    for (const provider of providers) {
      // Keep native OpenAI distinct from the provider ID in historical endpoint snapshots.
      const id = provider.id === 'openai' ? 'openai-native' : provider.id;
      const registered = id === provider.id ? provider : aliasOpenAI(provider);
      this.#builtins.set(id, registered);
    }
    for (const id of this.#builtins.keys()) this.reload(id);
    for (const key of store.modelDataKeys().filter((key) => key.startsWith('custom:'))) this.reload(key.slice(7));
    if (config.demo) this.models.setProvider(createDemoProvider());
    if (store.modelData('defaults') === undefined) {
      store.writeModelData('defaults', JSON.stringify({ chat: config.demo ? { providerId: 'faux', modelId: 'faux-1' } : null, tools: null }));
    }
    // Work admitted before model snapshots existed must not adopt a newly configured endpoint.
    for (const run of store.activeRuns()) if (!store.runModel(run.id)) {
      store.saveRunModel(run.id, { chat: config.demo ? { providerId: 'faux', modelId: 'faux-1' } : { providerId: 'disconnected', modelId: 'unconfigured' }, tools: null });
    }
  }

  defaults() {
    if (this.#config.demo) return { chat: { providerId: 'faux', modelId: 'faux-1' }, tools: null };
    const saved = modelDefaults.parse(JSON.parse(required(this.#store.modelData('defaults'))));
    // The former environment-backed registration no longer has credentials. Keep stored history intact.
    return { chat: saved.chat?.providerId === 'openai' ? null : saved.chat,
      tools: saved.tools?.providerId === 'openai' ? null : saved.tools };
  }
  async restoreCatalogs() { await this.models.refresh({ allowNetwork: false }); }
  #values(id: string) {
    const raw = this.#store.modelData(`config:${id}`);
    return raw ? valuesSchema.parse(JSON.parse(this.#cipher.decrypt(raw))) : {};
  }
  #guard(id: string) {
    if (this.#store.activeRuns().some((run) => {
      const snapshot = this.#store.runModel(run.id);
      return snapshot?.chat.providerId === id || snapshot?.tools?.providerId === id;
    })) throw new HttpError(409, '此提供商仍有活跃任务，请先等待或停止这些任务，再修改连接。');
  }
  #provider(id: string) { return required(this.models.getProvider(id), '找不到此模型提供商。'); }

  reload(id: string) {
    const raw = this.#store.modelData(`custom:${id}`);
    if (raw) {
      const config = customConfig.parse(JSON.parse(raw));
      this.models.setProvider(modelProvider(id, config, { name: 'API Key（本地服务可留空）', async resolve({ credential }) {
        return credential ? { auth: { apiKey: credential.key || 'local', baseUrl: config.baseUrl }, source: 'stored credential' } : undefined;
      } }));
      return;
    }
    const original = required(this.#builtins.get(id));
    const apiKey = original.auth.apiKey;
    let values: Record<string, string> = {};
    try { values = this.#values(id); } catch { /* Expose recovery through Settings if the encryption key is missing. */ }
    const scopedContext = (context: AuthContext): AuthContext => ({ ...context, env: async (name) => values[name] });
    const check = apiKey?.check;
    this.models.setProvider({ ...original,
      ...(id === 'openai-native' ? {
        getModels: () => this.#openAIModels(original),
        getAllModels: () => this.#openAIModels(original),
      } : {}),
      auth: {
        ...(apiKey ? { apiKey: { ...apiKey, resolve: async (input) => {
          if (!input.credential) return undefined;
          const result = await apiKey.resolve({ ...input, ctx: scopedContext(input.ctx) });
          return result ? { ...result, env: { ...values, ...result.env } } : undefined;
        }, check: check ? async (input) => {
          if (!input.credential) return undefined;
          return check({ ...input, ctx: scopedContext(input.ctx) });
        } : undefined } } : {}),
        ...(id !== 'anthropic' && original.auth.oauth ? { oauth: id === 'openai-native'
          ? chatGPTOAuth(() => this.credentials.read(id), () => this.deviceId()) : original.auth.oauth } : {}),
      },
    });
  }
  #openAIModels(original: Provider): readonly Model<Api>[] {
    let credential;
    try { credential = this.credentials.readCurrent('openai-native'); } catch { return []; }
    if (credential?.type !== 'oauth') return original.getModels();
    const raw = this.#store.modelData('chatgpt-models');
    if (!raw) return [];
    return chatGPTCatalog.parse(JSON.parse(raw)).filter((model) => model.visibility === 'list').map((entry) => {
      const known = original.getModels().find((model) => model.id === entry.slug);
      return known ? { ...known, name: entry.display_name } : {
        id: entry.slug, name: entry.display_name, api: 'openai-responses', provider: 'openai-native', baseUrl: 'https://api.openai.com/v1',
        input: ['text'], reasoning: false, contextWindow: 32768, maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
    });
  }
  deviceId() {
    let id = this.#store.modelData('host-id');
    if (!id) { id = randomUUID(); this.#store.writeModelData('host-id', id); }
    return z.uuid().parse(id);
  }
  async catalog() {
    const providers: ProviderDescription[] = [];
    for (const provider of this.models.getProviders()) {
      if (provider.id === 'faux' || provider.id === 'openai') continue;
      let status: ProviderDescription['status'] = 'unconfigured';
      let source = ''; let authType: ProviderDescription['authType'] = null; let expiresAt: number | null = null;
      let message = notices[provider.id] ?? '';
      try {
        const credential = await this.credentials.read(provider.id);
        const check = await this.models.checkAuth(provider.id);
        status = check ? 'configured' : 'unconfigured'; source = check?.source ?? ''; authType = check?.type ?? null;
        if (credential?.type === 'oauth') expiresAt = credential.expires;
      } catch { status = 'error'; message = '连接信息无法读取，请重新连接。'; }
      let values: Record<string, string> = {};
      try { values = this.#values(provider.id); }
      catch { status = 'error'; message = '连接配置无法解密，请断开后重新连接。'; }
      const providerFields = fields[provider.id] ?? [];
      providers.push({ id: provider.id, name: provider.name, custom: provider.id.startsWith('custom-'),
        status, source, authType, expiresAt, message, modelCount: provider.getModels().length,
        testedAt: Number(this.#store.modelData(`tested:${provider.id}`)) || null,
        fields: providerFields, values: Object.fromEntries(providerFields.filter((item) => !item.secret).map((item) => [item.name, values[item.name] ?? ''])),
        methods: [
          ...(provider.auth.apiKey ? [{ type: 'api_key' as const, label: ['azure', 'amazon-bedrock', 'google-vertex'].includes(provider.id) ? 'API Key / 云凭据' : 'API Key', subscription: false }] : []),
          ...(provider.auth.oauth ? [{ type: 'oauth' as const, label: provider.auth.oauth.loginLabel ?? provider.auth.oauth.name, subscription: provider.auth.oauth.isSubscription === true }] : []),
        ],
      });
    }
    return { providers, defaults: this.defaults() };
  }
  async available(id: string) {
    const available = await this.models.getAvailable(id);
    return available;
  }
  async #validateSelection(selection: ModelSelection) {
    if (!(await this.available(selection.providerId)).some((model) => model.id === selection.modelId)) {
      throw new HttpError(400, '模型尚未配置或不在可用目录中。');
    }
    this.model(selection);
  }
  #toolModel(selection: ModelSelection) {
    const model = this.model(selection);
    const error = toolIncompatibility(selection.providerId, model.api, this.credentials.readCurrent(selection.providerId)?.type === 'oauth');
    if (error) throw new HttpError(400, error);
    return model;
  }
  async setToolDefault(tools: ModelSelection | null) {
    if (this.#config.demo) throw new HttpError(400, '演示模式不调用真实模型，请关闭 HALO_DEMO 后再切换。');
    if (tools) {
      await this.#validateSelection(tools);
      this.#toolModel(tools);
    }
    const defaults = { ...this.defaults(), tools };
    this.#store.writeModelData('defaults', JSON.stringify(defaults));
    return defaults;
  }
  async setDefaults(input: unknown) {
    const defaults = modelDefaults.parse(input);
    if (this.#config.demo) throw new HttpError(400, '演示模式不调用真实模型，请关闭 HALO_DEMO 后再切换。');
    for (const selection of [defaults.chat, defaults.tools]) if (selection) await this.#validateSelection(selection);
    if (defaults.tools) this.#toolModel(defaults.tools);
    this.#store.writeModelData('defaults', JSON.stringify(defaults));
    return defaults;
  }
  async setChatDefault(chat: ModelSelection): Promise<ModelInfo> {
    if (this.#config.demo) throw new HttpError(400, '演示模式不调用真实模型，请关闭 HALO_DEMO 后再切换。');
    if (chat.providerId === 'typesafe') throw new HttpError(400, '此提供商仅提供分类模型，不能设为对话模型。');
    await this.#validateSelection(chat);
    const info = this.info(chat);
    this.#store.writeModelData('defaults', JSON.stringify({ ...this.defaults(), chat }));
    return info;
  }
  async listModels(id: string) {
    this.#provider(id);
    const oauth = this.credentials.readCurrent(id)?.type === 'oauth';
    if (id === 'openai-native' && this.#store.modelData('chatgpt-models') === undefined && oauth) await this.#refreshChatGPTModels();
    return (await this.available(id)).map((model) => ({
      id: model.id, name: model.name, images: model.input.includes('image'), reasoning: model.reasoning,
      toolCompatible: !toolIncompatibility(id, model.api, oauth),
    }));
  }
  async #refreshChatGPTModels(signal?: AbortSignal) {
    const auth = required(await this.models.getAuth('openai-native', { signal }), '请先连接模型提供商。');
    const response = await fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${auth.auth.apiKey}` }, redirect: 'error', signal: signal ?? AbortSignal.timeout(20000) });
    if (!response.ok) throw new HttpError(502, '无法获取 ChatGPT 账号的模型目录，请检查账号权限后重试。');
    const result = z.object({ models: chatGPTCatalog }).parse(await response.json());
    this.#store.writeModelData('chatgpt-models', JSON.stringify(result.models));
  }
  async refresh(id: string, signal?: AbortSignal) {
    this.#provider(id);
    if (id === 'openai-native' && (await this.credentials.read(id))?.type === 'oauth') {
      await this.#refreshChatGPTModels(signal);
    } else {
      const result = await this.models.refresh({ providers: [id], force: true, signal });
      if (result.errors.size) throw new HttpError(502, '模型目录刷新失败，请检查连接配置。');
    }
    return this.listModels(id);
  }
  startLogin(id: string, type: 'api_key' | 'oauth', input: Record<string, string>) {
    if (this.#config.demo) throw new HttpError(400, '演示模式不连接真实模型，请关闭 HALO_DEMO 后再连接。');
    this.#guard(id);
    const provider = this.#provider(id);
    if (id.startsWith('custom-')) throw new HttpError(400, '请通过自定义端点表单配置此连接。');
    const permitted = fields[id] ?? [];
    if (Object.keys(input).some((name) => !permitted.some((item) => item.name === name))) throw new HttpError(400, '包含不支持的提供商配置。');
    const values = { ...this.#values(id), ...input };
    for (const item of permitted) if (item.required && !values[item.name]?.trim()) throw new HttpError(400, `请填写 ${item.label}。`);
    if (values.AZURE_OPENAI_BASE_URL) {
      const parsed = z.url({ protocol: /^https:$/ }).parse(values.AZURE_OPENAI_BASE_URL);
      const url = new URL(parsed);
      if (url.username || url.password || url.search || url.hash) throw new HttpError(400, 'Azure 地址不能包含凭据或查询参数。');
    }
    const login = type === 'oauth' ? provider.auth.oauth?.login : provider.auth.apiKey?.login;
    if (!login) throw new HttpError(400, '此提供商不支持所选认证方式。');
    return this.sessions.start(id, async (interaction, sessionId) => {
      const signal = interaction.signal ?? AbortSignal.timeout(600000);
      if (id === 'openai-native' && type === 'oauth') {
        const host = this.#config.host === '0.0.0.0' ? '127.0.0.1' : this.#config.host;
        const returnUrl = new URL('/settings?section=models', this.#config.origin ?? `http://${host}:${this.#config.port}`);
        returnUrl.hash = new URLSearchParams({ modelOAuth: sessionId }).toString();
        return chatGPTOAuth(() => this.credentials.read(id), () => this.deviceId(), returnUrl.href).login({ ...interaction, signal });
      }
      return login({ ...interaction, signal }, { agentName: 'Halo', getDeviceId: () => this.deviceId() });
    }, async (credential, signal) => {
      this.#guard(id);
      await this.credentials.replace(id, credential.type === 'api_key' ? { ...credential, env: { ...values, ...credential.env } } : credential,
        () => this.#guard(id), { signal });
      this.#store.writeModelData(`config:${id}`, this.#cipher.encrypt(JSON.stringify(values)));
      this.#store.deleteModelData(`tested:${id}`);
      if (id === 'openai-native') this.#store.deleteModelData('chatgpt-models');
      this.reload(id);
    });
  }
  async disconnect(id: string) {
    this.#guard(id); this.#provider(id);
    if (this.sessions.pending) throw new HttpError(409, '请先完成或取消当前模型连接。');
    await this.credentials.remove(id, () => this.#guard(id));
    this.#store.deleteModelData(`config:${id}`);
    this.#store.deleteModelData(`catalog:${id}`);
    this.#store.deleteModelData(`tested:${id}`);
    if (id.startsWith('custom-')) { this.#store.deleteModelData(`custom:${id}`); this.models.deleteProvider(id); }
    else this.reload(id);
    const defaults = this.defaults();
    this.#store.writeModelData('defaults', JSON.stringify({
      chat: defaults.chat?.providerId === id ? null : defaults.chat,
      tools: defaults.tools?.providerId === id ? null : defaults.tools,
    }));
  }
  async createCustom(input: unknown) {
    const parsed = customProviderInput.parse(input);
    const { apiKey, ...config } = parsed;
    const id = `custom-${randomUUID()}`;
    this.#store.writeModelData(`custom:${id}`, JSON.stringify(config));
    await this.credentials.modify(id, async () => ({ type: 'api_key', key: apiKey }));
    this.reload(id);
    return { id };
  }
  selectionForRun(run: StoredRun) {
    if (this.#config.demo) return { chat: { providerId: 'faux', modelId: 'faux-1' }, tools: null };
    const saved = this.#store.runModel(run.id);
    if (saved) return saved;
    const parent = this.#store.subagentForRun(run.id);
    const inherited = parent ? this.#store.runModel(parent.parentRunId) : undefined;
    const defaults = inherited ?? this.defaults();
    if (!defaults.chat) throw new HttpError(409, '请先在设置中连接提供商并选择默认模型。');
    return this.#store.saveRunModel(run.id, { chat: defaults.chat, tools: defaults.tools });
  }
  model(selection: ModelSelection): Model<Api> { return required(this.models.getModel(selection.providerId, selection.modelId), '所选模型已不可用，请检查模型设置。'); }
  info(selection = this.defaults().chat, selected?: ReasoningLevel): ModelInfo {
    if (!selection) return { id: '', name: '尚未配置模型', reasoning: 'unavailable', levels: [] };
    const model = this.models.getModel(selection.providerId, selection.modelId);
    if (!model) return { id: selection.modelId, providerId: selection.providerId, name: selection.modelId, reasoning: 'unavailable', levels: [] };
    const levels = model.reasoning ? getSupportedThinkingLevels(model) : [];
    const choice = selected ?? this.#store.getModelReasoning(`${selection.providerId}/${model.id}`);
    return { id: model.id, providerId: selection.providerId, name: model.name, levels, reasoning: choice && levels.includes(choice) ? choice : levels.includes('off') ? 'off' : levels[0] ?? 'unavailable' };
  }
  reasoningKey(selection: ModelSelection) { return `${selection.providerId}/${selection.modelId}`; }
  async test(selection: ModelSelection) {
    if (this.#config.demo) throw new HttpError(400, '演示模式不调用真实模型。');
    modelSelection.parse(selection);
    const model = this.model(selection);
    if (!(await this.available(selection.providerId)).some((item) => item.id === model.id)) throw new HttpError(400, '请先连接提供商并刷新模型目录。');
    const reasoning = this.info(selection).reasoning;
    const result = await this.models.completeSimple(model, { messages: [{ role: 'user', content: 'Reply OK.', timestamp: Date.now() }] }, {
      ...(reasoning === 'off' || reasoning === 'default' || reasoning === 'unavailable' ? {} : { reasoning }),
      maxTokens: Math.min(1024, model.maxTokens), signal: AbortSignal.timeout(30000), maxRetries: 0,
    });
    if (result.stopReason !== 'stop' || !result.content.some((part) => part.type === 'text' && part.text.trim())) {
      throw new HttpError(502, '模型测试失败，请检查凭据、模型权限和额度。');
    }
    this.#store.writeModelData(`tested:${selection.providerId}`, String(Date.now()));
    return { ok: true };
  }
  async toolConfig(run: StoredRun): Promise<ModelEndpointConfig> {
    if (this.#config.demo) throw new HttpError(400, '演示模式不调用供应商工具。');
    const snapshot = this.selectionForRun(run);
    const selection = snapshot.tools ?? snapshot.chat;
    const model = this.#toolModel(selection);
    const auth = required(await this.models.getAuth(model), '请先连接工具模型提供商。');
    const baseUrl = auth.auth.baseUrl ?? model.baseUrl;
    if (!auth.auth.apiKey || !baseUrl) throw new HttpError(400, '当前模型的认证方式不支持此原生工具。');
    return { model: model.id, openai: { apiKey: auth.auth.apiKey, baseUrl, api: 'responses', maxTokens: model.maxTokens } };
  }
  async close() { await this.sessions.close(); await this.credentials.drain(); }
}
