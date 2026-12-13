import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exportCastFile } from '../../../../apps/server/cast/cast-file.ts';
import { castDigest } from '../../../../apps/server/cast/cast-store.ts';
import { canonicalCastJson } from '../../../../apps/server/cast/cast-validation.ts';
import { checkCastFile } from '../../../../scripts/cast-file.ts';
import { CAST_FILE_SCHEMA } from '../../../../packages/contracts/web-cast.ts';
import { normalize, sampleCastRaw } from '../../fixtures/cast-sample.ts';

/** Part 24b-8: file schema 3 and its `base`, and schema 1 / 2 files that still import. The merge itself is tested elsewhere. */
// biome-ignore lint/suspicious/noExplicitAny: a JSON file that tests then edit on purpose
type File = Record<string, any>;
const example = (): File => JSON.parse(readFileSync('examples/cast-file.example.json', 'utf8'));
const check = (file: unknown) => checkCastFile(JSON.stringify(file));
const codes = (file: unknown) => check(file).prepared?.problems.map((p) => `${p.code}@${p.path}`) ?? ['unreadable'];
const BASE = { revision: 7, digest: 'a'.repeat(64) };

test('the export is schema 3 with the base first; the document inside is the schema-2 document', () => {
  const doc = normalize(sampleCastRaw(), new Set(['x']));
  const file = exportCastFile(doc, { revision: 4, digest: castDigest(canonicalCastJson(doc)) });
  assert.deepEqual(Object.keys(file).slice(0, 4), ['format', 'version', 'schema', 'base']);
  assert.equal(file.schema, CAST_FILE_SCHEMA);
  assert.equal(CAST_FILE_SCHEMA, 3);
  assert.deepEqual(file.base, { revision: 4, digest: castDigest(canonicalCastJson(doc)) });
  // without a base (a caller that has none) the file simply says nothing
  assert.equal('base' in exportCastFile(doc), false);
  // and what the server exported reads back through the local check as a document
  const { prepared } = check({ ...file, characters: file.characters.map((c) => ({ ...c })) });
  assert.equal(prepared?.doc?.characters.length, doc.characters.length);
});

test('validate accepts a schema-3 file with a base, reports the base, and still exits 0', () => {
  const file = { ...example(), schema: 3, base: BASE };
  const { ok, output, prepared } = check(file);
  assert.equal(ok, true, output.join('\n'));
  assert.deepEqual(prepared!.base, BASE);
  assert.ok(output.some((line) => line.includes('来源草稿：#7')));
  const dir = mkdtempSync(join(tmpdir(), 'cast-file-24b8-'));
  try {
    const path = join(dir, 'cast.json');
    writeFileSync(path, JSON.stringify(file));
    const run = spawnSync(process.execPath, ['scripts/cast-file.ts', 'validate', path], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /来源草稿：#7/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validate: a schema-3 file without a base is fine (written by hand); everything else is reported as before', () => {
  const file = { ...example(), schema: 3 };
  const { ok, output } = check(file);
  assert.equal(ok, true);
  assert.ok(output.some((line) => line.includes('没有来源草稿')));
  const bad = { ...example(), schema: 3, base: BASE } as File;
  bad.ratings['role-example01']['role-example02'] = 3.3;
  const { ok: badOk, output: badOutput } = check(bad);
  assert.equal(badOk, false);
  assert.ok(badOutput.some((line) => line.includes('CAST_RATING_OUT_OF_GRID')));
});

test('validate: a malformed base is an error at file.base; a base in a schema-1 or schema-2 file is an unknown field', () => {
  for (const base of [
    { revision: 0, digest: 'a'.repeat(64) },
    { revision: 1.5, digest: 'a'.repeat(64) },
    { revision: '7', digest: 'a'.repeat(64) },
    { revision: 7, digest: 'A'.repeat(64) },
    { revision: 7, digest: 'a'.repeat(63) },
    { revision: 7 },
    { revision: 7, digest: 'a'.repeat(64), extra: 1 },
    'x',
    null,
  ])
    assert.deepEqual(codes({ ...example(), schema: 3, base }), ['CAST_SHAPE@file.base'], JSON.stringify(base));
  for (const schema of [1, 2])
    assert.deepEqual(codes({ ...example(), schema, base: BASE }), ['CAST_SHAPE@file.base'], `schema ${schema}`);
});

test('schema 2 and schema 1 files are still accepted (a schema-1 one with its old-format warning)', () => {
  const two = check({ ...example(), schema: 2 });
  assert.equal(two.ok, true, two.output.join('\n'));
  assert.deepEqual(two.prepared!.base, null);
  assert.ok(two.output.some((line) => line.includes('没有来源草稿')));
  // a schema-1 file: one `address` string per direction, aliases without a kind (their attitude stays)
  const old = example();
  old.schema = 1;
  for (const direction of old.directions) {
    direction.address = (direction.addresses ?? []).map((a: { text: string }) => a.text).join('');
    delete direction.addresses;
  }
  for (const character of old.characters)
    for (const alias of character.identity.aliases ?? []) {
      delete alias.kind;
    }
  const one = check(old);
  assert.equal(one.ok, true, one.output.join('\n'));
  assert.ok(one.prepared!.warnings.some((w) => w.code === 'CAST_FILE_OLD_FORMAT'));
  // any other schema is still refused
  assert.deepEqual(codes({ ...example(), schema: 4 }), ['CAST_SHAPE@doc.schema']);
  assert.deepEqual(codes({ ...example(), schema: 0 }), ['CAST_SHAPE@doc.schema']);
});
