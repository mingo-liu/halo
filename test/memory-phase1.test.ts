import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import {
  contentHash,
  initializeWorkspace,
  loadWorkspaceContext,
  MEMORY_TEMPLATE,
  MemoryMutationService,
  readMemoryFileState,
  readWorkspaceFile,
  WorkspaceMemory,
} from '../apps/server/agent/workspace-memory.ts';
import { defaultSandboxSettings, SandboxPolicy } from '../apps/server/agent/sandbox-policy.ts';
import { Store } from '../apps/server/storage/store.ts';
import { createServer } from '../apps/server/http.ts';
import { memoryRevision, memoryTopicFile, topicSummary } from '../packages/contracts/workspace.ts';

test('tiered topic files, FTS5 + short CJK/Latin search, query escaping, and external edit authority', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p1-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const parent = store.createRun({ prompt: 'save memories', requestKey: randomUUID(), trigger: 'manual' });
  store.dispatchAttempt(store.createAttempt(parent.id, 0), 1);
  const memory = new WorkspaceMemory(dir, store);
  const service = memory.service;

  // Create topic memory via tool
  store.beginOperation({ runId: parent.id, taskId: 1, callId: 'c1', tool: 'remember', arguments: '{}', replay: 'safe' });
  const saved = z.object({ id: z.string(), filePath: z.string(), version: z.string() }).parse(
    JSON.parse(memory.change({
      taskId: 1,
      runId: parent.id,
      version: contentHash(''),
      change: { action: 'remember', text: '部署约定 Go NAS 与 AI 服务。', topic: 'projects' },
    })),
  );
  assert.equal(saved.filePath, 'memories/projects.md');
  assert.equal(store.memory.getEntryMeta(saved.id)?.origin, 'explicit_tool');

  // Verify topic directory appears in loadWorkspaceContext
  const ctx = loadWorkspaceContext(dir, true);
  assert.equal(ctx.topics.length, 1);
  assert.equal(ctx.topics[0]?.topic, 'projects');
  assert.equal(ctx.topics[0]?.entryCount, 1);

  // Verify FTS5 (>= 3 chars) and LIKE fallback (< 3 chars for both CJK and Latin)
  for (const query of ['部署约定', '部署', 'Go', 'AI', 'NAS', '部署 Go']) {
    const hits = memory.search(parent.id, { query });
    assert.ok(hits.some((item) => item.entryId === saved.id), `Expected hit for query "${query}"`);
    assert.equal(hits[0]?.version, saved.version);
  }
  // Verify FTS syntax / LIKE wildcard escaping never throws or matches wildcards literally
  assert.deepEqual(memory.search(parent.id, { query: '"unclosed' }), []);
  assert.deepEqual(memory.search(parent.id, { query: '%' }), []);
  assert.deepEqual(memory.search(parent.id, { query: '_' }), []);

  // Access count incremented by search
  assert.ok((store.memory.getEntryMeta(saved.id)?.accessCount ?? 0) >= 6);

  // External edit to managed entry upgrades origin to manual
  const raw = readWorkspaceFile(dir, 'memories/projects.md');
  writeFileSync(join(dir, 'memories', 'projects.md'), raw.replace('部署约定 Go NAS 与 AI 服务。', '个人项目用 Docker，生产用 Kubernetes。'));
  service.syncIndex();
  assert.equal(store.memory.getEntryMeta(saved.id)?.origin, 'manual');
  assert.ok(memory.search(parent.id, { query: 'Kubernetes' }).some((item) => item.entryId === saved.id));

  // Stripping HTML comment markers while preserving text must NOT mark the fact forgotten
  writeFileSync(join(dir, 'memories', 'projects.md'), '# projects\n\n## Memories\n\n个人项目用 Docker，生产用 Kubernetes。\n');
  service.syncIndex();
  assert.equal(store.memory.getEntryMeta(saved.id), undefined);
  assert.equal(store.forgottenMemories().length, 0);

  // Scheduled and subagent runs cannot search or read topic memory
  const scheduled = store.createRun({ prompt: 'sched', trigger: 'schedule', requestKey: randomUUID() });
  assert.throws(() => memory.search(scheduled.id, { query: 'Docker' }), /private/);
  assert.throws(() => memory.readTopic(scheduled.id, 'projects'), /private/);
  const child = store.createSubagent(store.getRun(parent.id)!, 900, { title: 'child', task: 'research', mode: 'background' });
  assert.throws(() => memory.search(child.childRunId, { query: 'Docker' }), /private/);
  assert.throws(() => memory.readTopic(child.childRunId, 'projects'), /private/);
});

test('conflict-safe undo supports fast path, entry-level inverse after subsequent edits, and conflict rejection', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p1-undo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initializeWorkspace(dir);
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const service = new MemoryMutationService(dir, store);
  const v0 = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));
  const added = service.applyEntryChange({
    operationKey: 'op-1',
    source: 'auto_distill',
    origin: 'auto_distill',
    runId: null,
    threadId: null,
    version: v0,
    change: { action: 'remember', text: 'Auto extracted fact A.' },
  });
  const rev1 = store.memory.listRevisions(10)[0];
  assert.ok(rev1);

  // User adds fact B after rev1
  const addedB = service.applyEntryChange({
    operationKey: 'op-2',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: added.version,
    change: { action: 'remember', text: 'User confirmed fact B.' },
  });

  // Undo rev1 must remove ONLY fact A and preserve fact B!
  service.revertRevision(rev1.id);
  const afterUndo = readWorkspaceFile(dir, 'MEMORY.md');
  assert.doesNotMatch(afterUndo, /Auto extracted fact A/);
  assert.match(afterUndo, /User confirmed fact B/);
  assert.equal(store.memory.getEntryMeta(added.entryId), undefined);
  assert.equal(store.memory.getEntryMeta(addedB.entryId)?.origin, 'explicit_tool');

  // Re-undoing the same revision throws 409
  assert.throws(() => service.revertRevision(rev1.id), /已经撤销/);

  // Fast path undo on the latest revision (update_memory -> exact match)
  const vNow = contentHash(afterUndo);
  const updated = service.applyEntryChange({
    operationKey: 'op-3',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: vNow,
    change: { action: 'update_memory', id: addedB.entryId, text: 'User updated fact B2.' },
  });
  const revUpdate = store.memory.listRevisions(10)[0];
  assert.ok(revUpdate);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /fact B2/);
  service.revertRevision(revUpdate.id);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /User confirmed fact B/);
  assert.doesNotMatch(readWorkspaceFile(dir, 'MEMORY.md'), /fact B2/);
  assert.ok(updated.version);

  // Modifying an entry further causes undo of earlier update to fail with 409 conflict
  const vBeforeConflict = contentHash(readWorkspaceFile(dir, 'MEMORY.md'));
  const step1 = service.applyEntryChange({
    operationKey: 'op-4',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: vBeforeConflict,
    change: { action: 'update_memory', id: addedB.entryId, text: 'Fact B3.' },
  });
  const revStep1 = store.memory.listRevisions(10)[0]!;
  service.applyEntryChange({
    operationKey: 'op-5',
    source: 'tool',
    origin: 'explicit_tool',
    runId: null,
    threadId: null,
    version: step1.version,
    change: { action: 'update_memory', id: addedB.entryId, text: 'Fact B4.' },
  });
  assert.throws(() => service.revertRevision(revStep1.id), /无法自动撤销/);
  assert.match(readWorkspaceFile(dir, 'MEMORY.md'), /Fact B4/);
});

test('symlink, hardlink, cross-file duplicate ID quarantine, and sandbox policy protect memories/', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p1-sec-'));
  const dataDir = join(dir, 'data');
  const workspace = join(dir, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  initializeWorkspace(workspace);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new Store(join(dataDir, 'app.sqlite'));
  t.after(() => store.close());
  const service = new MemoryMutationService(workspace, store);

  // Cross-file duplicate managed ID quarantines both files
  const dupId = randomUUID();
  const block = `<!-- halo-memory:${dupId} updated:2026-12-15T00:00:00.000Z -->\nDuplicate entry\n<!-- /halo-memory -->`;
  mkdirSync(join(workspace, 'memories'), { recursive: true });
  writeFileSync(join(workspace, 'MEMORY.md'), `${MEMORY_TEMPLATE}\n${block}\n`);
  writeFileSync(join(workspace, 'memories', 'dup.md'), `# dup\n\n## Memories\n\n${block}\n`);
  const synced = service.syncIndex();
  assert.ok(synced.quarantined.has('MEMORY.md'));
  assert.ok(synced.quarantined.has('memories/dup.md'));
  assert.deepEqual(service.search({ query: 'Duplicate' }), []);

  // Hardlink rejection
  writeFileSync(join(workspace, 'memories', 'orig.md'), '# orig\n\n## Memories\n\nFact\n');
  linkSync(join(workspace, 'memories', 'orig.md'), join(workspace, 'memories', 'linked.md'));
  assert.throws(() => readMemoryFileState(workspace, 'memories/linked.md'), /hard-linked/);

  // Symlinked memories directory rejection
  rmSync(join(workspace, 'memories'), { recursive: true, force: true });
  const outside = join(dir, 'outside');
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(workspace, 'memories'));
  assert.throws(() => readMemoryFileState(workspace, 'memories/test.md'), /regular directory/);

  // SandboxPolicy rejects granting external writePaths inside memories/
  rmSync(join(workspace, 'memories'));
  mkdirSync(join(workspace, 'memories'), { recursive: true });
  writeFileSync(join(workspace, 'memories', 'work.md'), '# work\n');
  assert.throws(
    () => new SandboxPolicy({ ...defaultSandboxSettings, full: { writePaths: [join(workspace, 'memories', 'work.md')], domains: [] } }, workspace, dataDir),
    /受保护的路径不可访问/,
  );
});

test('HTTP API supports topic files CRUD and revision undo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-p1-http-'));
  const workspaceDir = join(dir, 'workspace');
  const dataDir = join(dir, 'data');
  const app = await createServer({ dataDir, workspaceDir, host: '127.0.0.1', port: 8788, demo: true, concurrency: 1, origin: undefined });
  t.after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const headers = { 'x-halo-request': '1' };

  assert.deepEqual(topicSummary.array().parse((await app.inject({ url: '/api/memory/topics' })).json()), []);

  const created = memoryTopicFile.parse((await app.inject({
    method: 'PUT',
    url: '/api/memory/topics/projects',
    headers,
    payload: { content: '# projects\n\n## Memories\n\nUse Node 24.\n', version: contentHash('') },
  })).json());
  assert.equal(created.topic, 'projects');
  assert.equal(readFileSync(join(workspaceDir, 'memories', 'projects.md'), 'utf8'), '# projects\n\n## Memories\n\nUse Node 24.\n');

  const list = topicSummary.array().parse((await app.inject({ url: '/api/memory/topics' })).json());
  assert.equal(list.length, 1);
  assert.equal(list[0]?.entryCount, 1);

  const revisions = memoryRevision.array().parse((await app.inject({ url: '/api/memory/revisions' })).json());
  assert.equal(revisions.length, 1);
  assert.equal(revisions[0]?.filePath, 'memories/projects.md');

  const undone = await app.inject({ method: 'POST', url: `/api/memory/revisions/${revisions[0]!.id}/undo`, headers });
  assert.equal(undone.statusCode, 200, undone.body);
  assert.deepEqual(topicSummary.array().parse((await app.inject({ url: '/api/memory/topics' })).json()), []);
});

test('searchFts uses joint FTS5 AND retrieval for multi-term recall, CJK, special chars, and fallback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'halo-mem-fts-and-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, 'app.sqlite'));
  t.after(() => store.close());

  const infraEntries: { id: string; text: string }[] = [];
  // Seed enough short single-term distractors (> limit * 4) so per-term top-K would miss the joint match.
  for (let i = 0; i < 25; i += 1) {
    infraEntries.push({ id: `docker-only-${i}`, text: `Docker Docker tip ${i}` });
    infraEntries.push({ id: `k8s-only-${i}`, text: `Kubernetes Kubernetes tip ${i}` });
    infraEntries.push({ id: `cjk-a-${i}`, text: `部署约定 部署约定 规则 ${i}` });
    infraEntries.push({ id: `cjk-b-${i}`, text: `容器编排 容器编排 规则 ${i}` });
  }
  const filler = 'additional background context '.repeat(8);
  infraEntries.push(
    { id: 'both-latin', text: `${filler} Docker and Kubernetes production stack with Go runtime.` },
    { id: 'both-latin-strong', text: 'Docker Kubernetes Docker Kubernetes cluster.' },
    { id: 'both-cjk', text: `${filler} 部署约定与容器编排都在阿里云执行，使用 Go。` },
    { id: 'quoted-special', text: 'Literal "quoted" value with NOT operator and foo* pattern.' },
    { id: 'short-both', text: 'Use Go and AI tools.' },
  );
  store.memory.replaceFileIndex('memories/infra.md', 'hash-infra', 'infra', infraEntries);
  store.memory.replaceFileIndex('memories/other.md', 'hash-other', 'other', [
    { id: 'other-both', text: 'Docker Kubernetes in another topic.' },
  ]);

  // Multi-term FTS5 AND finds joint matches even when distractors exceed limit * 4, and ranks by BM25.
  const latinHits = store.memory.searchFts('Docker Kubernetes', { topic: 'infra', limit: 2 });
  assert.deepEqual(latinHits.map((hit) => hit.entryId), ['both-latin-strong', 'both-latin']);

  // Topic filter isolates results; omitting topic includes matches from other topics.
  const allTopicHits = store.memory.searchFts('Docker Kubernetes', { limit: 5 });
  assert.equal(allTopicHits.length, 3);
  assert.ok(allTopicHits.some((hit) => hit.entryId === 'other-both'));

  // CJK >= 3 code points multi-term AND retrieval finds joint entry despite single-term distractors.
  const cjkHits = store.memory.searchFts('部署约定 容器编排', { topic: 'infra', limit: 2 });
  assert.deepEqual(cjkHits.map((hit) => hit.entryId), ['both-cjk']);
  const cjk3Hits = store.memory.searchFts('部署约 阿里云', { topic: 'infra', limit: 2 });
  assert.deepEqual(cjk3Hits.map((hit) => hit.entryId), ['both-cjk']);

  // Mixed query (>= 3 char FTS terms + < 3 char short term) narrows to entries matching all terms.
  const mixedHits = store.memory.searchFts('Docker Kubernetes Go', { topic: 'infra', limit: 2 });
  assert.deepEqual(mixedHits.map((hit) => hit.entryId), ['both-latin']);
  const mixedCjkHits = store.memory.searchFts('部署约定 Go', { topic: 'infra', limit: 2 });
  assert.deepEqual(mixedCjkHits.map((hit) => hit.entryId), ['both-cjk']);

  // Special characters, embedded double quotes, and FTS5 operators are safely quoted and matched literally.
  const specialHits = store.memory.searchFts('"quoted" NOT foo*', { topic: 'infra', limit: 3 });
  assert.deepEqual(specialHits.map((hit) => hit.entryId), ['quoted-special']);
  assert.deepEqual(store.memory.searchFts('"unclosed NEAR:1 (foo^bar)', { topic: 'infra', limit: 3 }), []);

  // Fallback to partial matches when AND has zero hits.
  const partialHits = store.memory.searchFts('Docker NonexistentTerm', { topic: 'infra', limit: 3 });
  assert.equal(partialHits.length, 3);
  assert.ok(partialHits.every((hit) => hit.content.includes('Docker')));

  // Short-term-only multi-term query preserves LIKE fallback behavior.
  const shortHits = store.memory.searchFts('Go AI', { topic: 'infra', limit: 3 });
  assert.deepEqual(shortHits.map((hit) => hit.entryId), ['short-both']);
});
