import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Allowance } from "../shared/monid";

const require = createRequire(import.meta.url);
const Database: typeof DatabaseSync = process.versions.bun
  ? require("bun:sqlite").Database
  : require("node:sqlite").DatabaseSync;
const ttl = 24 * 3600_000;

type Budget = { id: string; limit: number; spent: number; runs: number; setAt: number };

function withStatement<T>(db: DatabaseSync, sql: string, fn: (statement: StatementSync) => T): T {
  const statement: StatementSync & { finalize?: () => void } = db.prepare(sql);
  try {
    return fn(statement);
  } finally {
    // Bun keeps a cursor from get() open until an uncached statement is finalized.
    statement.finalize?.();
  }
}

/** Serialize claims and reservations across OpenCode processes with the same data root. */
export class SpendingLedger {
  private readonly path: string;

  constructor(root: string, private readonly now: () => number) {
    this.path = join(root, "spending.sqlite");
  }

  private withDatabase<T>(fn: (db: DatabaseSync) => T, write = false): T {
    const db = new Database(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS allowances (
          workspace TEXT NOT NULL, session TEXT NOT NULL, id TEXT NOT NULL,
          cap REAL NOT NULL, set_at INTEGER NOT NULL, PRIMARY KEY (workspace, session)
        );
        CREATE TABLE IF NOT EXISTS claims (
          id TEXT PRIMARY KEY NOT NULL, allowance_id TEXT, reserved REAL, charged REAL
        );
        CREATE INDEX IF NOT EXISTS claims_by_allowance ON claims (allowance_id);
      `);
      if (write) db.exec("BEGIN IMMEDIATE");
      const value = fn(db);
      if (write) db.exec("COMMIT");
      return value;
    } finally {
      // Closing also rolls back any transaction that did not commit.
      db.close();
    }
  }

  private budget(db: DatabaseSync, workspace: string, session: string, now: number) {
    return withStatement(db, `
      SELECT a.id, a.cap AS "limit", a.set_at AS setAt,
        COALESCE(SUM(COALESCE(c.charged, c.reserved)), 0) AS spent, COUNT(c.charged) AS runs
      FROM allowances a LEFT JOIN claims c ON c.allowance_id = a.id
      WHERE a.workspace = ? AND a.session = ? AND a.set_at > ? GROUP BY a.id
    `, (query) => query.get(workspace, session, now - ttl)) as Budget | undefined;
  }

  view(workspace: string, session: string): Allowance | null {
    return this.withDatabase((db) => {
      const budget = this.budget(db, workspace, session, this.now());
      if (!budget || budget.limit === 0) return null;
      const { limit, spent, runs, setAt } = budget;
      return { limit, spent, runs, setAt, remaining: Math.max(0, limit - spent) };
    });
  }

  set(workspace: string, session: string, limit: number) {
    this.withDatabase((db) => {
      const now = this.now();
      const current = this.budget(db, workspace, session, now);
      if (limit === 0 && !current) return;
      // Editing a cap during its lifetime never replenishes spent or reserved funds.
      withStatement(db, `
        INSERT INTO allowances (workspace, session, id, cap, set_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (workspace, session) DO UPDATE SET id = excluded.id, cap = excluded.cap, set_at = excluded.set_at
      `, (query) => query.run(workspace, session, current?.id ?? randomUUID(), limit, limit === 0 ? current!.setAt : now));
    }, true);
  }

  claim(id: string) {
    return this.withDatabase((db) => withStatement(db, "SELECT reserved FROM claims WHERE id = ?", (query) =>
      query.get(id)) as { reserved: number | null } | undefined);
  }

  submit(id: string, expiresAt: number, reservation?: { workspace: string; session: string; amount: number }) {
    this.withDatabase((db) => {
      if (withStatement(db, "SELECT 1 FROM claims WHERE id = ?", (query) => query.get(id))) {
        throw new Error("This quote has already been used.");
      }
      const now = this.now();
      if (now >= expiresAt) throw new Error("This quote expired. Create a new quote.");
      let allowanceId: string | null = null;
      if (reservation) {
        const budget = this.budget(db, reservation.workspace, reservation.session, now);
        if (!budget || budget.limit - budget.spent + 1e-9 < reservation.amount || budget.limit === 0) {
          throw new Error("This chat's allowance does not cover the whole run.");
        }
        allowanceId = budget.id;
      }
      withStatement(db, "INSERT INTO claims (id, allowance_id, reserved) VALUES (?, ?, ?)", (query) =>
        query.run(id, allowanceId, reservation?.amount ?? null));
    }, true);
  }

  settle(id: string, charged: number | null) {
    this.withDatabase((db) => {
      // Unknown or non-USD charges keep the full reservation; never credit an unverified amount.
      withStatement(db, "UPDATE claims SET charged = COALESCE(?, reserved) WHERE id = ? AND reserved IS NOT NULL AND charged IS NULL",
        (query) => query.run(charged, id));
    });
  }
}
