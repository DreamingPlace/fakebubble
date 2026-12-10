import { createHash } from 'node:crypto';

export type SchemaRow = { type: string; name: string; tbl_name: string; sql: string | null };
export type Started = {
  schema: SchemaRow[];
  markers: Record<string, Record<string, unknown>[]>;
  again: { schema: SchemaRow[]; markers: Record<string, Record<string, unknown>[]> };
};

/**
 * What a start leaves behind, in a form that is compared exactly and stays small: every object of `sqlite_master` as
 * (type, name, table, sha-256 of its SQL text) sorted by type and name, and every schema / marker row in full, tables sorted by name. Creation order
 * (`rowid`) is not part of it: it follows the order the steps run in, which is what the registry states and tests.
 */
export function canonicalStart(state: { schema: SchemaRow[]; markers: Record<string, Record<string, unknown>[]> }) {
  const objects = state.schema
    .map(
      (row) =>
        [
          row.type,
          row.name,
          row.tbl_name,
          createHash('sha256')
            .update(row.sql ?? '')
            .digest('hex'),
        ] as const,
    )
    .sort((a, b) => (a[0] + '\0' + a[1]).localeCompare(b[0] + '\0' + b[1]));
  const markers = Object.fromEntries(Object.entries(state.markers).sort(([a], [b]) => a.localeCompare(b)));
  return { objects, markers };
}
