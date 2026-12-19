import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import { permissionGroupId, permissionMode } from '../../../packages/contracts/permissions.ts';
import type { PermissionMode } from '../../../packages/contracts/permissions.ts';
import type { MailDrafts } from './mail-drafts.ts';
import { watchProviderId, watchServiceId } from '../../../packages/contracts/watches.ts';
import type { WatchConnectorSnapshot, Watches } from './watches.ts';

const accountRow = z.object({
  providerId: z.string().min(1),
  accountKey: z.string().min(1),
  subject: z.string().min(1),
  label: z.string().min(1),
  encryptedCredential: z.string().min(1),
  metadata: z.string().transform((value) => z.record(z.string(), z.unknown()).parse(JSON.parse(value))),
  updatedAt: z.number(),
});

const serviceRow = z.object({
  serviceId: z.string().min(1),
  providerId: z.string().min(1),
  accountKey: z.string().min(1),
  revision: z.uuid(),
  checkedAt: z.number(),
  message: z.string(),
  state: z.string().transform((value) => z.record(z.string(), z.unknown()).parse(JSON.parse(value))),
});

const appRow = z.object({
  providerId: z.string().min(1),
  encryptedCredentials: z.string().min(1),
  updatedAt: z.number(),
});

export type StoredConnectorAccount = z.infer<typeof accountRow>;
export type StoredConnectorService = z.infer<typeof serviceRow>;
export type StoredConnectorApp = z.infer<typeof appRow>;

export const DEFAULT_PERMISSION_POLICIES: Readonly<Record<string, PermissionMode>> = {
  web: 'allow',
  github: 'ask',
  gmail: 'ask',
  calendar: 'ask',
  drive: 'ask',
  docs: 'ask',
  sheets: 'ask',
  figma: 'ask',
  slack: 'ask',
  feishu: 'ask',
};

const activeRunStatuses = "('queued', 'running', 'retry_wait', 'waiting_approval')";

export function migrateConnectorsUnified(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS connector_accounts (
      providerId TEXT NOT NULL,
      accountKey TEXT NOT NULL DEFAULT 'default',
      subject TEXT NOT NULL,
      label TEXT NOT NULL,
      encryptedCredential TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (providerId, accountKey)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS connector_services (
      serviceId TEXT PRIMARY KEY,
      providerId TEXT NOT NULL,
      accountKey TEXT NOT NULL DEFAULT 'default',
      revision TEXT NOT NULL,
      checkedAt INTEGER NOT NULL,
      message TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT '{}',
      FOREIGN KEY (providerId, accountKey) REFERENCES connector_accounts(providerId, accountKey) ON DELETE CASCADE
    ) STRICT;

    CREATE TABLE IF NOT EXISTS connector_apps (
      providerId TEXT PRIMARY KEY,
      encryptedCredentials TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS permission_policies (
      groupId TEXT PRIMARY KEY,
      mode TEXT NOT NULL CHECK (mode IN ('allow', 'ask', 'deny'))
    ) STRICT;
  `);

  const hasLegacyPermissions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'permissions'").get();
  if (hasLegacyPermissions) {
    const legacy = db.prepare('SELECT web FROM permissions WHERE id = 1').get() as { web?: unknown } | undefined;
    const parsedWeb = permissionMode.safeParse(legacy?.web);
    if (parsedWeb.success) {
      db.prepare('INSERT OR IGNORE INTO permission_policies (groupId, mode) VALUES (?, ?)').run('web', parsedWeb.data);
    }
  }
  for (const [groupId, mode] of Object.entries(DEFAULT_PERMISSION_POLICIES)) {
    db.prepare('INSERT OR IGNORE INTO permission_policies (groupId, mode) VALUES (?, ?)').run(groupId, mode);
  }

  // Cleanly stop any in-flight approvals for retired legacy connector tool names.
  const hasAccessRequests = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'access_requests'").get();
  if (hasAccessRequests) {
    const runColumns = z.array(z.object({ name: z.string() })).parse(db.prepare('PRAGMA table_info(runs)').all());
    if (runColumns.some((column) => column.name === 'cancelRequested')) {
      db.exec(`
        UPDATE runs SET cancelRequested = 1
          WHERE status IN ${activeRunStatuses}
            AND id IN (
              SELECT runId FROM access_requests
              WHERE tool IN ('github_read', 'gmail_read', 'google_calendar_read')
                AND (status IN ('pending', 'approved') OR signalPending = 1)
            );
      `);
    }
    db.exec(`
      UPDATE access_requests SET status = 'cancelled', signalPending = 0
        WHERE tool IN ('github_read', 'gmail_read', 'google_calendar_read')
          AND (status IN ('pending', 'approved') OR signalPending = 1);
    `);
  }

  const hasMailDrafts = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mail_drafts'").get();
  if (hasMailDrafts) {
    db.exec(`UPDATE mail_drafts SET state = 'stale', error = '连接器架构已升级，请重新连接 Gmail 发信后再提交草稿。', updatedAt = ${Date.now()} WHERE state IN ('pending', 'queued')`);
  }

  db.exec(`
    DROP TABLE IF EXISTS github_connection;
    DROP TABLE IF EXISTS github_app;
    DROP TABLE IF EXISTS google_connection;
    DROP TABLE IF EXISTS permissions;
  `);
}

export class ConnectorStore {
  readonly #db: DatabaseSync;
  readonly #mail: MailDrafts;
  readonly #watches: Watches;
  readonly #transaction: <T>(change: () => T) => T;
  readonly #onWatchesBlocked: (watchIds: readonly string[]) => void;

  constructor(
    db: DatabaseSync,
    mail: MailDrafts,
    watches: Watches,
    transaction: <T>(change: () => T) => T,
    onWatchesBlocked: (watchIds: readonly string[]) => void = () => {},
  ) {
    this.#db = db;
    this.#mail = mail;
    this.#watches = watches;
    this.#transaction = transaction;
    this.#onWatchesBlocked = onWatchesBlocked;
  }

  #one<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T | undefined {
    const result = this.#db.prepare(sql).get(...bindings);
    return result === undefined ? undefined : parser.parse(result);
  }

  #all<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T[] {
    return parser.array().parse(this.#db.prepare(sql).all(...bindings));
  }

  getAccount(providerId: string, accountKey = 'default'): StoredConnectorAccount | undefined {
    return this.#one(accountRow, 'SELECT * FROM connector_accounts WHERE providerId = ? AND accountKey = ?', providerId, accountKey);
  }

  saveAccount(account: Omit<StoredConnectorAccount, 'updatedAt'> & { updatedAt?: number }): void {
    this.#db.prepare(`
      INSERT INTO connector_accounts (providerId, accountKey, subject, label, encryptedCredential, metadata, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(providerId, accountKey) DO UPDATE SET
        subject = excluded.subject,
        label = excluded.label,
        encryptedCredential = excluded.encryptedCredential,
        metadata = excluded.metadata,
        updatedAt = excluded.updatedAt
    `).run(
      account.providerId,
      account.accountKey,
      account.subject,
      account.label,
      account.encryptedCredential,
      JSON.stringify(account.metadata),
      account.updatedAt ?? Date.now(),
    );
  }

  getService(serviceId: string): StoredConnectorService | undefined {
    return this.#one(serviceRow, 'SELECT * FROM connector_services WHERE serviceId = ?', serviceId);
  }

  listServices(providerId?: string): StoredConnectorService[] {
    return providerId
      ? this.#all(serviceRow, 'SELECT * FROM connector_services WHERE providerId = ? ORDER BY serviceId', providerId)
      : this.#all(serviceRow, 'SELECT * FROM connector_services ORDER BY serviceId');
  }

  saveService(service: StoredConnectorService, invalidateAccess = false): void {
    const blocked: string[] = [];
    this.#transaction(() => {
      this.#db.prepare(`
        INSERT INTO connector_services (serviceId, providerId, accountKey, revision, checkedAt, message, state)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(serviceId) DO UPDATE SET
          providerId = excluded.providerId,
          accountKey = excluded.accountKey,
          revision = excluded.revision,
          checkedAt = excluded.checkedAt,
          message = excluded.message,
          state = excluded.state
      `).run(
        service.serviceId,
        service.providerId,
        service.accountKey,
        service.revision,
        service.checkedAt,
        service.message,
        JSON.stringify(service.state),
      );
      if (invalidateAccess) blocked.push(...this.#invalidateServiceAccess(service.serviceId, 'connector_reauthorized'));
    });
    if (blocked.length > 0) this.#onWatchesBlocked(blocked);
  }

  saveAccountAndServices(
    account: Omit<StoredConnectorAccount, 'updatedAt'> & { updatedAt?: number },
    servicesToSave: readonly StoredConnectorService[],
    servicesToDisable: readonly string[] = [],
    invalidatedServices: readonly string[] = [],
  ): void {
    const blocked: string[] = [];
    this.#transaction(() => {
      const previous = this.getAccount(account.providerId, account.accountKey);
      const accountChanged = previous !== undefined && previous.subject !== account.subject;
      this.saveAccount(account);
      for (const serviceId of servicesToDisable) {
        this.#db.prepare('DELETE FROM connector_services WHERE serviceId = ?').run(serviceId);
      }
      for (const service of servicesToSave) {
        this.#db.prepare(`
          INSERT INTO connector_services (serviceId, providerId, accountKey, revision, checkedAt, message, state)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(serviceId) DO UPDATE SET
            providerId = excluded.providerId,
            accountKey = excluded.accountKey,
            revision = excluded.revision,
            checkedAt = excluded.checkedAt,
            message = excluded.message,
            state = excluded.state
        `).run(
          service.serviceId,
          service.providerId,
          service.accountKey,
          service.revision,
          service.checkedAt,
          service.message,
          JSON.stringify(service.state),
        );
      }
      const disabledSet = new Set(servicesToDisable);
      for (const serviceId of new Set([...servicesToDisable, ...invalidatedServices])) {
        const reason = disabledSet.has(serviceId)
          ? 'connector_disconnected'
          : accountChanged
            ? 'account_changed'
            : 'connector_reauthorized';
        blocked.push(...this.#invalidateServiceAccess(serviceId, reason));
      }
    });
    if (blocked.length > 0) this.#onWatchesBlocked(blocked);
  }

  deleteServices(serviceIds: readonly string[]): void {
    const blocked: string[] = [];
    this.#transaction(() => {
      for (const serviceId of serviceIds) {
        this.#db.prepare('DELETE FROM connector_services WHERE serviceId = ?').run(serviceId);
        blocked.push(...this.#invalidateServiceAccess(serviceId, 'connector_disconnected'));
      }
    });
    if (blocked.length > 0) this.#onWatchesBlocked(blocked);
  }

  deleteAccount(providerId: string, accountKey = 'default'): void {
    const blocked: string[] = [];
    this.#transaction(() => {
      const services = this.#all(z.object({ serviceId: z.string() }), 'SELECT serviceId FROM connector_services WHERE providerId = ? AND accountKey = ?', providerId, accountKey);
      this.#db.prepare('DELETE FROM connector_services WHERE providerId = ? AND accountKey = ?').run(providerId, accountKey);
      this.#db.prepare('DELETE FROM connector_accounts WHERE providerId = ? AND accountKey = ?').run(providerId, accountKey);
      for (const { serviceId } of services) {
        blocked.push(...this.#invalidateServiceAccess(serviceId, 'connector_disconnected'));
      }
    });
    if (blocked.length > 0) this.#onWatchesBlocked(blocked);
  }

  getApp(providerId: string): string | undefined {
    return this.#one(appRow, 'SELECT * FROM connector_apps WHERE providerId = ?', providerId)?.encryptedCredentials;
  }

  saveApp(providerId: string, encryptedCredentials: string): void {
    this.#db.prepare(`
      INSERT INTO connector_apps (providerId, encryptedCredentials, updatedAt)
      VALUES (?, ?, ?)
      ON CONFLICT(providerId) DO UPDATE SET
        encryptedCredentials = excluded.encryptedCredentials,
        updatedAt = excluded.updatedAt
    `).run(providerId, encryptedCredentials, Date.now());
  }

  deleteApp(providerId: string): void {
    this.#db.prepare('DELETE FROM connector_apps WHERE providerId = ?').run(providerId);
  }

  watchSnapshots(demo: boolean, googleConfigured: boolean) {
    const rows = this.#all(z.object({
      serviceId: watchServiceId, providerId: watchProviderId, mode: permissionMode.nullable(),
      subject: accountRow.shape.subject.nullable(), label: accountRow.shape.label.nullable(),
      revision: serviceRow.shape.revision.nullable(),
    }), `WITH targets(serviceId, providerId) AS (VALUES ('gmail','google'), ('calendar','google'), ('github','github'))
      SELECT t.*, p.mode, a.subject, a.label, s.revision FROM targets t
      LEFT JOIN permission_policies p ON p.groupId = t.serviceId
      LEFT JOIN connector_accounts a ON a.providerId = t.providerId AND a.accountKey = 'default'
      LEFT JOIN connector_services s ON s.serviceId = t.serviceId AND s.providerId = t.providerId AND s.accountKey = a.accountKey`);
    return new Map(rows.map(({ serviceId, providerId, mode, subject, label, revision }) => {
      const snapshot: WatchConnectorSnapshot = {
        demo, permissionMode: mode ?? DEFAULT_PERMISSION_POLICIES[serviceId] ?? 'ask',
        binding: (providerId === 'github' || googleConfigured) && subject && label && revision
          ? { providerId, accountKey: 'default', subject, accountLabel: label, serviceRevision: revision } : null,
      };
      return [serviceId, snapshot] as const;
    }));
  }

  getPermissions(): Record<string, PermissionMode> {
    const rows = this.#all(z.object({ groupId: permissionGroupId, mode: permissionMode }), 'SELECT groupId, mode FROM permission_policies ORDER BY groupId');
    const result: Record<string, PermissionMode> = { ...DEFAULT_PERMISSION_POLICIES };
    for (const row of rows) result[row.groupId] = row.mode;
    return result;
  }

  getPermission(groupId: string): PermissionMode {
    const row = this.#one(z.object({ mode: permissionMode }), 'SELECT mode FROM permission_policies WHERE groupId = ?', groupId);
    return row?.mode ?? DEFAULT_PERMISSION_POLICIES[groupId] ?? 'ask';
  }

  setPermissions(input: Record<string, PermissionMode>): Record<string, PermissionMode> {
    const blocked: string[] = [];
    const result = this.#transaction(() => {
      const upsert = this.#db.prepare(`
        INSERT INTO permission_policies (groupId, mode) VALUES (?, ?)
        ON CONFLICT(groupId) DO UPDATE SET mode = excluded.mode
      `);
      for (const [groupId, mode] of Object.entries(input)) {
        const parsedGroup = permissionGroupId.parse(groupId);
        const parsedMode = permissionMode.parse(mode);
        upsert.run(parsedGroup, parsedMode);
        if (parsedMode === 'deny') {
          this.#db.prepare(`UPDATE access_requests SET status = 'rejected', signalPending = 1 WHERE "group" = ? AND status IN ('pending', 'approved')`).run(parsedGroup);
        }
        if (parsedMode !== 'allow') {
          blocked.push(...this.#watches.blockByService(parsedGroup, 'permission_changed'));
        }
      }
      return this.getPermissions();
    });
    if (blocked.length > 0) this.#onWatchesBlocked(blocked);
    return result;
  }

  #invalidateServiceAccess(serviceId: string, reason: string): string[] {
    if (serviceId === 'gmailSend') this.#mail.staleGrant();
    this.#db.prepare(`UPDATE access_requests SET status = 'cancelled', signalPending = 1 WHERE "group" = ? AND status IN ('pending', 'approved')`).run(serviceId);
    return this.#watches.blockByService(serviceId, reason);
  }
}
