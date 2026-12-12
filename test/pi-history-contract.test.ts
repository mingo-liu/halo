import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, defineSignal, defineTool, Harness } from '@earendil-works/pi-durable';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { bool, obj, str } from '@earendil-works/pi-schema';
import { z } from 'zod';
import { createDemoProvider } from '../apps/server/models/demo.ts';
import { deletePiHistory } from '../apps/server/storage/pi-history.ts';

const context = BACKGROUND_CONTEXT;

const DATA_TABLES = [
  'conversations',
  'entries',
  'tasks',
  'submissions',
  'documents',
  'document_revisions',
  'record_ids',
] as const;

const conversationDoc = defineDoc<{ marker: string }>({
  kind: 'test.pi_history.conversation',
  scope: 'conversation',
  version: 1,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ marker: '' }),
  checkpointWhen: () => true,
});

const taskDoc = defineDoc<{ marker: string }>({
  kind: 'test.pi_history.task',
  scope: 'task',
  version: 1,
  initial: () => ({ marker: '' }),
  checkpointWhen: () => true,
});

const holdSignal = defineSignal({
  name: 'test.pi_history.hold',
  version: 1,
  schema: obj({ release: bool() }),
});

const idRow = z.object({ id: z.number() });
const countRow = z.object({ count: z.number() });
const tableRow = z.object({ name: z.string() });
const columnRow = z.object({ name: z.string() });

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function queryCount(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  return countRow.parse(db.prepare(sql).get(...params)).count;
}

function createContractTools(options: { parkOnSearch?: boolean } = {}): ToolRegistration[] {
  const searchWeb = defineTool({
    name: 'search_web',
    replay: 'safe',
    executionMode: 'sequential',
    description: 'Contract test search tool that persists conversation and task documents.',
    parameters: obj({ query: str() }),
    async execute(args, api, toolContext) {
      await api.commit(async (tx) => {
        const conv = await tx.doc(conversationDoc, api.conversationId);
        conv.marker = `conv:${api.conversationId}:${args.query}`;
        const task = await tx.doc(taskDoc, api.taskId);
        task.marker = `task:${api.taskId}:${args.query}`;
      }, toolContext);
      if (options.parkOnSearch) {
        return { kind: 'sleep', signals: [holdSignal.key('hold')] };
      }
      return { output: [{ type: 'text', text: `search ok: ${args.query}` }] };
    },
  });

  const readSource = defineTool({
    name: 'read_source',
    replay: 'safe',
    executionMode: 'sequential',
    description: 'Contract test source reader.',
    parameters: obj({ url: str() }),
    async execute(args) {
      return { output: [{ type: 'text', text: `source ok: ${args.url}` }] };
    },
  });

  const createReport = defineTool({
    name: 'create_report',
    replay: 'safe',
    executionMode: 'sequential',
    description: 'Contract test report writer.',
    parameters: obj({ title: str(), markdown: str(), sources: str() }),
    async execute(args) {
      return { output: [{ type: 'text', text: `report ok: ${args.title}` }] };
    },
  });

  return [searchWeb, readSource, createReport];
}

async function openContractHarness(piPath: string, tools: ToolRegistration[]) {
  const registry = createRegistry();
  registry.install({ name: 'pi-history-contract', tools });
  const models = createModels();
  models.setProvider(createDemoProvider());
  const storage = await openNodeSqliteStorage(piPath);
  const harness = await Harness.open(storage, {
    registry,
    models,
    identity: { attribution: null },
    settings: {
      stream: { timeoutMs: 30_000, maxRetries: 0 },
      retry: { maxRetries: 0 },
      restartLimit: 1,
      toolExecution: 'sequential',
    },
  }, context);
  harness.resume();
  return { harness, registry };
}

function snapshotConversation(db: DatabaseSync, conversationId: number) {
  const conversations = db.prepare('SELECT * FROM conversations WHERE id = ? ORDER BY id').all(conversationId);
  const entries = db.prepare('SELECT * FROM entries WHERE conversation_id = ? ORDER BY id').all(conversationId);
  const tasks = db.prepare('SELECT * FROM tasks WHERE conversation_id = ? ORDER BY id').all(conversationId);
  const submissions = db.prepare('SELECT * FROM submissions WHERE conversation_id = ? ORDER BY id').all(conversationId);
  const taskIds = idRow.array().parse(tasks).map((row) => row.id);
  const taskIdsJson = JSON.stringify(taskIds);
  const documents = db.prepare(`SELECT * FROM documents
    WHERE (scope_kind = 'conversation' AND owner_id = ?)
       OR (scope_kind = 'task' AND owner_id IN (SELECT value FROM json_each(?)))
    ORDER BY id`).all(conversationId, taskIdsJson);
  const documentIds = idRow.array().parse(documents).map((row) => row.id);
  const documentIdsJson = JSON.stringify(documentIds);
  const document_revisions = db.prepare(
    'SELECT * FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?)) ORDER BY document_id, seq',
  ).all(documentIdsJson);

  const allRecordIds = [
    conversationId,
    ...idRow.array().parse(entries).map((row) => row.id),
    ...taskIds,
    ...idRow.array().parse(submissions).map((row) => row.id),
    ...documentIds,
  ];
  const record_ids = db.prepare(
    'SELECT * FROM record_ids WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id',
  ).all(JSON.stringify(allRecordIds));

  return {
    tables: {
      conversations,
      entries,
      tasks,
      submissions,
      documents,
      document_revisions,
      record_ids,
    },
    taskIds,
    documentIds,
    allRecordIds,
  };
}

function snapshotAllDataTables(db: DatabaseSync) {
  return Object.fromEntries(
    DATA_TABLES.map((table) => {
      const orderBy = table === 'document_revisions' ? 'document_id, seq' : 'id';
      return [table, db.prepare(`SELECT * FROM ${quoteIdentifier(table)} ORDER BY ${orderBy}`).all()];
    }),
  );
}

test('pi.sqlite schema matches deletePiHistory table and column contract', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-pi-history-contract-'));
  const piPath = join(dir, 'pi.sqlite');
  let harness: Harness | undefined;
  let db: DatabaseSync | undefined;
  try {
    const tools = createContractTools();
    const opened = await openContractHarness(piPath, tools);
    harness = opened.harness;
    const configuredTools = opened.registry.snapshot().tools().map(({ tool }) => tool);

    const victim = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    const survivor = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);

    for (const conversation of [victim, survivor]) {
      await conversation.configure({
        model: { provider: 'faux', modelId: 'faux-1' },
        tools: configuredTools,
        thinkingLevel: 'off',
        maxTurns: 6,
      }, context);
    }

    const [victimSubmission, survivorSubmission] = await Promise.all([
      victim.submit({ type: 'input', content: 'victim contract turn' }, context),
      survivor.submit({ type: 'input', content: 'survivor contract turn' }, context),
    ]);
    const [victimSettled, survivorSettled] = await Promise.all([
      victimSubmission.wait(context),
      survivorSubmission.wait(context),
    ]);
    assert.equal(victimSettled.status, 'done');
    assert.equal(survivorSettled.status, 'done');

    await harness.close(context);
    harness = undefined;

    db = new DatabaseSync(piPath, { readOnly: true });

    const userTables = tableRow.array()
      .parse(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all())
      .map((row) => row.name);
    for (const expected of DATA_TABLES) {
      assert.ok(userTables.includes(expected), `expected table ${expected} in pi.sqlite (found: ${userTables.join(', ')})`);
    }

    const victimBefore = snapshotConversation(db, victim.id);
    const survivorBefore = snapshotConversation(db, survivor.id);

    for (const table of DATA_TABLES) {
      assert.ok(victimBefore.tables[table].length > 0, `victim must have persisted rows in ${table}`);
      assert.ok(survivorBefore.tables[table].length > 0, `survivor must have persisted rows in ${table}`);
    }
    const victimDocScopes = new Set(
      z.object({ scope_kind: z.string() }).array().parse(victimBefore.tables.documents).map((row) => row.scope_kind),
    );
    assert.ok(victimDocScopes.has('conversation'), 'victim must have a conversation-scoped document');
    assert.ok(victimDocScopes.has('task'), 'victim must have a task-scoped document');

    deletePiHistory(piPath, [victim.id]);

    const victimTaskIdsJson = JSON.stringify(victimBefore.taskIds);
    const victimDocumentIdsJson = JSON.stringify(victimBefore.documentIds);
    const victimRecordIdsJson = JSON.stringify(victimBefore.allRecordIds);

    // Dynamically verify every user table in pi.sqlite has no leftover references to victim.
    for (const table of userTables) {
      const quoted = quoteIdentifier(table);
      const columns = new Set(
        columnRow.array().parse(db.prepare(`PRAGMA table_info(${quoted})`).all()).map((row) => row.name),
      );

      if (columns.has('conversation_id')) {
        assert.equal(
          queryCount(db, `SELECT count(*) AS count FROM ${quoted} WHERE conversation_id = ?`, victim.id),
          0,
          `${table}.conversation_id still references deleted conversation ${victim.id}`,
        );
      }
      if (columns.has('owner_conversation_id')) {
        assert.equal(
          queryCount(db, `SELECT count(*) AS count FROM ${quoted} WHERE owner_conversation_id = ?`, victim.id),
          0,
          `${table}.owner_conversation_id still references deleted conversation ${victim.id}`,
        );
      }
      if (columns.has('owner_task_id')) {
        assert.equal(
          queryCount(db, `SELECT count(*) AS count FROM ${quoted} WHERE owner_task_id IN (SELECT value FROM json_each(?))`, victimTaskIdsJson),
          0,
          `${table}.owner_task_id still references deleted tasks`,
        );
      }
      if (columns.has('task_id')) {
        assert.equal(
          queryCount(db, `SELECT count(*) AS count FROM ${quoted} WHERE task_id IN (SELECT value FROM json_each(?))`, victimTaskIdsJson),
          0,
          `${table}.task_id still references deleted tasks`,
        );
      }
      if (columns.has('document_id')) {
        assert.equal(
          queryCount(db, `SELECT count(*) AS count FROM ${quoted} WHERE document_id IN (SELECT value FROM json_each(?))`, victimDocumentIdsJson),
          0,
          `${table}.document_id still references deleted documents`,
        );
      }
    }

    assert.equal(
      queryCount(db, 'SELECT count(*) AS count FROM conversations WHERE id = ?', victim.id),
      0,
      'victim conversation row must be deleted',
    );
    assert.equal(
      queryCount(
        db,
        `SELECT count(*) AS count FROM documents
          WHERE (scope_kind = 'conversation' AND owner_id = ?)
             OR (scope_kind = 'task' AND owner_id IN (SELECT value FROM json_each(?)))`,
        victim.id,
        victimTaskIdsJson,
      ),
      0,
      'victim conversation and task documents must be deleted',
    );
    assert.equal(
      queryCount(db, 'SELECT count(*) AS count FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?))', victimDocumentIdsJson),
      0,
      'victim document_revisions must be deleted',
    );
    assert.equal(
      queryCount(db, 'SELECT count(*) AS count FROM record_ids WHERE id IN (SELECT value FROM json_each(?))', victimRecordIdsJson),
      0,
      'victim record_ids must be deleted',
    );

    const survivorAfter = snapshotConversation(db, survivor.id);
    assert.deepEqual(survivorAfter.tables, survivorBefore.tables, 'survivor rows across all 7 tables must remain intact');

    db.close();
    db = undefined;

    const reopened = await openContractHarness(piPath, tools);
    harness = reopened.harness;
    assert.equal(await harness.conversation(victim.id, context), undefined, 'deleted conversation must not reopen');

    const reopenedSurvivor = await harness.conversation(survivor.id, context);
    assert.ok(reopenedSurvivor, 'survivor conversation must still reopen cleanly');
    const reopenedEntries = await reopenedSurvivor.entries({ order: 'ascending' }, 50, undefined, context);
    assert.ok(reopenedEntries.items.length > 0, 'survivor entries must still be readable after reopen');
    const reopenedDoc = await harness.snapshot(conversationDoc, survivor.id, context);
    assert.match(reopenedDoc?.marker ?? '', new RegExp(`^conv:${survivor.id}:`));
  } finally {
    await harness?.close(context);
    db?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deletePiHistory refuses active conversations and rolls back without partial deletes', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'halo-pi-history-active-'));
  const piPath = join(dir, 'pi.sqlite');
  let harness: Harness | undefined;
  let db: DatabaseSync | undefined;
  try {
    const tools = createContractTools({ parkOnSearch: true });
    const opened = await openContractHarness(piPath, tools);
    harness = opened.harness;
    const configuredTools = opened.registry.snapshot().tools().map(({ tool }) => tool);

    const active = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context);
    await active.configure({
      model: { provider: 'faux', modelId: 'faux-1' },
      tools: configuredTools,
      thinkingLevel: 'off',
      maxTurns: 6,
    }, context);

    await active.submit({ type: 'input', content: 'park this task' }, context);

    db = new DatabaseSync(piPath, { readOnly: true });
    let parked = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const sleeping = countRow.parse(
        db.prepare("SELECT count(*) AS count FROM tasks WHERE conversation_id = ? AND status = 'sleeping'").get(active.id),
      ).count;
      if (sleeping > 0) {
        parked = true;
        break;
      }
      await setTimeout(50);
    }
    assert.ok(parked, 'expected search_web tool task to enter sleeping status');

    await harness.close(context);
    harness = undefined;

    const nonTerminal = countRow.parse(
      db.prepare("SELECT count(*) AS count FROM tasks WHERE conversation_id = ? AND status != 'terminal'").get(active.id),
    ).count;
    assert.ok(nonTerminal > 0, 'active conversation must have at least one non-terminal task');

    const activeSnapshot = snapshotConversation(db, active.id);
    for (const table of DATA_TABLES) {
      assert.ok(activeSnapshot.tables[table].length > 0, `active conversation must have rows in ${table}`);
    }
    const before = snapshotAllDataTables(db);

    assert.throws(
      () => deletePiHistory(piPath, [active.id]),
      { message: 'Cannot delete Pi history while its tasks are active.' },
    );

    const after = snapshotAllDataTables(db);
    assert.deepEqual(after, before, 'refused deletion must leave all 7 tables untouched');
  } finally {
    await harness?.close(context);
    db?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
