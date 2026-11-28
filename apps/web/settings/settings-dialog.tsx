import { BookOpen, ChevronRight, Database, PanelsTopLeft, Plug, ShieldCheck, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { preferences } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Note, Preferences } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { AppearanceSettings } from './appearance-settings.tsx';
import { GitHubSettings } from './github-settings.tsx';
import { PermissionSettings } from './permission-settings.tsx';
import { DataSettings } from './data-settings.tsx';
import { Markdown, Notice } from '../ui.tsx';

export type SettingsSection = 'general' | 'connectors' | 'permissions' | 'data' | 'notes';
const sections = [
  { id: 'general', label: '常规', icon: PanelsTopLeft },
  { id: 'connectors', label: '第三方连接', icon: Plug },
  { id: 'permissions', label: '权限中心', icon: ShieldCheck },
  { id: 'data', label: '数据管理', icon: Database },
  { id: 'notes', label: '笔记', icon: BookOpen },
] satisfies { id: SettingsSection; label: string; icon: typeof PanelsTopLeft }[];

export function SettingsDialog({ value, notes, requests, loaded, loadError, initialSection, refresh, onClose }: {
  value: Preferences; notes: Note[]; requests: AccessRequest[]; loaded: boolean; loadError: string; initialSection: SettingsSection;
  refresh: () => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [section, setSection] = useState(initialSection);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await api('/preferences', preferences, { method: 'PUT', body: Object.fromEntries(new FormData(event.currentTarget)) });
      refresh();
      setStatus('已保存');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  async function copy(id: string) {
    try { await navigator.clipboard.writeText(id); setStatus('编号已复制'); }
    catch { setStatus(`请手动复制：${id}`); }
  }
  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onClose={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <h1 id="settings-title">设置</h1>
        <nav aria-label="设置分类">{sections.map(({ id, label, icon: Icon }) => <button key={id} type="button"
          title={label} aria-current={section === id ? 'page' : undefined} aria-controls={`settings-${id}`}
          onClick={() => { setSection(id); content.current?.scrollTo(0, 0); }}><Icon size={21} strokeWidth={1.6} aria-hidden /><span>{label}</span></button>)}</nav>
      </aside>
      <div className="settings-main">
        <header className="settings-header"><h2>{sections.find((item) => item.id === section)?.label}</h2>
          <button type="button" className="settings-close" aria-label="关闭设置" ref={(button) => { if (button) button.autofocus = true; }} onClick={() => dialog.current?.close()}><X size={21} strokeWidth={1.7} aria-hidden /></button>
        </header>
        <div ref={content} className="settings-scroll">
          <Notice error={loadError} />
          {!loaded ? !loadError && <p className="muted" role="status">正在加载…</p> : <>
            <div id="settings-general" hidden={section !== 'general'}>
              <AppearanceSettings />
              <section className="settings-section" aria-labelledby="preferences-heading"><h3 id="preferences-heading">回答偏好</h3>
                <form key={JSON.stringify(value)} onSubmit={(event) => void save(event)}>
                  <div className="settings-card">
                    <label className="settings-row">语言<input name="language" maxLength={60} defaultValue={value.language} /></label>
                    <label className="settings-row settings-textarea">输出格式<textarea name="format" rows={2} maxLength={400} defaultValue={value.format} placeholder="例如：简洁、分点回答" /></label>
                    <label className="settings-row settings-textarea">关注主题<textarea name="topics" rows={2} maxLength={400} defaultValue={value.topics} placeholder="添加关注的主题" /></label>
                  </div>
                  <div className="settings-actions"><button className="button primary" disabled={busy}>保存</button><span className="live-status" role="status">{status}</span></div>
                </form>
                <Notice error={error} />
              </section>
            </div>
            <div id="settings-connectors" hidden={section !== 'connectors'}><GitHubSettings /></div>
            <div id="settings-permissions" hidden={section !== 'permissions'}><PermissionSettings requests={requests} refresh={refresh} /></div>
            <div id="settings-data" hidden={section !== 'data'}><DataSettings refresh={refresh} /></div>
            <div id="settings-notes" hidden={section !== 'notes'}>
              {notes.length === 0 ? <p className="settings-empty">暂无笔记</p> : notes.map((item) => <details className="settings-note settings-card" key={item.id}>
                <summary><ChevronRight size={16} aria-hidden /><span className="settings-note-title">{item.title}</span><span className="muted">v{item.version}</span></summary>
                <Markdown>{item.markdown}</Markdown>
                <button className="button subtle" onClick={() => void copy(item.id)}>复制编号</button>
              </details>)}
              <p className="live-status" role="status">{status}</p>
            </div>
          </>}
        </div>
      </div>
    </div>
  </dialog>;
}
