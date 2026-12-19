import { HttpError } from '../errors.ts';

export const oauthMaxBytes = 256 * 1024;
const apiMaxBytes = 5 * 1024 * 1024;

// Bound nesting before JSON.parse, recursive schema validation and Docs/Gmail text extraction.
function checkDepth(text: string): void {
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '[' || char === '{')) {
      if (++depth > 64) throw new HttpError(502, '连接器响应嵌套过深。');
    } else if (!quoted && (char === ']' || char === '}')) depth--;
  }
}

export async function readBoundedJson(response: Response, maxBytes = apiMaxBytes): Promise<unknown> {
  if (!response.body) throw new HttpError(502, '连接器响应为空。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(502, '连接器响应过大，请缩小请求范围。');
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  text += decoder.decode();
  checkDepth(text);
  return JSON.parse(text);
}
