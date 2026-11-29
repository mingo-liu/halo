import { t } from '../i18n.ts';
import { BookOpen, ChevronRight, Database, PanelsTopLeft, Plug, ShieldCheck, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { preferences } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Note, Preferences } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../api.ts';
import { LanguageSettings } from './language-settings.tsx';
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
    catch { setStatus(t('请手动复制：{id}', { id })); }
  }
  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onClose={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <h1 id="settings-title">{t('设置')}</h1>
        <nav aria-label={t('设置分类')}>{sections.map(({ id, label, icon: Icon }) => <button key={id} type="button"
          title={t(label)} aria-current={section === id ? 'page' : undefined} aria-controls={`settings-${id}`}
          onClick={() => { setSection(id); content.current?.scrollTo(0, 0); }}><Icon size={21} strokeWidth={1.6} aria-hidden /><span>{t(label)}</span></button>)}</nav>
      </aside>
      <div className="settings-main">
        <header className="settings-header"><h2>{t(sections.find((item) => item.id === section)?.label ?? '')}</h2>
          <button type="button" className="settings-close" aria-label={t('关闭设置')} ref={(button) => { if (button) button.autofocus = true; }} onClick={() => dialog.current?.close()}><X size={21} strokeWidth={1.7} aria-hidden /></button>
        </header>
        <div ref={content} className="settings-scroll">
          <Notice error={loadError} />
          {!loaded ? !loadError && <p className="muted" role="status">{t('正在加载…')}</p> : <>
            <div id="settings-general" hidden={section !== 'general'}>
              <LanguageSettings />
              <AppearanceSettings />
              <section className="settings-section" aria-labelledby="preferences-heading"><h3 id="preferences-heading">{t('回答偏好')}</h3>
                <form key={JSON.stringify(value)} onSubmit={(event) => void save(event)}>
                  <div className="settings-card">
                    <label className="settings-row">{t('语言')}<select name="language" defaultValue={value.language}>
                      {!['简体中文', 'English'].includes(value.language) && <option value={value.language}>{value.language || t('未设置')}</option>}
                      <option value="简体中文" lang="zh-CN">简体中文</option>
                      <option value="English" lang="en">English</option>
                    </select></label>
                    <label className="settings-row settings-textarea">{t('输出格式')}<textarea name="format" rows={2} maxLength={400} defaultValue={value.format} placeholder={t('例如：简洁、分点回答')} /></label>
                    <label className="settings-row settings-textarea">{t('关注主题')}<textarea name="topics" rows={2} maxLength={400} defaultValue={value.topics} placeholder={t('添加关注的主题')} /></label>
                  </div>
                  <div className="settings-actions"><button className="button primary" disabled={busy}>{t('保存')}</button><span className="live-status" role="status">{t(status)}</span></div>
                </form>
                <Notice error={error} />
              </section>
            </div>
            <div id="settings-connectors" hidden={section !== 'connectors'}><GitHubSettings /></div>
            <div id="settings-permissions" hidden={section !== 'permissions'}><PermissionSettings requests={requests} refresh={refresh} /></div>
            <div id="settings-data" hidden={section !== 'data'}><DataSettings refresh={refresh} /></div>
            <div id="settings-notes" hidden={section !== 'notes'}>
              {notes.length === 0 ? <p className="settings-empty">{t('暂无笔记')}</p> : notes.map((item) => <details className="settings-note settings-card" key={item.id}>
                <summary><ChevronRight size={16} aria-hidden /><span className="settings-note-title">{item.title}</span><span className="muted">v{item.version}</span></summary>
                <Markdown>{item.markdown}</Markdown>
                <button className="button subtle" onClick={() => void copy(item.id)}>{t('复制编号')}</button>
              </details>)}
              <p className="live-status" role="status">{t(status)}</p>
            </div>
          </>}
        </div>
      </div>
    </div>
  </dialog>;
}
