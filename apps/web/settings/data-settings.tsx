import { t } from '../i18n/index.ts';
import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { z } from 'zod';
import { dataSummary, MAX_MEMORY_IMPORT_BYTES, memoryArchive, memoryImportResult } from '../../../packages/contracts/data.ts';
import { api, download, errorMessage, success } from '../shared/api.ts';
import { Notice } from '../shared/ui.tsx';

const nativeInvoker = 'commandForElement' in HTMLButtonElement.prototype;

export function DataSettings({ refresh }: { refresh: () => void }) {
  const [summary, setSummary] = useState<z.infer<typeof dataSummary>>();
  const [draft, setDraft] = useState<z.infer<typeof memoryArchive>>();
  const [importKey, setImportKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resetError, setResetError] = useState('');
  const [status, setStatus] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const fileSelection = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    void api('/data/summary', dataSummary, { signal: controller.signal }).then(setSummary)
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, []);
  async function preview(event: ChangeEvent<HTMLInputElement>) {
    const selection = ++fileSelection.current;
    const file = event.currentTarget.files?.[0];
    setDraft(undefined);
    setError('');
    setStatus('');
    setImportKey(crypto.randomUUID());
    if (!file) return;
    if (file.size > MAX_MEMORY_IMPORT_BYTES) { setError('记忆文件不能超过 8 MB。'); return; }
    try {
      const value = memoryArchive.parse(JSON.parse(await file.text()));
      if (selection !== fileSelection.current) return;
      if (!value.preferences) { setError('文件中没有可导入的回答偏好。'); return; }
      setDraft(value);
    } catch { if (selection === fileSelection.current) setError('文件格式无效。请选择 Halo 导出的记忆 JSON。'); }
  }
  async function importFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft?.preferences) return;
    const form = event.currentTarget;
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await api('/data/memory', memoryImportResult, { method: 'POST', body: {
        key: importKey, memory: { version: 1, notes: draft.notes, preferences: draft.preferences },
      } });
      setStatus('已更新回答偏好。');
      setDraft(undefined);
      form.reset();
      setSummary(await api('/data/summary', dataSummary));
      refresh();
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  async function exportFile(kind: 'memory' | 'export') {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      await download(`/data/${kind}`, kind === 'memory' ? 'halo-memory.json' : 'halo-data.ndjson');
      setStatus('导出文件已准备好，请查看浏览器下载。');
    } catch (cause) { setError(errorMessage(cause)); }
    finally { setBusy(false); }
  }
  async function reset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setResetError('');
    try {
      await api('/data/reset', success, { method: 'POST', body: { confirmation: confirmation === t('重置 Halo') ? '重置 Halo' : confirmation } });
      window.location.assign('/settings');
    } catch (cause) { setResetError(errorMessage(cause)); setError(errorMessage(cause)); setBusy(false); }
  }
  return <section className="settings-section" aria-label={t('工作台数据')}>
    {summary && <p className="settings-stats">{t('{threads} 个会话 · {runs} 项任务 · {attachments} 个附件 · {watches} 条关注 · {followUps} 项跟进', summary)}</p>}
    <div className="settings-card">
      <div className="settings-row"><span>{t('导出记忆')}</span><button className="button subtle" aria-label={t('导出记忆')} disabled={busy} onClick={() => void exportFile('memory')}>{t('导出')}</button></div>
      <div className="settings-row"><span>{t('导出工作台数据')}</span><button className="button subtle" aria-label={t('导出工作台数据')} disabled={busy} onClick={() => void exportFile('export')}>{t('导出')}</button></div>
    </div>
    <form className="settings-card settings-import" onSubmit={(event) => void importFile(event)}>
      <div className="settings-row"><span>{t('导入记忆')}</span>
        <label className="button secondary settings-file">{t('选择文件')}<input className="sr-only" type="file" accept=".json,application/json" aria-label={t('记忆 JSON 文件')} disabled={busy} onChange={(event) => void preview(event)} /></label>
      </div>
      {draft && <div className="settings-import-preview">
        <p>{t(draft.notes.length ? '导入将覆盖回答偏好。文件中的旧笔记不会导入。' : '导入将覆盖回答偏好。')}</p>
        <button className="button primary" disabled={busy}>{t('确认导入')}</button>
      </div>}
    </form>
    <div className="settings-card settings-reset"><div className="settings-row"><span>{t('重置工作台')}</span>
      <button className="button subtle settings-danger" disabled={busy} {...(nativeInvoker ? { commandfor: 'halo-reset-dialog', command: 'show-modal' } : {})}
        onClick={() => { setResetError(''); setConfirmation(''); if (!nativeInvoker) dialog.current?.showModal(); }}>{t('重置')}</button>
    </div></div>
    <details className="settings-help"><summary>{t('导入与导出说明')}</summary>
      <p>{t('记忆 JSON 只导入回答偏好，上限 8 MB。旧笔记仍可随记忆或工作台数据导出。工作台导出不含连接凭据和任务检查点；完整恢复请使用数据库备份。导出工作台前需等待任务完成。')}</p>
    </details>
    <Notice error={error} /><p className="live-status" role="status">{t(status)}</p>
    <dialog ref={dialog} id="halo-reset-dialog" className="thread-dialog" aria-labelledby="reset-heading" aria-describedby="reset-progress" onCancel={(event) => { if (busy) event.preventDefault(); }}>
      <form className="panel-form connector-form" onSubmit={(event) => void reset(event)}>
        <h1 id="reset-heading">{t('重置 Halo？')}</h1>
        <p>{t('服务端工作台数据将被删除，无法在网页中恢复。输入“{confirmation}”以确认。', { confirmation: t('重置 Halo') })}</p>
        <label>{t('确认文字')}<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required autoComplete="off" /></label>
        <Notice error={resetError} />
        <p id="reset-progress" className="live-status" role="status">{busy ? t('正在重置，请稍候。') : ''}</p>
        <div className="actions"><button type="button" className="button secondary" ref={(button) => { if (button) button.autofocus = true; }} disabled={busy} onClick={() => { dialog.current?.close(); setError(''); }}>{t('取消')}</button>
          <button className="button danger" disabled={busy || confirmation !== t('重置 Halo')}>{busy ? t('正在重置…') : t('确认删除并重置')}</button></div>
      </form>
    </dialog>
  </section>;
}
