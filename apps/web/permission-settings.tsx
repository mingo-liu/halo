import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { permissions } from '../../packages/contracts/index.ts';
import type { AccessRequest, Permissions } from '../../packages/contracts/index.ts';
import { api, errorMessage } from './api.ts';
import { Notice } from './ui.tsx';
import { AccessRequestCard } from './access-request-card.tsx';

export function PermissionSettings({ requests, refresh }: { requests: AccessRequest[]; refresh: () => void }) {
  const [value, setValue] = useState<Permissions>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api('/permissions', permissions, { signal: controller.signal }).then(setValue)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setStatus('');
    try {
      setValue(await api('/permissions', permissions, { method: 'PUT', body: Object.fromEntries(new FormData(event.currentTarget)) }));
      setStatus('权限已保存；已发起的待授权操作仍需逐项处理。禁止某类操作会同时拒绝其待处理请求。');
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  return <section className="panel-form" aria-labelledby="permission-heading">
    <h2 id="permission-heading">权限中心</h2>
    {!value && !error && <p role="status">正在加载权限…</p>}
    {value && <form className="panel-form connector-form" onSubmit={(event) => void save(event)}>
      <label>公开搜索和来源读取<select name="web" defaultValue={value.web}><option value="allow">允许</option><option value="ask">每次询问</option><option value="deny">禁止</option></select></label>
      <label>GitHub 仓库和 Issue 读取<select name="github" defaultValue={value.github}><option value="ask">每次询问</option><option value="allow">允许</option><option value="deny">禁止</option></select></label>
      <label>覆盖已有笔记<select name="notes" defaultValue={value.notes}><option value="ask">每次审批</option><option value="deny">禁止</option></select></label>
      <button className="button primary" disabled={busy}>保存权限</button>
    </form>}
    <Notice error={error} /><p className="live-status" role="status">{status}</p>
    <h3>最近授权记录</h3>
    {requests.length ? requests.slice(0, 20).map((item) => <AccessRequestCard key={item.id} item={item} refresh={refresh} />) : <p className="muted">暂无授权记录。需要授权时，也会出现在任务详情和收件箱中。</p>}
  </section>;
}
