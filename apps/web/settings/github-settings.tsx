import { t } from '../i18n/index.ts';
import { useEffect, useState } from 'react';
import { GitFork } from 'lucide-react';
import { githubAuthorization, githubConnection } from '../../../packages/contracts/index.ts';
import type { GitHubConnection } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';

const authorizationMessages: Record<string, string> = {
  denied: 'GitHub 授权已取消。', expired: 'GitHub 授权已过期或校验失败，请重新连接。', failed: 'GitHub 授权失败，请重新连接。',
};

export function GitHubSettings({ beforeConnect }: { beforeConnect: () => Promise<boolean> }) {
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
    if (busy || loading) return;
    setBusy(true);
    setError('');
    try {
      if (connected) {
        setConnection(await api('/connectors/github', githubConnection, { method: 'DELETE' }));
        setBusy(false);
      } else {
        if (!await beforeConnect()) { setBusy(false); return; }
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
  const label = loading ? '正在加载…' : busy ? connected ? '正在断开…' : '正在连接…' : connected ? '断开' : '连接';
  return <section className="settings-section" aria-labelledby="github-heading">
    <div className="settings-card">
      <div className="settings-row settings-connection-row"><h3 id="github-heading" className="settings-service"><GitFork size={24} strokeWidth={1.5} aria-hidden />GitHub</h3>
        <div className="settings-connection-actions">
          {connection && connection.status !== 'disconnected' && <span className="muted settings-connection-account" title={connection.status === 'connected' ? connection.login : undefined}>{connection.status === 'connected' ? connection.login : t('连接异常')}</span>}
          <button type="button" className={`button ${connected ? 'subtle settings-danger' : 'primary'}`}
            disabled={loading || busy} aria-busy={busy} aria-labelledby="github-action github-heading" onClick={() => void changeConnection()}>
            <span id="github-action">{t(label)}</span>
          </button>
        </div>
      </div>
    </div>
    <Notice error={error || (connection?.status === 'error' ? connection.message : '')} />
  </section>;
}
