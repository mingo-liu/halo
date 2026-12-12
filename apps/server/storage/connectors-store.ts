import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';
import type { GoogleService } from '../../../packages/contracts/google.ts';
import type { MailDrafts } from './mail-drafts.ts';

const githubRow = z.object({ login: z.string(), encryptedToken: z.string(), checkedAt: z.number(), message: z.string() });
const googleServiceState = z.object({
  revision: z.uuid(), checkedAt: z.number(), message: z.string(),
  reviewer: z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.number() }).optional(),
});
const googleServices = z.object({
  gmail: googleServiceState.nullable(), calendar: googleServiceState.nullable(),
  gmailSend: googleServiceState.nullable().optional(),
});
const googleRow = z.object({
  subject: z.string().min(1), email: z.email(), encryptedCredential: z.string(),
  services: z.string().transform((value) => googleServices.parse(JSON.parse(value))),
});

export type StoredGitHubConnection = z.infer<typeof githubRow>;
export type StoredGoogleConnection = z.infer<typeof googleRow>;

export class ConnectorStore {
  readonly #db: DatabaseSync;
  readonly #mail: MailDrafts;
  readonly #transaction: <T>(change: () => T) => T;

  constructor(db: DatabaseSync, mail: MailDrafts, transaction: <T>(change: () => T) => T) {
    this.#db = db;
    this.#mail = mail;
    this.#transaction = transaction;
  }

  #one<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T | undefined {
    const result = this.#db.prepare(sql).get(...bindings);
    return result === undefined ? undefined : parser.parse(result);
  }

  getGitHubConnection() { return this.#one(githubRow, 'SELECT * FROM github_connection WHERE id = 1'); }
  getGitHubApp() {
    return this.#one(z.object({ encryptedCredentials: z.string() }), 'SELECT encryptedCredentials FROM github_app WHERE id = 1')?.encryptedCredentials;
  }
  saveGitHubApp(encryptedCredentials: string) {
    this.#db.prepare('INSERT INTO github_app VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET encryptedCredentials = excluded.encryptedCredentials').run(encryptedCredentials);
  }
  saveGitHubConnection(value: StoredGitHubConnection) {
    this.#db.prepare(`INSERT INTO github_connection VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET login = excluded.login, encryptedToken = excluded.encryptedToken,
      checkedAt = excluded.checkedAt, message = excluded.message`)
      .run(value.login, value.encryptedToken, value.checkedAt, value.message);
  }
  deleteGitHubConnection() { this.#db.prepare('DELETE FROM github_connection').run(); }

  getGoogleConnection() { return this.#one(googleRow, 'SELECT * FROM google_connection WHERE id = 1'); }
  saveGoogleConnection(value: StoredGoogleConnection, invalidatedServices: GoogleService[] = []) {
    this.#transaction(() => {
      this.#db.prepare(`INSERT INTO google_connection VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, email = excluded.email,
        encryptedCredential = excluded.encryptedCredential, services = excluded.services`)
        .run(value.subject, value.email, value.encryptedCredential, JSON.stringify(value.services));
      for (const service of invalidatedServices) this.#invalidateGoogleAccess(service);
    });
  }
  #invalidateGoogleAccess(service: GoogleService) {
    if (service === 'gmailSend') this.#mail.staleGrant();
    this.#db.prepare(`UPDATE access_requests SET status = 'cancelled', signalPending = 1
      WHERE "group" = ? AND status IN ('pending', 'approved')`).run(service);
  }
  deleteGoogleConnection() { this.#db.prepare('DELETE FROM google_connection').run(); }
}
