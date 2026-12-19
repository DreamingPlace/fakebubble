import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { WriterChoice } from '../../../../packages/contracts/web-writer.ts';
import { compileFullView } from '../../../../apps/server/cast/cast-compile.ts';
import { installCastDocs } from '../../../../apps/server/cast/cast-doc-store.ts';
import { selectCastView } from '../../../../apps/server/cast/cast-select.ts';
import {
  castDigest,
  latestPublication,
  publishDraft,
  readDraft,
  saveDraft,
} from '../../../../apps/server/cast/cast-store.ts';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import { migrateWebProviderCast } from '../../../../apps/server/generation/web-provider-migration.ts';
import { freezeWebV7Request, readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import {
  installNaturalWriterSetting,
  writeNaturalWriter,
} from '../../../../apps/server/generation/web-natural-writer.ts';
import { installWriterSetting, writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { FREEZE_NOW, schema128, seedFreezeScenario } from '../../fixtures/cast-freeze.ts';
import { SAMPLE_NAMES, sampleCastRaw, sampleId } from '../../fixtures/cast-sample.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
/** The player's message names a teammate, so the selection has something to pick. */
const BODY = `最近和${SAMPLE_NAMES[1]}怎么样，上次的校庆演出还记得吗`;

/** One reply of c01 frozen with the sample cast published and CAST_CONTEXT_ENABLED on, under the given 回复写法 and switch. */
function frozen(t: TestContext, choice: WriterChoice, natural: boolean) {
  const store = schema128();
  migrateWebProviderCast(store);
  t.after(() => store.close());
  seedFreezeScenario(store, sampleId(0));
  for (let i = 1; i < 15; i++)
    store.run('INSERT OR IGNORE INTO character_templates(id,version,config_json) VALUES (?,?,?)', sampleId(i), 1, '{}');
  installCastDocs(store);
  const saved = saveDraft(store, FREEZE_NOW, readDraft(store).revision, sampleCastRaw());
  publishDraft(store, FREEZE_NOW, saved.revision);
  Object.assign(store, { castContext: true });
  store.run("UPDATE messages SET body=? WHERE id='input'", BODY);
  installWriterSetting(store);
  writeWriter(store, FREEZE_NOW, 'owner', choice);
  installNaturalWriterSetting(store);
  if (natural) writeNaturalWriter(store, FREEZE_NOW, 'owner', true);
  freezeInputSnapshot(store as unknown as WebStore, 'operation', FREEZE_NOW);
  freezeWebV7Request(store as unknown as WebStore, 'operation', FREEZE_NOW);
  const { request } = readWebV7Request(store as unknown as WebStore, 'operation');
  const stored = store.get<{ request_json: string; request_digest: string }>(
    'SELECT request_json,request_digest FROM web_v7_requests WHERE operation_id=?',
    'operation',
  )!;
  return { store, request, stored };
}

/** Taken on origin/main with this scenario (the switch was ignored by the request there): the stored request of each writer. */
const GOLDEN: Partial<Record<WriterChoice, string>> = {
  v7: '52539b089d724d6b3a46f81dd1a1d99461ccd130386b1cbe6e28b3f13f9894af',
  v8: '611d16ebe5a379dba247f9babd5e653fdedc29023f7fe73a4e6c3cea45ead044',
  v8p: 'd00db50b81294674821476a6aa5d122cff8ac4aab7c0f092f118ee2f5859d8d9',
  v8m: '59733e60ce3fd5575c30201823fc01440b58426d71e6282b42fdc535f0431f60',
};

test('with a published cast and the switch off, every writer freezes the request it froze on main', (t) => {
  const got = Object.fromEntries(
    (['v7', 'v8', 'v8p', 'v8m'] as const).map((choice) => {
      const { stored } = frozen(t, choice, false);
      assert.equal(stored.request_digest, sha(stored.request_json));
      return [choice, sha(stored.request_json)];
    }),
  );
  assert.deepEqual(got, GOLDEN);
});

test('the switch on: 新+档案 freezes the selected cast of this reply; 新+档案+梗 only gains the field', (t) => {
  const off = frozen(t, 'v8p', false);
  const on = frozen(t, 'v8p', true);
  const published = latestPublication(on.store)!;
  const view = selectCastView(compileFullView(published.doc, sampleId(0)), [BODY]);
  assert.deepEqual(on.request.cast, { ...off.request.cast!, digest: castDigest(JSON.stringify(view)), view });
  assert.ok(JSON.stringify(view).length < JSON.stringify(off.request.cast!.view).length);
  const { naturalWriter, cast: _on, ...rest } = on.request;
  const { cast: _off, ...restOff } = off.request;
  assert.equal(naturalWriter, true);
  assert.deepEqual(rest, restOff, 'nothing else moved');
  // the frozen view is sent as frozen: selecting it again is a no-op
  assert.deepEqual(
    writerDraftMessages(on.request, 'deepseek'),
    writerDraftMessages(
      { ...on.request, cast: { ...on.request.cast!, view: compileFullView(published.doc, sampleId(0)) } },
      'deepseek',
    ),
  );
  const memesOff = frozen(t, 'v8m', false);
  const memesOn = frozen(t, 'v8m', true);
  const { naturalWriter: field, ...memesRest } = memesOn.request;
  assert.equal(field, true);
  assert.deepEqual(memesRest, memesOff.request);
  assert.ok(!('memeHits' in on.request) && !('writerMemes' in on.request), '新+档案 reads no dictionary');
});
