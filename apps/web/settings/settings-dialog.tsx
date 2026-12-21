import { answerLanguages } from './answer-languages.ts';
import { t } from '../i18n/index.ts';
import { Database, FileText, PanelsTopLeft, Plug, Shield, ShieldCheck, SlidersHorizontal, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { preferences } from '../../../packages/contracts/index.ts';
import type { AccessRequest, Preferences } from '../../../packages/contracts/index.ts';
import { api, errorMessage } from '../shared/api.ts';
import { NotificationSettings } from './notification-settings.tsx';
import { LanguageSettings } from './language-settings.tsx';
import { AppearanceSettings } from './appearance-settings.tsx';
import { ConnectorsSettings } from './connectors-settings.tsx';
import { PermissionSettings } from './permission-settings.tsx';
import type { PermissionSettingsHandle } from './permission-settings.tsx';
import { DataSettings } from './data-settings.tsx';
import { ExecutionSecuritySettings } from './execution-security-settings.tsx';
import { Notice } from '../shared/ui.tsx';
import { WorkspaceSettings } from './workspace-settings.tsx';
import type { WorkspaceSettingsHandle } from './workspace-settings.tsx';
import type { WorkspaceFileName } from '../../../packages/contracts/workspace.ts';
import { ModelSettings } from './model-settings.tsx';

export type SettingsSection = 'general' | 'models' | 'workspace' | 'connectors' | 'permissions' | 'execution-security' | 'data';
const sections = [
  { id: 'general', label: '常规', icon: PanelsTopLeft },
  { id: 'models', label: '模型与提供商', icon: SlidersHorizontal },
  { id: 'workspace', label: '人格与记忆', icon: FileText },
  { id: 'connectors', label: '第三方连接', icon: Plug },
  { id: 'permissions', label: '权限中心', icon: ShieldCheck },
  { id: 'execution-security', label: '执行安全', icon: Shield },
  { id: 'data', label: '数据管理', icon: Database },
] satisfies { id: SettingsSection; label: string; icon: typeof PanelsTopLeft }[];

export function SettingsDialog({ value, requests, loaded, loadError, initialSection, refresh, onClose }: {
  value: Preferences; requests: AccessRequest[]; loaded: boolean; loadError: string; initialSection: SettingsSection;
  refresh: () => void; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const errorSummary = useRef<HTMLDivElement>(null);
  const permissionSettings = useRef<PermissionSettingsHandle>(null);
  const workspaceSettings = useRef<WorkspaceSettingsHandle>(null);
  const saving = useRef(false);
  const [section, setSection] = useState(initialSection);
  const [visited, setVisited] = useState(() => new Set([initialSection]));
  const [expandedFile, setExpandedFile] = useState<WorkspaceFileName | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [edits, setEdits] = useState<Partial<Preferences>>({});
  const [saved, setSaved] = useState<{ previous: Preferences; result: Preferences }>();
  // A later section can fail to save before the parent refreshes its preferences.
  const current = saved?.previous === value ? saved.result : value;
  const draft = { ...current, ...edits };
  const preferencesDirty = Object.keys(edits).length > 0;
  function edit(field: keyof Preferences, text: string) {
    setEdits((previous) => {
      const next = { ...previous, [field]: text };
      if (text === current[field]) delete next[field];
      return next;
    });
  }
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const [unsavedFiles, setUnsavedFiles] = useState({ 'SOUL.md': false, 'MEMORY.md': false });
  const dirty = preferencesDirty || permissionsDirty || Object.values(unsavedFiles).some(Boolean);
  const onUnsavedChange = useCallback((name: WorkspaceFileName, unsaved: boolean) => {
    setUnsavedFiles((previous) => previous[name] === unsaved ? previous : { ...previous, [name]: unsaved });
  }, []);
  useLayoutEffect(() => { dialog.current?.showModal(); }, []);
  useLayoutEffect(() => { if (!busy && error) errorSummary.current?.focus(); }, [busy, error]);
  useEffect(() => {
    if (!dirty && !busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, busy]);
  function showSection(next: SettingsSection) {
    setVisited((previous) => previous.has(next) ? previous : new Set(previous).add(next));
    setExpandedFile(null); setSection(next); content.current?.scrollTo(0, 0);
  }
  async function saveChanges() {
    if (saving.current) return false;
    saving.current = true;
    setBusy(true); setError('');
    try {
      if (preferencesDirty) {
        const result = await api('/preferences', preferences, { method: 'PUT', body: draft });
        setSaved({ previous: value, result });
        setEdits({});
      }
      const failedFile = await workspaceSettings.current?.save();
      if (failedFile) {
        setError(t('{name} 自动保存失败，修改已保留。请检查文件内容后再次关闭设置。', { name: failedFile }));
        showSection('workspace'); return false;
      }
      if (permissionSettings.current && !await permissionSettings.current.save()) {
        setError('工具权限自动保存失败，修改已保留。请检查后再次关闭设置。');
        showSection('permissions'); return false;
      }
      refresh();
      return true;
    } catch (cause) { setError(errorMessage(cause)); showSection('general'); return false; }
    finally { saving.current = false; setBusy(false); }
  }
  async function requestClose() {
    if (await saveChanges()) dialog.current?.close();
  }
  return <dialog ref={dialog} className={`settings-dialog${expandedFile ? ' settings-dialog-expanded' : ''}`} aria-labelledby="settings-title" aria-busy={busy} closedby={busy ? 'none' : 'closerequest'} onCancel={(event) => { if (event.target !== event.currentTarget) return; event.preventDefault(); if (expandedFile && !saving.current) setExpandedFile(null); else void requestClose(); }} onClose={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <p className="sr-only" role="status">{busy ? t('正在保存…') : ''}</p>
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <h1 id="settings-title">{t('设置')}</h1>
        <nav aria-label={t('设置分类')}>{sections.map(({ id, label, icon: Icon }) => <button key={id} type="button"
          title={t(label)} aria-current={section === id ? 'page' : undefined} aria-controls={`settings-${id}`}
          disabled={busy} onClick={() => showSection(id)}><Icon size={21} strokeWidth={1.6} aria-hidden /><span>{t(label)}</span></button>)}</nav>
      </aside>
      <div className="settings-main">
        <header className="settings-header"><h2>{t(sections.find((item) => item.id === section)?.label ?? '')}</h2>
          <button type="button" className="settings-close" aria-label={t('关闭设置')} disabled={busy} ref={(button) => { if (button) button.autofocus = true; }} onClick={() => void requestClose()}><X size={21} strokeWidth={1.7} aria-hidden /></button>
        </header>
        <div ref={content} className="settings-scroll" inert={busy}>
          <Notice error={loadError} />
          {error && <div ref={errorSummary} tabIndex={-1}><Notice error={error} /></div>}
          {!loaded ? !loadError && <p className="muted" role="status">{t('正在加载…')}</p> : <>
            <div id="settings-general" hidden={section !== 'general'}>
              <LanguageSettings />
              <AppearanceSettings />
              {visited.has('general') && <NotificationSettings />}
              <section className="settings-section" aria-labelledby="preferences-heading"><h3 id="preferences-heading">{t('回答偏好')}</h3>
                <form aria-labelledby="preferences-heading" onSubmit={(event) => event.preventDefault()}>
                  <div className="settings-card">
                    <label className="settings-row">{t('语言')}<select name="language" value={draft.language} onChange={(event) => edit('language', event.target.value)}>
                      {answerLanguages(current.language, draft.language).map(language =>
                        <option key={language} value={language} lang={language === '简体中文' ? 'zh-CN' : language === 'English' ? 'en' : undefined}>
                          {language || t('未设置')}
                        </option>)}
                    </select></label>
                    <label className="settings-row settings-textarea">{t('输出格式')}<textarea name="format" rows={2} maxLength={400} value={draft.format} onChange={(event) => edit('format', event.target.value)} placeholder={t('例如：简洁、分点回答')} /></label>
                    <label className="settings-row settings-textarea">{t('关注主题')}<textarea name="topics" rows={2} maxLength={400} value={draft.topics} onChange={(event) => edit('topics', event.target.value)} placeholder={t('添加关注的主题')} /></label>
                  </div>
                </form>
              </section>
            </div>
            <div id="settings-connectors" hidden={section !== 'connectors'}>{visited.has('connectors') && <ConnectorsSettings beforeConnect={saveChanges} />}</div>
            <div id="settings-models" hidden={section !== 'models'}>{section === 'models' && <ModelSettings />}</div>
            <div id="settings-workspace" hidden={section !== 'workspace'}>{visited.has('workspace') && <WorkspaceSettings ref={workspaceSettings} onUnsavedChange={onUnsavedChange} expandedFile={expandedFile} onExpandedChange={(name) => { setExpandedFile(name); content.current?.scrollTo(0, 0); }} />}</div>
            <div id="settings-permissions" hidden={section !== 'permissions'}>{visited.has('permissions') && <PermissionSettings ref={permissionSettings} requests={requests} refresh={refresh} onUnsavedChange={setPermissionsDirty} />}</div>
            <div id="settings-execution-security" hidden={section !== 'execution-security'}>{section === 'execution-security' && <ExecutionSecuritySettings />}</div>
            <div id="settings-data" hidden={section !== 'data'}>{visited.has('data') && <DataSettings refresh={refresh} />}</div>
          </>}
        </div>
      </div>
    </div>
  </dialog>;
}
