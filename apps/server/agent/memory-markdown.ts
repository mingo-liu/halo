import { createHash } from 'node:crypto';
import type { TopicSlug } from '../../../packages/contracts/workspace.ts';
import { HttpError } from '../errors.ts';

export const SOUL_TEMPLATE = `# SOUL

This file defines Halo's personality, values, judgment, and communication style.
Halo reads it at the start of each new task and follows it within the bounds of its built-in rules and the user's current instructions.
The user can edit this file directly or explicitly ask Halo to update it.

Be clear, candid, and concise. Explain uncertainty and give reasons for disagreement.
`;

export const MEMORY_TEMPLATE = `# MEMORY

This file stores durable core facts, strong preferences, and standing decisions that remain useful across conversations.
Halo saves, updates, or removes memories at the user's request, and can also extract clear preferences in the background when enabled in Settings.
Detailed project or domain notes can live in topic files under memories/*.md and are retrieved on demand.
The user can review, edit, or undo changes at any time. Keep entries concise and specific, and avoid temporary progress, assumptions, and credentials.

## Memories
`;

export function topicTemplate(topic: TopicSlug): string {
  return `# ${topic}\n\n## Memories\n`;
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

// Unmanaged paragraphs remain editable without requiring users to add metadata.
// Offset-based manual IDs are scoped by filePath + version when provided.
export function memoryEntries(markdown: string, filePath?: string, version?: string) {
  const heading = /^## Memories\r?$/m.exec(markdown);
  const bodyStart = heading ? heading.index + heading[0].length + 1 : 0;
  const entries: { id: string; text: string; start: number; end: number; managed: boolean }[] = [];
  const pattern = /<!-- halo-memory:([\w-]+) updated:[^\n]* -->\r?\n([\s\S]*?)\r?\n<!-- \/halo-memory -->|([^\n]+(?:\n(?!\r?\n|<!-- halo-memory:)[^\n]+)*)/g;
  const scopePrefix = filePath && version ? `${contentHash(`${filePath}:${version}`).slice(0, 8)}-` : '';
  for (const match of markdown.slice(bodyStart).matchAll(pattern)) {
    const text = (match[2] ?? match[3] ?? '').trim();
    if (!text) continue;
    const managed = match[1] !== undefined;
    entries.push({
      id: match[1] ?? `manual-${scopePrefix}${bodyStart + match.index}-${contentHash(text).slice(0, 12)}`,
      text,
      start: bodyStart + match.index,
      end: bodyStart + match.index + match[0].length,
      managed,
    });
  }
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    throw new Error('MEMORY.md: duplicate entry IDs; repair the file before editing.');
  }
  const managedCount = entries.filter((entry) => entry.managed).length;
  if ([...markdown.slice(bodyStart).matchAll(/<!-- halo-memory:/g)].length !== managedCount
    || [...markdown.slice(bodyStart).matchAll(/<!-- \/halo-memory -->/g)].length !== managedCount) {
    throw new Error('MEMORY.md: invalid entry markers; repair the file before editing.');
  }
  return entries;
}

export function renderManagedBlock(id: string, text: string): string {
  if (text.includes('<!--') || text.includes('## Memories')) {
    throw new HttpError(400, 'Memory text contains reserved Markdown markers.');
  }
  return `<!-- halo-memory:${id} updated:${new Date().toISOString()} -->\n${text}\n<!-- /halo-memory -->`;
}
