import type { MemoryFilePath, TopicSummary } from '../../../packages/contracts/workspace.ts';
import type { Store } from '../storage/store.ts';
import { memoryFilePath } from '../../../packages/contracts/workspace.ts';
import { normalizedMemoryHash, normalizeMemoryText } from '../storage/memory-store.ts';
import { discoverTopicFiles, readMemoryFileState, topicFromPath } from './memory-fs.ts';
import { contentHash, memoryEntries } from './memory-markdown.ts';

const MAX_TOPIC_SUMMARIES = 20;
const MAX_SUMMARY_CHARS = 120;

function summarizeEntries(entries: readonly { text: string }[]): string {
  const joined = entries.slice(0, 3).map((entry) => normalizeMemoryText(entry.text)).join(' · ');
  if (joined.length <= MAX_SUMMARY_CHARS) return joined;
  return `${joined.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

export function listTopicSummaries(directory: string, warnings: string[] = [], excludedPaths: ReadonlySet<string> = new Set()): TopicSummary[] {
  const summaries: TopicSummary[] = [];
  for (const { topic, filePath } of discoverTopicFiles(directory, warnings)) {
    if (excludedPaths.has(filePath)) continue;
    try {
      const state = readMemoryFileState(directory, filePath);
      if (!state.exists) continue;
      const entries = memoryEntries(state.content, filePath, state.hash);
      summaries.push({
        topic,
        filePath,
        entryCount: entries.length,
        summary: summarizeEntries(entries),
        bytes: Buffer.byteLength(state.content),
      });
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : `${filePath}: unable to read.`);
    }
  }
  return summaries.slice(0, MAX_TOPIC_SUMMARIES);
}

export function syncMemoryIndex(directory: string, store: Store) {
  const warnings: string[] = [];
  const uncertainPaths = store.memory.uncertainFilePaths();
  const quarantined = new Set<MemoryFilePath>();
  for (const item of uncertainPaths) {
    const parsed = memoryFilePath.safeParse(item);
    if (parsed.success) quarantined.add(parsed.data);
  }
  const discovered = discoverTopicFiles(directory, warnings);
  const candidates: MemoryFilePath[] = ['MEMORY.md', ...discovered.map((item) => item.filePath)];
  const parsedFiles = new Map<MemoryFilePath, { exists: boolean; content: string; hash: string; entries: ReturnType<typeof memoryEntries> }>();
  const managedIdLocations = new Map<string, MemoryFilePath[]>();
  let readErrors = false;
  for (const filePath of candidates) {
    if (quarantined.has(filePath)) {
      warnings.push(`${filePath}: has an unresolved uncertain write and is quarantined.`);
      continue;
    }
    try {
      const state = readMemoryFileState(directory, filePath);
      if (!state.exists) continue;
      const entries = memoryEntries(state.content, filePath, state.hash);
      parsedFiles.set(filePath, { ...state, entries });
      for (const entry of entries) {
        if (!entry.managed) continue;
        const list = managedIdLocations.get(entry.id) ?? [];
        list.push(filePath);
        managedIdLocations.set(entry.id, list);
      }
    } catch (error) {
      readErrors = true;
      quarantined.add(filePath);
      warnings.push(error instanceof Error ? error.message : `${filePath}: invalid or unreadable memory file.`);
    }
  }
  // Quarantine files involved in cross-file duplicate managed IDs.
  for (const [entryId, locations] of managedIdLocations) {
    if (locations.length <= 1) continue;
    warnings.push(`Duplicate managed memory ID ${entryId} across ${locations.join(', ')}; quarantined until repaired.`);
    for (const filePath of locations) {
      quarantined.add(filePath);
      parsedFiles.delete(filePath);
    }
  }
  const activeRawHashes = new Set<string>();
  const activeNormalizedHashes = new Set<string>();
  const activeManagedIds = new Set<string>();
  for (const parsed of parsedFiles.values()) {
    for (const entry of parsed.entries) {
      activeRawHashes.add(contentHash(entry.text));
      activeNormalizedHashes.add(normalizedMemoryHash(entry.text));
      if (entry.managed) activeManagedIds.add(entry.id);
    }
  }
  const indexed = new Map(store.memory.listIndexedFiles().map((item) => [item.filePath, item.contentHash]));
  const now = Date.now();
  for (const [filePath, parsed] of parsedFiles) {
    if (indexed.get(filePath) === parsed.hash) continue;
    store.memory.transaction(() => {
      for (const entry of parsed.entries) {
        const rawHash = contentHash(entry.text);
        const normHash = normalizedMemoryHash(entry.text);
        if (!entry.managed) continue;
        const existing = store.memory.getEntryMeta(entry.id);
        if (existing && !existing.forgotten && existing.rawHash === rawHash) {
          // Unchanged managed entry retains origin and authority, updating filePath if moved.
          if (existing.filePath !== filePath || existing.normalizedHash !== normHash) {
            store.memory.upsertEntryMeta({ ...existing, filePath, normalizedHash: normHash, updatedAt: now });
          }
        } else {
          // Externally modified or newly added managed entry upgrades to manual authority.
          store.memory.clearEvidenceForEntry(entry.id);
          store.memory.upsertEntryMeta({
            entryId: entry.id,
            filePath,
            origin: 'manual',
            normalizedHash: normHash,
            rawHash,
            pinned: existing?.pinned ?? false,
            category: existing?.category ?? 'detail',
            explicitCorrection: false,
            sourceThreadId: null,
            sourceRunId: null,
            sourceInputId: null,
            forgotten: false,
            accessCount: existing?.accessCount ?? 0,
            lastAccessedAt: existing?.lastAccessedAt ?? null,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          });
        }
      }
    });
    store.memory.replaceFileIndex(filePath, parsed.hash, topicFromPath(filePath), parsed.entries, now);
  }
  // Remove index entries for deleted files.
  for (const indexedPath of indexed.keys()) {
    if (!parsedFiles.has(indexedPath as MemoryFilePath)) {
      store.memory.removeFileIndex(indexedPath);
    }
  }
  // Mark confirmed external removals of managed IDs as forgotten only when the scan is healthy,
  // the managed ID was not moved, and neither rawHash nor normalizedHash still exists anywhere.
  if (!readErrors && quarantined.size === 0) {
    const removed = store.memory.listEntriesMeta().filter((meta) =>
      !meta.forgotten && !meta.entryId.startsWith('manual-') && !activeManagedIds.has(meta.entryId));
    if (removed.length) store.memory.transaction(() => {
      for (const meta of removed) {
        const stillPresent = activeRawHashes.has(meta.rawHash) || (meta.normalizedHash !== null && activeNormalizedHashes.has(meta.normalizedHash));
        if (stillPresent) {
          store.memory.deleteEntryMeta(meta.entryId);
        } else {
          if (meta.normalizedHash) store.memory.suppressEntryEvidence(meta.entryId, meta.normalizedHash, 'external_removal', now);
          store.memory.upsertEntryMeta({ ...meta, forgotten: true, updatedAt: now });
        }
      }
    });
  }
  const topics: TopicSummary[] = [];
  for (const { topic, filePath } of discovered) {
    const file = parsedFiles.get(filePath);
    if (!file) continue;
    topics.push({ topic, filePath, entryCount: file.entries.length, summary: summarizeEntries(file.entries),
      bytes: Buffer.byteLength(file.content) });
    if (topics.length === MAX_TOPIC_SUMMARIES) break;
  }
  return { warnings, quarantined, parsedFiles, topics };
}
