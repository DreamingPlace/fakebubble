import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebAccountAdmin } from '../../../../apps/server/admin/web-account-admin.ts';
import { WebProviderBudget } from '../../../../apps/server/budget/web-provider-budget.ts';
import { WebCharacterAdmin } from '../../../../apps/server/characters/web-character-admin.ts';
import { publishedWebCharacters } from '../../../../apps/server/characters/web-character-catalog.ts';
import { writerTeammates } from '../../../../apps/server/generation/writer-roster.ts';
import { WRITER_TODAY_NOTE } from '../../../../apps/server/generation/writer-v8.ts';
import { installWebCharacterCatalog } from '../../../../apps/server/characters/web-character-catalog.ts';
import { WebCharacterPreviews } from '../../../../apps/server/characters/web-character-preview.ts';
import {
  WebCharacterPreviewRunner,
  type WebPreviewBudget,
} from '../../../../apps/server/characters/web-character-preview-runner.ts';
import type { RehearsalJudgeModel } from '../../../../apps/server/characters/web-rehearsal-runner.ts';
import {
  REHEARSAL_HINT_PROMPT_SHA256,
  REHEARSAL_VERDICT_PROMPT_SHA256,
  parseHints,
  parseVerdict,
} from '../../../../apps/server/characters/web-rehearsal-prompts.ts';
import { NEW_PLAYER_RELATIONSHIP } from '../../../../packages/contracts/relationships.ts';
import { rehearsalRequest } from '../../../../apps/server/characters/web-rehearsal-request.ts';
import {
  DEFAULT_PHRASES,
  countReplies,
  endsWithQuestion,
  repeatedReplies,
  unaskedAdvice,
} from '../../../../apps/server/characters/web-rehearsal-analysis.ts';
import { builtinSets, memeItems, memeTurnPlan } from '../../../../apps/server/characters/web-rehearsal-sets.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { promptMessages } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import {
  configureWebProvider,
  renewProviderPrices,
} from '../../../../apps/server/generation/web-provider-configuration.ts';
import { migrateWebProviderOffline } from '../../../../apps/server/generation/web-provider-migration.ts';
import { draftTemperatureHash, textPolicyHash } from '../../../../apps/server/generation/text-generation-policy.ts';
import { Store } from '../../../../apps/server/platform/store.ts';
import type { WebRuntimeStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { normalizeCastDoc } from '../../../../apps/server/cast/cast-validation.ts';
import { publishDraft, readDraft, saveDraft } from '../../../../apps/server/cast/cast-store.ts';
import { sampleCastRaw } from '../../fixtures/cast-sample.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';
import { wire } from '../../fixtures/model-choice.ts';
import { acceptedAuditEnvelope, auditReply, draftWire, draftEnvelope } from '../../../text-fixtures.ts';
import { counterIds } from '../../fixtures/cast-sample.ts';
import { installWebAdminSchema } from '../../../../apps/server/admin/web-admin-schema.ts';
import { installWebCharacterPreviews } from '../../../../apps/server/characters/web-character-preview-schema.ts';
import { installRehearsal } from '../../../../apps/server/characters/web-rehearsal-schema.ts';
import { installRehearsalErase } from '../../../../apps/server/characters/web-rehearsal-erase.ts';
import { installReviewCompare } from '../../../../apps/server/characters/web-review-compare-schema.ts';
import { installWebOwnerOps } from '../../../../apps/server/admin/web-owner-ops-schema.ts';
import { installPreviewDraftModels } from '../../../../apps/server/characters/web-preview-draft-model.ts';

const ORIGIN = 'https://fixture.invalid';
const CHARACTER = 'wei-guagua';
const signal = () => new AbortController().signal;

/** A cast of the sample's shape whose first character is the one under test (its memes and stories come with it). */
function castWithCharacter() {
  const raw = JSON.parse(JSON.stringify(sampleCastRaw()).replaceAll('"c01"', `"${CHARACTER}"`));
  return normalizeCastDoc(raw, { known: new Set(), fresh: counterIds() });
}

function fixture(
  t: test.TestContext,
  options: { cast?: boolean; birthDates?: Record<string, string | null>; at?: number } = {},
) {
  let now = options.at ?? 1_800_000_000_000;
  const clock = { now: () => now },
    store = new Store(':memory:');
  t.after(() => store.close());
  const folder = new URL('../../../../apps/server/web-migrations/', import.meta.url);
  for (const file of readdirSync(folder).sort()) {
    if (Number(file.slice(0, 3)) > 112) break;
    store.db.exec(readFileSync(new URL(file, folder), 'utf8'));
  }
  store.db.exec('PRAGMA user_version=112');
  store.run("INSERT INTO web_instance(singleton,instance_id) VALUES (1,'rehearsal-instance')");
  migrateWebProviderOffline(store);
  store.db.exec(readFileSync(new URL('129_cast.sql', folder), 'utf8'));
  const selected = syntheticSelection();
  {
    const birthDates = options.birthDates ?? {};
    for (const item of selected) {
      const { birthDate: _own, ...bare } = item.template;
      const template =
        item.characterId in birthDates
          ? { ...bare, ...(birthDates[item.characterId] === null ? {} : { birthDate: birthDates[item.characterId] }) }
          : item.template;
      store.run(
        'INSERT INTO character_templates VALUES (?,?,?)',
        item.characterId,
        item.personaVersion,
        JSON.stringify(template),
      );
    }
  }
  configureWebProvider(store as unknown as WebRuntimeStore, selected, now);
  // the prices, spending bounds and capacity tickets of Grok and Gemini (renew-prices), and the player-model ceiling
  renewProviderPrices(store as unknown as WebRuntimeStore, now);
  Object.assign(store, { playerModelChoice: ['deepseek', 'gemini', 'xai'] });
  if (options.cast !== false)
    store.run('UPDATE web_cast_draft SET doc_json=? WHERE singleton=1', JSON.stringify(castWithCharacter()));
  installWebAdminSchema(store);
  const admin = new WebAccountAdmin(store, clock, ORIGIN);
  installWebCharacterCatalog(store);
  const chars = new WebCharacterAdmin(store, clock, admin);
  installWebCharacterPreviews(store);
  installPreviewDraftModels(store);
  installWebOwnerOps(store);
  installRehearsal(store);
  installRehearsalErase(store);
  installReviewCompare(store);
  chars.enablePreviews(new WebCharacterPreviews(store, clock));
  const login = admin.login(admin.issueLoginGrant().token, ORIGIN);
  const auth = { cookie: login.cookie, csrf: login.csrf, origin: ORIGIN };
  const member = (permissions: string[], label: string) => {
    const grant = admin.issueMember(login.cookie, login.csrf, ORIGIN, {
      requestId: `issue-${label}`,
      label,
      memberId: null,
      permissions,
    });
    const next = admin.login(grant.token, ORIGIN);
    return { cookie: next.cookie, csrf: next.csrf, origin: ORIGIN };
  };
  const profile = chars.detail(auth, CHARACTER).published!.profile;
  profile.template.version++;
  profile.template.persona += '（多轮预演）';
  const saved = chars.save(auth, CHARACTER, { expectedRevision: null, profile });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rehearsal-'))),
    path = join(root, 'budget.sqlite');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  WebProviderBudget.initialize(
    path,
    ['deepseek', 'fish'].map((provider) => ({
      source: 'offline-history',
      provider: provider as 'deepseek' | 'fish',
      digest: 'a'.repeat(64),
      spentMicros: 0,
      heldMicros: 0,
    })),
  );
  const budget = new WebProviderBudget(path, clock);
  t.after(() => budget.close());
  /** Everything that happens at a provider or at the shared budget, in order. */
  const events: string[] = [];
  const sent: Array<{
    provider: string;
    model: string;
    tool: string;
    user: string;
    plain: boolean;
    guard: boolean;
    temperature: unknown;
    /** The column that asked, and the request body as it left. */
    column: string;
    body: Record<string, unknown>;
  }> = [];
  const behaviour = {
    unknown: null as null | { provider: string; turn: number },
    hintsBad: false,
    verdictUnknown: false,
  };
  // The unit being generated, or the 单次预演 being generated (it has no unit: it reads as turn 1 of the key 'preview').
  const unitOfRequest = () =>
    store.get<{ request_json: string; model_key: string; turn: number; seq: number }>(
      "SELECT request_json,model_key,turn,seq FROM web_rehearsal_units WHERE status='generating'",
    ) ??
    store.get<{ request_json: string; model_key: string; turn: number; seq: number }>(
      "SELECT request_json,'preview' model_key,1 turn,0 seq FROM admin_previews WHERE status='generating'",
    )!;
  const generator = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    keys: { xai: 'offline-x', gemini: 'offline-g' },
    testKeys: { anthropic: 'sk-ant-OWNER-TEST-KEY-1' },
    fetch: async (url, init) => {
      const body = JSON.parse(String(init!.body));
      if (String(url).includes('anthropic')) {
        // Claude on the owner's test key: the draft of a 单次预演 (the review is always the house reviewer).
        const row = unitOfRequest();
        events.push(`fetch:anthropic:${body.model}:${body.tools ? 'draft' : 'plain'}:${row.model_key}:${row.turn}`);
        sent.push({
          provider: 'anthropic',
          model: body.model,
          tool: 'draft',
          user: JSON.stringify(body.messages),
          plain: !body.tools,
          guard: false,
          temperature: body.temperature,
          column: row.model_key,
          body,
        });
        if (behaviour.unknown && behaviour.unknown.provider === 'anthropic')
          throw new Error('offline network interrupted');
        return Response.json({
          id: 'a2',
          type: 'message',
          role: 'assistant',
          model: body.model,
          stop_reason: 'tool_use',
          content: [
            { type: 'tool_use', id: 't', name: body.tools[0].name, input: draftWire(JSON.parse(row.request_json)) },
          ],
          usage: { input_tokens: 1000, output_tokens: 300 },
        });
      }
      const provider = String(url).includes('x.ai')
        ? 'xai'
        : String(url).includes('googleapis')
          ? 'gemini'
          : 'deepseek';
      // a 新 column's draft is a plain completion (no tools) and its second pass is the guard tool.
      const tool = !body.tools
        ? 'draft'
        : (body.tools[0].function.name as string) === 'submit_dialogue_draft'
          ? 'draft'
          : 'review';
      const row = unitOfRequest();
      events.push(`fetch:${provider}:${body.model}:${tool}:${row.model_key}:${row.turn}`);
      sent.push({
        provider,
        model: body.model,
        tool,
        user: JSON.stringify(body.messages),
        plain: !body.tools,
        guard: body.tools?.[0].function.name === 'submit_reply_check',
        temperature: body.temperature,
        column: row.model_key,
        body,
      });
      const request = JSON.parse(row.request_json);
      if (behaviour.unknown && behaviour.unknown.provider === provider && behaviour.unknown.turn === row.turn)
        throw new Error('offline network interrupted');
      if (!body.tools) {
        const content = `第${row.turn}轮：行啊\n晚点再说`;
        const message = { role: 'assistant', content };
        const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
        return Response.json({ id: 'plain', model: body.model, choices: [{ finish_reason: 'stop', message }], usage });
      }
      if (body.tools[0].function.name === 'submit_reply_check') {
        const properties = body.tools[0].function.parameters.properties;
        const answer = {
          fixes: [],
          mode: 'casual',
          endsSession: false,
          topics: [],
          factOps: [],
          ...(properties.sceneUpdate ? { sceneUpdate: null } : {}),
          ...(properties.relationshipEvents ? { relationshipEvents: [] } : {}),
        };
        return Response.json({
          id: 'guard',
          model: body.model,
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'c',
                    type: 'function',
                    function: { name: 'submit_reply_check', arguments: JSON.stringify(answer) },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            prompt_cache_hit_tokens: 0,
            prompt_cache_miss_tokens: 100,
          },
        });
      }
      if (tool === 'review') return Response.json(acceptedAuditEnvelope(request));
      if (provider === 'xai') return Response.json(wire.xai('submit_dialogue_draft', draftWire(request)));
      if (provider === 'gemini') return Response.json(wire.gemini('submit_dialogue_draft', draftWire(request)));
      return Response.json(draftEnvelope(request));
    },
  });
  const authority: WebPreviewBudget = {
    reserve: (id, provider, fingerprint, micros) => {
      const parts = JSON.parse(id) as unknown[];
      events.push(`reserve:${parts[4]}:${parts[3]}`);
      return budget.reserve(id, provider, fingerprint, micros);
    },
    settle: (...args) => budget.settle(...args),
    read: (...args) => budget.read(...args),
  };
  const judged: string[] = [];
  const judge: RehearsalJudgeModel = {
    async completeJson(input, _signal, authorize) {
      await authorize?.();
      const which = input.systemSha256 === REHEARSAL_HINT_PROMPT_SHA256 ? 'hint' : 'verdict';
      const row = store.get<{ seq: number }>("SELECT seq FROM web_rehearsal_units WHERE status='generating'")!;
      events.push(`judge:${which}:${row.seq}`);
      judged.push(`${which}:${input.model}`);
      if (which === 'verdict' && behaviour.verdictUnknown) throw new Error('offline network interrupted');
      const item = JSON.parse(input.user) as { key?: string; item?: { key?: string; title?: string } };
      const text =
        which === 'hint'
          ? behaviour.hintsBad
            ? JSON.stringify({ hints: [`提到${item.key}`, '随便一句'], negative: '另一句' })
            : JSON.stringify({ hints: ['那次你们回家路上怎么样', '还记得上次吗'], negative: '你生日哪天' })
          : JSON.stringify({ hints: [true, false], negative: false, ownSide: true });
      return { text, inputTokens: 500, outputTokens: 80, model: input.model, receipt: { id: 'judge-fixture' } };
    },
  };
  const runner = () => {
    const r = new WebCharacterPreviewRunner(store, clock, generator, authority);
    r.useRehearsalJudge(judge);
    return r;
  };
  const input = (over: Record<string, unknown> = {}) => ({
    draftRevision: saved.revision,
    profileHash: saved.contentHash,
    source: { kind: 'set', set: 'chat' },
    models: ['deepseek', 'gemini', 'xai'],
    withCast: false,
    ...over,
  });
  let n = 0;
  const start = (over: Record<string, unknown> = {}, requestId = `rehearsal-${String(++n).padStart(4, '0')}`) => {
    const body = input(over);
    const estimate = chars.rehearsalEstimate(auth, CHARACTER, body);
    return chars.rehearsalStart(auth, CHARACTER, { ...body, requestId, acknowledgeMicros: estimate.totalMicros });
  };
  let singles = 0;
  const single = (over: Record<string, unknown> = {}) =>
    chars.startPreview(auth, CHARACTER, {
      requestId: `single-${String(++singles).padStart(4, '0')}`,
      draftRevision: saved.revision,
      profileHash: saved.contentHash,
      message: '今天好吗',
      ...over,
    });
  return {
    store,
    chars,
    auth,
    member,
    budget,
    single,
    events,
    sent,
    judged,
    behaviour,
    generator,
    runner,
    input,
    start,
    saved,
    tick: (ms: number) => {
      now += ms;
    },
  };
}
async function drain(f: ReturnType<typeof fixture>, limit = 400) {
  const r = f.runner();
  let n = 0;
  for (let claim = r.claim(); claim && n < limit; claim = r.claim(), n++) await r.run(claim, signal());
  return n;
}

// ---- columns are (model, writer) -------------------------------------------------------------------------------

test('37a columns: DeepSeek·旧 next to DeepSeek·新 on one run, the live switch is ignored, 新 sends the plain draft and the guard', async (t) => {
  const f = fixture(t);
  // The live switch says 新, the columns say what they say: a rehearsal never reads it.
  const columns = ['deepseek', 'deepseek-v8', 'gemini-v8'];
  const { runId } = f.start({ models: columns });
  assert.equal(await drain(f), 3 * 8);
  const detail = f.chars.rehearsalDetail(f.auth, CHARACTER, runId);
  assert.deepEqual(detail.run.models, columns);
  assert.deepEqual(
    detail.columns.map((c) => [c.key, c.model, c.writer, c.label]),
    [
      ['deepseek', 'deepseek', 'v7', 'DeepSeek·旧'],
      ['deepseek-v8', 'deepseek', 'v8', 'DeepSeek·新'],
      ['gemini-v8', 'gemini', 'v8', 'Gemini 3.8 Flash·新'],
    ],
  );
  const request = (key: string) =>
    JSON.parse(
      f.store.get<{ request_json: string }>(
        "SELECT request_json FROM web_rehearsal_units WHERE kind='cell' AND model_key=? AND turn=1",
        key,
      )!.request_json,
    );
  assert.equal(request('deepseek').relationship, 'new');
  assert.equal(request('deepseek').writer, undefined);
  assert.equal(request('deepseek-v8').writer, 'v8');
  assert.equal('relationship' in request('deepseek-v8'), false);
  // 旧 is untouched: tool call drafts; 新 drafts are plain completions at the per-provider temperature, the second pass is the guard on the house reviewer.
  const plain = f.sent.filter((s) => s.plain);
  assert.equal(plain.length, 2 * 8);
  assert.ok(plain.every((s) => s.temperature === (s.provider === 'deepseek' ? 1.2 : 1)));
  assert.deepEqual([...new Set(plain.map((s) => `${s.provider}:${s.model}`))].sort(), [
    'deepseek:deepseek-flash',
    'gemini:gemini-3.8-flash',
  ]);
  const guards = f.sent.filter((s) => s.guard);
  assert.equal(guards.length, 2 * 8);
  assert.ok(guards.every((s) => s.provider === 'deepseek' && s.model === 'deepseek-v4-pro'));
  assert.equal(f.sent.filter((s) => s.tool === 'draft' && !s.plain).length, 8, 'only the 旧 column drafts with a tool');
  // The 新 columns say what the model wrote, line by line, in text; they carry no "answered every message" claim.
  for (const column of detail.columns.filter((c) => c.writer === 'v8')) {
    assert.ok(column.cells.every((c) => c.state === 'done' && c.answered === null));
    assert.deepEqual(column.cells[0]!.bubbles, ['第1轮：行啊', '晚点再说']);
    assert.equal(column.counts.answeredAll, null);
    assert.equal(column.counts.replies, 8);
  }
  assert.equal(detail.columns[0]!.counts.answeredAll, 8);
  // Money: every call reserved first, nothing left held.
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
  assert.equal(f.store.get<{ n: number }>('SELECT sum(reserved) n FROM web_external_budgets')!.n, 0);
});

test('37a columns: the estimate follows the columns, 新 costs less to write than 旧, and a changed column set needs a fresh confirmation', (t) => {
  const f = fixture(t);
  const one = f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ models: ['deepseek'] }));
  const both = f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ models: ['deepseek', 'deepseek-v8'] }));
  const v8 = f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ models: ['deepseek-v8'] }));
  assert.deepEqual(both.models, ['deepseek', 'deepseek-v8']);
  assert.equal(both.replyCalls, one.replyCalls * 2);
  assert.equal(both.totalMicros, one.totalMicros + v8.totalMicros);
  assert.ok(v8.totalMicros > 0 && v8.totalMicros < one.totalMicros);
  assert.throws(
    () =>
      f.chars.rehearsalStart(f.auth, CHARACTER, {
        ...f.input({ models: ['deepseek', 'deepseek-v8'] }),
        requestId: 'rehearsal-9999',
        acknowledgeMicros: one.totalMicros,
      }),
    { code: 'REHEARSAL_ESTIMATE_CHANGED' },
  );
  // Unknown columns, repeats and a writer on an unknown model are refused.
  for (const models of [['deepseek-v9'], ['deepseek', 'deepseek'], ['nope-v8'], []])
    assert.throws(() => f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ models })), {
      code: 'INVALID_REHEARSAL_MODELS',
    });
});

test('37a columns: a run stored before this Part (a model key without a writer) still reads as 旧', async (t) => {
  const f = fixture(t);
  const { runId } = f.start({ models: ['deepseek'] });
  await drain(f);
  const detail = f.chars.rehearsalDetail(f.auth, CHARACTER, runId);
  assert.deepEqual(
    detail.columns.map((c) => [c.key, c.writer, c.label]),
    [['deepseek', 'v7', 'DeepSeek']],
  );
  assert.equal(
    f.store.get<{ models_json: string }>('SELECT models_json FROM web_rehearsal_runs')!.models_json,
    '["deepseek"]',
  );
});

// ---- a column's own draft temperature ------------------------------------------------------------------------------

const cellRequest = (f: ReturnType<typeof fixture>, key: string) =>
  JSON.parse(
    f.store.get<{ request_json: string }>(
      "SELECT request_json FROM web_rehearsal_units WHERE kind='cell' AND model_key=? AND turn=1",
      key,
    )!.request_json,
  );

test('temperature column: only its draft carries the value; the guard and the column without one send what they always sent', async (t) => {
  const f = fixture(t);
  const columns = ['deepseek-v8', 'deepseek-v8~1.1', 'gemini-v8~0.8', 'xai-v8~0.9'];
  const { runId } = f.start({ models: columns });
  assert.equal(await drain(f), 4 * 8);
  assert.deepEqual(
    f.chars.rehearsalDetail(f.auth, CHARACTER, runId).columns.map((c) => [c.key, c.label]),
    [
      ['deepseek-v8', 'DeepSeek·新'],
      ['deepseek-v8~1.1', 'DeepSeek·新·温度 1.1'],
      ['gemini-v8~0.8', 'Gemini 3.8 Flash·新·温度 0.8'],
      ['xai-v8~0.9', 'Grok 4.7·新·温度 0.9'],
    ],
  );
  // The frozen request: without a temperature the key is absent (not null); with one, it is the only difference.
  const unset = cellRequest(f, 'deepseek-v8');
  assert.equal('draftTemperature' in unset, false);
  const { draftTemperature, ...rest } = cellRequest(f, 'deepseek-v8~1.1');
  assert.equal(draftTemperature, 1.1);
  assert.deepEqual(rest, JSON.parse(JSON.stringify(unset).replaceAll(`${runId}-deepseek-v8`, `$&~1.1`)));
  // The wire: each column's drafts at its own value (the pinned one without), and no guard call takes a temperature.
  const drafts = (column: string) => f.sent.filter((s) => s.column === column && s.plain);
  assert.deepEqual(
    columns.map((column) => [...new Set(drafts(column).map((s) => s.temperature))]),
    [[1.2], [1.1], [0.8], [0.9]],
  );
  const guards = f.sent.filter((s) => s.guard);
  assert.equal(guards.length, 4 * 8);
  assert.ok(guards.every((s) => !('temperature' in s.body)));
  // The two DeepSeek drafts of a turn differ in the temperature (and in each column's own user_id), nothing else.
  const [plain, tempered] = ['deepseek-v8', 'deepseek-v8~1.1'].map((column) => {
    const { temperature, user_id, ...body } = drafts(column)[0]!.body;
    assert.ok(user_id);
    return { temperature, body };
  });
  assert.deepEqual([plain!.temperature, tempered!.temperature], [1.2, 1.1]);
  assert.deepEqual(tempered!.body, plain!.body);
  assert.equal(f.store.get<{ n: number }>('SELECT sum(reserved) n FROM web_external_budgets')!.n, 0);
});

test('temperature column: without one the policy hash is the pinned one; with one it is another, and only a v8 request may carry it', async (t) => {
  const f = fixture(t);
  const v8 = { writer: 'v8' as const };
  assert.equal(f.generator.policyHashFor(v8), f.generator.writerPolicyHash);
  assert.equal(draftTemperatureHash(f.generator.writerPolicyHash, undefined), f.generator.writerPolicyHash);
  const tempered = f.generator.policyHashFor({ ...v8, draftTemperature: 1.1 });
  assert.notEqual(tempered, f.generator.writerPolicyHash);
  assert.notEqual(tempered, f.generator.policyHashFor({ ...v8, draftTemperature: 1.05 }));
  // A stored request that carries the field on 旧, or outside the range of its provider, is refused before anything is sent.
  const { runId } = f.start({ models: ['deepseek', 'deepseek-v8'] });
  await drain(f);
  const sent = f.sent.length;
  for (const request of [
    { ...cellRequest(f, 'deepseek'), draftTemperature: 1.1 },
    { ...cellRequest(f, 'deepseek-v8'), draftTemperature: 1.6 },
  ])
    await assert.rejects(f.generator.generate(request, signal()), { code: 'INVALID_TEXT_REQUEST' }, runId);
  assert.equal(f.sent.length, sent);
});

test('temperature column: out of the provider’s range, on 旧, on a test key model or spelled another way, it is refused', (t) => {
  const f = fixture(t);
  const estimate = (...models: string[]) => f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ models }));
  for (const key of ['deepseek-v8~0.4', 'deepseek-v8~1.6', 'gemini-v8~1.1', 'xai-v8~1.3'])
    assert.throws(() => estimate(key), { code: 'REHEARSAL_TEMPERATURE_INVALID' }, key);
  for (const key of [
    'deepseek~1.1',
    'deepseek-v8~1.10',
    'deepseek-v8~1.125',
    'deepseek-v8~',
    'deepseek-v8~-1',
    'deepseek-v8~NaN',
    'anthropic@claude-opus-5-5-v8~1',
  ])
    assert.throws(() => estimate(key), { code: 'INVALID_REHEARSAL_MODELS' }, key);
  // The ends of a range are inside it.
  assert.deepEqual(estimate('deepseek-v8~1.5', 'deepseek-v8~0.5', 'gemini-v8~1').models, [
    'deepseek-v8~0.5',
    'deepseek-v8~1.5',
    'gemini-v8~1',
  ]);
  assert.equal(f.sent.length, 0);
});

// ---- 开场 (a welcome line with its 情境, then 5 follow-ups) --------------------------------------------------------

test('37a-2 开场: starts from the welcome line with its 情境; only the 新 column is told the note and the teammates', async (t) => {
  const f = fixture(t);
  const note = '弟弟家朋用你的账号在他的电话手表上加了玩家，你刚发现。这是你和玩家第一次说话。';
  const profile = f.chars.detail(f.auth, CHARACTER).draft!.profile;
  profile.presentation.welcomes[0]!.text = '家朋怎么又拿电话手表乱加人';
  profile.presentation.welcomes[0]!.context = note;
  const saved = f.chars.save(f.auth, CHARACTER, { expectedRevision: f.saved.revision, profile });
  // the note is part of the draft
  assert.equal(f.chars.detail(f.auth, CHARACTER).draft!.profile.presentation.welcomes[0]!.context, note);
  const body = f.input({
    draftRevision: saved.revision,
    profileHash: saved.contentHash,
    source: { kind: 'set', set: 'opening' },
    models: ['deepseek', 'deepseek-v8'],
  });
  const estimate = f.chars.rehearsalEstimate(f.auth, CHARACTER, body);
  assert.equal(estimate.turns, 5, 'five player follow-ups, below the 6 a script of your own needs');
  f.chars.rehearsalStart(f.auth, CHARACTER, {
    ...body,
    requestId: 'rehearsal-0501',
    acknowledgeMicros: estimate.totalMicros,
  });
  await drain(f);
  const units = f.store.all<{ request_json: string; model_key: string; turn: number }>(
    'SELECT request_json,model_key,turn FROM web_rehearsal_units ORDER BY model_key,turn',
  );
  assert.equal(units.filter((u) => u.model_key === 'deepseek-v8').length, 5);
  for (const unit of units) {
    const request = JSON.parse(unit.request_json) as { opening?: { text: string; context?: string }; roster?: unknown };
    assert.equal(request.opening?.text, '家朋怎么又拿电话手表乱加人');
    if (unit.model_key === 'deepseek-v8') {
      assert.equal(request.opening?.context, note, `turn ${unit.turn}: a young chat keeps the note`);
      assert.ok(Array.isArray(request.roster), 'a 新 column carries the teammates');
    } else {
      assert.ok(!('context' in request.opening!), '旧 never carries the note');
      assert.ok(!('roster' in request), '旧 never carries the roster');
    }
  }
  // a script of your own is still 6 to 20 turns
  assert.throws(() => f.chars.rehearsalEstimate(f.auth, CHARACTER, f.input({ source: { kind: 'set', set: 'nope' } })), {
    code: 'INVALID_REHEARSAL_SOURCE',
  });
});

test("today: a run freezes her birthday, the teammates' and the day's calendar days once, and only the 新 columns read it", async (t) => {
  // The clock is 2027-02-05 12:00 in Singapore: 除夕 today and 春节 tomorrow; her birthday is tomorrow, one teammate's was
  // yesterday, the other's is far away.
  const birthDates = { [CHARACTER]: '2001-02-06', 'chen-jimi': '1998-02-04', jojo: '1998-06-30' };
  const f = fixture(t, { birthDates, at: Date.parse('2027-02-05T04:00:00Z') });
  const columns = ['deepseek', 'deepseek-v8', 'gemini-v8p'];
  f.start({ models: columns });
  await drain(f);
  const teammate = publishedWebCharacters(f.store).find((entry) => entry.characterId === 'chen-jimi')!.presentation
    .displayName;
  const expected = {
    selfBirthday: { offsetDays: 1 },
    teammateBirthdays: [{ name: teammate, offsetDays: -1 }],
    calendarEvents: [
      { name: '除夕（中/港/台/海外华人）', tier: 'major', offsetDays: 0 },
      { name: '春节 / 农历新年（中/港/台/韩/海外华人）', tier: 'major', offsetDays: 1 },
    ],
  };
  const units = f.store.all<{ request_json: string; model_key: string; turn: number }>(
    "SELECT request_json,model_key,turn FROM web_rehearsal_units WHERE kind='cell' ORDER BY model_key,turn",
  );
  assert.equal(units.length, 3 * 8);
  for (const unit of units) {
    const request = JSON.parse(unit.request_json) as {
      todayContext?: unknown;
      roster?: { name: string; birthday?: string }[];
    };
    if (unit.model_key === 'deepseek') assert.ok(!('todayContext' in request), '旧 never carries it');
    else {
      assert.deepEqual(request.todayContext, expected, `${unit.model_key} turn ${unit.turn}`);
      assert.ok(request.roster!.some((card) => card.name === teammate));
    }
    assert.ok(!unit.request_json.includes('1998'), 'no teammate birth date or year is frozen');
    if (unit.model_key !== 'deepseek')
      assert.equal(
        request.roster!.find((card) => card.name === teammate)!.birthday,
        '02-04',
        'her birthday is month and day only',
      );
  }
  // What reached the providers: a 新 draft carries the words and the values, a 新 guard the values only, a 旧 call neither.
  assert.ok(f.sent.some((call) => call.plain) && f.sent.some((call) => call.guard));
  for (const call of f.sent) {
    assert.equal(call.user.includes(WRITER_TODAY_NOTE), call.plain, 'the words are in the 新 draft only');
    assert.equal(call.user.includes('除夕'), call.plain || call.guard, 'the values are in the 新 draft and guard');
  }
});

test('today: on an ordinary day nothing is to report, so no request of the run has the key', async (t) => {
  // The fixture's own day, 2027-01-15, has nothing in the calendar, and neither birthday is near.
  const f = fixture(t, { birthDates: { [CHARACTER]: '2001-06-30', 'chen-jimi': '1998-06-29' } });
  f.start({ models: ['deepseek', 'deepseek-v8', 'deepseek-v8m'] });
  await drain(f);
  const units = f.store.all<{ request_json: string }>("SELECT request_json FROM web_rehearsal_units WHERE kind='cell'");
  assert.equal(units.length, 3 * 8);
  for (const unit of units) assert.ok(!unit.request_json.includes('todayContext'));
});

test('37a-2 roster: the other published characters in catalog order, cards only (name, aliases, one-liner), never the character itself', (t) => {
  const f = fixture(t);
  const catalog = f.store.all<{ character_id: string }>(
    'SELECT character_id FROM web_character_catalog ORDER BY position',
  );
  assert.ok(catalog.length >= 3, 'the fixture publishes several characters');
  const roster = writerTeammates(f.store, CHARACTER, 1_800_000_000_000).map(({ card }) => card);
  assert.deepEqual(
    roster.length,
    catalog.length - 1,
    'everybody else, whatever CAST_CONTEXT_ENABLED says (the fixture never turns it on)',
  );
  // the fixture's templates all have a birth date and no cast file is published (no cast card)
  for (const card of roster) assert.deepEqual(Object.keys(card).sort(), ['aliases', 'birthday', 'name', 'oneLiner']);
  const names = roster.map((card) => card.name);
  const expected = publishedWebCharacters(f.store)
    .filter((entry) => entry.characterId !== CHARACTER)
    .map((entry) => entry.presentation.displayName);
  assert.deepEqual(names, expected, "the console's catalog order (no cast file published: the public names)");
  assert.ok(!JSON.stringify(roster).includes('persona'), 'no setting travels');
});

/** The sample cast cut to three characters (the fixture's own ids), so it publishes against the fixture's catalog. */
function publishedRoster(t: test.TestContext, birthDates: Record<string, string | null>) {
  const f = fixture(t, { cast: false, birthDates });
  const raw = JSON.parse(JSON.stringify(sampleCastRaw())) as {
    characters: { characterId: string; identity: { prototype: unknown } }[];
  } & Record<string, unknown>;
  const ids = [CHARACTER, 'chen-jimi', 'jojo'];
  raw.characters = raw.characters
    .slice(0, 3)
    .map((c, at) => ({ ...c, characterId: ids[at]!, identity: { ...c.identity, prototype: null } }));
  Object.assign(raw, { people: [], ratings: {}, directions: [], groups: [], stories: [], memes: [], pairNotes: [] });
  const saved = saveDraft(f.store, 1_800_000_000_000, readDraft(f.store).revision, raw);
  publishDraft(f.store, 1_800_000_000_000, saved.revision);
  return f;
}
const cardOf = (index: number) => sampleCastRaw().characters[index]!.identity.names[0]!.text;

test('roster: the birthday as MM-DD (a leap day too); nothing else of the published cast card travels', (t) => {
  const f = publishedRoster(t, { 'chen-jimi': '2000-02-29', jojo: '2001-02-29' });
  const roster = writerTeammates(f.store, CHARACTER, 1_800_000_000_000).map(({ card }) => card);
  const chen = roster.find((card) => card.name === cardOf(1))!;
  const jojo = roster.find((card) => card.name === cardOf(2))!;
  assert.equal(roster.length, 2);
  assert.deepEqual(Object.keys(chen).sort(), ['aliases', 'birthday', 'name', 'oneLiner']);
  assert.equal(chen.birthday, '02-29');
  // a birth date that is no date: no birthday key, so the card is the card of main
  assert.deepEqual(Object.keys(jojo).sort(), ['aliases', 'name', 'oneLiner']);
  // the cast card holds catchphrases, a profile, a personality and speech samples; none of them reaches the roster
  const json = JSON.stringify(roster);
  for (const text of ['真的假的', '行吧行吧', '家住老城区', '嘴硬', '不用书面腔', '你先说，我听着呢', '2000', '2001'])
    assert.ok(!json.includes(text), text);
});

test('roster: a template without a birth date has no birthday key, with or without a published card', (t) => {
  for (const published of [false, true]) {
    const f = published
      ? publishedRoster(t, { 'chen-jimi': null })
      : fixture(t, { cast: false, birthDates: { 'chen-jimi': null } });
    const roster = writerTeammates(f.store, CHARACTER, 1_800_000_000_000).map(({ card }) => card);
    const chen = roster.find(
      (card) =>
        card.name ===
        (published
          ? cardOf(1)
          : publishedWebCharacters(f.store).find((entry) => entry.characterId === 'chen-jimi')!.presentation
              .displayName),
    )!;
    assert.ok(chen, `published: ${published}`);
    assert.ok(!('birthday' in chen), `published: ${published}`);
    assert.ok(
      roster.some((card) => card !== chen && card.birthday === '05-17'),
      'the others keep theirs',
    );
  }
});

// ---- columns in parallel, a 预演 is never starved, refusals ---------------------------------------------------------

test('40 parallel: the columns of a run are claimed side by side (at most 3, one call per column), a column keeps its turns in order', async (t) => {
  const f = fixture(t);
  const { runId } = f.start({ models: ['deepseek', 'deepseek-v8', 'gemini', 'xai'] });
  const r = f.runner();
  const first = [r.claim(), r.claim(), r.claim()];
  assert.ok(
    first.every((c) => c?.rehearsal),
    'three claims at once',
  );
  const keys = first.map(
    (c) =>
      f.store.get<{ model_key: string; turn: number }>(
        'SELECT model_key,turn FROM web_rehearsal_units WHERE run_id=? AND seq=?',
        runId,
        c!.rehearsal!.seq,
      )!,
  );
  assert.equal(new Set(keys.map((k) => k.model_key)).size, 3, 'three different columns');
  assert.ok(
    keys.every((k) => k.turn === 1),
    'each is on its first turn',
  );
  assert.equal(r.claim(), null, 'a fourth call waits: three in flight');
  // run them side by side
  await Promise.all(first.map((c) => r.run(c!, signal())));
  // the next claims: the fourth column's first turn, then second turns, never the same column twice at once
  const next = [r.claim(), r.claim(), r.claim()];
  const nextKeys = next.map(
    (c) =>
      f.store.get<{ model_key: string }>(
        'SELECT model_key FROM web_rehearsal_units WHERE run_id=? AND seq=?',
        runId,
        c!.rehearsal!.seq,
      )!.model_key,
  );
  assert.equal(new Set(nextKeys).size, 3);
  for (const c of next) await r.run(c!, signal());
  await drain(f);
  const detail = f.chars.rehearsalDetail(f.auth, CHARACTER, runId);
  assert.ok(detail.columns.every((c) => c.cells.every((cell) => cell.state === 'done')));
  assert.equal(f.store.get<{ n: number }>('SELECT sum(reserved) n FROM web_external_budgets')!.n, 0);
});

test('40 never starved: a 预演 of the administrator is claimed while 多轮预演 calls are in flight', async (t) => {
  const f = fixture(t);
  f.start({ models: ['deepseek', 'gemini'] });
  const r = f.runner();
  const flying = [r.claim(), r.claim()];
  assert.ok(flying.every((c) => c?.rehearsal));
  const preview = f.chars.startPreview(f.auth, CHARACTER, {
    requestId: 'preview-40-0001',
    draftRevision: f.saved.revision,
    profileHash: f.saved.contentHash,
    message: '你好呀',
  });
  const claimed = r.claim();
  assert.ok(claimed && !claimed.rehearsal && !claimed.compare, 'the preview is taken first');
  assert.equal(claimed.id, preview.previewId);
  // another preview waits for this one (one at a time), but the rehearsal calls in flight do not count against it
  for (const c of flying) await r.run(c!, signal());
});

test('40 refusals: a refusal waiting cannot lift fails the cell at once with its code; capacity full only waits', async (t) => {
  const f = fixture(t);
  const { runId } = f.start({ models: ['gemini'] });
  const r = f.runner();
  // capacity full right now: nothing sent, the cell goes back and waits (retry later), no code, not failed
  f.store.run(
    "UPDATE web_external_budgets SET reserved=capacity WHERE provider='gemini' AND stage='text' AND phase='draft'",
  );
  const waiting = r.claim()!;
  await r.run(waiting, signal());
  const unit = (seq: number) =>
    f.store.get<{ status: string; error_code: string | null; retry_at: number }>(
      'SELECT status,error_code,retry_at FROM web_rehearsal_units WHERE run_id=? AND seq=?',
      runId,
      seq,
    )!;
  assert.deepEqual([unit(waiting.rehearsal!.seq).status, unit(waiting.rehearsal!.seq).error_code], ['queued', null]);
  assert.equal(f.sent.length, 0);
  assert.equal(r.claim(), null, 'it is not retried before its time');
  f.store.run("UPDATE web_external_budgets SET reserved=0 WHERE provider='gemini' AND stage='text' AND phase='draft'");
  // no ticket row: not temporary, the cell fails at once with its code
  f.store.run("DELETE FROM web_external_budgets WHERE provider='gemini' AND stage='text' AND phase='draft'");
  f.tick(11_000);
  const refused = r.claim()!;
  await r.run(refused, signal());
  assert.deepEqual(
    [unit(refused.rehearsal!.seq).status, unit(refused.rehearsal!.seq).error_code],
    ['failed', 'WEB_PROVIDER_CAPACITY_MISSING'],
  );
  assert.equal(f.sent.length, 0, 'nothing was sent');
  const detail = f.chars.rehearsalDetail(f.auth, CHARACTER, runId);
  assert.equal(detail.columns[0]!.cells[0]!.errorCode, 'WEB_PROVIDER_CAPACITY_MISSING');
  assert.equal(detail.columns[0]!.counts.failed, 1);
  assert.equal(detail.columns[0]!.counts.codes.WEB_PROVIDER_CAPACITY_MISSING, 1);
});

// ---- the draft model of a 单次预演 ---------------------------------------------------------------------------------

const attemptsOf = (f: ReturnType<typeof fixture>, previewId: string) =>
  f.store.all<{
    phase: string;
    model: string;
    state: string;
    held_micros: number;
    charged_micros: number | null;
    shared_settled: number;
  }>(
    'SELECT phase,model,state,held_micros,charged_micros,shared_settled FROM web_character_preview_attempts WHERE preview_id=? ORDER BY phase',
    previewId,
  );
const previewOf = (f: ReturnType<typeof fixture>, previewId: string) =>
  f.store.get<{ status: string; evidence_kind: string; error_code: string | null; result_json: string | null }>(
    'SELECT status,evidence_kind,error_code,result_json FROM admin_previews WHERE id=?',
    previewId,
  )!;
const spentOf = (f: ReturnType<typeof fixture>, provider: string) =>
  f.store.get<{ held_micros: number; spent_micros: number }>(
    'SELECT held_micros,spent_micros FROM web_provider_spending WHERE provider=?',
    provider,
  )!;

test('a 单次预演 on another draft model: the model reaches the run, is reserved before the send, and is never publish proof', async (t) => {
  const f = fixture(t);
  // The default is what it always was: DeepSeek, publish proof, nothing frozen.
  const plain = f.single();
  assert.equal(previewOf(f, plain.previewId).evidence_kind, 'deepseek');
  assert.equal(f.store.get('SELECT 1 FROM web_preview_draft_models WHERE preview_id=?', plain.previewId), undefined);
  await drain(f);
  assert.equal(previewOf(f, plain.previewId).status, 'succeeded');
  assert.deepEqual([...new Set(f.sent.map((s) => s.provider))], ['deepseek']);
  assert.equal(JSON.parse(previewOf(f, plain.previewId).result_json!).provider, 'deepseek');
  const before = f.sent.length;

  const chosen = f.single({ model: 'gemini' });
  assert.equal(previewOf(f, chosen.previewId).evidence_kind, 'fixture', 'the publish gate only takes a DeepSeek proof');
  assert.equal(
    f.store.get<{ model_key: string }>(
      'SELECT model_key FROM web_preview_draft_models WHERE preview_id=?',
      chosen.previewId,
    )?.model_key,
    'gemini',
  );
  f.events.length = 0;
  await drain(f);
  const row = previewOf(f, chosen.previewId);
  assert.equal(row.status, 'succeeded');
  const result = JSON.parse(row.result_json!);
  assert.deepEqual([result.provider, result.model], ['gemini', 'gemini-3.8-flash']);
  // The draft went to Gemini, the review stays with the house reviewer, and each was reserved before it was sent.
  assert.deepEqual(
    f.sent.slice(before).map((s) => `${s.provider}:${s.tool}`),
    ['gemini:draft', 'deepseek:review'],
  );
  assert.deepEqual(
    f.events.map((e) => e.split(':').slice(0, 2).join(':')),
    ['reserve:undefined', 'fetch:gemini', 'reserve:undefined', 'fetch:deepseek'],
  );
  assert.deepEqual(
    attemptsOf(f, chosen.previewId).map((a) => [a.phase, a.model, a.state, a.shared_settled]),
    [
      ['draft', 'gemini-3.8-flash', 'known', 1],
      ['review', 'deepseek-v4-pro', 'known', 1],
    ],
  );
  // Gemini's own spending was held and settled, and its capacity ticket given back.
  assert.ok(spentOf(f, 'gemini').spent_micros > 0);
  assert.equal(spentOf(f, 'gemini').held_micros, 0);
  assert.equal(
    f.store.get<{ reserved: number }>(
      "SELECT reserved FROM web_external_budgets WHERE provider='gemini' AND stage='text' AND phase='draft'",
    )!.reserved,
    0,
  );
  // The same request id with another model is another request.
  assert.throws(() => f.single({ requestId: 'single-0002', model: 'xai' }), /IDEMPOTENCY_CONFLICT/);
});

test('the preview read says which 预演 publish can take as proof: the default model yes, another model no', async (t) => {
  const f = fixture(t);
  const plain = f.single();
  const chosen = f.single({ model: 'gemini' });
  // the answer to the queue request already carries it
  assert.equal(plain.publishProof, true);
  assert.equal(chosen.publishProof, false);
  await drain(f);
  // and so does the read the 发布 list is built from, finished or not
  const read = f.chars.detail(f.auth, CHARACTER).previews;
  const proofOf = (id: string) => read.find((p) => p.previewId === id)?.publishProof;
  assert.equal(proofOf(plain.previewId), true);
  assert.equal(proofOf(chosen.previewId), false);
  // it is the same fact the publish gate reads
  for (const job of read) assert.equal(job.publishProof, previewOf(f, job.previewId).evidence_kind === 'deepseek');
});

test('a 单次预演 refuses a model that is not a choice before anything is queued', (t) => {
  const f = fixture(t);
  const count = () => f.store.get<{ n: number }>('SELECT count(*) n FROM admin_previews')!.n;
  assert.throws(() => f.single({ model: 'anthropic@claude-x-v7' }), /PREVIEW_MODEL_UNAVAILABLE/, 'no test key');
  assert.throws(() => f.single({ model: 'gemini-v8' }), /INVALID_PREVIEW_MODEL/, 'a 新 column is not a 单次预演 model');
  assert.throws(() => f.single({ model: 'gemini-v8p' }), /INVALID_PREVIEW_MODEL/);
  assert.throws(() => f.single({ model: 'nonsense' }), /INVALID_PREVIEW_MODEL/);
  assert.throws(() => f.single({ model: 7 }), /INVALID_PREVIEW_MODEL/);
  f.store.run("DELETE FROM web_external_budgets WHERE provider='xai'");
  assert.throws(() => f.single({ model: 'xai' }), /PREVIEW_MODEL_UNAVAILABLE/, 'no capacity ticket for it');
  assert.equal(count(), 0);
  // DeepSeek asked for by name is the default: no row, still proof.
  const named = f.single({ model: 'deepseek' });
  assert.equal(previewOf(f, named.previewId).evidence_kind, 'deepseek');
  assert.equal(f.store.get('SELECT 1 FROM web_preview_draft_models'), undefined);
});

test('a draft that may have been sent on the chosen model ends UNKNOWN: kept reserved, never sent again', async (t) => {
  const f = fixture(t);
  const chosen = f.single({ model: 'gemini' });
  f.behaviour.unknown = { provider: 'gemini', turn: 1 };
  await drain(f);
  assert.deepEqual(
    [previewOf(f, chosen.previewId).status, previewOf(f, chosen.previewId).error_code],
    ['failed', 'PREVIEW_CALL_UNKNOWN'],
  );
  assert.deepEqual(
    attemptsOf(f, chosen.previewId).map((a) => [a.phase, a.state]),
    [['draft', 'unknown']],
  );
  const held = spentOf(f, 'gemini').held_micros;
  assert.ok(held > 0, 'the reservation is kept');
  const sent = f.sent.length;
  f.behaviour.unknown = null;
  f.tick(700_000);
  await drain(f);
  assert.equal(f.sent.length, sent, 'it is never sent again');
  assert.equal(spentOf(f, 'gemini').held_micros, held, 'and never released');
});

test("a 单次预演 on the owner's own test key (Claude) holds and charges nothing, and the review is still paid", async (t) => {
  const f = fixture(t);
  Object.assign(f.store, { rehearsalTestModels: { anthropic: [{ id: 'claude-x', name: 'Claude X' }] } });
  const chosen = f.single({ model: 'anthropic@claude-x-v7' });
  f.events.length = 0;
  await drain(f);
  const row = previewOf(f, chosen.previewId);
  assert.equal(row.status, 'succeeded');
  assert.deepEqual(
    [JSON.parse(row.result_json!).provider, JSON.parse(row.result_json!).model],
    ['anthropic', 'claude-x'],
  );
  const [draft, review] = attemptsOf(f, chosen.previewId);
  assert.deepEqual(
    [draft!.phase, draft!.model, draft!.held_micros, draft!.charged_micros, draft!.shared_settled],
    ['draft', 'claude-x', 1, 0, 1],
  );
  assert.ok(review!.charged_micros! > 0, 'the house reviewer is paid from the shared budget');
  // Only the review was reserved in the shared budget.
  assert.deepEqual(
    f.events.map((e) => e.split(':').slice(0, 2).join(':')),
    ['fetch:anthropic', 'reserve:undefined', 'fetch:deepseek'],
  );
  assert.equal(f.store.get('SELECT 1 FROM web_provider_spending WHERE provider=?', 'anthropic'), undefined);
});

test("an UNKNOWN call on the owner's own test key took no ticket: it is not marked, frees nothing and the heal leaves it", async (t) => {
  for (const where of ['single', 'rehearsal'] as const) {
    const f = fixture(t);
    Object.assign(f.store, { rehearsalTestModels: { anthropic: [{ id: 'claude-x', name: 'Claude X' }] } });
    const tickets = () => f.store.all('SELECT provider,stage,phase,reserved FROM web_external_budgets ORDER BY 1,2,3');
    const before = JSON.stringify(tickets());
    if (where === 'single') f.single({ model: 'anthropic@claude-x-v7' });
    else f.start({ models: ['anthropic@claude-x-v7'] });
    f.behaviour.unknown = { provider: 'anthropic', turn: 1 };
    await drain(f);
    const row =
      where === 'single'
        ? f.store.get<{ state: string; output_hash: string | null }>(
            "SELECT state,output_hash FROM web_character_preview_attempts WHERE phase='draft'",
          )!
        : f.store.get<{ state: string; output_hash: string | null }>(
            "SELECT state,output_hash FROM web_rehearsal_calls WHERE provider='anthropic' AND phase='draft'",
          )!;
    assert.deepEqual([row.state, row.output_hash], ['unknown', null], where);
    assert.equal(JSON.stringify(tickets()), before, `${where}: no ticket was taken or given back`);
    assert.equal(f.runner().healUnknownTickets(), 0, where);
    assert.equal(JSON.stringify(tickets()), before);
  }
});
