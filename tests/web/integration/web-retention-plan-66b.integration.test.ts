import test from 'node:test';
import assert from 'node:assert/strict';
import { localRuntime } from '../../cloudflare/runtime.ts';
import { RETENTION_IDENTITY_COLUMN, RETENTION_PLAN } from '../../../apps/server/admission/web-retention-plan.ts';
import { LIFECYCLE_AUDIT_LISTS } from '../../../apps/server/admission/web-lifecycle-audit.ts';

/**
 * Part 66b guard. Production held a player's data for ever because the purge did not know a table added later (Part 36's
 * web_turn_bubbles): the audit refused, 29 times in a row. This lists EVERY table of the live business schema, as the business
 * object builds it on workerd (all migrations and every runtime step, BYOK's included), and fails when:
 *
 *  1. a table with a player / world / principal / account / owner / conversation / operation / submission / grant id, an email,
 *     a 玩家编号 or a keyed IP hash is in neither the retention plan (apps/server/admission/web-retention-plan.ts) nor ... there
 *     is no other list: every such table needs a plan entry with its fate and reason ('purged', 'shell', 'legacy', 'transient' or
 *     'anonymous', kept by design);
 *  2. a plan entry names a table that does not exist (a stale plan hides nothing, but is wrong);
 *  3. the plan and the audit disagree in a way that makes a purge refuse or keep data:
 *     - 'purged' with a world or operation column, but not on the audit's list of tables the cleaner removes in the same transaction
 *       (handled / operationContent): the source audit refuses before the cleaner runs (the production bug);
 *     - 'purged' but on a shell list: the cleared audit would let a forgotten row stay;
 *     - 'shell' with a world, principal or operation column, but on no shell list: the cleared audit refuses for ever;
 *     - 'legacy', 'transient' or 'anonymous' on a list that lets rows of a purged world stay.
 *
 * A new Part that adds such a table must add it to the plan (and to a cleaner and the audit lists), or this test fails.
 */
test('every player-linked table of the business schema is in the retention plan, and the plan agrees with the purge audit', async (t) => {
  const runtime = localRuntime(
    t,
    'tests/web/fixtures/cloudflare-cross-path-worker.ts',
    { STATE: 'WebCrossPathFixture' },
    ['MEDIA'],
    [],
    ['enable_request_signal'],
  );
  await runtime.call('/fixture/assets');
  // Player signup, account deletion and Turnstile on (their runtime steps run), as in production.
  await runtime.call('/fixture/players', {
    signupEnabled: true,
    accountDelete: true,
    legalPages: true,
    graceMs: 1,
    turnstile: true,
  });
  const schema = (await runtime.call<{ table: string; columns: string[] }[]>('/fixture/world/schema', {}))
    // the fixture's own tables (recorded mail and calls) never ship
    .filter((row) => !row.table.startsWith('cf_fixture_'));
  const tables = new Map(schema.map((row) => [row.table, new Set(row.columns)]));
  // The schema is the real one: the tables this Part was about are there.
  for (const table of [
    'web_turn_bubbles',
    'web_feedback',
    'web_byok_keys',
    'web_cocreation_worldbg_items',
    'web_shares',
  ])
    assert.ok(tables.has(table), table);

  const linked = [...tables].filter(([, columns]) => [...columns].some((c) => RETENTION_IDENTITY_COLUMN.test(c)));
  assert.ok(linked.length > 100, `${linked.length} player-linked tables`);
  assert.deepEqual(
    linked.map(([table]) => table).filter((table) => !RETENTION_PLAN[table]),
    [],
    'a player-linked table is missing from the retention plan: purge it (a cleaner + the audit lists) or keep it on purpose, with the reason',
  );
  assert.deepEqual(
    Object.keys(RETENTION_PLAN).filter((table) => !tables.has(table)),
    [],
    'a retention plan entry names a table that does not exist',
  );

  const { shells, principalShells, handled, providerShells, operationContent } = LIFECYCLE_AUDIT_LISTS;
  const kept = (table: string) => shells.has(table) || providerShells.has(table) || principalShells.has(table);
  const problems: string[] = [];
  for (const [table, { fate }] of Object.entries(RETENTION_PLAN)) {
    const columns = tables.get(table)!;
    const byWorld = columns.has('world_id'),
      byOperation = columns.has('operation_id'),
      byPrincipal = columns.has('principal_id');
    if (fate === 'purged') {
      if ((byWorld || byOperation) && !handled.has(table) && !operationContent.has(table))
        problems.push(`${table}: purged, but the source audit refuses it before the cleaner runs`);
      if (kept(table)) problems.push(`${table}: purged, but on a shell list (a forgotten row would stay)`);
    } else if (fate === 'shell') {
      if ((byWorld || byOperation || byPrincipal) && !kept(table))
        problems.push(`${table}: a shell, but on no shell list (the cleared audit refuses it for ever)`);
    } else if (kept(table) || handled.has(table) || operationContent.has(table))
      problems.push(`${table}: ${fate}, but on an audit list that lets the world's rows pass`);
  }
  assert.deepEqual(problems, []);
  // Every player-linked table the audit itself lets pass is in the plan (the audit's lists and the plan are one picture; the lists
  // also hold web_share_counts, three counters with no identity column).
  const linkedNames = new Set(linked.map(([table]) => table));
  assert.deepEqual(
    [...shells, ...principalShells, ...handled, ...providerShells, ...operationContent]
      .filter((table) => linkedNames.has(table))
      .filter((table) => !RETENTION_PLAN[table]),
    [],
  );
});
