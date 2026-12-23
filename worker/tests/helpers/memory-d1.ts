/* In-memory D1 stand-in for Worker handler tests.
   Backed by node:sqlite (built into Node 22.13+ / 26) and the real
   worker/schema.sql, so the SQL the Worker sends is exercised for real. */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCHEMA_PATH = fileURLToPath(new URL("../../schema.sql", import.meta.url));
const SCHEMA = readFileSync(SCHEMA_PATH, "utf8");

type Params = unknown[];

function clean(values: Params): (string | number | null | Uint8Array)[] {
  return values.map((v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number" || typeof v === "string" || v instanceof Uint8Array) return v;
    return String(v);
  });
}

class MemoryStatement {
  db: DatabaseSync;
  query: string;
  params: Params;

  constructor(db: DatabaseSync, query: string, params: Params = []) {
    this.db = db;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): MemoryStatement {
    return new MemoryStatement(this.db, this.query, values);
  }

  async first<T = unknown>(col?: string): Promise<T | null> {
    const row = this.db.prepare(this.query).get(...clean(this.params)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const plain: Record<string, unknown> = { ...row };
    return (col ? (plain[col] ?? null) : plain) as T;
  }

  async all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta: { changes: number } }> {
    const rows = (this.db.prepare(this.query).all(...clean(this.params)) as Record<string, unknown>[]).map(
      (r) => ({ ...r }) as T
    );
    return { results: rows, success: true, meta: { changes: 0 } };
  }

  runSync(): { success: boolean; meta: { changes: number } } {
    const res = this.db.prepare(this.query).run(...clean(this.params));
    return { success: true, meta: { changes: Number(res.changes ?? 0) } };
  }

  async run(): Promise<{ success: boolean; meta: { changes: number } }> {
    return this.runSync();
  }
}

export class MemoryD1 {
  db: DatabaseSync;

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(SCHEMA);
  }

  prepare(query: string): MemoryStatement {
    return new MemoryStatement(this.db, query);
  }

  async batch(statements: MemoryStatement[]): Promise<{ success: boolean; meta: { changes: number } }[]> {
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => s.runSync());
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** Test helper: run raw SQL against the same database. */
  raw(sql: string, ...params: Params): Record<string, unknown>[] {
    const stmt = this.db.prepare(sql);
    if (/^\s*select/i.test(sql)) {
      return (stmt.all(...clean(params)) as Record<string, unknown>[]).map((r) => ({ ...r }));
    }
    stmt.run(...clean(params));
    return [];
  }
}
