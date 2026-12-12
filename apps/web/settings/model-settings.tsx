import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { authSession, availableModel, providerCatalog, toolDefaultUpdate } from '../../../packages/contracts/providers.ts';
import type { AuthSession, ModelSelection, ProviderCatalog, ProviderDescription } from '../../../packages/contracts/providers.ts';
import { modelInfo } from '../../../packages/contracts/model.ts';
import { api, errorMessage, success } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';
import { t } from '../i18n/index.ts';
import { providerMessage } from '../i18n/provider-messages.ts';
import './model-settings.css';

const statusNames = { configured: '已配置', unconfigured: '未连接', error: '连接异常' };

export function ModelSettings() {
  const [catalog, setCatalog] = useState<ProviderCatalog>();
  const [providerId, setProviderId] = useState('');
  const [query, setQuery] = useState('');
  const [custom, setCustom] = useState(false);
  const customTrigger = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    const next = await api('/providers', providerCatalog);
    setCatalog(next);
    const configured = next.defaults.chat?.providerId;
    setProviderId((previous) => next.providers.some((provider) => provider.id === previous) ? previous : configured ?? next.providers[0]?.id ?? '');
  }, []);
  useEffect(() => { void load().catch((cause: unknown) => setError(errorMessage(cause))); }, [load]);
  const filtered = catalog?.providers.filter((provider) => `${provider.name} ${provider.id}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [];
  const current = filtered.find((provider) => provider.id === providerId) ?? filtered[0];
  const changed = useCallback(async () => { await load(); window.dispatchEvent(new Event('halo-model-changed')); }, [load]);
  function closeCustom() { setCustom(false); customTrigger.current?.focus(); }
  function providerName(selection: ModelSelection) {
    const id = selection.providerId;
    return catalog?.providers.find((provider) => provider.id === id)?.name ?? t('自定义端点');
  }
  return <div className="model-settings">
    <Notice error={error} />
    {!catalog ? <p role="status">{t('正在加载…')}</p> : <>
      <section aria-labelledby="model-defaults-heading">
        <h3 className="model-section-title" id="model-defaults-heading">{t('默认模型')}</h3>
        <dl className="model-defaults">
          <div><dt>{t('默认对话模型')}</dt><dd>{catalog.defaults.chat ? <><strong>{providerName(catalog.defaults.chat)}</strong><span>{catalog.defaults.chat.modelId}</span></> : <strong>{t('尚未配置模型')}</strong>}</dd></div>
          <div><dt>{t('搜索与 PDF 工具模型')}</dt><dd>{catalog.defaults.tools
            ? <><strong>{providerName(catalog.defaults.tools)}</strong><span>{catalog.defaults.tools.modelId}</span></>
            : <strong>{t('跟随任务模型')}</strong>}</dd></div>
        </dl>
      </section>
      <section className="provider-picker" aria-labelledby="provider-picker-heading">
        <div className="model-section-header"><h3 className="model-section-title" id="provider-picker-heading">{t('提供商连接')}</h3>
          <button ref={customTrigger} type="button" className="model-text-button" aria-expanded={custom} aria-controls="custom-provider-form" onClick={() => setCustom(!custom)}>{t('添加自定义端点')}</button>
        </div>
        <div className="provider-filters">
          <search><label htmlFor="provider-search">{t('搜索提供商')}</label><input id="provider-search" name="provider-search" type="search" value={query} placeholder={t('输入名称搜索')} autoCorrect="off" autoCapitalize="none" spellCheck={false} onChange={(event) => setQuery(event.target.value)} /></search>
          <div><label htmlFor="provider-select">{t('提供商')}</label>
            <select id="provider-select" name="provider" value={current?.id ?? ''} disabled={!filtered.length} onChange={(event) => { setProviderId(event.target.value); setCustom(false); }}>
              {!filtered.length && <option value="">{t('没有匹配的提供商')}</option>}
              {filtered.map((provider) => <option key={provider.id} value={provider.id}>{provider.name} · {t(statusNames[provider.status])}</option>)}
            </select>
          </div>
        </div>
        {filtered.length === 0 && <p role="status">{t('没有匹配的提供商')}</p>}
      </section>
      <div id="custom-provider-form" hidden={!custom}>{custom && <CustomProvider onCancel={closeCustom} onCreated={async (id) => { await changed(); setQuery(''); setProviderId(id); closeCustom(); }} />}</div>
      {current && <ProviderSettings key={current.id} provider={current} defaults={catalog.defaults} changed={changed} />}
    </>}
  </div>;
}

function ProviderSettings({ provider, defaults, changed }: { provider: ProviderDescription; defaults: ProviderCatalog['defaults']; changed: () => Promise<void> }) {
  const [models, setModels] = useState<z.infer<typeof availableModel>[]>([]);
  const [selected, setSelected] = useState('');
  const [method, setMethod] = useState<'api_key' | 'oauth'>(provider.authType ?? provider.methods[0]?.type ?? 'api_key');
  const [editing, setEditing] = useState(provider.status !== 'configured');
  const [session, setSession] = useState<AuthSession>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const pending = session?.status === 'pending';
  const loadModels = useCallback(async () => {
    const next = await api(`/providers/${provider.id}/models`, availableModel.array());
    setModels(next); setSelected((previous) => next.some((model) => model.id === previous) ? previous : next[0]?.id ?? '');
  }, [provider.id]);
  useEffect(() => { void loadModels().catch((cause: unknown) => setError(errorMessage(cause))); }, [loadModels, provider.status]);
  useEffect(() => { if (provider.status === 'unconfigured') setEditing(true); }, [provider.status]);
  useEffect(() => {
    if (!session) return;
    const id = session.id;
    const source = new EventSource(`/api/provider-auth/${id}/events`);
    source.addEventListener('snapshot', (event: MessageEvent<string>) => {
      try {
        const next = authSession.parse(JSON.parse(event.data));
        setSession(next);
        if (next.status !== 'pending') {
          source.close();
          if (next.status === 'succeeded') { setEditing(false); void changed().then(loadModels).catch((cause: unknown) => setError(errorMessage(cause))); }
        }
      } catch { source.close(); setError('无法读取认证进度，请取消后重新连接。'); }
    });
    source.onerror = () => {
      void api(`/provider-auth/${id}`, authSession).then((next) => {
        setSession(next); if (next.status !== 'pending') source.close();
      }).catch(() => { source.close(); setError('认证进度连接已中断，请重新连接。'); });
    };
    return () => { source.close(); void api(`/provider-auth/${id}`, success, { method: 'DELETE' }).catch(() => undefined); };
    // A login session owns its stream until it finishes or this provider leaves the screen.
  }, [session?.id, changed, loadModels]);
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError(''); setMessage('');
    try { await action(); } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  const choice: ModelSelection = { providerId: provider.id, modelId: selected };
  function connect(values: Record<string, string>) { void perform(async () => { setSession(await api(`/providers/${provider.id}/auth`, authSession, { method: 'POST', body: { type: method, values } })); }); }
  async function setChatDefault() {
    await api('/providers/defaults', modelInfo, { method: 'PATCH', body: choice });
    await changed(); setMessage('已保存，下一项任务生效。');
  }
  async function setToolDefault(tools: ModelSelection | null) {
    await api('/providers/defaults/tools', providerCatalog.shape.defaults, { method: 'PUT', body: toolDefaultUpdate.parse({ tools }) });
    await changed(); setMessage('已保存，下一项任务生效。');
  }
  function cancel() { if (session) void perform(async () => { await api(`/provider-auth/${session.id}`, success, { method: 'DELETE' }); setSession(await api(`/provider-auth/${session.id}`, authSession)); }); }
  return <section className="provider-details" aria-labelledby="provider-heading" aria-busy={busy}>
    <header className="provider-heading"><h3 id="provider-heading">{provider.name}</h3><span className={`provider-status provider-status-${pending ? 'pending' : provider.status}`}>{t(pending ? '正在连接…' : statusNames[provider.status])}</span></header>
    <div className="provider-connection">
    {provider.status !== 'unconfigured' && !pending && <div className="provider-connection-summary">
      <div><strong>{provider.status === 'error' ? t('连接异常') : provider.authType === 'oauth' ? t('账号登录') : providerMessage(provider.methods.find((item) => item.type === 'api_key')?.label ?? 'API Key')}</strong><span className="model-caption">{!provider.source ? t('请重新连接') : provider.source === 'stored credential' || provider.source === 'OAuth' ? t('服务端加密保存') : providerMessage(provider.source)}</span></div>
      <div className="provider-connection-actions">
        {!provider.custom && <button type="button" className="model-text-button" disabled={busy} onClick={() => {
          if (editing) setEditing(false);
          else if (provider.methods.length === 1 && provider.fields.length === 0) connect({});
          else setEditing(true);
        }}>{t(editing ? '取消' : '更新')}</button>}
        <button type="button" className="model-text-button settings-danger" disabled={busy} onClick={() => void perform(async () => { await api(`/providers/${provider.id}`, success, { method: 'DELETE' }); await changed(); setModels([]); setSelected(''); })}>{t('断开连接')}</button>
      </div>
    </div>}
    {!pending && editing && !provider.custom && <form className="provider-connect-form" method="post" action={`/api/providers/${provider.id}/auth`} aria-labelledby="provider-heading" onSubmit={(event) => {
      event.preventDefault(); const data = new FormData(event.currentTarget);
      const values = Object.fromEntries(provider.fields.map((item) => [item.name, String(data.get(item.name) ?? '')]));
      connect(values);
    }}>
      <fieldset disabled={busy}><legend className={provider.methods.length > 1 ? undefined : 'sr-only'}>{t('接入方式')}</legend>
        {provider.methods.length > 1 && <div className="provider-methods">{provider.methods.map((item) => <label key={item.type}><input type="radio" name="auth-method-choice" value={item.type} checked={method === item.type} onChange={() => setMethod(item.type)} />{providerMessage(item.label)}{item.subscription && <small>{t('订阅')}</small>}</label>)}</div>}
        {provider.fields.map((item) => <div className="provider-field" key={item.name}><label htmlFor={`config-${item.name}`}>{providerMessage(item.label)}{item.required && ' *'}</label><input id={`config-${item.name}`} name={item.name} type={item.secret ? 'password' : 'text'} autoCapitalize="none" spellCheck={false} required={item.required} defaultValue={provider.values[item.name] ?? ''} maxLength={4096} /></div>)}
        <div className="provider-form-actions"><button className="button primary" type="submit">{t('连接服务')}</button>
          {provider.status === 'unconfigured' && <span className="model-caption">{t('连接后即可选择模型。')}</span>}
        </div>
      </fieldset>
    </form>}
    {session && (session.status === 'pending' || session.status === 'failed') && <div className="provider-auth" aria-label={t('认证进度')}>
      {session.events.map((event, index) => <div key={index}>{event.type === 'auth_url' ? <><a className="button primary" href={event.url} target="_blank" rel="noreferrer">{t('打开授权页面')}</a><p>{providerMessage(event.instructions ?? '')}</p></>
        : event.type === 'device_code' ? <><a href={event.verificationUri} target="_blank" rel="noreferrer">{t('打开设备授权页面')}</a><p>{t('设备授权码')}：<code>{event.userCode}</code></p></>
          : <><p role="status">{providerMessage(event.message)}</p>{event.type === 'info' && event.links?.map((link) => <a key={link.url} href={link.url} target="_blank" rel="noreferrer">{link.label ? providerMessage(link.label) : link.url}</a>)}</>}</div>)}
      {session.prompt && pending && <AuthPromptForm key={session.prompt.id} session={session} answered={setSession} cancel={cancel} cancelling={busy} />}
      {session.message && <p role={session.status === 'failed' ? 'alert' : 'status'}>{t(session.message)}</p>}
      {pending && !session.prompt && <button type="button" className="button secondary" disabled={busy} onClick={cancel}>{t('取消')}</button>}
    </div>}
    {provider.message && <details className="provider-notice"><summary>{t('接入说明')}</summary><p>{t(provider.message)}</p></details>}
    </div>
    {!pending && provider.status === 'configured' && <section className="provider-models" aria-labelledby="provider-model-heading">
      <div className="model-section-header"><h4 id="provider-model-heading">{t('模型选择')}</h4>
        <button type="button" className="model-text-button" disabled={busy} onClick={() => void perform(async () => { setModels(await api(`/providers/${provider.id}/refresh`, availableModel.array(), { method: 'POST' })); await loadModels(); setMessage('模型目录已刷新。'); })}>{t('刷新模型目录')}</button>
      </div>
      <form className="provider-model-form" method="post" action="/api/providers/defaults" aria-labelledby="provider-model-heading" onSubmit={(event) => { event.preventDefault(); void perform(setChatDefault); }}>
      <div className="provider-field"><label htmlFor="available-model">{t('可用模型')}</label>
      <select id="available-model" name="model" value={selected} disabled={busy || !models.length} onChange={(event) => setSelected(event.target.value)}>
        {!models.length && <option value="">{t('请先连接并刷新模型目录')}</option>}
        {models.map((model) => <option value={model.id} key={model.id}>{model.name}</option>)}
      </select></div>
      <button type="submit" className="button primary" disabled={busy || !selected}>{t('应用模型')}</button>
      </form>
      <div className="provider-form-actions">
        <button type="button" className="button secondary" disabled={busy || !models.find((model) => model.id === selected)?.toolCompatible}
          onClick={() => void perform(() => setToolDefault(choice))}>{t('设为搜索与 PDF 工具模型')}</button>
        {defaults.tools && <button type="button" className="model-text-button" disabled={busy}
          onClick={() => void perform(() => setToolDefault(null))}>{t('工具模型跟随任务')}</button>}
      </div>
      <p className="model-caption">{t('搜索请求和获批外发的 PDF 将发送至工具模型。请选择支持相应 Responses API 功能的连接，OAuth 连接不可用。')}</p>
      <div className="provider-model-test"><button type="button" className="model-text-button" disabled={busy || !selected} onClick={() => void perform(async () => { await api('/providers/test', success, { method: 'POST', body: choice }); await changed(); setMessage('模型测试通过。'); })}>{t('测试连接')}</button>
        <span className="model-caption">{t('测试将消耗少量额度')}</span>{provider.testedAt && <span className="model-caption">{t('测试通过')}</span>}
      </div>
    </section>}
    {(error || busy || message) && <div className="provider-feedback"><Notice error={error} /><p role="status">{busy ? t('正在处理…') : t(message)}</p></div>}
  </section>;
}

function AuthPromptForm({ session, answered, cancel, cancelling }: { session: AuthSession; answered: (session: AuthSession) => void; cancel: () => void; cancelling: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { form.current?.querySelector<HTMLInputElement | HTMLSelectElement>('input, select')?.focus(); }, []);
  if (!session.prompt) return null;
  const prompt = session.prompt;
  const label = prompt.value.type === 'secret' && /api key/i.test(prompt.value.message) ? 'API Key' : prompt.value.message;
  return <form ref={form} method="post" action={`/api/provider-auth/${session.id}/answer`} aria-labelledby="auth-prompt-label" onSubmit={(event) => {
    event.preventDefault(); const element = event.currentTarget; const value = String(new FormData(element).get('answer') ?? '');
    setBusy(true); setError('');
    void api(`/provider-auth/${session.id}/answer`, authSession, { method: 'POST', body: { promptId: prompt.id, value } }).then((next) => { element.reset(); answered(next); }).catch((cause: unknown) => setError(errorMessage(cause))).finally(() => setBusy(false));
  }}>
    <div className="provider-field"><label id="auth-prompt-label" htmlFor="auth-answer">{providerMessage(label)}</label>
      {prompt.value.type === 'select' ? <select id="auth-answer" name="answer" disabled={busy} required>{prompt.value.options.map((item) => <option key={item.id} value={item.id}>{providerMessage(item.label)}</option>)}</select>
        : <input id="auth-answer" name="answer" type={prompt.value.type === 'secret' ? 'password' : 'text'} autoComplete={prompt.value.type === 'secret' ? 'new-password' : 'off'} autoCapitalize="none" spellCheck={false} placeholder={prompt.value.placeholder === undefined ? undefined : providerMessage(prompt.value.placeholder)} maxLength={32768} disabled={busy} />}
    </div><div className="provider-form-actions"><button className="button primary" type="submit" disabled={busy || cancelling}>{t('继续')}</button>
      <button className="button secondary" type="button" disabled={busy || cancelling} onClick={cancel}>{t('取消')}</button>
    </div><Notice error={error} />
  </form>;
}

function CustomProvider({ onCreated, onCancel }: { onCreated: (id: string) => Promise<void>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <form className="settings-card custom-provider" method="post" action="/api/providers/custom" aria-labelledby="custom-provider-heading" onSubmit={(event) => {
    event.preventDefault(); const form = event.currentTarget; const data = new FormData(form);
    setBusy(true); setError('');
    void api('/providers/custom', z.object({ id: z.string() }), { method: 'POST', body: {
      name: data.get('name'), baseUrl: data.get('baseUrl'), api: data.get('api'), apiKey: data.get('apiKey'),
      modelIds: String(data.get('modelIds')).split('\n').map((value) => value.trim()).filter(Boolean), images: data.has('images'), maxTokens: Number(data.get('maxTokens')),
    } }).then(async ({ id }) => { form.reset(); await onCreated(id); }).catch((cause: unknown) => setError(errorMessage(cause))).finally(() => setBusy(false));
  }}><h3 id="custom-provider-heading">{t('自定义 OpenAI 兼容端点')}</h3>
    <fieldset disabled={busy}><legend>{t('连接配置')}</legend>
      <label>{t('名称')}<input name="name" required maxLength={100} /></label>
      <label>{t('API 地址')}<input name="baseUrl" type="url" required placeholder="http://127.0.0.1:11434/v1" autoCapitalize="none" spellCheck={false} /></label>
      <label>{t('接口协议')}<select name="api"><option value="chat-completions">Chat Completions</option><option value="responses">Responses</option></select></label>
      <label>{t('API Key（本地服务可留空）')}<input name="apiKey" type="password" autoComplete="new-password" maxLength={16384} /></label>
      <label>{t('模型 ID（每行一个）')}<textarea name="modelIds" required rows={3} maxLength={20000} autoCapitalize="none" spellCheck={false} /></label>
      <label>{t('最大输出 Token')}<input name="maxTokens" type="number" min={256} max={262144} defaultValue={16384} required /></label>
      <label className="provider-checkbox"><input type="checkbox" name="images" />{t('模型支持图片输入')}</label>
      <div className="provider-form-actions"><button className="button primary" type="submit">{t('保存连接')}</button>
        <button className="button secondary" type="button" onClick={onCancel}>{t('取消')}</button>
      </div>
    </fieldset><Notice error={error} />
  </form>;
}
