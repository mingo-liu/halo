import { t } from '../i18n/index.ts';
import { FileText, Plus, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { fileExtension, fileExtensions, imageExtensions, MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_FILE_BYTES } from '../../../packages/contracts/attachments.ts';
import type { Attachment, UploadFile } from '../../../packages/contracts/attachments.ts';

export function fileSize(size: number): string {
  return size < 1024 * 1024 ? `${Math.max(1, Math.ceil(size / 1024))} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function DraftFile({ file, disabled, remove }: { file: File; disabled: boolean; remove: () => void }) {
  const [preview, setPreview] = useState('');
  useEffect(() => {
    if (!imageExtensions.includes(fileExtension(file.name))) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <div className="attachment-card" role="listitem">
    {preview ? <img className="attachment-preview" src={preview} alt={file.name} /> : <FileText className="attachment-file-icon" size={28} aria-hidden />}
    <span className="attachment-name" title={file.name}>{file.name}</span>
    <span className="attachment-size">{fileSize(file.size)}</span>
    <button type="button" className="attachment-remove" aria-label={t('移除 {v0}', { v0: file.name })} disabled={disabled} onClick={remove}><X size={14} aria-hidden /></button>
  </div>;
}

export function FilePicker({ files, onChange, onError, disabled }: {
  files: File[]; onChange: (files: File[]) => void; onError: (error: string) => void; disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  return <>
    {files.length > 0 && <div className="composer-attachments" role="list" aria-label={t('已选择的附件')} aria-busy={disabled}>
      {files.map((file, index) => <DraftFile key={`${file.name}:${file.size}:${file.lastModified}`} file={file} disabled={disabled}
        remove={() => onChange(files.filter((_, position) => position !== index))} />)}
      {disabled && <p className="attachment-upload-status" role="status">{t('正在上传文件…')}</p>}
    </div>}
    <label className="sr-only" htmlFor={id}>{t('选择要上传的文件')}</label>
    <input className="sr-only" id={id} ref={input} type="file" name="attachments" tabIndex={-1} multiple accept={fileExtensions.map((extension) => `.${extension}`).join(',')} disabled={disabled}
      onChange={(event) => {
        const selected = [...(event.currentTarget.files ?? [])];
        event.currentTarget.value = '';
        const added = selected.filter((file) => !files.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified));
        const next = [...files, ...added];
        const unsupported = added.find((file) => !fileExtensions.includes(fileExtension(file.name)));
        if (unsupported) { onError(t('不支持 {name} 的格式。请选择 PDF、DOCX、文本、代码或常见图片。', { name: unsupported.name })); return; }
        if (next.length > MAX_FILES) { onError('每条消息最多添加 5 个文件。'); return; }
        if (added.some((file) => !file.size || file.size > MAX_FILE_BYTES)) { onError('文件不能为空，单个文件不能超过 5 MB。'); return; }
        if (next.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_FILE_BYTES) { onError('附件总大小不能超过 20 MB。'); return; }
        onError('');
        onChange(next);
      }} />
    <button type="button" className="icon-button attachment-add" aria-label={t('上传文件')} aria-controls={id} title={t('上传文件（最多 5 个，单个不超过 5 MB）')} disabled={disabled} onClick={() => input.current?.click()}><Plus size={23} aria-hidden /></button>
  </>;
}

export function encodeFile(file: File): Promise<UploadFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') { reject(new Error('文件读取失败')); return; }
      resolve({ name: file.name, data: reader.result.slice(reader.result.indexOf(',') + 1) });
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.onabort = () => reject(new Error('文件读取已取消'));
    reader.readAsDataURL(file);
  });
}

export function MessageFiles({ files }: { files: Attachment[] }) {
  return <div className="message-attachments" role="list" aria-label={t('消息附件')}>
    {files.map((file) => <div role="listitem" key={file.id}><a className="attachment-card" href={`/api/attachments/${file.id}`} download={file.name} title={t('下载 {v0}', { v0: file.name })}>
      {file.mediaType.startsWith('image/') ? <img className="attachment-preview" src={`/api/attachments/${file.id}?inline=1`} alt={file.name} /> : <FileText className="attachment-file-icon" size={28} aria-hidden />}
      <span className="attachment-name">{file.name}</span><span className="attachment-size">{fileSize(file.size)}</span>
    </a></div>)}
  </div>;
}
