import type { SchemaObjectType } from '../platform/store-contract.ts';
import type { DurableSQLStorage } from './store.ts';

const DDL = /\b(CREATE|DROP|ALTER)\s/i;

/**
 * One object's in-memory copy of sqlite_master, which has no index on name: asking SQLite costs a read of every schema row for each
 * question. The copy is read once, when first asked, and again after any DDL. The object that owns it must pass every statement it runs
 * to `ran` and call `drop` when a transaction that ran DDL fails. A Durable Object is the only writer of its schema, so the copy
 * can never miss a change made elsewhere.
 */
export class SchemaCopy {
  private readonly storage: DurableSQLStorage;
  private objects: Map<string, { type: string; sql: string | null }> | null = null;
  constructor(storage: DurableSQLStorage) {
    this.storage = storage;
  }
  /** Name -> type and stored statement of every schema object. */
  entries(): ReadonlyMap<string, { type: string; sql: string | null }> {
    return (this.objects ??= new Map(
      this.storage.sql
        .exec('SELECT type,name,sql FROM sqlite_master')
        .toArray()
        .map((row) => [String(row.name), { type: String(row.type), sql: row.sql === null ? null : String(row.sql) }]),
    ));
  }
  has(name: string, type?: SchemaObjectType): boolean {
    const entry = this.entries().get(name);
    return entry !== undefined && (type === undefined || entry.type === type);
  }
  /** Whether the statement is DDL; the copy is then read again when next asked. */
  ran(sql: string): boolean {
    const ddl = DDL.test(sql);
    if (ddl) this.drop();
    return ddl;
  }
  drop() {
    this.objects = null;
  }
}
