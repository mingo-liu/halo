import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Maximize2, Minimize2, Plus, RotateCcw, Trash2 } from 'lucide-react';
import type { Ref } from 'react';
import { z } from 'zod';
import {
  consolidationResult,
  MEMORY_FILE_LIMIT,
  memoryDistillJobSummary,
  memoryRevision,
  memorySettings,
  memoryTopicFile,
  topicSlug,
  topicSummary,
  uncertainBatchSummary,
  workspaceFile,
  workspaceFileLimits,
} from '../../../packages/contracts/workspace.ts';
import type { ConsolidationResult, MemoryDistillJobSummary, MemoryRevision, MemorySettings, MemoryTopicFile, TopicSlug, TopicSummary, UncertainBatchSummary, WorkspaceFile, WorkspaceFileName } from '../../../packages/contracts/workspace.ts';
import { api, ApiError, errorMessage } from '../shared/api.ts';
import { t } from '../i18n/index.ts';
import { dateText, Notice } from '../shared/ui.tsx';

type FileEditorHandle = { save: () => Promise<boolean>; reload: () => void };
export type WorkspaceSettingsHandle = { save: () => Promise<WorkspaceFileName | null> };

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const revisionSourceLabels: Record<MemoryRevision['source'], string> = {
  tool: '对话工具',
  auto_distill: '后台提炼',
  consolidation: '定期整理',
  ui: '手动编辑',
  revert: '撤销操作',
};

function FileEditor({ ref, name, onUnsavedChange, expanded, hidden, onToggleExpanded, onSaved }: {
  ref: Ref<FileEditorHandle>;
  name: WorkspaceFileName; onUnsavedChange: (name: WorkspaceFileName, unsaved: boolean) => void;
  expanded: boolean; hidden: boolean; onToggleExpanded: () => void; onSaved?: () => void;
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
  const [reloadTick, setReloadTick] = useState(0);
  const dirty = file !== undefined && draft !== file.content;
  const bytes = new TextEncoder().encode(draft).length;
  const limit = workspaceFileLimits[name];
  const path = `/workspace-files/${name}`;
  useEffect(() => {
    const controller = new AbortController();
    void api(path, workspaceFile, { signal: controller.signal }).then((value) => { setFile(value); setDraft(value.content); setLatest(undefined); setError(''); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [path, reloadTick]);
  useEffect(() => { onUnsavedChange(name, dirty || busy); }, [name, dirty, busy, onUnsavedChange]);
  useImperativeHandle(ref, () => ({ save, reload: () => setReloadTick((n) => n + 1) }));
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
      onSaved?.();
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
    <p id={`${id}-help`} className="muted">{t(name === 'SOUL.md' ? '人格、判断原则与沟通风格。' : '核心长期事实、偏好与规则（建议保持在 8 KiB 以内）。详细主题记忆可存放在下方主题文件中按需检索。')}</p>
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

function TopicMemoriesPanel({ hidden, refreshSignal, onChanged }: {
  hidden: boolean;
  refreshSignal: number;
  onChanged: () => void;
}) {
  const [topics, setTopics] = useState<TopicSummary[]>([]);
  const [selected, setSelected] = useState<TopicSlug | null>(null);
  const [file, setFile] = useState<MemoryTopicFile | null>(null);
  const [draft, setDraft] = useState('');
  const [newSlug, setNewSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const loadTopics = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await api('/memory/topics', topicSummary.array(), { signal });
      setTopics(list);
      setSelected((current) => current && list.some((item) => item.topic === current) ? current : list[0]?.topic ?? null);
    } catch (cause) {
      if (!signal?.aborted) setError(errorMessage(cause));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadTopics(controller.signal);
    return () => controller.abort();
  }, [loadTopics, refreshSignal]);

  useEffect(() => {
    if (!selected) { setFile(null); setDraft(''); return; }
    const controller = new AbortController();
    void api(`/memory/topics/${selected}`, memoryTopicFile, { signal: controller.signal })
      .then((value) => { setFile(value); setDraft(value.content); setError(''); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [selected, refreshSignal]);

  const bytes = new TextEncoder().encode(draft).length;
  const dirty = file !== null && draft !== file.content;

  async function createTopic() {
    const parsed = topicSlug.safeParse(newSlug.trim().toLowerCase());
    if (!parsed.success) { setError(parsed.error.issues[0]?.message ?? '主题名称无效。'); return; }
    setBusy(true); setError('');
    try {
      const created = await api(`/memory/topics/${parsed.data}`, memoryTopicFile, {
        method: 'PUT',
        body: { content: `# ${parsed.data}\n\n## Memories\n`, version: EMPTY_SHA256 },
      });
      setNewSlug('');
      await loadTopics();
      setSelected(created.topic);
      setFile(created);
      setDraft(created.content);
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function saveTopic() {
    if (!file || !dirty || busy) return;
    if (bytes > MEMORY_FILE_LIMIT) { setError('文件超过容量上限，请缩短内容后保存。'); return; }
    setBusy(true); setError('');
    try {
      const saved = await api(`/memory/topics/${file.topic}`, memoryTopicFile, {
        method: 'PUT',
        body: { content: draft, version: file.version },
      });
      setFile(saved); setDraft(saved.content);
      await loadTopics();
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function removeTopic() {
    if (!file || busy) return;
    setBusy(true); setError('');
    try {
      await api(`/memory/topics/${file.topic}`, z.object({ ok: z.boolean() }), {
        method: 'DELETE',
        body: { version: file.version },
      });
      setFile(null); setDraft('');
      await loadTopics();
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  return <section className="memory-topics-panel" hidden={hidden} aria-label={t('主题记忆文件')}>
    <div className="workspace-file-heading">
      <h3>{t('主题记忆文件')}</h3>
    </div>
    <p className="muted">{t('存放在 memories/*.md 中的按主题记忆，对话中按需检索，不占用默认上下文。')}</p>
    <div className="memory-topic-create">
      <input type="text" value={newSlug} placeholder={t('新建主题（如 projects、work）')} aria-label={t('新建主题名称')}
        disabled={busy} onChange={(event) => setNewSlug(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void createTopic(); } }} />
      <button type="button" className="button subtle" disabled={busy || !newSlug.trim()} onClick={() => void createTopic()}>
        <Plus size={15} aria-hidden />{t('新建主题')}
      </button>
    </div>
    {topics.length > 0 && <div className="memory-topic-pills" role="tablist" aria-label={t('主题记忆文件')}>
      {topics.map((item) => <button key={item.topic} type="button" role="tab" aria-selected={selected === item.topic}
        className={`button subtle${selected === item.topic ? ' active' : ''}`}
        onClick={() => setSelected(item.topic)}>
        {item.topic}.md <span className="muted">({item.entryCount})</span>
      </button>)}
    </div>}
    {file && <div className="workspace-file-editor">
      <textarea rows={6} maxLength={MEMORY_FILE_LIMIT} value={draft} readOnly={busy} aria-label={file.filePath}
        onChange={(event) => setDraft(event.target.value)} />
      <p className="muted">{t('{size} / {limit} KiB', { size: (bytes / 1024).toFixed(1), limit: MEMORY_FILE_LIMIT / 1024 })}</p>
      <div className="settings-actions">
        <button type="button" className="button primary" disabled={busy || !dirty} onClick={() => void saveTopic()}>{t('保存主题文件')}</button>
        {dirty && <button type="button" className="button subtle" disabled={busy} onClick={() => setDraft(file.content)}>{t('撤销修改')}</button>}
        <button type="button" className="button subtle" disabled={busy} onClick={() => void removeTopic()}><Trash2 size={15} aria-hidden />{t('删除主题')}</button>
      </div>
    </div>}
    <Notice error={error} />
  </section>;
}

function MemoryRevisionsPanel({ hidden, refreshSignal, onReverted }: {
  hidden: boolean;
  refreshSignal: number;
  onReverted: () => void;
}) {
  const [revisions, setRevisions] = useState<MemoryRevision[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void api('/memory/revisions', memoryRevision.array(), { signal: controller.signal })
      .then((list) => { setRevisions(list); setError(''); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [refreshSignal]);

  async function undo(id: string) {
    if (busyId) return;
    setBusyId(id); setError('');
    try {
      await api(`/memory/revisions/${id}/undo`, z.object({ batchId: z.string(), revertedRevisionId: z.string(), filePath: z.string(), version: z.string() }), { method: 'POST' });
      onReverted();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusyId(null); }
  }

  return <section className="memory-revisions-panel" hidden={hidden} aria-label={t('最近记忆变更')}>
    <h3>{t('最近记忆变更')}</h3>
    <Notice error={error} />
    {revisions.length === 0 ? <p className="muted">{t('暂无记忆变更记录。')}</p>
      : <ul className="memory-revisions-list">{revisions.slice(0, 15).map((item) => <li key={item.id} className="memory-revision-item">
        <div>
          <strong>{item.summary}</strong>
          <small className="muted">{item.filePath} · {t(revisionSourceLabels[item.source])} · {dateText(item.createdAt)}</small>
        </div>
        {item.revertedAt !== null ? <span className="muted">{t('已撤销')}</span>
          : item.source !== 'revert' && <button type="button" className="button subtle" disabled={busyId !== null} onClick={() => void undo(item.id)}>
            <RotateCcw size={14} aria-hidden />{t('撤销')}
          </button>}
      </li>)}</ul>}
  </section>;
}

function AutoDistillPanel({ hidden, refreshSignal, onChanged }: {
  hidden: boolean;
  refreshSignal: number;
  onChanged: () => void;
}) {
  const id = useId();
  const [settings, setSettings] = useState<MemorySettings>();
  const [jobs, setJobs] = useState<MemoryDistillJobSummary[]>([]);
  const [uncertain, setUncertain] = useState<UncertainBatchSummary[]>([]);
  const [consolidateInfo, setConsolidateInfo] = useState<ConsolidationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      api('/memory/settings', memorySettings, { signal: controller.signal }),
      api('/memory/distill/jobs', memoryDistillJobSummary.array(), { signal: controller.signal }),
      api('/memory/uncertain', uncertainBatchSummary.array(), { signal: controller.signal }),
    ]).then(([nextSettings, nextJobs, nextUncertain]) => {
      setSettings(nextSettings);
      setJobs(nextJobs);
      setUncertain(nextUncertain);
      setError('');
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [refreshSignal]);

  async function toggle(enabled: boolean) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const updated = await api('/memory/settings', memorySettings, { method: 'PUT', body: { autoDistillEnabled: enabled } });
      setSettings(updated);
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function retryJob(jobId: string) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api(`/memory/distill/jobs/${jobId}/retry`, z.object({ id: z.string() }), { method: 'POST' });
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function runConsolidation() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const res = await api('/memory/consolidate', consolidationResult, { method: 'POST' });
      setConsolidateInfo(res);
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  async function resolveUncertain(batchId: string, decision: 'accept_current' | 'restore_before') {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api(`/memory/uncertain/${batchId}/resolve`, z.object({ batchId: z.string(), resolved: z.boolean() }), {
        method: 'POST',
        body: { decision },
      });
      onChanged();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }

  const parked = jobs.filter((job) => job.state === 'parked');

  return <section className="memory-distill-panel" hidden={hidden} aria-labelledby={`${id}-heading`}>
    <div className="settings-card">
      <label className="settings-row memory-switch-row" htmlFor={`${id}-switch`}>
        <span>
          <strong id={`${id}-heading`}>{t('自动从对话提炼长期记忆')}</strong>
          <small className="muted">{t('开启后，Halo 会在对话空闲时增量提炼明确的个人偏好与决定并自动保存，支持一键撤销。不会修改 SOUL.md，也不会覆盖你手动编辑的内容。')}</small>
        </span>
        <input
          id={`${id}-switch`}
          type="checkbox"
          className="memory-switch"
          {...({ switch: '' } as Record<string, string>)}
          checked={settings?.autoDistillEnabled ?? false}
          disabled={!settings || busy}
          onChange={(event) => void toggle(event.target.checked)}
        />
      </label>
    </div>
    <div className="settings-actions">
      <button type="button" className="button subtle" disabled={busy} onClick={() => void runConsolidation()}>{t('立即整理记忆')}</button>
    </div>
    {consolidateInfo && <p className="muted" role="status">
      {consolidateInfo.movedCount > 0 || consolidateInfo.mergedCount > 0
        ? t('整理完成：下沉 {moved} 条细节，合并 {merged} 条重复。', { moved: consolidateInfo.movedCount, merged: consolidateInfo.mergedCount })
        : t('当前无需自动整理。')}
    </p>}
    {uncertain.length > 0 && <div className="memory-parked-jobs">
      <p className="muted">{t('检测到未确认的记忆写入批次，请核对后选择处理方式：')}</p>
      <ul className="memory-revisions-list">{uncertain.map((batch) => <li key={batch.id} className="memory-revision-item">
        <div>
          <strong>{batch.files.map((file) => file.filePath).join(', ')}</strong>
          <small className="muted">{dateText(batch.createdAt)}</small>
        </div>
        <div className="memory-toast-actions">
          <button type="button" className="button subtle" disabled={busy} onClick={() => void resolveUncertain(batch.id, 'accept_current')}>{t('保留当前文件')}</button>
          <button type="button" className="button subtle" disabled={busy} onClick={() => void resolveUncertain(batch.id, 'restore_before')}>{t('恢复写入前')}</button>
        </div>
      </li>)}</ul>
    </div>}
    {parked.length > 0 && <div className="memory-parked-jobs">
      <p className="muted">{t('以下后台记忆提炼任务已暂停，可核查后重试：')}</p>
      <ul className="memory-revisions-list">{parked.map((job) => <li key={job.id} className="memory-revision-item">
        <div>
          <strong>{job.lastError ?? t('后台记忆提炼失败')}</strong>
          <small className="muted">{t('已重试 {count} 次', { count: job.attempts })} · {dateText(job.updatedAt)}</small>
        </div>
        <button type="button" className="button subtle" disabled={busy} onClick={() => void retryJob(job.id)}>{t('重试')}</button>
      </li>)}</ul>
    </div>}
    <Notice error={error} />
  </section>;
}

export function WorkspaceSettings({ ref, onUnsavedChange, expandedFile, onExpandedChange }: {
  ref: Ref<WorkspaceSettingsHandle>;
  onUnsavedChange: (name: WorkspaceFileName, unsaved: boolean) => void;
  expandedFile: WorkspaceFileName | null; onExpandedChange: (name: WorkspaceFileName | null) => void;
}) {
  const soul = useRef<FileEditorHandle>(null);
  const memory = useRef<FileEditorHandle>(null);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const notifyChanged = useCallback(() => { setRefreshSignal((n) => n + 1); }, []);
  useImperativeHandle(ref, () => ({ async save() {
    if (soul.current && !await soul.current.save()) return 'SOUL.md';
    if (memory.current && !await memory.current.save()) return 'MEMORY.md';
    return null;
  } }));
  return <section className="settings-section" aria-label={t('人格与记忆')}>
    <p className="settings-stats" hidden={expandedFile !== null}>{t('关闭设置时自动保存，下一项适用任务生效。正在执行的任务继续使用原快照。')}</p>
    <AutoDistillPanel hidden={expandedFile !== null} refreshSignal={refreshSignal} onChanged={() => {
      memory.current?.reload();
      notifyChanged();
    }} />
    {(['SOUL.md', 'MEMORY.md'] satisfies WorkspaceFileName[]).map((name) => <FileEditor key={name} ref={name === 'SOUL.md' ? soul : memory} name={name} onUnsavedChange={onUnsavedChange}
      expanded={expandedFile === name} hidden={expandedFile !== null && expandedFile !== name}
      onToggleExpanded={() => onExpandedChange(expandedFile === name ? null : name)}
      onSaved={name === 'MEMORY.md' ? notifyChanged : undefined} />)}
    <TopicMemoriesPanel hidden={expandedFile !== null} refreshSignal={refreshSignal} onChanged={notifyChanged} />
    <MemoryRevisionsPanel hidden={expandedFile !== null} refreshSignal={refreshSignal} onReverted={() => {
      memory.current?.reload();
      notifyChanged();
    }} />
  </section>;
}
