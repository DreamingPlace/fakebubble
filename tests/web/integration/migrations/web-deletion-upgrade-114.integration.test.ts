import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { productionTopology } from '../../fixtures/topology-54.ts';
import { parseWebProviderBootstrap } from '../../../../packages/contracts/web-provider.ts';

async function fixture(t: test.TestContext, runtimeLogs?: string[]) {
  let outbound = 0;
  const graph = productionTopology({
    kind: 'upgrade',
    logs: runtimeLogs,
    onOutbound: () => outbound++,
  });
  t.after(async () => {
    await graph.dispose();
    assert.equal(outbound, 0);
  });
  const call = async (value: unknown, status = 200) => {
    const response = await graph.request(value);
    assert.equal(response.status, status, await response.clone().text());
    return response;
  };
  return graph.bind(call);
}

const api = '/api/web/provider';
const wait = async (read: () => Promise<boolean>, what: string) => {
  for (const deadline = Date.now() + 25_000; Date.now() < deadline; await sleep(100)) if (await read()) return;
  assert.fail(what);
};
type UpgradeState = {
  version: number;
  triggers: { name: string; sql: string }[];
  schema: { type: string; name: string; sql: string | null }[];
  deletionSchema: unknown[];
  items: { operation_id: string; ordinal: number; origin: string }[];
  attempts: { operation_id: string; phase: string; state: string; held_micros: number }[];
  spending: unknown[];
};
const deletionAware = (sql: string) => sql.includes('web_character_purge_gate');
const normalized = (sql: string) => sql.replace(/\s+/g, '');

test('production database at 113 with the deletion schema installed upgrades through 114-116 and the application starts', async (t) => {
  const f = await fixture(t);
  const state = async () =>
    (await (await f.call({ action: 'business-http', path: '/__test/upgrade-state' })).json()) as UpgradeState;
  await f.install();

  // What production looked like: the application ran on 113, so the deletion schema replaced the ten triggers.
  const players: { cookie: string; operationId: string; character: string }[] = [];
  for (const character of ['wei-guagua', 'jojo', 'chen-jimi']) {
    const initial = await f.call({ action: 'edge', path: api + '/bootstrap' });
    const cookie = initial.headers.get('set-cookie')!.split(';')[0]!,
      boot = parseWebProviderBootstrap(await initial.json());
    const sent = (await (
      await f.call(
        {
          action: 'edge',
          path: api + `/characters/${character}/operations`,
          method: 'POST',
          headers: {
            cookie,
            origin: 'https://fixture.invalid',
            'x-csrf-token': boot.csrf,
            'content-type': 'application/json',
          },
          body: { requestId: randomUUID(), text: '升级路径合成验收', delivery: 'voice' },
        },
        202,
      )
    ).json()) as any;
    await wait(
      async () =>
        ['published', 'failed', 'cancelled'].includes(
          (
            (await (
              await f.call({
                action: 'edge',
                path: api + '/operations/' + sent.operation.operationId,
                headers: { cookie },
              })
            ).json()) as any
          ).status,
        ),
      'operation did not finish',
    );
    players.push({ cookie, operationId: sent.operation.operationId, character });
  }
  const [guestA, guestB, guestC] = players as [(typeof players)[0], (typeof players)[0], (typeof players)[0]];
  await f.call({ action: 'business-http', path: `/__test/seed-unknown-speech?operation=${guestC.operationId}` });
  const old = await state();
  assert.equal(old.version, 113);
  assert.equal(old.triggers.length, 10);
  assert.ok(
    old.triggers.every((trigger) => deletionAware(trigger.sql)),
    'the old code left all ten guarded triggers deletion-aware',
  );
  assert.ok(old.items.length >= 3 && new Set(old.items.map((i) => i.operation_id)).size === 3);
  assert.equal(
    old.schema.some((row) => row.name === 'web_operation_metrics'),
    false,
    'no 114 table yet',
  );
  const unknown = old.attempts.filter((a) => a.state === 'unknown'),
    known = old.attempts.filter((a) => a.state === 'known');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]!.operation_id, guestC.operationId);
  assert.ok(known.length >= 4);

  // Restart on the current code: 114 (rebuilds web_publication_items), 115, 116 and 117 apply to the live database.
  // (Extended for migration 123; Part 21b named exception.)
  f.business.bindings.LEGACY_113 = 'false';
  await f.restart();
  await f.call({ action: 'edge', path: api + '/bootstrap' }, 200);
  const upgraded = await state();
  // Named exception (Part 21g, migration 124): the ledger now has 49 steps and 124 is the newest, so step counts, positions
  // counted from the end of the ledger and expected user_versions in this test moved by one again. No assertion was weakened.
  // Named exception (Part 22a, migration 125): the ledger now has 50 steps and 125 is the newest, so step counts, positions
  // counted from the end of the ledger and expected user_versions in this test moved by one again. No assertion was weakened.
  // Named exception (Part 22a2, migration 127): the ledger has 52 steps and 127 is the newest, so step counts, positions counted from the end of the ledger and expected versions moved by one again. No assertion was weakened.
  // Named exception (Part 22c, migration 128): the ledger has 53 steps and 128 is the newest, so step counts, positions counted from the end of the ledger and expected versions moved by one again. No assertion was weakened.
  // Named exception (Part 24a, migration 129): the ledger has 54 steps and 129 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  // Named exception (Part 22d, migration 130): the ledger has 55 steps and 130 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  // Named exception (Part 24c, migration 131): the ledger has 56 steps and 131 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  assert.equal(upgraded.version, 131);
  assert.ok(upgraded.schema.some((row) => row.name === 'web_operation_metrics'));
  assert.deepEqual(
    upgraded.triggers,
    old.triggers,
    'every guarded trigger is the deletion-aware text again, byte for byte',
  );
  assert.deepEqual(upgraded.deletionSchema, old.deletionSchema, 'the stored digest is untouched');
  assert.deepEqual(upgraded.items, old.items, 'the rebuild kept every publication item');
  assert.deepEqual(upgraded.attempts, old.attempts, 'the UNKNOWN attempt stays UNKNOWN, known ones stay known');
  assert.deepEqual(upgraded.spending, old.spending, 'its reservation is still held');

  // A second start has nothing to repair and nothing to retry.
  await f.restart();
  await f.call({ action: 'edge', path: api + '/bootstrap' }, 200);
  const again = await state();
  assert.deepEqual(again.schema, upgraded.schema);
  assert.deepEqual(again.attempts, upgraded.attempts);
  assert.deepEqual(again.spending, upgraded.spending);
  assert.deepEqual(await (await f.call({ action: 'generation-stats' })).json(), [], 'nothing was sent to a provider');

  // The repaired trigger still lets the two real purge paths delete, and still refuses everything else.
  const ofOperation = (rows: UpgradeState['items'], id: string) => rows.filter((row) => row.operation_id === id);
  assert.ok(ofOperation(again.items, guestA.operationId).length > 0);
  const deleted = (await (
    await f.call({ action: 'business-http', path: `/__test/delete-character?character=${guestA.character}` })
  ).json()) as { state: string };
  assert.equal(deleted.state, 'deleted');
  const afterDeletion = await state();
  assert.equal(ofOperation(afterDeletion.items, guestA.operationId).length, 0, 'character deletion purged its items');
  assert.equal(
    ofOperation(afterDeletion.items, guestB.operationId).length,
    ofOperation(again.items, guestB.operationId).length,
  );
  assert.deepEqual(afterDeletion.triggers, old.triggers);

  await f.call({ action: 'business-http', path: `/__test/expire-character?character=${guestB.character}` });
  await wait(
    async () => ofOperation((await state()).items, guestB.operationId).length === 0,
    'guest retention did not purge the publication items',
  );
  const final = await state();
  assert.deepEqual(ofOperation(final.items, guestC.operationId), ofOperation(old.items, guestC.operationId));
  assert.deepEqual(
    final.attempts.filter((a) => a.operation_id === guestC.operationId),
    old.attempts.filter((a) => a.operation_id === guestC.operationId),
    'the UNKNOWN attempt survives both purges',
  );
  assert.deepEqual(final.triggers, old.triggers);
  assert.ok(final.triggers.every((trigger) => normalized(trigger.sql) !== ''));
});
