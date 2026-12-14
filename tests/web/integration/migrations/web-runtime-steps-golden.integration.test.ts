import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { localRuntime } from '../../../cloudflare/runtime.ts';
import { canonicalStart, type Started } from '../../fixtures/runtime-steps-golden.ts';

/**
 * The registry changes when and in what order the runtime steps run, never what they leave in the database. The golden file holds
 * what the steps left behind (every object of sqlite_master as type, name, table and the hash of its SQL, and every schema and
 * marker row) when each engine was called from the constructors of the services, before the registry. A fresh database and one that
 * has the ledger (migration 131) and the steps production had at the AE build both must still end exactly there, and a second start
 * must change nothing.
 */
const read = (name: string) => JSON.parse(readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8'));
const golden = read('runtime-steps-golden.json') as Record<string, ReturnType<typeof canonicalStart>>;
const ae = read('runtime-steps-ae-9148a.json');

for (const base of ['fresh', 'ae'] as const)
  for (const byok of ['off', 'on'] as const)
    test(`a ${base === 'ae' ? 'database started by the AE build' : 'fresh database'} with BYOK ${byok} ends in the schema the steps always left`, async (t) => {
      const runtime = localRuntime(
        t,
        'tests/web/fixtures/cloudflare-runtime-steps-worker.ts',
        { STATE: 'WebRuntimeStepsFixture' },
        ['MEDIA'],
      );
      if (base === 'ae') await runtime.call('/restore', ae);
      const started = await runtime.call<Started>(`/start?byok=${byok}`);
      const expected = golden[`${base}-byok-${byok}`]!;
      assert.deepEqual(canonicalStart(started).markers, expected.markers, 'schema and marker rows');
      assert.deepEqual(canonicalStart(started).objects, expected.objects, 'every table, index, trigger and view');
      assert.deepEqual(canonicalStart(started.again), canonicalStart(started), 'a second start changes nothing');
    });
