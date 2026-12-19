import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { fileExtension, fileExtensions, MAX_FILE_BYTES, MAX_TOTAL_FILE_BYTES } from '../../../packages/contracts/attachments.ts';
import type { Attachment, UploadFile } from '../../../packages/contracts/attachments.ts';
import { HttpError } from '../errors.ts';

export const documentContent = z.object({ text: z.string(), pdfScanPages: z.array(z.number().int().min(1).max(500)) });
export type ParsedFile = Omit<Attachment, 'id'> & z.infer<typeof documentContent> & { data: Buffer; digest: string };
const parserResult = z.union([documentContent, z.object({ error: z.string() })]);
const images: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

function imageMatches(type: string, data: Buffer): boolean {
  if (type === 'image/png') return data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/jpeg') return data[0] === 255 && data[1] === 216 && data[2] === 255;
  if (type === 'image/gif') return ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'));
  return data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP';
}

function documentText(data: Buffer, extension: 'pdf' | 'docx'): Promise<z.infer<typeof documentContent>> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./file-parser.ts', import.meta.url), { workerData: { data, extension }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
    let settled = false;
    const finish = (content?: z.infer<typeof documentContent>, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error); else if (content) resolve(content);
    };
    const timer = setTimeout(() => finish(undefined, new HttpError(422, '文档解析超时，请缩小文件后重试。')), 15_000);
    worker.once('message', (value: unknown) => {
      const parsed = parserResult.safeParse(value);
      if (!parsed.success) finish(undefined, new HttpError(422, '文档解析失败。'));
      else if ('error' in parsed.data) finish(undefined, new HttpError(422, parsed.data.error));
      else finish(parsed.data);
    });
    worker.once('error', () => finish(undefined, new HttpError(422, '文档解析失败，请缩小文件或转换为文本后重试。')));
    worker.once('exit', () => finish(undefined, new HttpError(422, '文档解析中断，请重试。')));
  });
}

export function uploadFileDigests(files: readonly UploadFile[]): { name: string; digest: string }[] {
  return files.map((file) => ({
    name: file.name,
    digest: createHash('sha256').update(Buffer.from(file.data, 'base64')).digest('hex'),
  }));
}

export async function parseFiles(files: UploadFile[]): Promise<ParsedFile[]> {
  const decoded = files.map((file) => ({ ...file, bytes: Buffer.from(file.data, 'base64') }));
  if (decoded.some(({ bytes }) => bytes.length === 0 || bytes.length > MAX_FILE_BYTES)) throw new HttpError(413, '单个文件不能超过 5 MB，且不能为空。');
  if (decoded.reduce((sum, { bytes }) => sum + bytes.length, 0) > MAX_TOTAL_FILE_BYTES) throw new HttpError(413, '附件总大小不能超过 20 MB。');
  const result: ParsedFile[] = [];
  for (const file of decoded) {
    const extension = fileExtension(file.name);
    if (!fileExtensions.includes(extension)) throw new HttpError(415, `不支持 ${file.name} 的文件格式。`);
    const mediaType = images[extension] ?? (extension === 'pdf' ? 'application/pdf' : extension === 'docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : 'text/plain');
    let text = '';
    let pdfScanPages: number[] = [];
    if (mediaType.startsWith('image/')) {
      if (!imageMatches(mediaType, file.bytes)) throw new HttpError(415, `${file.name} 的内容与图片格式不符。`);
    } else if (extension === 'pdf' || extension === 'docx') {
      if (extension === 'pdf' && !file.bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new HttpError(415, 'PDF 文件格式无效。');
      ({ text, pdfScanPages } = await documentText(file.bytes, extension));
    } else {
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(file.bytes); }
      catch { throw new HttpError(415, `${file.name} 不是 UTF-8 文本，请转换编码后重试。`); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new HttpError(415, `${file.name} 包含二进制内容，无法作为文本读取。`);
      if (!text.trim()) throw new HttpError(422, `${file.name} 没有可读取的文字。`);
      if (text.length > 1_000_000) throw new HttpError(413, '文本内容过长，请拆分后上传。');
    }
    result.push({ name: file.name, mediaType, size: file.bytes.length, data: file.bytes, text, pdfScanPages, digest: createHash('sha256').update(file.bytes).digest('hex') });
  }
  return result;
}
