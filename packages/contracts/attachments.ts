import { z } from 'zod';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 5;
export const MAX_TOTAL_FILE_BYTES = 20 * 1024 * 1024;
export const fileExtensions = ['pdf', 'docx', 'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'js', 'jsx', 'ts', 'tsx', 'go', 'py', 'rs', 'java', 'c', 'cpp', 'h', 'cs', 'rb', 'sh', 'sql', 'log', 'ini', 'png', 'jpg', 'jpeg', 'webp', 'gif'];
export const imageExtensions = ['png', 'jpg', 'jpeg', 'webp', 'gif'];
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}
const fileName = z.string().min(1).max(240).refine((name) => name !== '.' && name !== '..' && !/[\\/\x00-\x1f\x7f]/.test(name), '文件名不能包含路径或控制字符。');
export const uploadFile = z.object({
  name: fileName,
  data: z.string().min(4).max(Math.ceil(MAX_FILE_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/, '文件编码无效。').refine((data) => data.length % 4 === 0, '文件编码无效。'),
}).strict();
export const attachment = z.object({
  id: z.uuid(), name: fileName, mediaType: z.string(), size: z.number().int().positive().max(MAX_FILE_BYTES),
});
export type Attachment = z.infer<typeof attachment>;
export type UploadFile = z.infer<typeof uploadFile>;
