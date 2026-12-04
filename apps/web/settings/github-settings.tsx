import { t } from '../i18n.ts';
import { useEffect, useState } from 'react';
import { Github } from 'lucide-react';
import { githubAuthorization, githubConnection } from '../../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { Notice } from '../ui.tsx';

const authorizationMessages: Record<string, string> = {
  denied: 'GitHub 授权已取消。', expired: 'GitHub 授权已过期或校验失败，请重新连接。', failed: 'GitHub 授权失败，请重新连接。',
};

export function GitHubSettings({ navigationBlocked = false }: { navigationBlocked?: boolean }) {
  const [connection, setConnection] = useState<GitHubConnection>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => {
    const result = new URLSearchParams(location.search).get('github') ?? '';
    return Object.hasOwn(authorizationMessages, result) ? authorizationMessages[result] ?? '' : '';
  });
  useEffect(() => {
    const controller = new AbortController();
    void api('/connectors/github', githubConnection, { signal: controller.signal }).then(setConnection)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    const url = new URL(location.href);
    if (url.searchParams.has('github')) {
      url.searchParams.delete('github');
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return () => controller.abort();
  }, []);
  const connected = connection?.status === 'connected';
  async function changeConnection() {
    if (busy || loading || (!connected && navigationBlocked)) return;
    setBusy(true);
    setError('');
    try {
      if (connected) {
        setConnection(await api('/connectors/github', githubConnection, { method: 'DELETE' }));
        setBusy(false);
      } else {
        const authorization = await api('/connectors/github/oauth', githubAuthorization, { method: 'POST' });
        if (authorization.kind === 'registration') {
          const form = document.createElement('form');
          form.method = 'POST';
          form.action = authorization.url;
          const manifest = document.createElement('input');
          manifest.type = 'hidden'; manifest.name = 'manifest'; manifest.value = authorization.manifest;
          form.append(manifest);
          document.body.append(form);
          form.submit();
          form.remove();
        } else location.assign(authorization.url);
      }
    } catch (cause) { setError(errorMessage(cause)); setBusy(false); }
  }
  const label = loading ? '正在加载…' : busy ? connected ? '正在断开…' : '正在连接…' : connected ? '断开' : '连接 GitHub';
  return <section className="settings-section" aria-labelledby="github-heading">
    <div className="settings-card">
      <div className="settings-row settings-connection-row"><h3 id="github-heading" className="settings-service"><Github size={24} strokeWidth={1.5} aria-hidden />GitHub</h3>
        <div className="settings-connection-actions">
          {connection && connection.status !== 'disconnected' && <span className="muted settings-connection-account" title={connection.status === 'connected' ? connection.login : undefined}>{connection.status === 'connected' ? connection.login : t('连接异常')}</span>}
          <button type="button" className={`button ${connected ? 'subtle settings-danger' : 'primary'}`}
            disabled={loading || busy || (!connected && navigationBlocked)} aria-busy={busy} onClick={() => void changeConnection()}>
            {t(label)}
          </button>
        </div>
      </div>
    </div>
    {!connected && navigationBlocked && <p role="status">{t('请先保存或撤销人格与记忆中的修改，再连接 GitHub。')}</p>}
    <Notice error={error || (connection?.status === 'error' ? connection.message : '')} />
  </section>;
}
