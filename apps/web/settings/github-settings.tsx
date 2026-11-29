import { t } from '../i18n.ts';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Github } from 'lucide-react';
import { githubConnection } from '../../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { dateText, Notice } from '../ui.tsx';

export function GitHubSettings() {
  const [connection, setConnection] = useState<GitHubConnection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/connectors/github', githubConnection, { signal: controller.signal }).then(setConnection)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function change(action: 'connect' | 'check' | 'disconnect', event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const form = event?.currentTarget;
    const token = form ? new FormData(form).get('token') : undefined;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const next = await api(`/connectors/github${action === 'check' ? '/check' : ''}`, githubConnection, {
        method: action === 'connect' ? 'PUT' : action === 'check' ? 'POST' : 'DELETE',
        body: action === 'connect' ? { token } : undefined,
      });
      setConnection(next);
      form?.reset();
      setStatus(action === 'disconnect' ? '已断开' : '连接成功');
    } catch (cause) {
      setError(errorMessage(cause));
      try { setConnection(await api('/connectors/github', githubConnection)); } catch {}
    } finally { setBusy(false); }
  }
  const tokenForm = <form className="settings-token-form" onSubmit={(event) => void change('connect', event)}>
    <label>{t('访问令牌')}<input name="token" type="password" autoComplete="off" spellCheck={false} maxLength={500} required placeholder={t('输入 GitHub 令牌')} /></label>
    <div className="settings-actions"><a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer noopener">{t('创建只读令牌')}</a>
      <button className="button primary" disabled={busy}>{busy ? t('正在连接…') : t('连接')}</button></div>
  </form>;
  return <section className="settings-section" aria-labelledby="github-heading">
    <div className="settings-card">
      <div className="settings-row"><h3 id="github-heading" className="settings-service"><Github size={24} strokeWidth={1.5} aria-hidden />GitHub</h3>
        {connection && <span className="muted">{connection.status === 'disconnected' ? t('未连接') : connection.status === 'connected' ? connection.login : t('连接异常')}</span>}
      </div>
      {connection && connection.status !== 'disconnected' && <div className="settings-row"><span className="muted">{dateText(connection.checkedAt)}</span>
        <div className="actions"><button className="button subtle" disabled={busy} onClick={() => void change('check')}>{t('检查连接')}</button>
          <button className="button subtle settings-danger" disabled={busy} onClick={() => void change('disconnect')}>{t('断开')}</button></div>
      </div>}
    </div>
    {!connection && !error && <p role="status">{t('正在加载连接…')}</p>}
    {connection && connection.status !== 'disconnected' && connection.message && <Notice error={connection.message} />}
    {connection?.status === 'connected' ? <details className="settings-help"><summary>{t('更换令牌')}</summary>{tokenForm}</details> : tokenForm}
    <details className="settings-help"><summary>{t('连接说明')}</summary><p>{t('仅读取授权的仓库和 Issue，结果会发送给当前模型。令牌在本机加密保存；撤销令牌需前往 GitHub。')}</p></details>
    <Notice error={error} /><p className="live-status" role="status">{t(status)}</p>
  </section>;
}
