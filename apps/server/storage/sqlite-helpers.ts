import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { z } from 'zod';

export const sqlBoolean = z.union([z.literal(0), z.literal(1)]).transform(Boolean);

export function sqliteQueries(db: DatabaseSync) {
  function one<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T | undefined {
    const row = db.prepare(sql).get(...bindings);
    return row === undefined ? undefined : parser.parse(row);
  }

  function all<T>(parser: z.ZodType<T>, sql: string, ...bindings: SQLInputValue[]): T[] {
    return parser.array().parse(db.prepare(sql).all(...bindings));
  }

  return { one, all };
}
