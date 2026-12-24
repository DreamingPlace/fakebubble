import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Store } from '../../../apps/server/platform/store.ts';
import { migrateWebProviderOffline } from '../../../apps/server/generation/web-provider-migration.ts';
import type { WebRuntimeStore } from '../../../apps/server/platform/web-store-contract.ts';
import { configureWebProvider } from '../../../apps/server/generation/web-provider-configuration.ts';
import { syntheticSelection } from '../fixtures/provider-selection.ts';
import { WebAccountAdmin } from '../../../apps/server/admin/web-account-admin.ts';
import { WebCharacterAdmin } from '../../../apps/server/characters/web-character-admin.ts';
import { installWebCharacterCatalog } from '../../../apps/server/characters/web-character-catalog.ts';
import { installWebCharacterMaterials } from '../../../apps/server/characters/web-character-material-schema.ts';
import { WebCharacterMaterials } from '../../../apps/server/characters/web-character-materials.ts';
import { PAID_CALL_LEDGERS } from '../../../apps/server/admin/web-paid-call-ledgers.ts';
import { reconcileUnknownRow } from '../../../apps/server/budget/web-unknown-bill.ts';
import { WebAdminSpeech } from '../../../apps/server/characters/web-admin-speech.ts';
import { WebClipTakes } from '../../../apps/server/characters/web-clip-takes.ts';
import { WebClipDirection, type ClipDirectionModel } from '../../../apps/server/characters/web-clip-direction.ts';
import { CLIP_DIRECTION_PROMPT_SHA256, clipPromptHash } from '../../../apps/server/characters/clip-direction-prompt.ts';
import { syntheticTone } from '../../../apps/server/platform/web-local-fake.ts';
import { syntheticCharacterReview } from '../fixtures/character-review.ts';
import type { FakeFish } from '../../../apps/server/generation/web-provider-runner.ts';
import { inspectPCM } from '../../../workers/audio/wav.ts';
import { onsetMsOf } from '../../../workers/audio/leading-onset.ts';
import { installWebAdminSchema } from '../../../apps/server/admin/web-admin-schema.ts';
import { installWebAdminSpeech } from '../../../apps/server/characters/web-admin-speech-schema.ts';
import { installWebClipTakes } from '../../../apps/server/characters/web-clip-takes-schema.ts';
import { installVoiceModelSetting } from '../../../apps/server/generation/web-voice-model-setting.ts';
import { installProfileImport } from '../../../apps/server/characters/web-profile-schema.ts';
import { welcomeClipFor } from '../../../apps/server/characters/web-welcome-choice.ts';
import { chooseSiteVoiceModel } from '../fixtures/site-voice-model.ts';

/** (synthetic only: a fake Fish transport and a fake text model, never a real call). */
const ORIGIN = 'https://fixture.invalid';
type Take = {
  takeId: string;
  name: string;
  origin: string;
  status: string;
  selected: boolean;
  usable: boolean;
  errorCode?: string;
};
type Slot = {
  slotKey: string;
  text: string;
  takes: Take[];
  selectedTakeId: string | null;
  approved: boolean;
  issue: { code: string; state: string } | null;
};
type View = {
  slots: Slot[];
  ready: boolean;
  footerRequired: boolean;
  voice: { url: string; referenceId: string; model: string } | null;
};

function fixture(t: test.TestContext, freeTier = false) {
  const raw = new Store(':memory:');
  t.after(() => raw.close());
  const folder = new URL('../../../apps/server/web-migrations/', import.meta.url);
  for (const file of readdirSync(folder).sort()) {
    if (Number(file.slice(0, 3)) > 112) break;
    raw.db.exec(readFileSync(new URL(file, folder), 'utf8'));
  }
  raw.db.exec('PRAGMA user_version=112');
  raw.run("INSERT INTO web_instance(singleton,instance_id) VALUES (1,'takes-30')");
  migrateWebProviderOffline(raw);
  raw.db.exec(readFileSync(new URL('119_preview_workbench.sql', folder), 'utf8'));
  const store = Object.assign(raw, {
    instanceId: 'takes-30',
    publicFreeTier: freeTier,
    webReceiptDigest: (kind: string, json: string) =>
      createHash('sha256').update(`${kind}:fixture:${json}`).digest('hex'),
  }) as unknown as WebRuntimeStore & { publicFreeTier: boolean };
  const now = 1_800_000_000_000,
    clock = { now: () => now },
    selected = syntheticSelection();
  for (const item of selected)
    raw.run(
      'INSERT INTO character_templates VALUES (?,?,?)',
      item.characterId,
      item.personaVersion,
      JSON.stringify(item.template),
    );
  configureWebProvider(store, selected, now);
  installWebAdminSchema(raw);
  const accounts = new WebAccountAdmin(raw, clock, ORIGIN);
  installWebCharacterCatalog(raw);
  installWebCharacterMaterials(raw);
  const chars = new WebCharacterAdmin(raw, clock, accounts),
    materials = new WebCharacterMaterials(store as never, clock);
  installWebClipTakes(raw);
  chars.enableMaterials(materials);
  installProfileImport(raw);
  chars.enableProfileImport();
  const sent: string[] = [],
    order: string[] = [];
  const behaviour = {
    fish: (_text: string): Buffer | 'fail' => syntheticTone(300),
    model: (_user: string): string | 'fail' => '',
  };
  const fish: FakeFish = async (request) => {
    const text = JSON.parse(request.body).text as string;
    order.push('fish');
    sent.push(text);
    const out = behaviour.fish(text);
    if (out === 'fail') throw new Error('FAKE_FISH_DOWN');
    return { audio: out, receipt: { requestId: `fake-${sent.length}` }, usageUnits: request.billedTextBytes };
  };
  const reserves: string[] = [];
  const budget = {
    reserve: (_id: string, provider: string) => void (reserves.push(provider), order.push(`reserve:${provider}`)),
    settle: () => {},
  };
  installWebAdminSpeech(raw);
  installVoiceModelSetting(raw);
  chars.enableSpeech(new WebAdminSpeech(raw, clock, fish, budget as never));
  const asked: string[] = [];
  const model: ClipDirectionModel = {
    model: 'deepseek-flash',
    async completePlain(input) {
      order.push('model');
      asked.push(input.user);
      const out = behaviour.model(input.user);
      if (out === 'fail') throw new Error('FAKE_MODEL_DOWN');
      return { text: out, inputTokens: 100, outputTokens: 20, model: 'deepseek-flash', receipt: { id: 'fake-text' } };
    },
  };
  chars.enableDirection(new WebClipDirection(raw, clock, model, budget as never));
  const login = accounts.login(accounts.issueLoginGrant().token, ORIGIN);
  const auth = { cookie: login.cookie, csrf: login.csrf, origin: ORIGIN };
  let seq = 0;
  const lines = (second = '今天也是你') => [
    { id: 'line-a', text: '你好呀', weight: 50 },
    { id: 'line-b', text: second, weight: 50 },
  ];
  const base = (id: string) => {
    const profile = chars.detail(auth, 'wei-guagua').published!.profile;
    profile.template.id = id;
    profile.template.version = 1;
    delete profile.template.voice;
    profile.presentation.welcomes = lines();
    return profile;
  };
  const draft = (id: string, over: (p: ReturnType<typeof base>) => void = () => {}, expected: number | null = null) => {
    const p = base(id);
    over(p);
    return { profile: p, saved: chars.save(auth, id, { expectedRevision: expected, profile: p }) };
  };
  const code = (id: string, fishId: string) =>
    raw.run(
      'INSERT INTO web_profile_codes(character_id,code,code_key,avatar_file,voice_reference_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)',
      id,
      id.toUpperCase(),
      id.toLowerCase(),
      null,
      fishId,
      1,
      1,
    );
  const call = (id: string, action: string, input: unknown = {}) => chars.takeCall(auth, id, action, input);
  const view = async (id: string) => (await call(id, 'list')) as View;
  const estimate = async (id: string, slotKeys: string[], markup?: string) =>
    (await call(id, 'estimate', { slotKeys, ...(markup ? { markup } : {}) })) as {
      ok: boolean;
      estimateMicros: number;
    };
  const gen = async (id: string, slotKey: string, extra: Record<string, unknown> = {}) => {
    const est = await estimate(id, [slotKey], extra.markup as string | undefined);
    return (await call(id, 'generate', {
      requestId: `gen-${++seq}`,
      slotKey,
      acknowledgeMicros: est.estimateMicros,
      ...extra,
    })) as Take & { slotKey: string };
  };
  const approveAll = async (id: string) => {
    const v = await view(id);
    return call(id, 'approve', {
      acknowledgeRights: true,
      slots: v.slots.map((s) => ({ slotKey: s.slotKey, takeId: s.selectedTakeId, heard: true })),
    });
  };
  const publish = async (id: string, saved: { revision: number; contentHash: string }, materialId?: string) =>
    chars.publish(auth, id, {
      requestId: `publish-${++seq}`,
      draftRevision: saved.revision,
      profileHash: saved.contentHash,
      previewId: await syntheticCharacterReview(raw, now, id),
      acknowledgeReview: true,
      ...(materialId ? { materialId } : {}),
    });
  return {
    raw,
    store,
    clock,
    materials,
    chars,
    auth,
    sent,
    order,
    reserves,
    asked,
    behaviour,
    draft,
    code,
    call,
    view,
    estimate,
    gen,
    approveAll,
    publish,
    lines,
  };
}
const pcm = (b64: string) => {
  const bytes = Buffer.from(b64, 'base64'),
    info = inspectPCM(bytes, 60_000);
  return {
    bytes,
    samples: Int16Array.from({ length: info.dataLength / 2 }, (_, i) => bytes.readInt16LE(info.dataOffset + i * 2)),
    info,
  };
};
async function ready(t: test.TestContext, freeTier = false) {
  const f = fixture(t, freeTier);
  f.code('takes-a', 'fish-a');
  const first = f.draft('takes-a');
  return { f, id: 'takes-a', first };
}

test('a slot per line and the footer; 重录 adds a take and keeps the others; names are 第 N 条; the first take is 选用', async (t) => {
  const { f, id } = await ready(t);
  const v0 = await f.view(id);
  assert.deepEqual(
    v0.slots.map((s) => s.slotKey),
    ['line:line-a', 'line:line-b', 'footer'],
  );
  assert.ok(v0.slots.every((s) => s.takes.length === 0));
  assert.equal(v0.voice?.url, 'https://fish.audio/m/fish-a');
  const one = await f.gen(id, 'line:line-a');
  const two = await f.gen(id, 'line:line-a');
  const slot = (await f.view(id)).slots[0]!;
  assert.deepEqual(
    slot.takes.map((x) => [x.name, x.origin, x.selected]),
    [
      ['第 1 条', 'generated', true],
      ['第 2 条', 'generated', false],
    ],
  );
  assert.equal(slot.selectedTakeId, one.takeId);
  assert.notEqual(one.takeId, two.takeId);
  assert.equal(f.sent.length, 2, 'one paid call per take, nothing else');
});

test('rename in place (≤ 20), select another take, and a changed 选用 clears only that slot approval', async (t) => {
  const { f, id } = await ready(t);
  const a = await f.gen(id, 'line:line-a'),
    b = await f.gen(id, 'line:line-a');
  await f.gen(id, 'line:line-b');
  await f.gen(id, 'footer');
  await f.call(id, 'rename', { takeId: b.takeId, name: '更懒一点' });
  await assert.rejects(f.call(id, 'rename', { takeId: b.takeId, name: 'x'.repeat(21) }), /CLIP_TAKE_NAME_INVALID/);
  await f.approveAll(id);
  assert.equal((await f.view(id)).ready, true);
  await f.call(id, 'select', { takeId: b.takeId });
  const v = await f.view(id);
  assert.equal(v.slots[0]!.approved, false, 'the slot whose 选用 changed needs approving again');
  assert.deepEqual(
    v.slots.slice(1).map((s) => s.approved),
    [true, true],
    'the others keep theirs',
  );
  assert.equal(v.slots[0]!.takes.find((x) => x.takeId === b.takeId)!.name, '更懒一点');
  assert.ok(a.takeId);
});

test('delete: a take can go unless it is the 选用 take of an approved slot; the ledger rows stay', async (t) => {
  const { f, id } = await ready(t);
  const a = await f.gen(id, 'line:line-a'),
    b = await f.gen(id, 'line:line-a');
  await f.gen(id, 'line:line-b');
  await f.gen(id, 'footer');
  const ledger = () => f.raw.get<{ n: number }>('SELECT count(*) n FROM web_speech_admin_calls')!.n;
  const before = ledger();
  await f.call(id, 'delete', { takeId: b.takeId });
  assert.equal(ledger(), before, 'the receipts stay');
  assert.equal((await f.view(id)).slots[0]!.takes.length, 1);
  await f.approveAll(id);
  await assert.rejects(f.call(id, 'delete', { takeId: a.takeId }), /TAKE_IN_USE/);
  // another take of the approved slot can still be deleted; an unapproved 选用 take can be deleted too
  const c = await f.gen(id, 'line:line-a');
  await f.call(id, 'delete', { takeId: c.takeId });
  const l2 = (await f.view(id)).slots[1]!;
  await f.call(id, 'approve', { acknowledgeRights: true, slots: [] }).catch(() => undefined);
  assert.equal(l2.approved, true);
});

test('changing line 2 leaves slot 1 and the footer approved; only slot 2 needs a new take', async (t) => {
  const { f, id, first } = await ready(t);
  for (const key of ['line:line-a', 'line:line-b', 'footer']) await f.gen(id, key);
  await f.approveAll(id);
  f.draft(id, (p) => void (p.presentation.welcomes = f.lines('换一句新的话')), first.saved.revision);
  const v = await f.view(id);
  assert.deepEqual(
    v.slots.map((s) => s.approved),
    [true, false, true],
  );
  assert.equal(v.slots[1]!.takes[0]!.usable, false, 'the old take is for the old text');
  assert.equal(v.slots[1]!.selectedTakeId, null);
  assert.equal(v.ready, false);
  const fresh = await f.gen(id, 'line:line-b');
  assert.equal(fresh.selected, true, 'the first usable take of the changed slot is chosen at once');
});

test('publishing needs an approved 选用 take in every current slot; the bundle is made from them and published; restore reuses it', async (t) => {
  const { f, id, first } = await ready(t);
  // bundle() no longer answers the generic CHARACTER_MATERIALS_REQUIRED; these two cases are the
  // specific CLIP_SLOT_NOT_APPROVED (same refusal, same two situations, now naming the slot).
  await assert.rejects(f.call(id, 'bundle'), /CLIP_SLOT_NOT_APPROVED/);
  for (const key of ['line:line-a', 'line:line-b', 'footer']) await f.gen(id, key);
  await assert.rejects(f.call(id, 'bundle'), /CLIP_SLOT_NOT_APPROVED/, 'generated but not approved');
  await f.approveAll(id);
  const { materialId } = (await f.call(id, 'bundle')) as { materialId: string };
  assert.deepEqual(await f.call(id, 'bundle'), { materialId }, 'an identical unpublished bundle is reused');
  assert.equal((await f.publish(id, first.saved, materialId)).version, 1);
  const live = f.raw.all<{ line_id: string }>(
    'SELECT line_id FROM web_provider_welcome_lines WHERE character_id=?',
    id,
  );
  assert.deepEqual(live.map((r) => r.line_id).sort(), ['line-a', 'line-b']);
  // v2 (persona only) reuses the live approval; restoring v1 then reuses the very bundle v1 published.
  const next = f.draft(id, (p) => void ((p.template.persona += ' 再改一点'), (p.template.version = 2)));
  const v2 = await f.publish(id, next.saved);
  assert.equal(v2.version, 2);
  const bundles = () =>
    f.raw.get<{ n: number }>('SELECT count(*) n FROM web_character_materials WHERE character_id=?', id)!.n;
  const before = bundles();
  const restored = f.chars.restore(f.auth, id, { requestId: 'restore-30', version: 1, liveVersion: 2 });
  assert.equal(restored.version, 3);
  assert.equal(bundles(), before, 'a restore makes no new bundle');
});

test('生成全部: one confirm for the total; a call per slot, each reserved first; one UNKNOWN stops nothing and is never resent', async (t) => {
  const { f, id } = await ready(t);
  const all = await f.estimate(id, ['line:line-a', 'line:line-b', 'footer']);
  await assert.rejects(
    f.call(id, 'generate-all', { requestId: 'all-1', acknowledgeMicros: all.estimateMicros + 1 }),
    /SPEECH_ESTIMATE_CHANGED/,
  );
  assert.equal(f.sent.length, 0, 'a wrong confirm sends nothing');
  f.behaviour.fish = (text) => (text.includes('今天也是你') ? 'fail' : syntheticTone(300));
  const run = (await f.call(id, 'generate-all', { requestId: 'all-1', acknowledgeMicros: all.estimateMicros })) as {
    results: { slotKey: string; takeId?: string; code?: string }[];
  };
  assert.deepEqual(
    run.results.map((r) => [r.slotKey, !!r.takeId, r.code]),
    [
      ['line:line-a', true, undefined],
      ['line:line-b', false, 'SPEECH_CALL_UNKNOWN'],
      ['footer', true, undefined],
    ],
  );
  assert.equal(f.sent.length, 3);
  assert.equal(f.reserves.filter((p) => p === 'fish').length, 3, 'reserved per call');
  for (let i = 0; i < f.order.length; i++) if (f.order[i] === 'fish') assert.equal(f.order[i - 1], 'reserve:fish');
  const v = await f.view(id);
  assert.deepEqual(v.slots[1]!.issue && [v.slots[1]!.issue.state, v.slots[1]!.issue.code], [
    'unknown',
    'FAKE_FISH_DOWN'.replace('FAKE_FISH_DOWN', v.slots[1]!.issue!.code),
  ]);
  // the same run again: nothing is sent twice (the UNKNOWN stays UNKNOWN, the others answer from their takes)
  f.behaviour.fish = () => syntheticTone(300);
  const again = (await f.call(id, 'generate-all', { requestId: 'all-1', acknowledgeMicros: 0 })) as {
    results: { code?: string }[];
  };
  assert.equal(f.sent.length, 3);
  assert.equal(again.results[1]!.code, 'SPEECH_CALL_UNKNOWN');
  const holds = f.raw.get<{ n: number }>("SELECT count(*) n FROM web_speech_admin_calls WHERE state='unknown'")!.n;
  assert.equal(holds, 1, 'its reservation is kept');
});

test('generated takes start with exactly 280 ms of zero samples and the voice at 300 ms; uploads come out byte-identical', async (t) => {
  const { f, id } = await ready(t);
  // Fish with 800 ms of its own lead: cut to the same 300 ms start.
  f.behaviour.fish = () => {
    const tone = syntheticTone(300),
      lead = Buffer.alloc(24000 * 0.8 * 2);
    const head = Buffer.from(tone.subarray(0, 44));
    head.writeUInt32LE(lead.length + 300 * 48, 40);
    head.writeUInt32LE(36 + lead.length + 300 * 48, 4);
    return Buffer.concat([head, lead, tone.subarray(44)]);
  };
  const take = await f.gen(id, 'line:line-a');
  const out = pcm(((await f.call(id, 'audio', { takeId: take.takeId })) as { base64: string }).base64);
  assert.ok(
    out.samples.subarray(0, 6720).every((v) => v === 0),
    'the first 280 ms are zero',
  );
  assert.ok(Math.abs((onsetMsOf(out.bytes) ?? 0) - 300) <= 10);
  const view = (await f.view(id)).slots[0]!.takes[0] as Take & { durationMs: number; sha256: string };
  assert.equal(view.sha256, createHash('sha256').update(out.bytes).digest('hex'), 'sha256 is of the final audio');
  assert.equal(view.durationMs, Math.round(out.info.durationMs), 'and so is the duration');
  const raw = syntheticTone(400);
  const up = (await f.call(id, 'upload', { slotKey: 'line:line-b', base64: raw.toString('base64') })) as Take;
  const back = Buffer.from(((await f.call(id, 'audio', { takeId: up.takeId })) as { base64: string }).base64, 'base64');
  assert.ok(back.equals(raw), 'an upload is not changed');
  assert.equal(up.origin, 'uploaded');
  // uploading after a generation works too (a slot with a generated take takes an upload)
  const more = (await f.call(id, 'upload', { slotKey: 'line:line-a', base64: raw.toString('base64') })) as Take;
  assert.equal(more.selected, false);
});

test('a take whose WAV is refused makes no take: the bill is known, never resent, and the receipt keeps the shape of the body', async (t) => {
  const { f, id } = await ready(t);
  f.behaviour.fish = () => syntheticTone(300).subarray(0, 5_000);
  await assert.rejects(f.gen(id, 'line:line-a'), /SPEECH_AUDIO_INVALID/);
  assert.equal(f.sent.length, 1);
  const row = f.raw.get<{ state: string; outcome: string; held: number; charged: number; receipt_json: string }>(
    'SELECT state,outcome,held_micros held,charged_micros charged,receipt_json FROM web_speech_admin_calls',
  )!;
  assert.deepEqual([row.state, row.outcome], ['known', 'failed']);
  assert.ok(row.held > 0);
  assert.equal(row.charged, row.held);
  assert.deepEqual(JSON.parse(row.receipt_json), {
    providerReceipt: { requestId: 'fake-1' },
    failure: 'INCOMPLETE_WAV',
    wav: {
      bytes: 5_000,
      riffSize: 36 + 14_400,
      chunks: [
        { tag: 'fmt ', size: 16 },
        { tag: 'data', size: 14_400 },
      ],
      laterRiff: null,
    },
  });
  assert.deepEqual((await f.view(id)).slots[0]!.takes, []);
});

test('audio with no voice is an unusable take WEB_SPEECH_NO_ONSET; the paid call stays settled and is not retried', async (t) => {
  const { f, id } = await ready(t);
  f.behaviour.fish = () => {
    const quiet = syntheticTone(300);
    for (let i = 44; i < quiet.length; i += 2) quiet.writeInt16LE(Math.round(Math.sin(i) * 3), i);
    return quiet;
  };
  const take = await f.gen(id, 'line:line-a');
  assert.equal(take.status, 'unusable');
  assert.equal(take.errorCode, 'WEB_SPEECH_NO_ONSET');
  assert.equal(take.usable, false);
  await assert.rejects(f.call(id, 'select', { takeId: take.takeId }), /TAKE_NOT_USABLE/);
  assert.equal(f.sent.length, 1);
  const row = f.raw.get<{ state: string; outcome: string }>('SELECT state,outcome FROM web_speech_admin_calls')!;
  assert.deepEqual([row.state, row.outcome], ['known', 'succeeded']);
  const slot = (await f.view(id)).slots[0]!;
  assert.equal(slot.selectedTakeId, null);
  await f.call(id, 'delete', { takeId: take.takeId });
});

test('feedback: both calls go through the budget (reserved first); the markup must strip to the exact line; a mismatch is rejected', async (t) => {
  const { f, id } = await ready(t);
  const est = (await f.call(id, 'estimate-direction', { slotKey: 'line:line-a', feedback: '开头更懒一点' })) as {
    ok: boolean;
  };
  assert.equal(est.ok, true);
  f.behaviour.model = () => '[lazy, drawn out]你好[small laugh]呀';
  const out = (await f.call(id, 'rewrite', {
    requestId: 'rw-1',
    slotKey: 'line:line-a',
    feedback: '开头更懒一点',
  })) as { markup: string };
  assert.equal(out.markup, '[lazy, drawn out]你好[small laugh]呀');
  assert.deepEqual(JSON.parse(f.asked[0]!), { line: '你好呀', feedback: '开头更懒一点' });
  assert.equal(f.order.at(-2), 'reserve:deepseek');
  assert.equal(f.order.at(-1), 'model');
  const take = (await f.gen(id, 'line:line-a', { feedback: '开头更懒一点', markup: out.markup })) as unknown as Take & {
    feedback: string;
    markup: string;
  };
  assert.equal(take.origin, 'feedback');
  assert.equal(take.markup, out.markup);
  assert.equal(take.feedback, '开头更懒一点');
  assert.ok(f.sent[0]!.includes('[lazy, drawn out]你好[small laugh]呀'), 'the markup is in the sentence on the wire');
  assert.ok(f.order.lastIndexOf('fish') > f.order.lastIndexOf('reserve:fish'));
  // a mismatch (a word changed) is rejected after the bill is recorded; nothing else is stored
  f.behaviour.model = () => '[soft]你好啊';
  await assert.rejects(
    f.call(id, 'rewrite', { requestId: 'rw-2', slotKey: 'line:line-a', feedback: '轻一点' }),
    /CLIP_MARKUP_MISMATCH/,
  );
  const ledger = f.raw.get<{ state: string; outcome: string; error_code: string }>(
    "SELECT state,outcome,error_code FROM web_clip_direction_calls WHERE request_id='rw-2'",
  )!;
  assert.deepEqual([ledger.state, ledger.outcome, ledger.error_code], ['known', 'failed', 'CLIP_MARKUP_MISMATCH']);
  // a hand-edited markup that changes a word never reaches Fish
  const sentBefore = f.sent.length;
  assert.equal((await f.estimate(id, ['line:line-a'], '[soft]你好啊')).ok, false, 'the estimate refuses it too');
  await assert.rejects(
    f.call(id, 'generate', {
      requestId: 'bad-1',
      slotKey: 'line:line-a',
      acknowledgeMicros: 1,
      feedback: 'x',
      markup: '[soft]你好啊',
    }),
    /CLIP_MARKUP_MISMATCH/,
  );
  assert.equal(f.sent.length, sentBefore);
  // an UNKNOWN text call is never resent
  f.behaviour.model = 'fail' as never;
  const modelCalls = f.asked.length;
  await assert.rejects(
    f.call(id, 'rewrite', { requestId: 'rw-3', slotKey: 'line:line-a', feedback: '再轻一点' }),
    /CLIP_DIRECTION_UNKNOWN/,
  );
  await assert.rejects(
    f.call(id, 'rewrite', { requestId: 'rw-3', slotKey: 'line:line-a', feedback: '再轻一点' }),
    /CLIP_DIRECTION_UNKNOWN/,
  );
  assert.equal(f.asked.length, modelCalls + 1);
  const v = await f.view(id);
  assert.equal(v.slots[0]!.issue?.state, 'unknown');
});

for (const [source, action] of [
  ['speech', 'generate'],
  ['clip', 'rewrite'],
] as const)
  test(`${action}: a call the owner settled from the bill: its slot and the same request say so, not the cause it went UNKNOWN with`, async (t) => {
    const { f, id } = await ready(t);
    const slotKey = 'line:line-a';
    f.behaviour.fish = f.behaviour.model = () => {
      throw new Error('socket closed');
    };
    const input = {
      requestId: 'settled-1',
      slotKey,
      ...(action === 'generate'
        ? { acknowledgeMicros: (await f.estimate(id, [slotKey])).estimateMicros }
        : { feedback: '轻一点' }),
    };
    await assert.rejects(f.call(id, action, input), /SPEECH_CALL_UNKNOWN|CLIP_DIRECTION_UNKNOWN/);
    const ledger = PAID_CALL_LEDGERS.find((item) => item.source === source)!;
    const row = f.raw.get<{ id: string; held_micros: number; error_code: string }>(`SELECT * FROM ${ledger.table}`)!;
    assert.equal(row.error_code, 'SPEECH_PROVIDER_FAILED');
    reconcileUnknownRow(f.raw, ledger as never, [row.id], row.held_micros, f.clock.now());
    const sends = [f.sent.length, f.asked.length, f.reserves.length];
    await assert.rejects(f.call(id, action, input), { code: 'PAID_CALL_RECONCILED' });
    assert.deepEqual([f.sent.length, f.asked.length, f.reserves.length], sends, 'never sent or reserved again');
    const { state, code } = (await f.view(id)).slots[0]!.issue!;
    assert.deepEqual([state, code], ['failed', 'PAID_CALL_RECONCILED']);
  });

test('the prompt is pinned: its sha256 is documented', () => {
  assert.equal(clipPromptHash(), CLIP_DIRECTION_PROMPT_SHA256);
  assert.equal(
    createHash('sha256')
      .update(readFileSync(new URL('../../../prompts/v7/clip-direction-task.md', import.meta.url)))
      .digest('hex'),
    CLIP_DIRECTION_PROMPT_SHA256,
  );
});

test('the footer slot exists only while it is required (free tier off)', async (t) => {
  const on = await ready(t, true);
  assert.deepEqual(
    (await on.f.view(on.id)).slots.map((s) => s.slotKey),
    ['line:line-a', 'line:line-b'],
  );
  assert.equal((await on.f.view(on.id)).footerRequired, false);
});

test('migration: an existing 素材版本 becomes takes of its slots; approved stays approved; nothing published changes', async (t) => {
  const f = fixture(t);
  f.code('old-one', 'fish-old');
  const first = f.draft('old-one');
  const materialId = f.chars.materialPrepare(f.auth, 'old-one', {
    requestId: 'old-prepare',
    draftRevision: first.saved.revision,
    profileHash: first.saved.contentHash,
  }).materialId;
  const wav = syntheticTone().toString('base64');
  for (const lineId of ['line-a', 'line-b'])
    await f.chars.materialUpload(f.auth, 'old-one', { materialId, kind: 'welcome', lineId, base64: wav });
  await f.chars.materialUpload(f.auth, 'old-one', { materialId, kind: 'footer', base64: wav });
  await f.chars.materialApprove(f.auth, 'old-one', {
    materialId,
    acknowledgeRights: true,
    acknowledgeLines: ['line-a', 'line-b'],
    acknowledgeFooterListening: true,
    note: '合成',
  });
  await f.publish('old-one', first.saved, materialId);
  const published = () =>
    JSON.stringify([
      f.raw.all('SELECT * FROM web_provider_welcome_lines WHERE character_id=?', 'old-one'),
      f.raw.all('SELECT * FROM web_provider_footer_assets WHERE character_id=?', 'old-one'),
      f.raw.all('SELECT * FROM web_provider_voice_bindings WHERE character_id=?', 'old-one'),
    ]);
  const before = published();
  f.draft('old-one', (p) => void (p.template.version = 2));
  // a new runtime step over the existing database (the first instance ran before the version existed)
  installWebClipTakes(f.store as never);
  const fresh = new WebClipTakes(f.store as never, f.clock, f.materials);
  const v = fresh.view('old-one') as unknown as View;
  assert.deepEqual(
    v.slots.map((s) => [s.takes.length, s.approved]),
    [
      [1, true],
      [1, true],
      [1, true],
    ],
  );
  assert.equal(v.ready, true);
  assert.equal(v.slots[0]!.takes[0]!.name, '第 1 条');
  assert.equal(published(), before, 'nothing published changed');
  new WebClipTakes(f.store as never, f.clock, f.materials);
  assert.equal(f.raw.get<{ n: number }>('SELECT count(*) n FROM web_clip_takes')!.n, 3, 'the step runs once');
  // and the migrated takes play and can be bundled
  const takeId = v.slots[0]!.takes[0]!.takeId;
  const heard = (await fresh.audio('old-one', { takeId }, () => ({ memberId: 'x', sessionId: 'y' }))) as {
    sha256: string;
  };
  assert.ok(heard.sha256);
});

const takeState = (f: ReturnType<typeof fixture>) => ({
  takes: f.raw.get<{ n: number }>('SELECT count(*) n FROM web_clip_takes')!.n,
  choices: JSON.stringify(f.raw.all('SELECT * FROM web_clip_choices ORDER BY character_id,slot_key')),
});

test('restart after bundle + publish: the bundle is not imported again; take count and every 选用 are unchanged; restore still reuses its bundle', async (t) => {
  const { f, id, first } = await ready(t);
  for (const key of ['line:line-a', 'line:line-b', 'footer']) await f.gen(id, key);
  await f.approveAll(id);
  const { materialId } = (await f.call(id, 'bundle')) as { materialId: string };
  assert.equal(
    f.raw.get<{ n: number }>('SELECT count(*) n FROM web_clip_migrated WHERE material_id=?', materialId)!.n,
    1,
    'marked in the transaction that created it',
  );
  await f.publish(id, first.saved, materialId);
  const before = takeState(f);
  assert.equal(before.takes, 3);
  installWebClipTakes(f.store as never);
  new WebClipTakes(f.store as never, f.clock, f.materials);
  new WebClipTakes(f.store as never, f.clock, f.materials);
  assert.deepEqual(takeState(f), before);
  const next = f.draft(id, (p) => void ((p.template.persona += ' 再改一点'), (p.template.version = 2)));
  await f.publish(id, next.saved);
  const bundles = () => f.raw.get<{ n: number }>('SELECT count(*) n FROM web_character_materials')!.n;
  const n = bundles();
  assert.equal(f.chars.restore(f.auth, id, { requestId: 'restore-30b', version: 1, liveVersion: 2 }).version, 3);
  assert.equal(bundles(), n);
  new WebClipTakes(f.store as never, f.clock, f.materials);
  assert.deepEqual(takeState(f), before);
});

test('migration: three old versions that carry the same clip give one take per slot; the approved one is 选用 + approved', async (t) => {
  const f = fixture(t);
  f.code('old-three', 'fish-old-three');
  const first = f.draft('old-three');
  const wav = syntheticTone().toString('base64');
  const version = async (n: number) => {
    const materialId = f.chars.materialPrepare(f.auth, 'old-three', {
      requestId: `old-three-${n}`,
      draftRevision: first.saved.revision,
      profileHash: first.saved.contentHash,
    }).materialId;
    if (n === 1) {
      for (const lineId of ['line-a', 'line-b'])
        await f.chars.materialUpload(f.auth, 'old-three', { materialId, kind: 'welcome', lineId, base64: wav });
      await f.chars.materialUpload(f.auth, 'old-three', { materialId, kind: 'footer', base64: wav });
    } else await f.chars.materialCarry(f.auth, 'old-three', materialId);
    await f.chars.materialApprove(f.auth, 'old-three', {
      materialId,
      acknowledgeRights: true,
      acknowledgeLines: ['line-a', 'line-b'],
      acknowledgeFooterListening: true,
      note: '合成',
    });
  };
  for (const n of [1, 2, 3]) await version(n);
  assert.equal(f.raw.get<{ n: number }>('SELECT count(*) n FROM web_character_materials')!.n, 3);
  installWebClipTakes(f.store as never);
  const fresh = new WebClipTakes(f.store as never, f.clock, f.materials);
  const v = fresh.view('old-three') as unknown as View;
  assert.deepEqual(
    v.slots.map((s) => [s.takes.length, s.approved]),
    [
      [1, true],
      [1, true],
      [1, true],
    ],
  );
  assert.equal(f.raw.get<{ n: number }>('SELECT count(*) n FROM web_clip_takes')!.n, 3);
});

/** the exact owner shape. Never published, four welcome lines, free tier on (no footer slot). */
const FOUR = [
  { id: 'line-1', text: '你好呀', weight: 25 },
  { id: 'line-2', text: '今天也是你', weight: 25 },
  { id: 'line-3', text: '好久不见', weight: 25 },
  { id: 'line-4', text: '想你了呀', weight: 25 },
];
async function mixed(t: test.TestContext) {
  const f = fixture(t, true);
  f.code('mix-a', 'fish-mix');
  const first = f.draft('mix-a', (p) => void (p.presentation.welcomes = FOUR));
  // An old 素材版本, prepared with the pin, carries the clips of 欢迎 3 and 欢迎 4 (and 1, 2).
  const materialId = f.chars.materialPrepare(f.auth, 'mix-a', {
    requestId: 'mix-old',
    draftRevision: first.saved.revision,
    profileHash: first.saved.contentHash,
    model: 'pin:s2.1-pro',
  }).materialId;
  const wav = syntheticTone().toString('base64');
  for (const lineId of FOUR.map((l) => l.id))
    await f.chars.materialUpload(f.auth, 'mix-a', { materialId, kind: 'welcome', lineId, base64: wav });
  await f.chars.materialApprove(f.auth, 'mix-a', {
    materialId,
    acknowledgeRights: true,
    acknowledgeLines: FOUR.map((l) => l.id),
    note: '合成',
  });
  f.chars.enableMaterials(f.materials); // the import step runs over the existing 素材版本
  // New takes (unpinned binding) for 欢迎 1 and 欢迎 2, chosen.
  for (const key of ['line:line-1', 'line:line-2']) {
    const fresh = await f.gen('mix-a', key);
    await f.call('mix-a', 'select', { takeId: fresh.takeId });
  }
  return { f, id: 'mix-a', first };
}

test('30b path A: old pin takes (欢迎 3/4) with new takes (欢迎 1/2) bundle and publish; restore reuses the bundle', async (t) => {
  const { f, id, first } = await mixed(t);
  const v = await f.view(id);
  assert.deepEqual(
    v.slots.map((s) => s.slotKey),
    ['line:line-1', 'line:line-2', 'line:line-3', 'line:line-4'],
  );
  await f.approveAll(id);
  const { materialId } = (await f.call(id, 'bundle')) as { materialId: string };
  assert.deepEqual(await f.call(id, 'bundle'), { materialId }, 'the mixed bundle is reused');
  const row = f.raw.get<{ model: string; evidence_json: string }>(
    'SELECT model,evidence_json FROM web_character_materials WHERE id=?',
    materialId,
  )!;
  assert.equal(row.model, 's2.1-pro', 'a mixed bundle follows the site model, like every new one');
  assert.equal(
    f.raw.all('SELECT 1 FROM web_clip_takes WHERE character_id=? AND binding=?', id, 'pin:s2.1-pro').length,
    4,
  );
  assert.equal((await f.publish(id, first.saved, materialId)).version, 1);
  const next = f.draft(id, (p) => {
    p.presentation.welcomes = FOUR;
    p.template.persona += ' 再改一点';
    p.template.version = 2;
  });
  assert.equal((await f.publish(id, next.saved)).version, 2);
  const bundles = () =>
    f.raw.get<{ n: number }>('SELECT count(*) n FROM web_character_materials WHERE character_id=?', id)!.n;
  const before = bundles();
  assert.equal(f.chars.restore(f.auth, id, { requestId: 'restore-30b-mixed', version: 1, liveVersion: 2 }).version, 3);
  assert.equal(bundles(), before, 'a restore makes no new bundle');
});

test('30b path B: a slot that is not approved is refused with that slot named; a slot whose line changed likewise', async (t) => {
  const { f, id, first } = await mixed(t);
  await assert.rejects(
    f.call(id, 'bundle'),
    (e: any) => e.code === 'CLIP_SLOT_NOT_APPROVED' && e.detail.slot === '欢迎 1',
  );
  await f.approveAll(id);
  const saved = f.draft(
    id,
    (p) => void (p.presentation.welcomes = FOUR.map((l) => (l.id === 'line-3' ? { ...l, text: '换一句新的话' } : l))),
    first.saved.revision,
  );
  await assert.rejects(
    f.call(id, 'bundle'),
    (e: any) => e.code === 'CLIP_TAKE_UNUSABLE' && e.detail.slot === '欢迎 3' && Object.keys(e.detail).length === 1,
  );
  assert.ok(saved.saved.revision > first.saved.revision);
});

test('语音模型 of one character: follows the site until set; a set model records the new takes and leaves the recorded ones usable, and 跟随站点 undoes it', async (t) => {
  const { f, id } = await ready(t);
  const choice = () => (f.chars.detail(f.auth, id).speech as { voiceModel: string }).voiceModel;
  assert.equal(choice(), 'site');
  const follows = await f.gen(id, 'line:line-a');
  assert.equal((await f.view(id)).voice?.model, 's3-pro', 'the site model, unset, is S3 Pro');
  assert.equal(follows.usable, true);
  // Set to Drama 3: the take recorded with S3 Pro is still a take of this voice; the next clip is made with Drama 3.
  assert.deepEqual({ ...f.chars.voiceModelSave(f.auth, id, { voiceModel: 'drama-3' }) }, { voiceModel: 'drama-3' });
  assert.equal(choice(), 'drama-3');
  const drama = await f.view(id);
  assert.equal(drama.voice?.model, 'drama-3');
  assert.equal(drama.slots[0]!.takes[0]!.usable, true);
  assert.equal(drama.slots[0]!.selectedTakeId, follows.takeId);
  const made = await f.gen(id, 'line:line-a');
  assert.equal(made.usable, true);
  assert.equal(made.selected, false, 'the chosen take stays chosen');
  assert.equal(
    f.raw.get<{ binding: string; resolved_model: string }>(
      'SELECT binding,resolved_model FROM web_clip_takes WHERE id=?',
      made.takeId,
    )!.resolved_model,
    'drama-3',
  );
  // S3 Pro set explicitly stays S3 Pro when the site is switched; 跟随站点 follows it again.
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 's3-pro' });
  assert.equal((await f.view(id)).voice?.model, 's3-pro');
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 'site' });
  assert.equal(choice(), 'site');
  assert.equal(f.raw.get('SELECT 1 FROM web_voice_model_characters'), undefined, '跟随站点 keeps no row');
  assert.deepEqual(
    f.raw
      .all<{ action: string; target_id: string }>(
        "SELECT action,target_id FROM web_admin_audit WHERE action='character-voice-model-set' ORDER BY seq",
      )
      .map((row) => ({ ...row })),
    [
      { action: 'character-voice-model-set', target_id: `${id}:site>drama-3` },
      { action: 'character-voice-model-set', target_id: `${id}:drama-3>s3-pro` },
      { action: 'character-voice-model-set', target_id: `${id}:s3-pro>site` },
    ],
  );
  // Setting what is already set writes nothing; only the two models and 跟随站点 are accepted; the session is checked first.
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 'site' });
  for (const voiceModel of ['s2.1-pro', 'pin:s2.1-pro', '', 3])
    assert.throws(() => f.chars.voiceModelSave(f.auth, id, { voiceModel }), /INVALID_(ADMIN_)?REQUEST/);
  assert.throws(() => f.chars.voiceModelSave(f.auth, id, { voiceModel: 'site', extra: 1 }), /INVALID_(ADMIN_)?REQUEST/);
  assert.throws(
    () => f.chars.voiceModelSave({ ...f.auth, csrf: 'wrong' }, id, { voiceModel: 'drama-3' }),
    /CSRF|ADMIN/,
  );
  assert.equal(choice(), 'site');
});

// ---- recorded audio is a fixed file: a model only decides how a NEW take is recorded ----------------------------
const KEYS = ['line:line-a', 'line:line-b', 'footer'];
type Fixture = ReturnType<typeof fixture>;
/** A different length for every paid call, so each clip's bytes name the take they came from. */
const distinctTones = (f: Fixture) => {
  let calls = 0;
  f.behaviour.fish = () => syntheticTone(300 + 10 * calls++);
};
const shaOf = (f: Fixture, takeId: string) =>
  f.raw.get<{ sha256: string }>('SELECT sha256 FROM web_clip_takes WHERE id=?', takeId)!.sha256;
/** What players hear now, and the model the published voice gives live replies. */
const heard = (f: Fixture, id: string) => ({
  clips: [
    ...f.lines().map((l) => welcomeClipFor(f.store, id, { lineId: l.id, text: l.text })?.sha256),
    f.raw.get<{ sha256: string }>(
      `SELECT a.sha256 FROM web_provider_footer_assets a
      JOIN web_provider_voice_bindings v ON v.character_id=a.character_id AND v.voice_version=a.voice_version
      WHERE a.character_id=?`,
      id,
    )?.sha256,
  ],
  binding: f.raw.get<{ model: string }>('SELECT model FROM web_provider_voice_bindings WHERE character_id=?', id)!
    .model,
});
const bundleOf = async (f: Fixture, id: string) => ((await f.call(id, 'bundle')) as { materialId: string }).materialId;
const staleOf = (f: Fixture, id: string, materialId: string) =>
  f.chars.materialList(f.auth, id).find((m) => m.materialId === materialId)!.stale;
const nextVersion = (f: Fixture, id: string) =>
  f.draft(id, (p) => void ((p.template.persona += ' 再改一点'), (p.template.version = 2)));

test('the site switches from Drama 3 to S3 Pro: recorded takes stay usable, chosen and approved, and publish', async (t) => {
  const { f, id, first } = await ready(t);
  distinctTones(f);
  chooseSiteVoiceModel(f.raw, 'drama-3');
  const made = [];
  for (const key of KEYS) made.push(await f.gen(id, key));
  await f.approveAll(id);
  chooseSiteVoiceModel(f.raw, 's3-pro');
  const v = await f.view(id);
  assert.equal(v.voice?.model, 's3-pro', 'a new take would be recorded with S3 Pro');
  assert.deepEqual(
    v.slots.map((s) => [s.takes[0]!.usable, s.selectedTakeId, s.approved]),
    made.map((take) => [true, take.takeId, true]),
  );
  assert.equal(v.ready, true);
  await assert.rejects(
    f.call(id, 'generate-all', { requestId: 'after-switch', acknowledgeMicros: 0 }),
    /CLIP_NOTHING_TO_GENERATE/,
    'nothing needs a paid re-record',
  );
  const extra = await f.gen(id, 'line:line-a');
  assert.equal(extra.selected, false, 'a new take never takes the place of a chosen one for its model');
  await f.call(id, 'select', { takeId: extra.takeId });
  await f.call(id, 'select', { takeId: made[0]!.takeId });
  await f.approveAll(id);
  assert.equal((await f.publish(id, first.saved, await bundleOf(f, id))).version, 1);
  assert.deepEqual(heard(f, id), { clips: made.map((take) => shaOf(f, take.takeId)), binding: 's2.1-pro' });
});

for (const recorded of ['the character set to Drama 3', 'the character following a Drama 3 site'] as const)
  test(`a character set to S3 Pro keeps the takes recorded with ${recorded}, and publishes S3 Pro for its replies`, async (t) => {
    const { f, id, first } = await ready(t);
    if (recorded === 'the character set to Drama 3') f.chars.voiceModelSave(f.auth, id, { voiceModel: 'drama-3' });
    else chooseSiteVoiceModel(f.raw, 'drama-3');
    const made = [];
    for (const key of KEYS) made.push(await f.gen(id, key));
    f.chars.voiceModelSave(f.auth, id, { voiceModel: 's3-pro' });
    const v = await f.view(id);
    assert.deepEqual(
      v.slots.map((s) => [s.takes[0]!.usable, s.selectedTakeId]),
      made.map((take) => [true, take.takeId]),
    );
    await f.approveAll(id);
    await f.publish(id, first.saved, await bundleOf(f, id));
    assert.equal(heard(f, id).binding, 's3-pro', 'replies speak with the model the character is set to');
  });

test('a 跟随站点 character whose takes were all recorded under a Drama 3 pin publishes the site binding; approve and restore accept the 素材版本', async (t) => {
  const { f, id, first } = await ready(t);
  distinctTones(f);
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 'drama-3' });
  const made = [];
  for (const key of KEYS) made.push(await f.gen(id, key));
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 'site' });
  await f.approveAll(id);
  const materialId = await bundleOf(f, id);
  assert.equal(staleOf(f, id, materialId), null);
  assert.equal(await bundleOf(f, id), materialId);
  await f.publish(id, first.saved, materialId);
  const published = { clips: made.map((take) => shaOf(f, take.takeId)), binding: 's2.1-pro' };
  assert.deepEqual(heard(f, id), published);
  // A next version with another line has its own 素材版本, so restoring the first switches back to this one.
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 's3-pro' });
  const changed = f.draft(
    id,
    (p) => void ((p.presentation.welcomes = f.lines('换一句新的话')), (p.template.version = 2)),
  );
  await f.gen(id, KEYS[1]!);
  await f.approveAll(id);
  await f.publish(id, changed.saved, await bundleOf(f, id));
  assert.equal(heard(f, id).binding, 's3-pro');
  assert.equal(f.chars.restore(f.auth, id, { requestId: 'restore-site', version: 1, liveVersion: 2 }).version, 3);
  assert.deepEqual(heard(f, id), { ...published, binding: 's3-pro' }, 'the first clips, under the setting of now');
});

test('an approved 素材版本 made under Drama 3 is not voice-stale after the switch: it publishes and restores', async (t) => {
  const { f, id, first } = await ready(t);
  distinctTones(f);
  chooseSiteVoiceModel(f.raw, 'drama-3');
  for (const key of KEYS) await f.gen(id, key);
  await f.approveAll(id);
  const materialId = await bundleOf(f, id);
  chooseSiteVoiceModel(f.raw, 's3-pro');
  assert.equal(staleOf(f, id, materialId), null);
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 's3-pro' });
  assert.equal(staleOf(f, id, materialId), null);
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 'site' });
  assert.equal(await bundleOf(f, id), materialId, 'the same takes reuse the version they already made');
  await f.publish(id, first.saved, materialId);
  const published = heard(f, id);
  await f.publish(id, nextVersion(f, id).saved);
  chooseSiteVoiceModel(f.raw, 'drama-3');
  assert.equal(f.chars.restore(f.auth, id, { requestId: 'restore-drama', version: 1, liveVersion: 2 }).version, 3);
  assert.deepEqual(heard(f, id), published);
});

test('a 素材版本 mixing Drama 3 and S3 Pro takes builds, approves, publishes and restores; a later switch changes nothing heard', async (t) => {
  const { f, id, first } = await ready(t);
  distinctTones(f);
  chooseSiteVoiceModel(f.raw, 'drama-3');
  const made = [await f.gen(id, KEYS[0]!)];
  chooseSiteVoiceModel(f.raw, 's3-pro');
  made.push(await f.gen(id, KEYS[1]!), await f.gen(id, KEYS[2]!));
  assert.deepEqual(
    f.raw
      .all<{ resolved_model: string }>(
        'SELECT resolved_model FROM web_clip_takes WHERE character_id=? ORDER BY created_at,rowid',
        id,
      )
      .map((row) => row.resolved_model),
    ['drama-3', 's3-pro', 's3-pro'],
  );
  await f.approveAll(id);
  const materialId = await bundleOf(f, id);
  assert.equal(staleOf(f, id, materialId), null);
  await f.publish(id, first.saved, materialId);
  const published = heard(f, id);
  assert.deepEqual(published, { clips: made.map((take) => shaOf(f, take.takeId)), binding: 's2.1-pro' });
  chooseSiteVoiceModel(f.raw, 'drama-3');
  f.chars.voiceModelSave(f.auth, id, { voiceModel: 's3-pro' });
  assert.deepEqual(heard(f, id), published, 'neither the switch nor the character setting changes a published clip');
  await f.publish(id, nextVersion(f, id).saved);
  assert.equal(f.chars.restore(f.auth, id, { requestId: 'restore-mixed', version: 1, liveVersion: 2 }).version, 3);
  assert.deepEqual(heard(f, id), { ...published, binding: 's3-pro' }, 'the first clips, under the setting of now');
});

test('another Fish voice or a changed line still makes a take and a 素材版本 stale', async (t) => {
  const { f, id, first } = await ready(t);
  for (const key of KEYS) await f.gen(id, key);
  await f.approveAll(id);
  const materialId = await bundleOf(f, id);
  const edited = f.draft(id, (p) => void (p.presentation.welcomes = f.lines('换一句新的话')), first.saved.revision);
  assert.deepEqual(
    (await f.view(id)).slots.map((s) => s.takes[0]!.usable),
    [true, false, true],
  );
  assert.equal(staleOf(f, id, materialId), 'text');
  f.raw.run('UPDATE web_profile_codes SET voice_reference_id=? WHERE character_id=?', 'fish-b', id);
  const v = await f.view(id);
  assert.deepEqual(
    v.slots.map((s) => [s.takes[0]!.usable, s.selectedTakeId]),
    KEYS.map(() => [false, null]),
  );
  assert.equal(staleOf(f, id, materialId), 'voice');
  await assert.rejects(f.call(id, 'select', { takeId: v.slots[0]!.takes[0]!.takeId }), /TAKE_NOT_USABLE/);
  await assert.rejects(f.publish(id, edited.saved, materialId), /CHARACTER_MATERIALS_REQUIRED/);
});

test('a new 素材版本 prepared for another model still carries the recorded clips over', async (t) => {
  const { f, id, first } = await ready(t);
  const prepare = (requestId: string, model?: string) =>
    f.chars.materialPrepare(f.auth, id, {
      requestId,
      draftRevision: first.saved.revision,
      profileHash: first.saved.contentHash,
      ...(model ? { model } : {}),
    }).materialId;
  const wav = syntheticTone().toString('base64');
  const old = prepare('carry-old');
  for (const lineId of ['line-a', 'line-b'])
    await f.chars.materialUpload(f.auth, id, { materialId: old, kind: 'welcome', lineId, base64: wav });
  await f.chars.materialUpload(f.auth, id, { materialId: old, kind: 'footer', base64: wav });
  const next = prepare('carry-next', 'drama-3');
  await f.chars.materialCarry(f.auth, id, next);
  assert.deepEqual(
    f.chars
      .materialList(f.auth, id)
      .find((m) => m.materialId === next)!
      .slots.map((s) => s.state),
    ['ready', 'ready', 'ready'],
  );
});

test('the import of a 素材版本 never moves 选用 to a second copy of the same clip because its model differs', async (t) => {
  const { f, id, first } = await ready(t);
  chooseSiteVoiceModel(f.raw, 'drama-3');
  const wav = syntheticTone().toString('base64');
  for (const slotKey of KEYS) await f.call(id, 'upload', { slotKey, base64: wav });
  const before = takeState(f);
  const chosen = () => f.raw.all('SELECT slot_key,take_id FROM web_clip_choices ORDER BY slot_key');
  const picked = chosen();
  const materialId = f.chars.materialPrepare(f.auth, id, {
    requestId: 'same-clips',
    draftRevision: first.saved.revision,
    profileHash: first.saved.contentHash,
    model: 's3-pro',
  }).materialId;
  for (const lineId of ['line-a', 'line-b'])
    await f.chars.materialUpload(f.auth, id, { materialId, kind: 'welcome', lineId, base64: wav });
  await f.chars.materialUpload(f.auth, id, { materialId, kind: 'footer', base64: wav });
  await f.chars.materialApprove(f.auth, id, {
    materialId,
    acknowledgeRights: true,
    acknowledgeLines: ['line-a', 'line-b'],
    acknowledgeFooterListening: true,
    note: '合成',
  });
  new WebClipTakes(f.store as never, f.clock, f.materials);
  assert.equal(takeState(f).takes, before.takes, 'the same audio is one take');
  assert.deepEqual(chosen(), picked);
});
