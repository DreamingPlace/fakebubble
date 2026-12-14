import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSqlTextLoader } from '../../../../scripts/web-sql-text.ts';

registerSqlTextLoader();
const { webMigrations } = await import('../../../../workers/web-cloudflare/migrations.ts');

test('web worker base migrations are exactly 001-024, in order, byte-identical to disk', () => {
  const dir = fileURLToPath(new URL('../../../../apps/server/migrations/', import.meta.url));
  const files = readdirSync(dir)
    .filter((name) => /^\d{3}_.+\.sql$/.test(name) && Number(name.slice(0, 3)) <= 24)
    .sort();
  const versions = Array.from({ length: 24 }, (_, index) => index + 1);
  assert.deepEqual(
    files.map((name) => Number(name.slice(0, 3))),
    versions,
  );
  const base = webMigrations.slice(0, 24);
  assert.deepEqual(
    base.map((step) => step.version),
    versions,
  );
  assert.deepEqual(
    webMigrations.map((step) => step.version).filter((version) => version < 100),
    versions,
  );
  for (const [index, name] of files.entries()) {
    const step = base[index];
    assert.ok(step);
    assert.equal(step.version, index + 1);
    const disk = readFileSync(join(dir, name));
    assert.ok(Buffer.from(step.sql, 'utf8').equals(disk), name);
  }
  const source = readFileSync(new URL('../../../../workers/web-cloudflare/migrations.ts', import.meta.url), 'utf8');
  const specifiers = [...source.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(
    specifiers.filter((specifier) => specifier?.includes('/server/migrations/')),
    files.map((name) => `../../apps/server/migrations/${name}`),
  );
  assert.equal(
    specifiers.some((specifier) => specifier?.endsWith('/cloudflare/migrations.ts')),
    false,
  );
});
