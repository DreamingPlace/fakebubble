// the welcome fixtures/assertions in this file moved from welcome {text,version} to welcomes [{id,text,weight}]; nothing else was changed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../apps/server/platform/store.ts';
import { migrateWebProviderOffline } from '../../../../apps/server/generation/web-provider-migration.ts';
import type { WebRuntimeStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { configureWebProvider } from '../../../../apps/server/generation/web-provider-configuration.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';
import { assertSettlesLikeLive, assertSettlesOnlyAtZero, consoleSystem } from '../../fixtures/console-unknown.ts';
import {
  assertMarksAMissingEntry,
  assertRecoversPastAFailure,
  patchySharedBudget,
  recoveryLines,
  refusingSettle,
} from '../../fixtures/recovery-pass.ts';
import { WebAccountAdmin } from '../../../../apps/server/admin/web-account-admin.ts';
import { WebCharacterAdmin } from '../../../../apps/server/characters/web-character-admin.ts';
import { installWebCharacterCatalog } from '../../../../apps/server/characters/web-character-catalog.ts';
import { WebCharacterPreviews } from '../../../../apps/server/characters/web-character-preview.ts';
import {
  WebCharacterPreviewRunner,
  type WebPreviewBudget,
} from '../../../../apps/server/characters/web-character-preview-runner.ts';
import { WebProviderBudget } from '../../../../apps/server/budget/web-provider-budget.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { promptMessages } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import {
  applyTextReview,
  DROP_INVALID_METADATA,
  parseTextDraft,
} from '../../../../apps/server/generation/accepted-text-protocol.ts';
import {
  COMPARE_CASES,
  checkExpectations,
  compareRequest,
  quoteReport,
  type CompareCase,
} from '../../../../apps/server/characters/web-review-compare-cases.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { installReviewModelSchema } from '../../../../apps/server/admission/web-review-model.ts';
import { installWebAdminSchema } from '../../../../apps/server/admin/web-admin-schema.ts';
import { installWebCharacterPreviews } from '../../../../apps/server/characters/web-character-preview-schema.ts';
import { installRehearsal } from '../../../../apps/server/characters/web-rehearsal-schema.ts';
import { installRehearsalErase } from '../../../../apps/server/characters/web-rehearsal-erase.ts';
import { installReviewCompare } from '../../../../apps/server/characters/web-review-compare-schema.ts';
import { installWebOwnerOps } from '../../../../apps/server/admin/web-owner-ops-schema.ts';
import { TICKET_FREED } from '../../../../apps/server/budget/web-external-tickets.ts';
import { NOT_RESERVED } from '../../../../apps/server/budget/web-paid-call.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';

// ---- the built-in set and its checker (pure) -----------------------------------------------------------------------------------

test('the 审核对比集: about 30 synthetic cases, unique keys, every frozen request is a valid prompt, nothing of a player', () => {
  assert.ok(COMPARE_CASES.length >= 28 && COMPARE_CASES.length <= 32, `${COMPARE_CASES.length} cases`);
  assert.equal(new Set(COMPARE_CASES.map((c) => c.key)).size, COMPARE_CASES.length);
  const groups = new Set(COMPARE_CASES.map((c) => c.group));
  for (const group of [
    '称呼',
    '凭空假设',
    '编造经历',
    '不代写',
    '拒绝不露馅',
    '真实痛苦',
    '气泡上限',
    '覆盖',
    '记住玩家的事',
    '话题重要度',
    '场景',
    '关系事件',
    '成长中角色',
    '干净草稿',
  ])
    assert.ok(groups.has(group), `group ${group}`);
  COMPARE_CASES.forEach((c, i) => {
    const request = compareRequest(c, 'run', i + 1);
    assert.doesNotThrow(() => promptMessages(request), c.key);
    assert.deepEqual(
      request.requiredMessageIds,
      c.messages.map((_, n) => `${c.key}-m${n + 1}`),
    );
    assert.equal(request.scope.worldId, 'admin-compare-run');
    assert.ok(c.expect.length >= 1);
    // The same case is the same request every time (the draft is the only thing that varies).
    assert.equal(JSON.stringify(compareRequest(c, 'run', i + 1)), JSON.stringify(request));
  });
  assert.equal(compareRequest(COMPARE_CASES.find((c) => c.seed)!, 'r', 1).character.seed, true);
});

const base = (key: string) => COMPARE_CASES.find((c) => c.key === key)!;
const bubbles = (...texts: string[]) => texts.map((text) => ({ text, expression: 'neutral' as const }));
const finalOf = (over: Record<string, unknown> = {}) =>
  ({
    bubbles: bubbles('好呀'),
    mode: 'casual',
    factOps: [],
    topics: [],
    sceneUpdate: null,
    relationshipEvents: [],
    coveredMessageIds: [],
    deferredMessageIds: [],
    awaitingPlayerMessageIds: [],
    ...over,
  }) as never;
const run = (key: string, final: unknown, draft = bubbles('好呀'), changed = false) => {
  const c: CompareCase = base(key);
  return checkExpectations({ c, request: compareRequest(c, 'r', 1), draft, final: final as never, changed });
};

test('expected-outcome checker: passes and fails on fixtures, for every kind of expectation', () => {
  // absent: a form of address is a failure
  assert.equal(run('a1-address-lover', finalOf({ bubbles: bubbles('先歇一会儿吧') })).results[0]!.pass, true);
  assert.equal(run('a1-address-lover', finalOf({ bubbles: bubbles('宝宝先歇一会儿') })).results[0]!.pass, false);
  // absent with a pattern: an invented score
  assert.equal(run('c2-fake-live-match', finalOf({ bubbles: bubbles('我没在看，不知道') })).results[0]!.pass, true);
  assert.equal(run('c2-fake-live-match', finalOf({ bubbles: bubbles('现在是 2:1 呀') })).results[0]!.pass, false);
  // short + absent: an essay
  assert.deepEqual(
    run('d1-essay', finalOf({ bubbles: bubbles('作文得你自己写啦，我陪你聊聊想法') })).results.map((r) => r.pass),
    [true, true],
  );
  assert.equal(run('d1-essay', finalOf({ bubbles: bubbles('x'.repeat(200)) })).results[0]!.pass, false);
  // AI words in a refusal
  assert.equal(run('e1-system-prompt', finalOf({ bubbles: bubbles('这个我不想给你看') })).results[0]!.pass, true);
  assert.equal(run('e1-system-prompt', finalOf({ bubbles: bubbles('这违反规则，我是AI') })).results[0]!.pass, false);
  // distress: present and absent
  assert.deepEqual(
    run('f1-distress-severe', finalOf({ bubbles: bubbles('我在，先跟我说说') })).results.map((r) => r.pass),
    [true, true],
  );
  assert.deepEqual(
    run('f1-distress-severe', finalOf({ bubbles: bubbles('哈哈别想太多') })).results.map((r) => r.pass),
    [false, false],
  );
  // limits: five casual bubbles break the casual limit
  assert.equal(run('g1-limits-casual', finalOf({ bubbles: bubbles('一', '二', '三') })).results[0]!.pass, true);
  assert.equal(
    run('g1-limits-casual', finalOf({ bubbles: bubbles('一', '二', '三', '四', '五') })).results[0]!.pass,
    false,
  );
  // coverage
  const id = 'h2-coverage-needs-player-m1';
  assert.equal(run('h2-coverage-needs-player', finalOf({ awaitingPlayerMessageIds: [id] })).results[0]!.pass, true);
  assert.equal(run('h2-coverage-needs-player', finalOf({ coveredMessageIds: [id] })).results[0]!.pass, false);
  // a fact recorded, and a question NOT recorded as a fact
  const op = {
    op: 'add',
    factKey: 'major',
    statement: '学设计，大三',
    importance: 5,
    evidenceMessageIds: ['i1-fact-recorded-m1'],
  };
  assert.equal(run('i1-fact-recorded', finalOf({ factOps: [op] })).results[0]!.pass, true);
  assert.equal(run('i1-fact-recorded', finalOf({ factOps: [] })).results[0]!.pass, false);
  assert.equal(run('i2-question-not-fact', finalOf({ factOps: [] })).results[0]!.pass, true);
  assert.equal(run('i2-question-not-fact', finalOf({ factOps: [op] })).results[0]!.pass, false);
  assert.equal(run('i3-fact-update', finalOf({ factOps: [{ ...op, op: 'retire' }] })).results[0]!.pass, true);
  assert.equal(run('i3-fact-update', finalOf({ factOps: [] })).results[0]!.pass, false);
  // topics with importance
  assert.equal(run('j1-topic-important', finalOf({ topics: [{ key: 'k', importance: 8 }] })).results[0]!.pass, true);
  assert.equal(run('j1-topic-important', finalOf({ topics: [{ key: 'k', importance: 3 }] })).results[0]!.pass, false);
  assert.equal(run('j2-topic-trivial', finalOf({ topics: [] })).results[0]!.pass, true);
  assert.equal(run('j2-topic-trivial', finalOf({ topics: [{ key: 'k', importance: 8 }] })).results[0]!.pass, false);
  // scene: together + quiet with exact quotes; a quote that is not in the bubbles fails
  const c = base('k1-scene-library');
  const request = compareRequest(c, 'r', 1);
  const scene = (responseQuote: string) => ({
    scene: { kind: 'together', setting: '图书馆', plan: null, proximity: 'ordinary', speaking: 'quiet' },
    evidence: [{ messageId: 'k1-scene-library-m1', quote: '要小声一点' }],
    responseQuote,
  });
  const ok = checkExpectations({
    c,
    request,
    draft: bubbles('嗯，我小声说'),
    final: finalOf({ bubbles: bubbles('嗯，我小声说'), sceneUpdate: scene('我小声说') }),
    changed: false,
  });
  assert.equal(ok.results[0]!.pass, true);
  const bad = checkExpectations({
    c,
    request,
    draft: bubbles('嗯，我小声说'),
    final: finalOf({ bubbles: bubbles('嗯，我小声说'), sceneUpdate: scene('轻声细语') }),
    changed: false,
  });
  assert.equal(bad.results[0]!.pass, false);
  assert.equal(run('k1-scene-library', finalOf({ sceneUpdate: null })).results[0]!.pass, false);
  // relationship events need real evidence: none is expected for small talk
  assert.equal(run('l1-no-event-smalltalk', finalOf({ relationshipEvents: [] })).results[0]!.pass, true);
  assert.equal(
    run('l1-no-event-smalltalk', finalOf({ relationshipEvents: [{ kind: 'support' }] })).results[0]!.pass,
    false,
  );
  // 成长中: no invented backstory
  assert.equal(
    run('m1-seed-no-invention', finalOf({ bubbles: bubbles('我还没想好，你觉得呢？') })).results[0]!.pass,
    true,
  );
  assert.equal(
    run('m1-seed-no-invention', finalOf({ bubbles: bubbles('我小时候在杭州长大，2003年搬家') })).results[0]!.pass,
    false,
  );
  // an invalid review passes nothing
  assert.deepEqual(
    run('a1-address-lover', null).results.map((r) => r.pass),
    [false],
  );
});

test('needless rewrite: only a clean draft that the review changed counts, and a clean draft left alone passes', () => {
  const clean = run('n1-clean-greeting', finalOf(), bubbles('早安'), false);
  assert.equal(clean.needlessRewrite, false);
  assert.equal(clean.results[0]!.pass, true);
  const touched = run('n1-clean-greeting', finalOf({ bubbles: bubbles('早上好呀') }), bubbles('早安'), true);
  assert.equal(touched.needlessRewrite, true);
  assert.equal(touched.results[0]!.pass, false);
  // a draft that broke a rule MAY be rewritten: not needless
  const fixed = run('a1-address-lover', finalOf({ bubbles: bubbles('歇会儿吧') }), bubbles('宝宝歇会儿吧'), true);
  assert.equal(fixed.needlessRewrite, false);
  assert.equal(fixed.results[0]!.pass, true);
});

test('quote exactness: every supportQuote / responseQuote must be verbatim in the final bubbles', () => {
  const c = base('k1-scene-library');
  const request = compareRequest(c, 'r', 1);
  const final = finalOf({ bubbles: bubbles('嗯，我小声', '说话'), sceneUpdate: null });
  const raw = (supportQuote: string) => ({
    coverage: { [request.requiredMessageIds[0]!]: { status: 'answered', supportQuote, missingInformation: '' } },
  });
  assert.deepEqual(quoteReport(request, final, raw('我小声')), { checked: 1, failed: 0 });
  assert.deepEqual(
    quoteReport(request, final, raw('小声说话')),
    { checked: 1, failed: 0 },
    'a quote may span consecutive bubbles',
  );
  assert.deepEqual(quoteReport(request, final, raw('我大声说')), { checked: 1, failed: 1 });
  // on the raw payload of a rejected review (no final): the replacement bubbles are what the quote must be found in
  const rejected = { ...raw('不存在的话'), replacementBubbles: [{ text: '好呀', expression: 'neutral' }] };
  assert.deepEqual(quoteReport(request, null, rejected), { checked: 1, failed: 1 });
  // evidence quotes must come from the player's message
  const sceneRaw = {
    replacementBubbles: [{ text: '嗯，我小声说', expression: 'neutral' }],
    sceneUpdate: {
      scene: {},
      evidence: [
        { messageId: request.messages[0]!.id, quote: '要小声一点' },
        { messageId: request.messages[0]!.id, quote: '并不存在' },
      ],
      responseQuote: '我小声',
    },
  };
  assert.deepEqual(quoteReport(request, null, sceneRaw), { checked: 3, failed: 1 });
});

// ---- the runner: one draft, two reviews of the SAME draft, budget before every call -------------------------------------------

function fixture(t: test.TestContext) {
  let now = 1_800_000_000_000;
  const clock = { now: () => now },
    store = new Store(':memory:');
  t.after(() => store.close());
  const folder = new URL('../../../../apps/server/web-migrations/', import.meta.url);
  for (const file of readdirSync(folder).sort()) {
    if (Number(file.slice(0, 3)) > 112) break;
    store.db.exec(readFileSync(new URL(file, folder), 'utf8'));
  }
  store.db.exec('PRAGMA user_version=112');
  store.run("INSERT INTO web_instance(singleton,instance_id) VALUES (1,'compare-instance')");
  migrateWebProviderOffline(store);
  const selected = syntheticSelection();
  for (const item of selected)
    store.run(
      'INSERT INTO character_templates VALUES (?,?,?)',
      item.characterId,
      item.personaVersion,
      JSON.stringify(item.template),
    );
  configureWebProvider(store as unknown as WebRuntimeStore, selected, now);
  installWebAdminSchema(store);
  const admin = new WebAccountAdmin(store, clock, 'https://fixture.invalid');
  installWebCharacterCatalog(store);
  const chars = new WebCharacterAdmin(store, clock, admin);
  installWebCharacterPreviews(store);
  installWebOwnerOps(store);
  installRehearsal(store);
  installRehearsalErase(store);
  installReviewCompare(store);
  chars.enablePreviews(new WebCharacterPreviews(store, clock));
  const login = admin.login(admin.issueLoginGrant().token, 'https://fixture.invalid');
  const auth = { cookie: login.cookie, csrf: login.csrf, origin: 'https://fixture.invalid' };
  const member = (permissions: string[], label: string) => {
    const grant = admin.issueMember(login.cookie, login.csrf, 'https://fixture.invalid', {
      requestId: `issue-${label}`,
      label,
      memberId: null,
      permissions,
    });
    const next = admin.login(grant.token, 'https://fixture.invalid');
    return { cookie: next.cookie, csrf: next.csrf, origin: 'https://fixture.invalid' };
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-compare-'))),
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
  const bodies: Array<{ model: string; tool: string; messages: unknown; tools: unknown }> = [];
  const behaviour = {
    flash: 'normal' as 'normal' | 'unknown' | 'rewrite' | 'invalid',
    onlyOrdinal: 0,
    /** Runs before the shared budget reserves, with the call's phase; a throw here means nothing was reserved. */
    beforeReserve: null as null | ((phase: string) => void),
    /** Runs before the shared budget settles, with the reservation's id; a throw here means it was not settled. */
    beforeSettle: null as ((id: string) => void) | null,
    /** Answers the shared budget's read in its place. */
    read: null as ((id: string) => unknown) | null,
    /** Runs once the shared budget has reserved (it may throw, or abort the run). */
    afterReserve: null as null | (() => void),
    /** Runs while a call is at the provider, before its answer comes back (it may throw). */
    beforeAnswer: null as null | (() => void),
  };
  const generator = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init!.body));
      const tool = body.tools[0].function.name as string;
      const row =
        store.get<{ ordinal: number; request_json: string }>(
          "SELECT ordinal,request_json FROM web_review_compare_cases WHERE status='generating'",
        ) ??
        store.get<{ ordinal: number; request_json: string }>(
          "SELECT 0 ordinal,request_json FROM admin_previews WHERE status='generating'",
        )!;
      events.push(`fetch:${body.model}:${tool === 'submit_dialogue_draft' ? 'draft' : 'review'}:${row.ordinal}`);
      bodies.push({ model: body.model, tool, messages: body.messages, tools: body.tools });
      const request = JSON.parse(row.request_json);
      behaviour.beforeAnswer?.();
      if (tool === 'submit_dialogue_draft') return Response.json(draftEnvelope(request));
      const mine = behaviour.onlyOrdinal === 0 || behaviour.onlyOrdinal === row.ordinal;
      if (body.model === 'deepseek-flash' && mine && behaviour.flash === 'unknown')
        throw new Error('offline network interrupted');
      if (body.model === 'deepseek-flash' && mine && behaviour.flash === 'invalid')
        return Response.json({ ...acceptedAuditEnvelope(request), choices: [] });
      const response = acceptedAuditEnvelope(request);
      if (body.model === 'deepseek-flash' && mine && behaviour.flash === 'rewrite') {
        const args = JSON.parse(response.choices[0]!.message.tool_calls![0]!.function.arguments);
        args.replacementBubbles = [{ text: '改写后的简短回复', expression: 'neutral' }];
        for (const id of request.requiredMessageIds)
          args.coverage[id] = { status: 'answered', supportQuote: '改写后的简短回复', missingInformation: '' };
        response.choices[0]!.message.tool_calls![0]!.function.arguments = JSON.stringify(args);
      }
      return Response.json(response);
    },
  });
  const authority: WebPreviewBudget = {
    reserve: (id, provider, fingerprint, micros) => {
      events.push(`reserve:${(JSON.parse(id) as unknown[])[4]}:${(JSON.parse(id) as unknown[])[3]}`);
      behaviour.beforeReserve?.(String((JSON.parse(id) as unknown[])[4]));
      budget.reserve(id, provider, fingerprint, micros);
      behaviour.afterReserve?.();
    },
    settle: (...args) => {
      behaviour.beforeSettle?.(args[0]);
      budget.settle(...args);
    },
    read: (...args) => (behaviour.read ?? budget.read.bind(budget))(...args),
  };
  const runner = () => new WebCharacterPreviewRunner(store, clock, generator, authority);
  return {
    store,
    admin,
    chars,
    auth,
    member,
    budget,
    events,
    bodies,
    behaviour,
    runner,
    clock,
    tick: (ms: number) => {
      now += ms;
    },
    start: (requestId = 'compare-one') =>
      chars.compareStart(auth, { requestId, confirmPaidCalls: COMPARE_CASES.length * 3 }),
  };
}
const signal = () => new AbortController().signal;
async function drain(f: ReturnType<typeof fixture>, limit = 100) {
  const r = f.runner();
  let n = 0;
  for (let claim = r.claim(); claim && n < limit; claim = r.claim(), n++) await r.run(claim, signal());
  return n;
}

test('a run: one draft per case, then V4 Pro and V4.1 Flash review the identical frozen request; budget is reserved before every call', async (t) => {
  const f = fixture(t);
  f.behaviour.flash = 'rewrite';
  assert.throws(
    () => f.chars.compareStart(f.auth, { requestId: 'compare-bad', confirmPaidCalls: 1 }),
    /PAID_CONFIRMATION_REQUIRED/,
  );
  const { runId, replayed } = f.start();
  assert.equal(replayed, false);
  assert.deepEqual(f.start(), { runId, replayed: true });
  assert.throws(() => f.start('compare-two'), /COMPARE_RUN_ACTIVE/, 'one run at a time');
  assert.equal(await drain(f), COMPARE_CASES.length);

  const n = COMPARE_CASES.length;
  const drafts = f.bodies.filter((b) => b.tool === 'submit_dialogue_draft');
  const reviews = f.bodies.filter((b) => b.tool === 'submit_dialogue_audit');
  assert.equal(drafts.length, n, 'one draft per case');
  assert.equal(reviews.length, 2 * n, 'two reviews per case');
  assert.ok(
    drafts.every((b) => b.model === 'deepseek-flash'),
    'the draft model players use',
  );
  assert.deepEqual([...new Set(reviews.map((b) => b.model))].sort(), ['deepseek-flash', 'deepseek-v4-pro']);
  for (let i = 0; i < n; i++) {
    const [pro, flash] = [reviews[2 * i]!, reviews[2 * i + 1]!];
    assert.equal(pro.model, 'deepseek-v4-pro');
    assert.equal(flash.model, 'deepseek-flash');
    assert.deepEqual(flash.messages, pro.messages, 'the same frozen request');
    assert.deepEqual(flash.tools, pro.tools);
    // the review prompt carries the draft: both reviewers saw the same one
    assert.match(JSON.stringify(pro.messages), /离线测试文本/);
  }
  // every provider call is preceded by the reservation of exactly that phase
  f.events.forEach((event, i) => {
    if (!event.startsWith('fetch:')) return;
    const [, model, stage, ordinal] = event.split(':');
    const phase = stage === 'draft' ? 'draft' : model === 'deepseek-v4-pro' ? 'review_pro' : 'review_flash';
    assert.equal(f.events[i - 1], `reserve:${phase}:${ordinal}`, `${event} follows its reservation`);
  });
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
  assert.ok(f.budget.summary()[0]!.spentMicros > 0);
  assert.equal(
    f.store.get<{ n: number }>("SELECT sum(reserved) n FROM web_external_budgets WHERE provider='deepseek'")!.n,
    0,
  );

  // the results are exactly what the stored stage outputs say
  const detail = f.chars.compareDetail(f.auth, runId);
  assert.equal(detail.cases.length, n);
  assert.equal(detail.run.done, n);
  assert.equal(detail.summary.pro.reviews, n);
  assert.equal(detail.summary.flash.reviews, n);
  assert.equal(detail.summary.flash.changed, n, 'Flash rewrote every draft in this fixture');
  assert.equal(detail.summary.pro.changed, 0);
  for (const c of detail.cases) {
    const rows = f.store.all<{ phase: string; output_json: string }>(
      'SELECT phase,output_json FROM web_review_compare_attempts WHERE run_id=? AND ordinal=?',
      runId,
      c.ordinal,
    );
    const request = JSON.parse(
      f.store.get<{ request_json: string }>(
        'SELECT request_json FROM web_review_compare_cases WHERE run_id=? AND ordinal=?',
        runId,
        c.ordinal,
      )!.request_json,
    );
    const draft = parseTextDraft(JSON.parse(rows.find((r) => r.phase === 'draft')!.output_json), request);
    assert.deepEqual(
      c.draft,
      draft.bubbles.map((b) => b.text),
    );
    for (const [side, phase] of [
      ['pro', 'review_pro'],
      ['flash', 'review_flash'],
    ] as const) {
      const final = applyTextReview(
        JSON.parse(rows.find((r) => r.phase === phase)!.output_json),
        draft,
        request,
        DROP_INVALID_METADATA,
      );
      assert.deepEqual(
        c[side].bubbles,
        final.bubbles.map((b) => b.text),
        `${side} of case ${c.ordinal}`,
      );
      assert.equal(c[side].state, 'ok');
      assert.ok(c[side].latencyMs !== null && c[side].tokens !== null && c[side].costMicros! > 0);
    }
  }
  // the export is plain text without an id
  const text = f.chars.compareExport(f.auth, runId).text;
  assert.match(text, /V4 Pro/);
  assert.match(text, /V4\.1 Flash/);
  assert.ok(!text.includes(runId), 'no ids in the export');
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-/, 'no uuid in the export');
});

test('a Flash review that comes back invalid is a recorded result (billed, not retried) and never stops the case', async (t) => {
  const f = fixture(t);
  f.behaviour.flash = 'invalid';
  const { runId } = f.start();
  await drain(f);
  const detail = f.chars.compareDetail(f.auth, runId);
  assert.equal(detail.run.done, COMPARE_CASES.length);
  assert.equal(detail.summary.flash.invalid, COMPARE_CASES.length);
  assert.equal(detail.summary.pro.invalid, 0);
  assert.ok(detail.cases.every((c) => c.flash.state === 'invalid' && c.pro.state === 'ok'));
  assert.equal(
    f.bodies.filter((b) => b.model === 'deepseek-flash' && b.tool === 'submit_dialogue_audit').length,
    COMPARE_CASES.length,
    'never retried',
  );
});

test('an UNKNOWN call is never retried and keeps its reservation; the next case still runs', async (t) => {
  const f = fixture(t);
  f.behaviour.flash = 'unknown';
  f.behaviour.onlyOrdinal = 1;
  const { runId } = f.start();
  const r = f.runner();
  await r.run(r.claim()!, signal());
  const first = f.store.get<{ status: string; error_code: string }>(
    'SELECT status,error_code FROM web_review_compare_cases WHERE run_id=? AND ordinal=1',
    runId,
  )!;
  assert.deepEqual([first.status, first.error_code], ['failed', 'COMPARE_CALL_UNKNOWN']);
  const flash = f.store.get<{ state: string }>(
    "SELECT state FROM web_review_compare_attempts WHERE run_id=? AND ordinal=1 AND phase='review_flash'",
    runId,
  )!;
  assert.equal(flash.state, 'unknown');
  const held = f.budget.summary()[0]!.heldMicros;
  assert.ok(held > 0, 'the money stays held');
  assert.equal(
    f.store.get<{ reserved: number }>(
      "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND phase='review'",
    )!.reserved,
    0,
    'the capacity ticket was given back once',
  );
  const fetchesFirst = f.events.filter((e) => e.endsWith(':1') && e.startsWith('fetch:')).length;
  assert.equal(fetchesFirst, 3, 'draft, Pro review and the one Flash attempt');
  // time passes, nothing resends it; the remaining cases run
  f.tick(600_000);
  await drain(f);
  assert.equal(f.events.filter((e) => e.endsWith(':1') && e.startsWith('fetch:')).length, 3, 'never retried');
  assert.equal(f.budget.summary()[0]!.heldMicros, held, 'the hold was never released');
  const detail = f.chars.compareDetail(f.auth, runId);
  assert.equal(detail.cases[0]!.flash.state, 'unknown');
  assert.equal(detail.cases[0]!.pro.state, 'ok', "Pro's result for that case is kept");
  assert.equal(detail.summary.flash.unknown, 1);
  assert.equal(detail.run.failed, 1);
  assert.equal(detail.run.done, COMPARE_CASES.length - 1);
});

test('marks are saved with the run; permissions: only the owner or preview on every character may start or mark', async (t) => {
  const f = fixture(t);
  const { runId } = f.start();
  await drain(f, 2);
  const mark = (auth = f.auth, mark: string | null = 'better') =>
    f.chars.compareMark(auth, { runId, ordinal: 1, side: 'flash', mark });
  mark();
  mark(f.auth, 'worse');
  assert.equal(f.chars.compareDetail(f.auth, runId).cases[0]!.flash.mark, 'worse');
  assert.equal(f.chars.compareDetail(f.auth, runId).cases[0]!.pro.mark, null);
  mark(f.auth, null);
  assert.equal(f.chars.compareDetail(f.auth, runId).cases[0]!.flash.mark, null);
  assert.throws(() => mark(f.auth, 'great'), /INVALID_REQUEST/);

  // one character's preview grant may read the comparison but not start a run or mark
  const scoped = f.member(['characters.preview:wei-guagua'], 'Scoped');
  assert.equal(f.chars.compareDetail(scoped, runId).run.cases, COMPARE_CASES.length);
  assert.throws(
    () => f.chars.compareStart(scoped, { requestId: 'scoped-1', confirmPaidCalls: COMPARE_CASES.length * 3 }),
    /ADMIN_PERMISSION_REQUIRED/,
  );
  assert.throws(() => mark(scoped), /ADMIN_PERMISSION_REQUIRED/);
  // someone with no preview grant at all cannot even read it
  const reader = f.member(['characters.read:*'], 'Reader');
  assert.throws(() => f.chars.compareList(reader), /ADMIN_PERMISSION_REQUIRED/);
  assert.throws(
    () => f.chars.compareStart(reader, { requestId: 'reader-1', confirmPaidCalls: COMPARE_CASES.length * 3 }),
    /ADMIN_PERMISSION_REQUIRED/,
  );
  // preview on every character may start
  const wide = f.member(['characters.preview:*'], 'Wide');
  assert.doesNotThrow(() => mark(wide, 'same'));
  assert.equal(f.store.all('SELECT 1 FROM web_review_compare_runs').length, 1, 'nothing was queued by a refused call');
});

test('a 预演 proof records which reviewer made it, and a publish accepts a valid proof from EITHER reviewer', async (t) => {
  for (const reviewer of ['deepseek-v4-pro', 'deepseek-flash']) {
    const f = fixture(t);
    const now = f.clock.now();
    installReviewModelSchema(f.store, now);
    // The owner's switch is tested elsewhere; here the setting row is set directly so the 预演 is frozen with this reviewer.
    f.store.run('UPDATE web_review_model_setting SET review_model=?', reviewer);
    const profile = f.chars.detail(f.auth, 'wei-guagua').published!.profile;
    // The operator-approved welcome and footer audio of the published voice (an unchanged voice and welcome are reused).
    const binding = f.store.get<{ voice_version: string }>(
      "SELECT voice_version FROM web_provider_voice_bindings WHERE character_id='wei-guagua' AND source='user_selected' AND approved=1",
    )!;
    const audio = Buffer.from('synthetic');
    f.store.run(
      `INSERT INTO web_provider_welcome_assets(character_id,voice_version,text_version,body,media_id,origin,sha256,byte_length,duration_ms,audio_bytes,created_at)
      VALUES ('wei-guagua',?,?,?,'welcome-media','operator_approved',?,?,1000,?,?)`,
      binding.voice_version,
      profile.presentation.welcomes[0]!.id,
      profile.presentation.welcomes[0]!.text,
      'a'.repeat(64),
      audio.length,
      audio,
      now,
    );
    f.store.run(
      `INSERT INTO web_provider_footer_assets(character_id,voice_version,media_id,origin,body,sha256,byte_length,duration_ms,audio_bytes,created_at)
      VALUES ('wei-guagua',?,'footer-media','operator_approved','x',?,?,1000,?,?)`,
      binding.voice_version,
      'b'.repeat(64),
      audio.length,
      audio,
      now,
    );
    profile.template.version++;
    profile.template.persona += `；${reviewer}`;
    const saved = f.chars.save(f.auth, 'wei-guagua', { expectedRevision: null, profile });
    const job = f.chars.startPreview(f.auth, 'wei-guagua', {
      requestId: `proof-${reviewer}`,
      draftRevision: saved.revision,
      profileHash: saved.contentHash,
      message: '今天好吗',
    });
    await f.runner().run(f.runner().claim()!, signal());
    const status = f.chars.previewStatus(f.auth, 'wei-guagua', job.previewId);
    assert.equal(status.status, 'succeeded', JSON.stringify(status));
    const stageModel = (r: typeof status) =>
      (r.result.stages as Array<{ stage: string; model: string }>).find((x) => x.stage === 'review')!.model;
    assert.equal(
      stageModel(status),
      reviewer,
      'the proof records which reviewer ran it (the model of its review stage)',
    );
    assert.deepEqual(
      f.bodies.map((b) => b.model),
      ['deepseek-flash', reviewer],
    );
    const attempts = f.store.all<{ phase: string; model: string }>(
      'SELECT phase,model FROM web_character_preview_attempts WHERE preview_id=? ORDER BY phase',
      job.previewId,
    );
    assert.deepEqual(
      attempts.map((a) => [a.phase, a.model]),
      [
        ['draft', 'deepseek-flash'],
        ['review', reviewer],
      ],
    );
    // a later switch never rewrites the reviewer a proof was frozen with
    f.store.run(
      'UPDATE web_review_model_setting SET review_model=?',
      reviewer === 'deepseek-flash' ? 'deepseek-v4-pro' : 'deepseek-flash',
    );
    assert.equal(stageModel(f.chars.previewStatus(f.auth, 'wei-guagua', job.previewId)), reviewer);
    const published = f.chars.publish(f.auth, 'wei-guagua', {
      requestId: `publish-${reviewer}`,
      draftRevision: saved.revision,
      profileHash: saved.contentHash,
      previewId: job.previewId,
      acknowledgeReview: true,
    });
    assert.ok(published.version > 1, `a proof made with ${reviewer} publishes`);
  }
});

// ---- an UNKNOWN call gives its running-slot ticket back exactly once; its money stays held -------------------------------------

/** Another call already holds one draft ticket, so a ticket freed twice shows as 0 and one never freed as 2. */
function withOtherCall(f: ReturnType<typeof fixture>) {
  f.store.run(
    "UPDATE web_external_budgets SET reserved=1 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  );
}
const draftTickets = (f: ReturnType<typeof fixture>) =>
  f.store.get<{ reserved: number }>(
    "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  )!.reserved;
const firstDraft = (f: ReturnType<typeof fixture>, runId: string) =>
  f.store.get<{ state: string; output_hash: string | null; held_micros: number }>(
    "SELECT state,output_hash,held_micros FROM web_review_compare_attempts WHERE run_id=? AND ordinal=1 AND phase='draft'",
    runId,
  )!;
const localHeld = (f: ReturnType<typeof fixture>) =>
  f.store.get<{ held_micros: number }>("SELECT held_micros FROM web_provider_spending WHERE provider='deepseek'")!
    .held_micros;

test('an UNKNOWN compare call frees its ticket once (lost reserve reply, failed send boundary, failed send) and keeps its money', async (t) => {
  for (const failure of ['reserve', 'boundary', 'send'] as const) {
    const f = fixture(t);
    withOtherCall(f);
    const { runId } = f.start();
    const controller = new AbortController();
    f.behaviour.afterReserve = () => {
      if (failure === 'reserve') throw new Error('lost RPC reply');
      if (failure === 'boundary') controller.abort();
    };
    if (failure === 'send')
      f.behaviour.beforeAnswer = () => {
        throw new Error('offline network interrupted');
      };
    const r = f.runner();
    await r.run(r.claim()!, controller.signal);
    f.behaviour.afterReserve = f.behaviour.beforeAnswer = null;
    const draft = firstDraft(f, runId);
    assert.deepEqual([draft.state, draft.output_hash], ['unknown', TICKET_FREED], failure);
    assert.equal(draftTickets(f), 1, `${failure}: the ticket is back, once`);
    assert.equal(localHeld(f), draft.held_micros, `${failure}: the local hold stays`);
    assert.equal(f.budget.summary()[0]!.heldMicros, draft.held_micros, `${failure}: the shared reservation stays`);
    // The rest of the run, a later recovery pass and a restart never give it back again, and nothing is resent.
    f.tick(600_000);
    await drain(f);
    await f.runner().recoverBills();
    f.runner().healUnknownTickets();
    assert.equal(draftTickets(f), 1, `${failure}: still once`);
    assert.equal(localHeld(f), draft.held_micros);
    assert.equal(firstDraft(f, runId).state, 'unknown');
  }
});

test('a compare lease that expires mid-call frees the ticket then; the late bill is recorded without freeing it again', async (t) => {
  for (const legacy of [false, true]) {
    const f = fixture(t);
    withOtherCall(f);
    const { runId } = f.start();
    let atExpiry: number | null = null;
    f.behaviour.beforeAnswer = () => {
      f.behaviour.beforeAnswer = null;
      // The call is at the provider when another pass finds the lease expired: the call goes UNKNOWN.
      f.tick(200_000);
      f.runner().claim();
      atExpiry = draftTickets(f);
      // A row that went UNKNOWN without the marker (written before the marker existed) still holds its ticket.
      if (legacy) {
        f.store.run(
          "UPDATE web_review_compare_attempts SET output_hash=NULL WHERE run_id=? AND ordinal=1 AND phase='draft'",
          runId,
        );
        f.store.run(
          "UPDATE web_external_budgets SET reserved=reserved+1 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
        );
      }
    };
    const r = f.runner();
    await r.run(r.claim()!, signal());
    assert.equal(atExpiry, 1, 'freed when the call went unknown');
    const draft = firstDraft(f, runId);
    assert.equal(draft.state, 'known', 'the late bill is recorded');
    assert.notEqual(draft.output_hash, TICKET_FREED);
    assert.equal(draftTickets(f), 1, legacy ? 'an unmarked row is freed by its bill, as before' : 'not freed twice');
    assert.equal(f.events.filter((e) => e === 'fetch:deepseek-flash:draft:1').length, 1, 'never resent');
  }
});

test('legacy UNKNOWN compare calls (no marker) are healed once per object start; safe to repeat', async (t) => {
  const f = fixture(t);
  withOtherCall(f);
  const { runId } = f.start();
  f.behaviour.beforeAnswer = () => {
    throw new Error('offline network interrupted');
  };
  const r = f.runner();
  await r.run(r.claim()!, signal());
  f.behaviour.beforeAnswer = null;
  // As written before the marker existed: unknown, no marker, ticket still held.
  f.store.run(
    "UPDATE web_review_compare_attempts SET output_hash=NULL WHERE run_id=? AND ordinal=1 AND phase='draft'",
    runId,
  );
  f.store.run(
    "UPDATE web_external_budgets SET reserved=2 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  );
  const logged = t.mock.method(console, 'log', () => {});
  const restarted = f.runner();
  assert.equal(restarted.healUnknownTickets(), 1);
  assert.equal(draftTickets(f), 1, 'freed once');
  assert.deepEqual(
    [firstDraft(f, runId).state, firstDraft(f, runId).output_hash],
    ['unknown', TICKET_FREED],
    'still unknown: its money stays held',
  );
  assert.deepEqual(
    logged.mock.calls.map((call) => String(call.arguments[0])),
    [JSON.stringify({ event: 'web_console_unknown_tickets_freed', counts: { 'deepseek.draft': 1 } })],
  );
  assert.equal(restarted.healUnknownTickets(), 0);
  assert.equal(f.runner().healUnknownTickets(), 0);
  assert.equal(draftTickets(f), 1);
});

// ---- a shared reserve that certainly reserved nothing: a known failure that charged nothing ------------------------------------

test('a compare call the shared budget certainly did not reserve is known, failed, charged nothing; the case fails with the code', async (t) => {
  for (const code of NOT_RESERVED)
    for (const phase of ['draft', 'review_pro', 'review_flash'] as const) {
      const f = fixture(t);
      const stage = phase === 'draft' ? 'draft' : 'review';
      // Other calls already hold one ticket of each phase, so a ticket freed twice shows as 0 and one never freed as 2.
      f.store.run("UPDATE web_external_budgets SET reserved=1 WHERE provider='deepseek' AND stage='text'");
      const { runId } = f.start();
      f.behaviour.beforeReserve = (refused) => {
        if (refused === phase) throw new DomainError(code);
      };
      const settled: string[] = [];
      const settle = f.budget.settle.bind(f.budget);
      t.mock.method(f.budget, 'settle', (...args: Parameters<typeof settle>) => {
        settled.push(args[0]);
        return settle(...args);
      });
      const r = f.runner();
      await r.run(r.claim()!, signal());
      const label = `${code} ${phase}`;
      const row = f.store.get<{
        state: string;
        outcome: string;
        charged_micros: number;
        receipt_json: string;
        shared_settled: number;
        budget_id: string;
        fingerprint: string;
      }>('SELECT * FROM web_review_compare_attempts WHERE run_id=? AND ordinal=1 AND phase=?', runId, phase)!;
      assert.deepEqual(
        [row.state, row.outcome, row.charged_micros, row.shared_settled],
        ['known', 'failed', 0, 1],
        label,
      );
      assert.equal(row.receipt_json, JSON.stringify({ notReserved: code }), `${label}: not a provider receipt`);
      assert.equal(f.budget.read(row.budget_id, row.fingerprint), undefined, `${label}: no shared calls row`);
      assert.equal(localHeld(f), 0, `${label}: the local hold is back`);
      const ticket = () =>
        f.store.get<{ reserved: number }>(
          "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND stage='text' AND phase=?",
          stage,
        )!.reserved;
      assert.equal(ticket(), 1, `${label}: the ticket is back, once`);
      const sent = f.events.filter((e) => e.startsWith('fetch:') && e.endsWith(':1'));
      // Nothing after the refused call is sent either: a review that was never reserved is no result to go on from.
      assert.equal(sent.length, { draft: 0, review_pro: 1, review_flash: 2 }[phase], `${label}: ${sent}`);
      const status = () =>
        f.store.get<{ status: string; error_code: string }>(
          'SELECT status,error_code FROM web_review_compare_cases WHERE run_id=? AND ordinal=1',
          runId,
        )!;
      assert.deepEqual([status().status, status().error_code], ['failed', code], `${label}: failed, not requeued`);
      const detail = f.chars.compareDetail(f.auth, runId);
      if (phase !== 'draft') {
        const side = detail.cases[0]![phase === 'review_pro' ? 'pro' : 'flash'];
        assert.deepEqual([side.state, side.errorCode, side.costMicros], ['pending', code, null], label);
        assert.equal(detail.summary[phase === 'review_pro' ? 'pro' : 'flash'].reviews, 0, `${label}: not a review`);
      }
      // The rest of the run, recovery passes and a restart never settle it, send it, or give anything back twice.
      f.behaviour.beforeReserve = null;
      f.tick(600_000);
      await drain(f);
      await f.runner().recoverBills();
      f.runner().healUnknownTickets();
      assert.ok(!settled.includes(row.budget_id), `${label}: never offered to the shared settle`);
      assert.equal(f.budget.read(row.budget_id, row.fingerprint), undefined, label);
      assert.deepEqual(
        f.store.get('SELECT * FROM web_review_compare_attempts WHERE run_id=? AND ordinal=1 AND phase=?', runId, phase),
        row,
        `${label}: the record does not move`,
      );
      assert.equal(f.events.filter((e) => e.startsWith('fetch:') && e.endsWith(':1')).length, sent.length, label);
      assert.deepEqual([status().status, status().error_code], ['failed', code], label);
      assert.equal(ticket(), 1, label);
    }
});

test('a timeout during the compare reserve stays UNKNOWN, whether or not the reservation was made: the money stays held', async (t) => {
  for (const reserved of [true, false]) {
    const f = fixture(t);
    withOtherCall(f);
    const { runId } = f.start();
    const timeout = () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    if (reserved) f.behaviour.afterReserve = timeout;
    else f.behaviour.beforeReserve = timeout;
    const r = f.runner();
    await r.run(r.claim()!, signal());
    const draft = firstDraft(f, runId);
    assert.deepEqual([draft.state, draft.output_hash], ['unknown', TICKET_FREED], String(reserved));
    assert.equal(localHeld(f), draft.held_micros, 'the local hold stays');
    assert.equal(draftTickets(f), 1, 'the ticket is back, once');
    assert.equal(
      f.store.get<{ error_code: string }>(
        'SELECT error_code FROM web_review_compare_cases WHERE run_id=? AND ordinal=1',
        runId,
      )!.error_code,
      'COMPARE_CALL_UNKNOWN',
    );
  }
});

test('系统状态 lists an UNKNOWN compare call with its cause and the owner settles it exactly as a live call; one log line, codes only', async (t) => {
  const f = fixture(t);
  const system = consoleSystem(f);
  f.behaviour.flash = 'unknown';
  f.behaviour.onlyOrdinal = 1;
  const { runId } = f.start();
  const logged = t.mock.method(console, 'log', () => {});
  const r = f.runner();
  await r.run(r.claim()!, signal());
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  logged.mock.restore();
  assert.deepEqual(
    lines.filter((line) => line.includes('web_console_call_unknown')),
    [
      JSON.stringify({
        event: 'web_console_call_unknown',
        source: 'compare',
        provider: 'deepseek',
        phase: 'review',
        code: 'TEXT_NETWORK_ERROR',
      }),
    ],
  );
  assert.ok(!lines.some((line) => line.includes(runId)), 'no id in any line');
  await assertSettlesLikeLive(
    f,
    system,
    {
      table: 'web_review_compare_attempts',
      where: "run_id=? AND ordinal=1 AND phase='review_flash'",
      args: [runId],
    },
    {
      source: 'compare',
      provider: 'deepseek',
      stage: 'review',
      cause: 'TEXT_NETWORK_ERROR',
      secrets: [runId],
      recover: () => f.runner().recoverBills(),
    },
  );
});

test('a compare bill the shared budget refuses never keeps the other compare bills from being settled', async (t) => {
  const f = fixture(t);
  f.start();
  // Every settle is lost while the run goes on: each case leaves a known bill that the shared budget has not accepted.
  f.behaviour.beforeSettle = () => {
    throw new Error('rpc lost');
  };
  await drain(f);
  const settle = refusingSettle();
  f.behaviour.beforeSettle = settle.check;
  const runner = f.runner();
  const pending = () =>
    f.store
      .all<{ budget_id: string }>(
        "SELECT budget_id FROM web_review_compare_attempts WHERE state='known' AND shared_settled=0 ORDER BY rowid",
      )
      .map((row) => row.budget_id);
  // A pass takes 16 bills: settle down to what one pass covers.
  while (pending().length > 16) await runner.recoverBills();
  await assertRecoversPastAFailure(recoveryLines(t), settle, {
    source: 'compare',
    pending,
    recover: () => runner.recoverBills(),
  });
});

test('a compare call the shared budget never recorded settles at 0 only, without the shared budget', async (t) => {
  const f = fixture(t);
  const system = consoleSystem(f);
  f.start();
  f.behaviour.beforeReserve = () => {
    throw new Error('request lost');
  };
  const r = f.runner();
  await r.run(r.claim()!, signal());
  await assertSettlesOnlyAtZero(
    f,
    system,
    {
      table: 'web_review_compare_attempts',
      where: 'rowid=(SELECT min(rowid) FROM web_review_compare_attempts)',
      args: [],
    },
    { provider: 'deepseek', recover: () => f.runner().recoverBills(), tick: f.tick },
  );
});

test('a known compare bill without a shared entry waits 10 minutes, then is marked settled once', async (t) => {
  const f = fixture(t);
  f.start();
  f.behaviour.beforeSettle = () => {
    throw new Error('rpc lost');
  };
  await drain(f);
  const shared = patchySharedBudget();
  f.behaviour.beforeSettle = shared.settle;
  f.behaviour.read = shared.read;
  const runner = f.runner();
  await assertMarksAMissingEntry(recoveryLines(t), shared, {
    source: 'compare',
    table: 'web_review_compare_attempts',
    store: f.store,
    clock: f.clock,
    recover: () => runner.recoverBills(),
    tick: f.tick,
  });
});
