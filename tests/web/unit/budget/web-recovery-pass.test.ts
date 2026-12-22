import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverEach, UnsettledBills } from '../../../../apps/server/budget/web-recovery-pass.ts';
import { Store } from '../../../../apps/server/platform/store.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { recoveryLines } from '../../fixtures/recovery-pass.ts';

test('a pass tries every row once, counts the failures by code in one line, and never writes what a failure said', async (t) => {
  const lines = recoveryLines(t);
  const tried: number[] = [];
  const failures: Record<number, Error> = {
    1: new DomainError('WEB_BUDGET_BACKOFF'),
    2: new Error('call-7 of player-3 failed'),
    4: new Error('WEB_BUDGET_BACKOFF'),
  };
  const tally = await recoverEach(
    'live',
    [0, 1, 2, 3, 4].map((n) => async () => {
      tried.push(n);
      if (failures[n]) throw failures[n];
    }),
  );
  assert.deepEqual([tried, tally], [[0, 1, 2, 3, 4], { recovered: 2, failed: 3 }]);
  assert.deepEqual(lines, [
    JSON.stringify({
      event: 'web_recovery_rows_failed',
      source: 'live',
      codes: { WEB_BUDGET_BACKOFF: 2, RECOVERY_FAILED: 1 },
    }),
  ]);
  assert.deepEqual(await recoverEach('live', [() => undefined]), { recovered: 1, failed: 0 });
  assert.equal(lines.length, 1, 'a pass without a failure writes nothing');
});

test('more failing bills than one pass takes: a pass stays at 16 rows and every other bill is reached', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec('CREATE TABLE bills(id TEXT PRIMARY KEY,state TEXT NOT NULL,shared_settled INTEGER NOT NULL) STRICT');
  const add = (id: string) => store.run("INSERT INTO bills VALUES (?,'known',0)", id);
  for (let n = 0; n < 20; n++) add(`failing-${n}`);
  add('good');
  const bills = new UnsettledBills<{ id: string }>('bills');
  const pass = () => bills.next(store).map((row) => row.id);
  const first = pass(),
    second = pass();
  assert.deepEqual([first.length, second.length], [16, 16]);
  assert.ok(!first.includes('good') && second.includes('good'));
  assert.equal(new Set([...first, ...second]).size, 21);
  store.run("UPDATE bills SET shared_settled=1 WHERE id='good' OR id>'failing-1'");
  // Few enough for one pass: each pass asks for every one of them.
  assert.deepEqual(
    [pass().sort(), pass().sort()],
    [
      ['failing-0', 'failing-1'],
      ['failing-0', 'failing-1'],
    ],
  );
});
