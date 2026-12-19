import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { VoiceModelBinding } from '../../../../packages/contracts/audio.ts';
import type { WriterChoice } from '../../../../packages/contracts/web-writer.ts';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import {
  framePinsMatch,
  freezeWebV7Request,
  readWebV7Request,
} from '../../../../apps/server/generation/web-v7-request.ts';
import {
  installNaturalWriterSetting,
  NATURAL_WRITER_SCHEMA,
  readNaturalWriter,
  writeNaturalWriter,
} from '../../../../apps/server/generation/web-natural-writer.ts';
import { installWriterSetting, writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writerPins } from '../../../../apps/server/generation/writer-v8.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { FREEZE_NOW, schema128, seedFreezeScenario, withoutFreezeDay } from '../../fixtures/cast-freeze.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const CHOICES: readonly WriterChoice[] = ['v7', 'v8', 'v8p', 'v8m'];
const PROFILE: readonly WriterChoice[] = ['v8p', 'v8m'];

/**
 * What a reply froze for each 回复写法 BEFORE the switch existed (the request as stored, its digest and the two pins), read on
 * origin/main with the same scenario. A request with the switch off must still be these bytes.
 */
const GOLDEN: Record<WriterChoice, { request: string; protocol: string; prompt: string }> = {
  v7: {
    request: '55a693f0def6e4f85c163cc17a13005aeac72d001b8e099b1078c580510db440',
    protocol: 'b753fb4057ca9e8a63884d5db6d29c7055c957202ede44759f13635619f1dae8',
    prompt: 'c5f8018e564754d8f1fd968388fd1b6c164d231e94dc5add9df67460292ab7fa',
  },
  v8: {
    request: '4b40519451caab1a613c061a1448246224469e0ae5b7cef9e698f50046a8414b',
    protocol: '3b5c190d0233d0eeb208cb26d593a4f1fd0f15ad16a8a58d384643a4e93d9f03',
    prompt: '6cb2cf4724c335db073cf156eeacddfbfcce0fa5622e46e44a2cd6eb6cf1b20f',
  },
  v8p: {
    request: '187dd33e7f03a066ecc928b8a57e899a87d96de493a2f279dc6ee4e1ed92dbdd',
    protocol: '3b5c190d0233d0eeb208cb26d593a4f1fd0f15ad16a8a58d384643a4e93d9f03',
    prompt: 'bce0512775bf7c0d265103d0b9f0798a22f6ac4eb8e8b01c533aeca03566426a',
  },
  v8m: {
    request: '0d66ed85280e9e8f8c3682137db34ad05a347a1b84f5aaf8a644e2597e9776e9',
    protocol: '3b5c190d0233d0eeb208cb26d593a4f1fd0f15ad16a8a58d384643a4e93d9f03',
    prompt: '1bc7c985247289ab97482458b4331b94559418fb373f64ecb7f846ddeb75dbea',
  },
};

type Natural = 'not installed' | 'never set' | 'off again' | 'on';
function frozen(t: TestContext, choice: WriterChoice, natural: Natural, at = FREEZE_NOW) {
  const store = schema128();
  t.after(() => store.close());
  seedFreezeScenario(store, 'character', 's2.1-pro' as VoiceModelBinding);
  if (choice !== 'v7') {
    installWriterSetting(store);
    writeWriter(store, FREEZE_NOW, 'owner', choice);
  }
  if (natural !== 'not installed') installNaturalWriterSetting(store);
  if (natural === 'off again' || natural === 'on') writeNaturalWriter(store, FREEZE_NOW, 'owner', true);
  if (natural === 'off again') writeNaturalWriter(store, FREEZE_NOW, 'owner', false);
  freezeInputSnapshot(store as unknown as WebStore, 'operation', at);
  freezeWebV7Request(store as unknown as WebStore, 'operation', at);
  const { request, row } = readWebV7Request(store as unknown as WebStore, 'operation');
  const stored = store.get<{ request_json: string; request_digest: string }>(
    'SELECT request_json,request_digest FROM web_v7_requests WHERE operation_id=?',
    'operation',
  )!;
  return { request, row, stored };
}

test('the switch off: every writer freezes the very bytes it froze before the switch existed, whatever the switch row holds', (t) => {
  for (const choice of CHOICES)
    for (const natural of ['not installed', 'never set', 'off again'] as const) {
      const { stored, row, request } = frozen(t, choice, natural);
      const at = `${choice}, switch ${natural}`;
      assert.equal(sha(withoutFreezeDay(stored.request_json)), GOLDEN[choice].request, `${at}: the stored request`);
      assert.equal(stored.request_digest, sha(stored.request_json), `${at}: its digest`);
      assert.equal(row.protocol_digest, GOLDEN[choice].protocol, `${at}: the protocol digest`);
      assert.equal(row.prompt_digest, GOLDEN[choice].prompt, `${at}: the prompt pin`);
      assert.ok(!('naturalWriter' in request), `${at}: the key is absent`);
      assert.ok(!stored.request_json.includes('naturalWriter'));
    }
});

/**
 * Three days after FREEZE_NOW (2027-01-18 in the fixture character's time zone) nothing is to be reported: every writer freezes the
 * very bytes origin/main froze there (the request's sha256 and the first eight characters of the two pins), todayContext absent.
 */
const ORDINARY_DAY: Record<string, string> = {
  'v7:natural=false': 'a702136d418f5631e5fba0ed736a4d76fddb3648d0c327a7f0469df7a03ee80b b753fb40 c5f8018e',
  'v7:natural=true': 'a702136d418f5631e5fba0ed736a4d76fddb3648d0c327a7f0469df7a03ee80b b753fb40 c5f8018e',
  'v8:natural=false': '5669f6131766279b66c5cf5907e21869d0ac86c204b5f7728b037c7fac43acb6 3b5c190d 6cb2cf47',
  'v8:natural=true': '5669f6131766279b66c5cf5907e21869d0ac86c204b5f7728b037c7fac43acb6 3b5c190d 6cb2cf47',
  'v8p:natural=false': 'd74a75f202b306354770283fc090e0e7c02e5a3897980af8fff00c9bde762443 3b5c190d bce05127',
  'v8p:natural=true': 'e6970747cb379769f23d4aae553dbbeec2c584f4868f8eacdb17d220e60a540f 3b5c190d bce05127',
  'v8m:natural=false': '857836900f7efc3859eeda795e8dd32250d8e85fbe77b8c6e8d03d423022a822 3b5c190d 1bc7c985',
  'v8m:natural=true': '2b7c8b2c849672198d0776d6e715bccfa957aee79d62a2c3db3b08611f3b2775 3b5c190d 1bc7c985',
};

test('an ordinary day: every writer, with the natural switch off or on, freezes the bytes origin/main froze', (t) => {
  for (const choice of CHOICES)
    for (const natural of ['never set', 'on'] as const) {
      const { stored, row, request } = frozen(t, choice, natural, FREEZE_NOW + 3 * 86_400_000);
      assert.ok(!('todayContext' in request), `${choice}: no todayContext on an ordinary day`);
      assert.equal(
        `${sha(stored.request_json)} ${row.protocol_digest.slice(0, 8)} ${row.prompt_digest.slice(0, 8)}`,
        ORDINARY_DAY[`${choice}:natural=${natural === 'on'}`],
        `${choice}, natural ${natural}`,
      );
    }
});

test('the switch on: 新+档案 and 新+档案+梗 freeze one more key and nothing else; 旧 and 新 are untouched; the pins are the pins they were', (t) => {
  for (const choice of CHOICES) {
    const off = frozen(t, choice, 'never set');
    const on = frozen(t, choice, 'on');
    if (!PROFILE.includes(choice)) {
      assert.equal(on.stored.request_json, off.stored.request_json, `${choice} ignores the switch`);
      assert.equal(sha(withoutFreezeDay(on.stored.request_json)), GOLDEN[choice].request);
    } else {
      assert.equal(on.request.naturalWriter, true, `${choice}: the field`);
      const { naturalWriter: _field, ...rest } = on.request;
      assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify(off.request)), 'nothing else moved');
      assert.notEqual(on.stored.request_digest, off.stored.request_digest, 'the digest covers the field');
      assert.equal(on.stored.request_digest, sha(on.stored.request_json));
      assert.ok(on.stored.request_json.includes('"naturalWriter":true'));
    }
    // no prompt, no policy: the pins are those of the writer, and the stored request is accepted under them
    assert.equal(on.row.protocol_digest, GOLDEN[choice].protocol);
    assert.equal(on.row.prompt_digest, GOLDEN[choice].prompt);
    if (choice !== 'v7') {
      const pins = writerPins(PROFILE.includes(choice), choice === 'v8m');
      assert.deepEqual({ protocolDigest: on.row.protocol_digest, promptDigest: on.row.prompt_digest }, pins);
    }
    assert.equal(framePinsMatch(on.row, on.request), true);
  }
});

test('the step: one row, off until the owner says so, its own STOP code and exact guards, no numbered migration', (t) => {
  const store = schema128();
  t.after(() => store.close());
  assert.equal(readNaturalWriter(store), false, 'a database without the table is off');
  installNaturalWriterSetting(store);
  installNaturalWriterSetting(store);
  assert.equal(readNaturalWriter(store), false, 'installed: still off, no row yet');
  assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM web_natural_writer_setting')!.n, 0);
  writeNaturalWriter(store, 1000, 'admin', true);
  writeNaturalWriter(store, 2000, 'admin', true);
  assert.equal(readNaturalWriter(store), true);
  assert.deepEqual(
    store
      .all<Record<string, unknown>>('SELECT id,enabled,changed_by,changed_at FROM web_natural_writer_setting')
      .map((row) => ({ ...row })),
    [{ id: 1, enabled: 1, changed_by: 'admin', changed_at: 2000 }],
    'one row, updated in place',
  );
  assert.throws(() => store.run("INSERT INTO web_natural_writer_setting VALUES (2,1,'a',1)"), /CHECK|constraint/i);
  assert.throws(() => store.run('UPDATE web_natural_writer_setting SET enabled=2'), /CHECK|constraint/i);
  writeNaturalWriter(store, 3000, 'admin', false);
  assert.equal(readNaturalWriter(store), false);
  installNaturalWriterSetting(store);
  assert.deepEqual(
    store
      .all<Record<string, unknown>>('SELECT version,sha256 FROM web_natural_writer_schema')
      .map((row) => ({ ...row })),
    [{ version: 1, sha256: NATURAL_WRITER_SCHEMA.digest }],
  );
  assert.equal(NATURAL_WRITER_SCHEMA.stop, 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH');
  assert.deepEqual([...NATURAL_WRITER_SCHEMA.names].sort(), [
    'web_natural_writer_schema',
    'web_natural_writer_setting',
  ]);

  // a leftover table of the step's own, a changed digest and a changed table all stop the start with the step's code
  const leftover = schema128();
  t.after(() => leftover.close());
  leftover.run('CREATE TABLE web_natural_writer_setting(x INTEGER)');
  assert.throws(() => installNaturalWriterSetting(leftover), { code: 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH' });
  store.run('UPDATE web_natural_writer_schema SET sha256=? WHERE version=1', 'f'.repeat(64));
  assert.throws(() => installNaturalWriterSetting(store), { code: 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH' });
  const altered = schema128();
  t.after(() => altered.close());
  installNaturalWriterSetting(altered);
  altered.run('DROP TABLE web_natural_writer_setting');
  altered.run(
    'CREATE TABLE web_natural_writer_setting(id INTEGER PRIMARY KEY,enabled INTEGER,changed_by TEXT,changed_at INTEGER)',
  );
  assert.throws(() => installNaturalWriterSetting(altered), { code: 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH' });
  // the writer step's tables are not the step's business, and it leaves them alone
  const writer = schema128();
  t.after(() => writer.close());
  installWriterSetting(writer);
  installNaturalWriterSetting(writer);
  writeWriter(writer, 1, 'owner', 'v8m');
  assert.equal(readNaturalWriter(writer), false);
});
