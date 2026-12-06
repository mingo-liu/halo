import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import type { Ref } from 'react';
import { workspaceFile, workspaceFileLimits } from '../../../packages/contracts/workspace.ts';
import type { WorkspaceFile, WorkspaceFileName } from '../../../packages/contracts/workspace.ts';
import { api, ApiError, errorMessage } from '../shared/api.ts';
import { t } from '../i18n/index.ts';
import { Notice } from '../shared/ui.tsx';

type FileEditorHandle = { save: () => Promise<boolean> };
export type WorkspaceSettingsHandle = { save: () => Promise<WorkspaceFileName | null> };

function FileEditor({ ref, name, onUnsavedChange, expanded, hidden, onToggleExpanded }: {
  ref: Ref<FileEditorHandle>;
  name: WorkspaceFileName; onUnsavedChange: (name: WorkspaceFileName, unsaved: boolean) => void;
  expanded: boolean; hidden: boolean; onToggleExpanded: () => void;
}) {
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(false);
  useLayoutEffect(() => {
    if (expanded) editor.current?.focus({ preventScroll: true });
    else if (wasExpanded.current && editor.current?.form?.contains(document.activeElement)) expandButton.current?.focus();
    wasExpanded.current = expanded;
  }, [expanded]);
  const [file, setFile] = useState<WorkspaceFile>();
  const [draft, setDraft] = useState('');
  const [latest, setLatest] = useState<WorkspaceFile>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const dirty = file !== undefined && draft !== file.content;
  const bytes = new TextEncoder().encode(draft).length;
  const limit = workspaceFileLimits[name];
  const path = `/workspace-files/${name}`;
  useEffect(() => {
    const controller = new AbortController();
    void api(path, workspaceFile, { signal: controller.signal }).then((value) => { setFile(value); setDraft(value.content); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [path]);
  useEffect(() => { onUnsavedChange(name, dirty || busy); }, [name, dirty, busy, onUnsavedChange]);
  useImperativeHandle(ref, () => ({ save }));
  async function save() {
    if (busy) return false;
    if (!file || !dirty) return true;
    setError('');
    if (bytes > limit) {
      setInvalid(true); setError('文件超过容量上限，请缩短内容后保存。'); return false;
    }
    setBusy(true);
    try {
      const value = await api(path, workspaceFile, { method: 'PUT', body: { content: draft, version: file.version } });
      setFile(value); setDraft(value.content); setLatest(undefined);
      return true;
    } catch (cause) {
      setError(errorMessage(cause));
      if (cause instanceof ApiError && cause.status === 409) {
        try { setLatest(await api(path, workspaceFile)); } catch { /* Keep the draft if the latest version cannot be fetched. */ }
      }
      return false;
    } finally { setBusy(false); }
  }
  return <form className={`workspace-file-editor${expanded ? ' workspace-file-editor-expanded' : ''}`} hidden={hidden} aria-labelledby={`${id}-heading`} onSubmit={(event) => event.preventDefault()}>
    <div className="workspace-file-heading"><h3 id={`${id}-heading`}>{name}</h3>
      <button ref={expandButton} type="button" className="button subtle" aria-expanded={expanded} aria-controls={`${id}-content`} onClick={onToggleExpanded}>
        {expanded ? <Minimize2 size={16} aria-hidden /> : <Maximize2 size={16} aria-hidden />}{t(expanded ? '收起编辑' : '展开编辑')}
      </button>
    </div>
    <p id={`${id}-help`} className="muted">{t(name === 'SOUL.md' ? '人格、判断原则与沟通风格。' : '经过确认的长期事实、决定与约定。保留条目编号可继续通过聊天更新。')}</p>
    {!file && !error && <p role="status">{t('正在加载…')}</p>}
    <label htmlFor={`${id}-content`}>{t('文件内容')}</label>
    <textarea ref={editor} id={`${id}-content`} name="content" rows={6} maxLength={limit} value={draft} readOnly={!file || busy}
      aria-describedby={`${id}-help ${id}-size`} aria-invalid={invalid || undefined} autoComplete="off"
      onChange={(event) => { setDraft(event.target.value); setInvalid(false); if (invalid) setError(''); }} />
    <p id={`${id}-size`} className="muted">{t('{size} / {limit} KiB', { size: (bytes / 1024).toFixed(1), limit: limit / 1024 })}</p>
    <Notice error={error} />
    {latest && <details className="workspace-file-latest"><summary>{t('查看服务器最新内容')}</summary><pre>{latest.content}</pre></details>}
    {dirty && <div className="settings-actions"><button type="button" className="button subtle" disabled={busy} onClick={() => {
      const saved = latest ?? file;
      setFile(saved); setDraft(saved?.content ?? ''); setLatest(undefined); setError(''); setInvalid(false);
    }}>{t('撤销修改')}</button></div>}
  </form>;
}

export function WorkspaceSettings({ ref, onUnsavedChange, expandedFile, onExpandedChange }: {
  ref: Ref<WorkspaceSettingsHandle>;
  onUnsavedChange: (name: WorkspaceFileName, unsaved: boolean) => void;
  expandedFile: WorkspaceFileName | null; onExpandedChange: (name: WorkspaceFileName | null) => void;
}) {
  const soul = useRef<FileEditorHandle>(null);
  const memory = useRef<FileEditorHandle>(null);
  useImperativeHandle(ref, () => ({ async save() {
    if (soul.current && !await soul.current.save()) return 'SOUL.md';
    if (memory.current && !await memory.current.save()) return 'MEMORY.md';
    return null;
  } }));
  return <section className="settings-section" aria-label={t('人格与记忆')}>
    <p className="settings-stats" hidden={expandedFile !== null}>{t('关闭设置时自动保存，下一项适用任务生效。正在执行的任务继续使用原快照。')}</p>
    {(['SOUL.md', 'MEMORY.md'] satisfies WorkspaceFileName[]).map((name) => <FileEditor key={name} ref={name === 'SOUL.md' ? soul : memory} name={name} onUnsavedChange={onUnsavedChange}
      expanded={expandedFile === name} hidden={expandedFile !== null && expandedFile !== name} onToggleExpanded={() => onExpandedChange(expandedFile === name ? null : name)} />)}
  </section>;
}
