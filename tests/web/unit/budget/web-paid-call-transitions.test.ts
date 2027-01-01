import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebAdminSpeech } from '../../../../apps/server/characters/web-admin-speech.ts';
import { installWebAdminSpeech } from '../../../../apps/server/characters/web-admin-speech-schema.ts';
import { installWebCharacterCatalog } from '../../../../apps/server/characters/web-character-catalog.ts';
import { WebClipDirection } from '../../../../apps/server/characters/web-clip-direction.ts';
import { installWebClipTakes } from '../../../../apps/server/characters/web-clip-takes-schema.ts';
import { WebCardTidy } from '../../../../apps/server/cocreation/web-card-tidy.ts';
import { installCardTidy } from '../../../../apps/server/cocreation/web-card-tidy-schema.ts';
import { WebCocreationTidy } from '../../../../apps/server/cocreation/web-cocreation-tidy.ts';
import { WebCocreationWordingGen } from '../../../../apps/server/cocreation/web-cocreation-wordings-gen.ts';
import { installCocreationMarks } from '../../../../apps/server/cocreation/web-cocreation-marks-schema.ts';
import { installCocreationRelations } from '../../../../apps/server/cocreation/web-cocreation-relations-schema.ts';
import { installCocreationWordings } from '../../../../apps/server/cocreation/web-cocreation-wordings-schema.ts';
import { WebProviderBudget } from '../../../../apps/server/budget/web-provider-budget.ts';
import { configureWebProvider } from '../../../../apps/server/generation/web-provider-configuration.ts';
import type { WebRuntimeStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { DEFAULT_TEXT_MODELS } from '../../../../apps/server/platform/config.ts';
import { webSpeechRequest } from '../../../../apps/server/generation/web-speech-request.ts';
import type { FakeFish } from '../../../../apps/server/generation/web-provider-runner.ts';
import { syntheticTone } from '../../../../apps/server/platform/web-local-fake.ts';
import type { CharacterTemplate } from '../../../../packages/contracts/index.ts';
import { COCREATION_POOL_THEMES } from '../../../../packages/contracts/cocreation-wordings.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { fishSpeechRequest } from '../../../../workers/audio/fish.ts';
import { T0, tiersFixture } from '../../fixtures/invite-tiers.ts';
import { cloudBudget } from '../../fixtures/cloud-budget.ts';
import { assertSettlesLikeLive, assertSettlesOnlyAtZero, consoleSystem } from '../../fixtures/console-unknown.ts';
import {
  assertMarksAMissingEntry,
  assertRecoversPastAFailure,
  patchySharedBudget,
  recoveryLines,
  refusingSettle,
} from '../../fixtures/recovery-pass.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';

/**
 * The transition table of the single-call paid ledgers (按反馈重录, admin speech, 整理, AI 整理入卡, 生成): for each injected failure, the attempt
 * rows, the spending rows, the local hold, the shared-budget calls, the provider calls, the log lines and the error code that come
 * out, and what a second request or a restart does to them. Every ledger runs every case; the expectations below are what the
 * code does, so a change of the paid-call path that moves any cell of the table fails here.
 */

type Ledger = 'clip-direction' | 'admin-speech' | 'cocreation-tidy' | 'card-tidy' | 'cocreation-wordings';
const LEDGERS: Ledger[] = ['clip-direction', 'admin-speech', 'cocreation-tidy', 'card-tidy', 'cocreation-wordings'];

/** The strings that belong to one ledger: its table, its provider and the codes it answers with. */
const NAMES: Record<
  Ledger,
  {
    table: string;
    provider: 'deepseek' | 'fish';
    unknown: string;
    providerFailed: string;
    restarted: string;
    inProgress: string;
    busy: string;
    invalid: string;
    log: string;
  }
> = {
  'clip-direction': {
    table: 'web_clip_direction_calls',
    provider: 'deepseek',
    unknown: 'CLIP_DIRECTION_UNKNOWN',
    providerFailed: 'SPEECH_PROVIDER_FAILED',
    restarted: 'SPEECH_RESTARTED',
    inProgress: 'SPEECH_IN_PROGRESS',
    busy: 'SPEECH_BUSY',
    invalid: 'SPEECH_REQUEST_INVALID',
    log: 'clip_direction_unknown',
  },
  'admin-speech': {
    table: 'web_speech_admin_calls',
    provider: 'fish',
    unknown: 'SPEECH_CALL_UNKNOWN',
    providerFailed: 'SPEECH_PROVIDER_FAILED',
    restarted: 'SPEECH_RESTARTED',
    inProgress: 'SPEECH_IN_PROGRESS',
    busy: 'SPEECH_BUSY',
    invalid: 'SPEECH_REQUEST_INVALID',
    log: 'admin_speech_unknown',
  },
  'cocreation-tidy': {
    table: 'web_cocreation_tidy_calls',
    provider: 'deepseek',
    unknown: 'COCREATION_TIDY_UNKNOWN',
    providerFailed: 'COCREATION_TIDY_PROVIDER_FAILED',
    restarted: 'COCREATION_TIDY_RESTARTED',
    inProgress: 'COCREATION_TIDY_BUSY',
    busy: 'COCREATION_TIDY_BUSY',
    invalid: 'COCREATION_TIDY_INVALID',
    log: 'cocreation_tidy_unknown',
  },
  'card-tidy': {
    table: 'web_card_tidy_calls',
    provider: 'deepseek',
    unknown: 'CARD_TIDY_UNKNOWN',
    providerFailed: 'CARD_TIDY_PROVIDER_FAILED',
    restarted: 'CARD_TIDY_RESTARTED',
    inProgress: 'CARD_TIDY_BUSY',
    busy: 'CARD_TIDY_BUSY',
    invalid: 'CARD_TIDY_INVALID',
    log: 'card_tidy_unknown',
  },
  'cocreation-wordings': {
    table: 'web_cocreation_wording_calls',
    provider: 'deepseek',
    unknown: 'COCREATION_WORDINGS_UNKNOWN',
    providerFailed: 'COCREATION_WORDINGS_PROVIDER_FAILED',
    restarted: 'COCREATION_WORDINGS_RESTARTED',
    inProgress: 'COCREATION_WORDINGS_BUSY',
    busy: 'COCREATION_WORDINGS_BUSY',
    invalid: 'COCREATION_WORDINGS_INVALID',
    log: 'cocreation_wordings_unknown',
  },
};

// ---- what the provider and the shared budget do in one case ------------------------------------------------------------
type ProviderScript =
  | { kind: 'ok' }
  | { kind: 'throws'; error: Error }
  | { kind: 'wire-mismatch' }
  | { kind: 'usage-over-bound' }
  | { kind: 'no-receipt' }
  | { kind: 'unserializable-receipt' }
  | { kind: 'null-receipt' }
  | { kind: 'gate-refuses' }
  | { kind: 'hang' };
type BudgetScript = 'ok' | 'hang' | 'revoke-after' | Error;
interface Script {
  reserve: BudgetScript;
  settle: 'ok' | Error;
  provider: ProviderScript;
  /** Lowers the local limit so the hold does not fit. */
  limit?: number;
}

const FISH_MODEL = 's2.1-pro' as const;
const TEXT_MODEL = DEFAULT_TEXT_MODELS.draft;
const VOICE = { profileId: 'transition-voice', version: 1, referenceId: 'transition-reference' };
const CHARACTER = 'wei-guagua';

/** One database, one authority, one provider: everything a ledger instance is built over. */
function harness(t: test.TestContext, script: Script) {
  const f = tiersFixture(t, { stats: true, extras: true, cocreation: true });
  f.setNow(T0);
  const store = f.store;
  const author = f.player('note-author', { signedUp: true }).principalId;
  // The catalog below holds the approved characters only, so the fixture's own one leaves the player's world first.
  store.run('DELETE FROM world_characters');
  // The real provider configuration: the approved catalog, the price rows and the spending rows, exactly as a deployment has them.
  store.run('DELETE FROM character_templates WHERE id=?', 'fixture-character');
  Object.assign(store, {
    instanceId: 'fixture-instance',
    webReceiptDigest: (kind: string, json: string) =>
      createHash('sha256')
        .update(kind + ':fixture:' + json)
        .digest('hex'),
  });
  const selected = syntheticSelection();
  for (const item of selected)
    store.run(
      'INSERT INTO character_templates VALUES (?,?,?)',
      item.characterId,
      item.personaVersion,
      JSON.stringify(item.template),
    );
  configureWebProvider(store as unknown as WebRuntimeStore, selected, T0);
  if (script.limit !== undefined) store.run('UPDATE web_provider_spending SET limit_micros=?', script.limit);
  installWebCharacterCatalog(store);
  installWebClipTakes(store);
  installWebAdminSpeech(store);
  installCocreationMarks(store);
  installCocreationRelations(store);
  installCocreationWordings(store);
  installCardTidy(store);
  // AI 整理入卡 keeps an answer only while the note it was made from exists.
  store.run(
    `INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at)
    VALUES ('submission-1',?,?,'note-1',?,?)`,
    CHARACTER,
    author,
    'a'.repeat(64),
    T0,
  );
  const sessionId = f.sessionIdOf(f.owner);
  const memberId = store.get<{ member_id: string }>(
    'SELECT member_id FROM web_admin_session_members WHERE session_id=?',
    sessionId,
  )!.member_id;
  store.run(
    `INSERT INTO web_character_revisions(character_id,revision,base_version,profile_json,content_hash,created_at,session_id)
    VALUES (?,1,NULL,'{}','hash',?,?)`,
    CHARACTER,
    T0,
    sessionId,
  );
  const state = {
    authorized: true,
    reserved: 0,
    reserveCalls: 0,
    settled: 0,
    settleCalls: 0,
    providerCalls: 0,
    /** Times a ledger that stores its answer elsewhere (the wording pool, the 整理台) was asked to. */
    lands: 0,
    sends: [] as string[],
    release: [] as Array<() => void>,
  };
  const actor = { memberId, sessionId };
  const authorize = () => {
    if (!state.authorized) throw new DomainError('ADMIN_SESSION_EXPIRED');
    return actor;
  };
  const budget = {
    reserve: async (_id: string, _provider: string, _fingerprint: string, _micros: number) => {
      state.reserveCalls++;
      if (script.reserve === 'hang') await new Promise<void>((resolve) => state.release.push(resolve));
      else if (script.reserve instanceof Error) throw script.reserve;
      state.reserved++;
      if (script.reserve === 'revoke-after') state.authorized = false;
    },
    settle: async () => {
      state.settleCalls++;
      if (script.settle instanceof Error) throw script.settle;
      state.settled++;
    },
    read: async (): Promise<unknown> => (state.reserved > 0 ? {} : undefined),
  };
  /** What the provider does with one call; `gate` is the send gate the ledger hands over. */
  const provide = async (gate: (() => void | Promise<void>) | undefined) => {
    state.providerCalls++;
    const step = script.provider;
    if (step.kind === 'gate-refuses') {
      state.authorized = false;
      await gate?.();
    } else await gate?.();
    if (step.kind === 'throws') throw step.error;
    if (step.kind === 'hang') {
      await new Promise<void>((resolve) => state.release.push(resolve));
      throw new Error('process went away');
    }
    return step;
  };
  /** The receipt of an answer: normally an object; some cases give none, a null, or one that cannot be written as JSON. */
  const receiptOf = (step: ProviderScript, normal: unknown) => {
    if (step.kind === 'no-receipt') return undefined;
    if (step.kind === 'null-receipt') return null;
    if (step.kind === 'unserializable-receipt') {
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      return loop;
    }
    return normal;
  };
  const textModel = (answer: string) => ({
    model: TEXT_MODEL,
    async completePlain(
      _input: { system: string; user: string; maxTokens: number },
      _signal: AbortSignal,
      gate?: () => void | Promise<void>,
    ) {
      const step = await provide(gate);
      return {
        text: answer,
        inputTokens: step.kind === 'usage-over-bound' ? 5_000_000 : 200,
        outputTokens: 50,
        model: step.kind === 'wire-mismatch' ? 'another-model' : TEXT_MODEL,
        receipt: receiptOf(step, { id: 'fake' }),
      };
    },
  });
  const fish: FakeFish = async (request, _signal, gate) => {
    const step = await provide(gate);
    if (step.kind === 'wire-mismatch') throw new DomainError('WEB_PROVIDER_WIRE_MISMATCH');
    return {
      audio: syntheticTone(300),
      receipt: receiptOf(step, { id: 'fake-fish' }),
      usageUnits: step.kind === 'usage-over-bound' ? request.billedTextBytes + 1 : request.billedTextBytes,
    };
  };
  let ids = 0;
  const nextId = () => `call-${++ids}`;
  const clock = { now: () => f.clock() };
  return { f, store, state, actor, authorize, budget, textModel, fish, nextId, clock };
}
type Harness = ReturnType<typeof harness>;

/** A ledger as a case drives it: one call, a recovery pass, and a restart (a new instance over the same database). */
interface Rig {
  run(requestId: string): Promise<string>;
  recover(): Promise<{ recovered: number; failed: number }>;
  restart(): Rig;
}

const THEME_ANSWER = JSON.stringify({
  wordings: Object.fromEntries(
    COCREATION_POOL_THEMES.map((theme) => [theme.id, ['一', '二', '三', '四', '五', '六', '七']]),
  ),
});
const TIDY_ANSWER = JSON.stringify({ story: '整理后的故事', flags: ['像是玩家自己的经历'] });
const CARD_ANSWER = JSON.stringify({
  changes: [{ field: 'dailyLife', part: 'morning', replaces: '', text: '早上先泡茶', notes: [1] }],
  leftOut: [],
});
const CLIP_TEXT = '你好呀';
const CLIP_ANSWER = '[lazy]你好呀';

function rig(name: Ledger, h: Harness): Rig {
  const make = (): Rig => {
    if (name === 'clip-direction') {
      const ledger = new WebClipDirection(h.store, h.clock, h.textModel(CLIP_ANSWER), h.budget, h.nextId);
      return {
        run: async (requestId) =>
          (
            await ledger.direct(h.authorize, {
              characterId: CHARACTER,
              slotKey: 'slot-1',
              requestId,
              text: CLIP_TEXT,
              feedback: '轻一点',
            })
          ).markup,
        recover: () => ledger.recoverBills(),
        restart: make,
      };
    }
    if (name === 'admin-speech') {
      const ledger = new WebAdminSpeech(h.store, h.clock, h.fish, h.budget, h.nextId);
      const text = '你好呀';
      const held = () => {
        const request = webSpeechRequest({
          jobId: 'estimate',
          text,
          expression: 'neutral',
          voice: VOICE,
          model: FISH_MODEL,
          deliveryStyle: 'conversational',
          userSelected: true,
        });
        const price = h.store.get<{ upper_micros_per_unit: number }>(
          "SELECT upper_micros_per_unit FROM web_provider_prices WHERE provider='fish' AND model=? AND phase='speech'",
          FISH_MODEL,
        )!;
        return fishSpeechRequest(request, FISH_MODEL).bytes * price.upper_micros_per_unit;
      };
      return {
        run: async (requestId) => {
          const out = await ledger.speak(h.authorize, {
            characterId: CHARACTER,
            revision: 1,
            purpose: 'preview',
            targetId: 'preview-1',
            requestId,
            ordinal: 0,
            text,
            voice: VOICE,
            model: FISH_MODEL,
            acknowledgeMicros: held(),
          });
          return `${out.clip.byteLength > 0}`;
        },
        recover: () => ledger.recoverBills(),
        restart: make,
      };
    }
    if (name === 'cocreation-tidy') {
      const ledger = new WebCocreationTidy(h.store, h.clock, h.textModel(TIDY_ANSWER), h.budget, h.nextId);
      return {
        run: async (requestId) =>
          (
            await ledger.tidy(h.authorize, {
              submissionId: 'submission-1',
              requestId,
              content: { members: ['甲', '乙'], text: '宿舍夜谈', reason: '一起', world: '世界', canon: [] },
            })
          ).story,
        recover: () => ledger.recoverBills(),
        restart: make,
      };
    }
    if (name === 'card-tidy') {
      const ledger = new WebCardTidy(h.store, h.clock, h.textModel(CARD_ANSWER), h.budget, h.nextId);
      return {
        run: async (requestId) => {
          const { changes } = await ledger.tidy(h.authorize, {
            characterId: CHARACTER,
            requestId,
            name: '甲',
            revision: 1,
            template: syntheticSelection().find((item) => item.characterId === CHARACTER)!
              .template as unknown as CharacterTemplate,
            requireOwnLasting: () => {},
            notes: [{ id: 'submission-1', ordinal: 0, at: T0, question: '早上做什么？', text: '宿舍夜谈' }],
            land: () => void h.state.lands++,
          });
          return changes.map((change) => `${change.kind}:${change.field}`).join();
        },
        recover: () => ledger.recoverBills(),
        restart: make,
      };
    }
    const ledger = new WebCocreationWordingGen(h.store, h.clock, h.textModel(THEME_ANSWER), h.budget, h.nextId);
    return {
      run: async (requestId) =>
        `${
          (
            await ledger.generate(h.authorize, {
              characterId: CHARACTER,
              requestId,
              acknowledgeMicros: 3_000_000,
              content: { names: ['甲'], persona: '安静', publicFacts: [], existing: [] },
              land: () => {
                h.state.lands++;
                return 35;
              },
            })
          ).added
        }`,
      recover: () => ledger.recoverBills(),
      restart: make,
    };
  };
  return make();
}

// ---- what is recorded --------------------------------------------------------------------------------------------------
interface Row {
  state: string;
  outcome: string | null;
  error_code: string | null;
  shared_settled: number;
  charged: 'charged' | null;
  held: 'held';
}
interface Observed {
  /** What the call returned ('ok:<value>') or the code it threw. */
  result: string;
  rows: Row[];
  /** Spending of the ledger's provider: the hold is the attempt's held amount or nothing; spent is the bill or nothing. */
  hold: 'held' | 'none';
  spent: 'charged' | 'none';
  /** The other provider's spending never moves. */
  otherProvider: 'untouched';
  budget: { reserveCalls: number; reserved: number; settleCalls: number; settled: number };
  providerCalls: number;
  logs: Record<string, unknown>[];
}

const codeOf = (error: unknown) =>
  error instanceof DomainError ? error.code : error instanceof Error ? `raw:${error.name}` : String(error);

function observe(name: Ledger, h: Harness, result: string, logs: Record<string, unknown>[]): Observed {
  const { table, provider } = NAMES[name];
  const rows = h.store.all<{
    state: string;
    outcome: string | null;
    error_code: string | null;
    shared_settled: number;
    charged_micros: number | null;
    held_micros: number;
  }>(
    `SELECT state,outcome,error_code,shared_settled,charged_micros,held_micros FROM ${table} ORDER BY created_at,rowid`,
  );
  const spending = (which: string) =>
    h.store.get<{ held_micros: number; spent_micros: number }>(
      'SELECT held_micros,spent_micros FROM web_provider_spending WHERE provider=?',
      which,
    )!;
  const own = spending(provider);
  const other = spending(provider === 'fish' ? 'deepseek' : 'fish');
  const heldSum = rows
    .filter((row) => ['intent', 'sent', 'unknown'].includes(row.state))
    .reduce((n, r) => n + r.held_micros, 0);
  const chargedSum = rows.reduce((n, r) => n + (r.charged_micros ?? 0), 0);
  assert.equal(own.held_micros, heldSum, 'the local hold is exactly the attempts that still hold');
  assert.equal(own.spent_micros, chargedSum, 'the local spending is exactly the known bills');
  assert.deepEqual([other.held_micros, other.spent_micros], [0, 0], 'the other provider is never touched');
  if (name === 'cocreation-wordings' || name === 'card-tidy') {
    const answered = rows.filter((row) => row.state === 'known' && row.outcome === 'succeeded').length;
    assert.equal(h.state.lands, answered, 'an answer lands only together with a known bill');
  }
  return {
    result,
    rows: rows.map((row) => ({
      state: row.state,
      outcome: row.outcome,
      error_code: row.error_code,
      shared_settled: row.shared_settled,
      charged: row.charged_micros === null ? null : 'charged',
      held: 'held',
    })),
    hold: own.held_micros > 0 ? 'held' : 'none',
    spent: own.spent_micros > 0 ? 'charged' : 'none',
    otherProvider: 'untouched',
    budget: {
      reserveCalls: h.state.reserveCalls,
      reserved: h.state.reserved,
      settleCalls: h.state.settleCalls,
      settled: h.state.settled,
    },
    providerCalls: h.state.providerCalls,
    logs,
  };
}

/** console.log lines of the ledger, parsed: codes and counts only. */
function captureLogs(t: test.TestContext) {
  const logs: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (line: unknown) => {
    if (typeof line === 'string' && line.startsWith('{')) logs.push(JSON.parse(line));
  });
  return logs;
}

async function attempt(work: () => Promise<string>) {
  try {
    return `ok:${await work()}`;
  } catch (error) {
    return codeOf(error);
  }
}

/** Waits until a hanging call has reached the hang (the next macrotask turn is enough: everything before it is synchronous or awaited). */
const settleTurns = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

// ---- the table ---------------------------------------------------------------------------------------------------------
const UNKNOWN_ROW = (code: string): Row => ({
  state: 'unknown',
  outcome: null,
  error_code: code,
  shared_settled: 0,
  charged: null,
  held: 'held',
});
/** What a succeeded call returns, per ledger. */
const ANSWER: Record<Ledger, string> = {
  'clip-direction': '[lazy]你好呀',
  'admin-speech': 'true',
  'cocreation-tidy': '整理后的故事',
  'card-tidy': 'append:dailyLife',
  'cocreation-wordings': '35',
};
const KNOWN_ROW = (settled: 0 | 1): Row => ({
  state: 'known',
  outcome: 'succeeded',
  error_code: null,
  shared_settled: settled,
  charged: 'charged',
  held: 'held',
});
const RELEASED_ROW = (code: string): Row => ({
  state: 'released',
  outcome: null,
  error_code: code,
  shared_settled: 0,
  charged: null,
  held: 'held',
});
const SENT_ROW: Row = {
  state: 'sent',
  outcome: null,
  error_code: null,
  shared_settled: 0,
  charged: null,
  held: 'held',
};
const INTENT_ROW: Row = { ...SENT_ROW, state: 'intent' };

/** The unknown cases share one shape: the attempt is kept as UNKNOWN with its hold, and the same request never goes out again. */
function unknownCase(
  name: Ledger,
  cause: string,
  where: 'reserve' | 'boundary' | 'provider',
  thrown: string,
  extra: { providerCalls?: number } = {},
): { first: Observed; again: Observed } {
  const n = NAMES[name];
  const logs = [{ event: n.log, code: cause, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) }];
  const first: Observed = {
    result: thrown,
    rows: [UNKNOWN_ROW(cause)],
    hold: 'held',
    spent: 'none',
    otherProvider: 'untouched',
    budget:
      where === 'reserve'
        ? { reserveCalls: 1, reserved: 0, settleCalls: 0, settled: 0 }
        : { reserveCalls: 1, reserved: 1, settleCalls: 0, settled: 0 },
    providerCalls: extra.providerCalls ?? (where === 'provider' ? 1 : 0),
    logs,
  };
  return { first, again: { ...first, result: n.unknown } };
}

/** A reserve that certainly reserved nothing: the attempt is released, the local hold goes back, nothing is sent, and the same request gets the same answer. */
function releasedCase(code: string): { first: Observed; again: Observed } {
  const first: Observed = {
    result: code,
    rows: [RELEASED_ROW(code)],
    hold: 'none',
    spent: 'none',
    otherProvider: 'untouched',
    budget: { reserveCalls: 1, reserved: 0, settleCalls: 0, settled: 0 },
    providerCalls: 0,
    logs: [],
  };
  return { first, again: first };
}

interface Case {
  name: string;
  script: Script;
  /** Which ledgers the case applies to (a case that has no such step in a ledger is absent there, with the reason). */
  only?: Ledger[];
  run: (
    name: Ledger,
    h: Harness,
    r: Rig,
    logs: Record<string, unknown>[],
  ) => Promise<{ first: Observed; again: Observed }>;
  expect: (name: Ledger) => { first: Observed; again: Observed };
}

const budgetError = (code: string) => new DomainError(code);
const ok = { kind: 'ok' } as const;

/** The common drive: one call, then the same request again (never sent again, never reserved again, nothing moves). */
const twice: Case['run'] = async (name, h, r, logs) => {
  const first = observe(name, h, await attempt(() => r.run('request-1')), [...logs]);
  const again = observe(name, h, await attempt(() => r.run('request-1')), [...logs]);
  return { first, again };
};

const cases: Case[] = [
  {
    name: 'success: reserved, sent, billed, settled once; a replay returns the same answer and spends nothing',
    script: { reserve: 'ok', settle: 'ok', provider: ok },
    run: twice,
    expect: (name) => {
      const value = ANSWER[name];
      const first: Observed = {
        result: `ok:${value}`,
        rows: [KNOWN_ROW(1)],
        hold: 'none',
        spent: 'charged',
        otherProvider: 'untouched',
        budget: { reserveCalls: 1, reserved: 1, settleCalls: 1, settled: 1 },
        providerCalls: 1,
        logs: [],
      };
      return { first, again: { ...first, result: first.result } };
    },
  },
  {
    name: 'local limit exhausted: refused before any row, any reservation or any call',
    script: { reserve: 'ok', settle: 'ok', provider: ok, limit: 1 },
    run: twice,
    expect: () => {
      const first: Observed = {
        result: 'WEB_PROVIDER_BUDGET_EXHAUSTED',
        rows: [],
        hold: 'none',
        spent: 'none',
        otherProvider: 'untouched',
        budget: { reserveCalls: 0, reserved: 0, settleCalls: 0, settled: 0 },
        providerCalls: 0,
        logs: [],
      };
      return { first, again: first };
    },
  },
  {
    name: 'reserve refused (WEB_SHARED_BUDGET_EXHAUSTED): the attempt is released, the local hold goes back, nothing is sent',
    script: { reserve: budgetError('WEB_SHARED_BUDGET_EXHAUSTED'), settle: 'ok', provider: ok },
    run: twice,
    expect: () => releasedCase('WEB_SHARED_BUDGET_EXHAUSTED'),
  },
  {
    name: 'WEB_BUDGET_BACKOFF on reserve (the guard sent no RPC): the attempt is released, the local hold goes back, nothing is sent',
    script: { reserve: budgetError('WEB_BUDGET_BACKOFF'), settle: 'ok', provider: ok },
    run: twice,
    expect: () => releasedCase('WEB_BUDGET_BACKOFF'),
  },
  {
    name: 'WEB_BUDGET_UNAVAILABLE on reserve (the guard sent no RPC): the attempt is released, the local hold goes back, nothing is sent',
    script: { reserve: budgetError('WEB_BUDGET_UNAVAILABLE'), settle: 'ok', provider: ok },
    run: twice,
    expect: () => releasedCase('WEB_BUDGET_UNAVAILABLE'),
  },
  {
    name: 'RPC timeout on reserve (an error without a code): UNKNOWN under the ledger’s own generic code',
    script: { reserve: new Error('budget rpc timed out'), settle: 'ok', provider: ok },
    run: twice,
    expect: (name) => unknownCase(name, NAMES[name].providerFailed, 'reserve', NAMES[name].unknown),
  },
  {
    name: 'permission lost between the reservation and the send: UNKNOWN, the original error comes back, nothing is sent',
    script: { reserve: 'revoke-after', settle: 'ok', provider: ok },
    run: twice,
    expect: (name) => {
      const { first, again } = unknownCase(name, 'ADMIN_SESSION_EXPIRED', 'boundary', 'ADMIN_SESSION_EXPIRED');
      // The replay finds the attempt already UNKNOWN: it asks the same (now revoked) authority first.
      return { first, again: { ...again, result: 'ADMIN_SESSION_EXPIRED' } };
    },
  },
  {
    name: 'send gate refuses at the last moment: UNKNOWN under the gate’s code',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'gate-refuses' } },
    run: twice,
    expect: (name) => {
      const { first, again } = unknownCase(name, 'ADMIN_SESSION_EXPIRED', 'provider', NAMES[name].unknown);
      return { first, again: { ...again, result: 'ADMIN_SESSION_EXPIRED' } };
    },
  },
  {
    name: 'provider definite rejection (a coded error from the transport): UNKNOWN, never retried, hold kept',
    script: {
      reserve: 'ok',
      settle: 'ok',
      provider: { kind: 'throws', error: new DomainError('WEB_PROVIDER_HTTP_REJECTED') },
    },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_PROVIDER_HTTP_REJECTED', 'provider', NAMES[name].unknown),
  },
  {
    name: 'provider call timeout (WEB_GENERATION_CALL_TIMEOUT): UNKNOWN, never retried, hold kept',
    script: {
      reserve: 'ok',
      settle: 'ok',
      provider: { kind: 'throws', error: new DomainError('WEB_GENERATION_CALL_TIMEOUT') },
    },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_GENERATION_CALL_TIMEOUT', 'provider', NAMES[name].unknown),
  },
  {
    name: 'provider unknown result (an error without a code): UNKNOWN under the ledger’s own generic code',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'throws', error: new Error('network interrupted') } },
    run: twice,
    expect: (name) => unknownCase(name, NAMES[name].providerFailed, 'provider', NAMES[name].unknown),
  },
  {
    name: 'wire mismatch (the answer is not the one the hold was priced for): UNKNOWN, hold kept',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'wire-mismatch' } },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_PROVIDER_WIRE_MISMATCH', 'provider', NAMES[name].unknown),
  },
  {
    name: 'usage mismatch (more units than the hold bounds): UNKNOWN, hold kept',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'usage-over-bound' } },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_PROVIDER_USAGE_MISMATCH', 'provider', NAMES[name].unknown),
  },
  {
    name: 'usage mismatch (an answer without a receipt): UNKNOWN, hold kept',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'no-receipt' } },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_PROVIDER_USAGE_MISMATCH', 'provider', NAMES[name].unknown),
  },
  {
    name: 'usage mismatch (an answer whose receipt cannot be written as JSON): UNKNOWN, hold kept',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'unserializable-receipt' } },
    run: twice,
    expect: (name) => unknownCase(name, 'WEB_PROVIDER_USAGE_MISMATCH', 'provider', NAMES[name].unknown),
  },
  {
    name: 'a null receipt is a receipt: the answer is billed and settled like any other',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'null-receipt' } },
    run: twice,
    expect: (name) => {
      const first: Observed = {
        result: `ok:${ANSWER[name]}`,
        rows: [KNOWN_ROW(1)],
        hold: 'none',
        spent: 'charged',
        otherProvider: 'untouched',
        budget: { reserveCalls: 1, reserved: 1, settleCalls: 1, settled: 1 },
        providerCalls: 1,
        logs: [],
      };
      return { first, again: first };
    },
  },
  {
    name: 'shared settle lost: the bill is known and held back as unsettled; a recovery pass settles it once',
    script: { reserve: 'ok', settle: new Error('rpc lost'), provider: ok },
    run: async (name, h, r, logs) => {
      const first = observe(name, h, await attempt(() => r.run('request-1')), [...logs]);
      h.state.settleCalls = 0;
      // The authority is back: a restarted instance settles what was left (`settle` is scripted to fail, so swap the script).
      const restarted = r.restart();
      const settle = h.budget.settle;
      h.budget.settle = async () => {
        h.state.settleCalls++;
        h.state.settled++;
      };
      const { recovered } = await restarted.recover();
      h.budget.settle = settle;
      return { first, again: observe(name, h, `recovered:${recovered}`, [...logs]) };
    },
    expect: (name) => {
      const first: Observed = {
        result: `ok:${ANSWER[name]}`,
        rows: [KNOWN_ROW(0)],
        hold: 'none',
        spent: 'charged',
        otherProvider: 'untouched',
        budget: { reserveCalls: 1, reserved: 1, settleCalls: 1, settled: 0 },
        providerCalls: 1,
        logs: [],
      };
      return {
        first,
        again: {
          ...first,
          result: 'recovered:1',
          rows: [KNOWN_ROW(1)],
          budget: { reserveCalls: 1, reserved: 1, settleCalls: 1, settled: 1 },
        },
      };
    },
  },
  {
    name: 'shared settle lost, then the same request comes back: the replay returns the same answer, sends nothing and settles the bill once',
    script: { reserve: 'ok', settle: new Error('rpc lost'), provider: ok },
    run: async (name, h, r, logs) => {
      const first = observe(name, h, await attempt(() => r.run('request-1')), [...logs]);
      h.budget.settle = async () => {
        h.state.settleCalls++;
        h.state.settled++;
      };
      const replayed = await attempt(() => r.run('request-1'));
      // The settlement of a replay is not awaited by it.
      await settleTurns();
      return { first, again: observe(name, h, replayed, [...logs]) };
    },
    expect: (name) => {
      const first: Observed = {
        result: `ok:${ANSWER[name]}`,
        rows: [KNOWN_ROW(0)],
        hold: 'none',
        spent: 'charged',
        otherProvider: 'untouched',
        budget: { reserveCalls: 1, reserved: 1, settleCalls: 1, settled: 0 },
        providerCalls: 1,
        logs: [],
      };
      return {
        first,
        again: { ...first, rows: [KNOWN_ROW(1)], budget: { reserveCalls: 1, reserved: 1, settleCalls: 2, settled: 1 } },
      };
    },
  },
  {
    name: 'restart mid-call, recovery pass: the attempt that may have been sent becomes UNKNOWN, keeps its hold, is never sent again',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'hang' } },
    run: async (name, h, r, logs) => {
      const running = attempt(() => r.run('request-1'));
      await settleTurns();
      const midCall = observe(name, h, 'running', [...logs]);
      const restarted = r.restart();
      const { recovered } = await restarted.recover();
      const afterRecover = observe(name, h, `recovered:${recovered}`, [...logs]);
      // The old process finishes (its call fails): it must not disturb what the restart recorded.
      for (const release of h.state.release.splice(0)) release();
      const old = await running;
      const afterOld = observe(name, h, old, [...logs]);
      const replay = observe(name, h, await attempt(() => restarted.run('request-1')), [...logs]);
      return {
        first: midCall,
        again: {
          ...afterRecover,
          rows: afterRecover.rows,
          result: JSON.stringify([
            afterRecover.result,
            afterOld.result,
            replay.result,
            afterOld.rows,
            replay.rows,
            replay.providerCalls,
            replay.budget,
          ]),
        },
      };
    },
    expect: (name) => {
      const n = NAMES[name];
      const log = { event: n.log, code: n.restarted, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) };
      const unknown = UNKNOWN_ROW(n.restarted);
      const budget = { reserveCalls: 1, reserved: 1, settleCalls: 0, settled: 0 };
      const first: Observed = {
        result: 'running',
        rows: [SENT_ROW],
        hold: 'held',
        spent: 'none',
        otherProvider: 'untouched',
        budget,
        providerCalls: 1,
        logs: [],
      };
      const again: Observed = {
        result: JSON.stringify(['recovered:1', n.unknown, n.unknown, [unknown], [unknown], 1, budget]),
        rows: [unknown],
        hold: 'held',
        spent: 'none',
        otherProvider: 'untouched',
        budget,
        providerCalls: 1,
        logs: [log],
      };
      return { first, again };
    },
  },
  {
    name: 'restart mid-call, the same request comes back before any recovery pass: UNKNOWN, never sent again',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'hang' } },
    run: async (name, h, r, logs) => {
      const running = attempt(() => r.run('request-1'));
      await settleTurns();
      const sameProcess = await attempt(() => r.run('request-1'));
      const duringSameProcess = observe(name, h, sameProcess, [...logs]);
      const restarted = r.restart();
      const replay = observe(name, h, await attempt(() => restarted.run('request-1')), [...logs]);
      for (const release of h.state.release.splice(0)) release();
      await running;
      return { first: duringSameProcess, again: replay };
    },
    expect: (name) => {
      const n = NAMES[name];
      const budget = { reserveCalls: 1, reserved: 1, settleCalls: 0, settled: 0 };
      const first: Observed = {
        result: n.inProgress,
        rows: [SENT_ROW],
        hold: 'held',
        spent: 'none',
        otherProvider: 'untouched',
        budget,
        providerCalls: 1,
        logs: [],
      };
      const again: Observed = {
        ...first,
        result: n.unknown,
        rows: [UNKNOWN_ROW(n.restarted)],
        logs: [{ event: n.log, code: n.restarted, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) }],
      };
      return { first, again };
    },
  },
  {
    name: 'restart while the reservation is out (the attempt is still an intent): UNKNOWN after the recovery pass, hold kept',
    script: { reserve: 'hang', settle: 'ok', provider: ok },
    run: async (name, h, r, logs) => {
      const running = attempt(() => r.run('request-1'));
      await settleTurns();
      const midCall = observe(name, h, 'running', [...logs]);
      const restarted = r.restart();
      const { recovered } = await restarted.recover();
      const after = observe(name, h, `recovered:${recovered}`, [...logs]);
      for (const release of h.state.release.splice(0)) release();
      await running.catch(() => undefined);
      return { first: midCall, again: after };
    },
    expect: (name) => {
      const n = NAMES[name];
      const budget = { reserveCalls: 1, reserved: 0, settleCalls: 0, settled: 0 };
      const first: Observed = {
        result: 'running',
        rows: [INTENT_ROW],
        hold: 'held',
        spent: 'none',
        otherProvider: 'untouched',
        budget,
        providerCalls: 0,
        logs: [],
      };
      const again: Observed = {
        ...first,
        result: 'recovered:1',
        rows: [UNKNOWN_ROW(n.restarted)],
        logs: [{ event: n.log, code: n.restarted, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) }],
      };
      return { first, again };
    },
  },
  {
    name: 'two calls in flight: a third is refused as busy before anything is held',
    script: { reserve: 'ok', settle: 'ok', provider: { kind: 'hang' } },
    run: async (name, h, r, logs) => {
      const one = attempt(() => r.run('request-1'));
      const two = attempt(() => r.run('request-2'));
      await settleTurns();
      const third = await attempt(() => r.run('request-3'));
      const refused = observe(name, h, third, [...logs]);
      for (const release of h.state.release.splice(0)) release();
      await Promise.all([one, two]);
      return { first: refused, again: observe(name, h, 'drained', [...logs]) };
    },
    expect: (name) => {
      const n = NAMES[name];
      const budget = { reserveCalls: 2, reserved: 2, settleCalls: 0, settled: 0 };
      const first: Observed = {
        result: n.busy,
        rows: [SENT_ROW, SENT_ROW],
        hold: 'held',
        spent: 'none',
        otherProvider: 'untouched',
        budget,
        providerCalls: 2,
        logs: [],
      };
      const again: Observed = {
        ...first,
        result: 'drained',
        rows: [UNKNOWN_ROW(n.providerFailed), UNKNOWN_ROW(n.providerFailed)],
        logs: [
          { event: n.log, code: n.providerFailed, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) },
          { event: n.log, code: n.providerFailed, ...(name === 'admin-speech' ? { purpose: 'preview' } : {}) },
        ],
      };
      return { first, again };
    },
  },
];

for (const c of cases)
  for (const name of LEDGERS)
    if (!c.only || c.only.includes(name))
      test(`${name}: ${c.name}`, async (t) => {
        const logs = captureLogs(t);
        const h = harness(t, c.script);
        const observed = await c.run(name, h, rig(name, h), logs);
        const expected = c.expect(name);
        assert.deepEqual(observed.first, expected.first, 'first call');
        assert.deepEqual(observed.again, expected.again, 'what comes next');
        // Whatever the case: the log carries codes (and the fixed purpose word), never an id or a message.
        for (const line of [...observed.first.logs, ...observed.again.logs])
          assert.deepEqual(
            Object.keys(line).filter((key) => !['event', 'code', 'purpose'].includes(key)),
            [],
          );
      });

/** Where the owner's list says each ledger's call was made, and at which stage. */
const LISTED: Record<
  Ledger,
  { source: 'clip' | 'speech' | 'tidy' | 'card' | 'wordings'; stage: 'text' | 'speech'; model?: string }
> = {
  'clip-direction': { source: 'clip', stage: 'text' },
  'admin-speech': { source: 'speech', stage: 'speech' },
  // A co-creation call: the list shows no model.
  'cocreation-tidy': { source: 'tidy', stage: 'text', model: '' },
  'card-tidy': { source: 'card', stage: 'text', model: '' },
  'cocreation-wordings': { source: 'wordings', stage: 'text', model: '' },
};
/** What a player wrote, or which submission it was: never in the owner's list. */
const PLAYER_WORDS = ['submission-1', '宿舍夜谈', '甲', '乙', '安静', '一起'];

/** The shared ledger of a process that runs without the budget Worker. */
function localBudget(t: test.TestContext, h: Harness) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'paid-call-unknown-'))),
    path = join(root, 'budget.sqlite');
  t.after(() => rmSync(root, { force: true, recursive: true }));
  WebProviderBudget.initialize(
    path,
    (['deepseek', 'fish'] as const).map((provider) => ({
      source: 'offline-history',
      provider,
      digest: 'a'.repeat(64),
      spentMicros: 0,
      heldMicros: 0,
    })),
  );
  const shared = new WebProviderBudget(path, h.clock);
  t.after(() => shared.close());
  return shared;
}

for (const name of LEDGERS)
  test(`${name}: 系统状态 lists the UNKNOWN call and the owner settles it from the bill, as a live call; a repeat never resends`, async (t) => {
    captureLogs(t);
    const h = harness(t, {
      reserve: 'ok',
      settle: 'ok',
      provider: { kind: 'throws', error: new Error('network interrupted') },
    });
    // The real shared ledger, so the reservation the call left and the owner's settle of it are the budget's own.
    const shared = localBudget(t, h);
    const real: Harness = { ...h, budget: shared as unknown as Harness['budget'] };
    const system = consoleSystem({ store: h.store, clock: h.clock, admin: h.f.accounts, budget: shared });
    const ledger = rig(name, real);
    const n = NAMES[name];
    assert.equal(await attempt(() => ledger.run('request-1')), n.unknown);
    const id = h.store.get<{ id: string }>(`SELECT id FROM ${n.table}`)!.id;
    await assertSettlesLikeLive(
      { store: h.store, clock: h.clock, admin: h.f.accounts, budget: shared, auth: h.f.owner },
      system,
      { table: n.table as Parameters<typeof assertSettlesLikeLive>[2]['table'], where: 'id=?', args: [id] },
      {
        ...LISTED[name],
        provider: n.provider,
        cause: n.providerFailed,
        secrets: [id, ...PLAYER_WORDS],
        recover: () => ledger.restart().recover(),
      },
    );
    // The same request again says that the owner settled it (the cause the call kept says nothing about its cost); it is never sent again.
    assert.equal(await attempt(() => ledger.restart().run('request-1')), 'PAID_CALL_RECONCILED');
    assert.equal(h.state.providerCalls, 1);
  });

for (const name of LEDGERS)
  test(`${name}: a bill the shared budget refuses never keeps the ledger's other bills from being settled`, async (t) => {
    captureLogs(t);
    const h = harness(t, { reserve: 'ok', settle: new Error('rpc lost'), provider: ok });
    const settle = refusingSettle();
    const ledger = rig(name, h);
    for (const request of ['request-1', 'request-2', 'request-3']) await ledger.run(request);
    h.budget.settle = async (...args: unknown[]) => settle.check(args[0] as string);
    const restarted = ledger.restart();
    await assertRecoversPastAFailure(recoveryLines(t), settle, {
      source: LISTED[name].source,
      pending: () =>
        h.store
          .all<{ budget_id: string }>(
            `SELECT budget_id FROM ${NAMES[name].table} WHERE state='known' AND shared_settled=0 ORDER BY rowid`,
          )
          .map((row) => row.budget_id),
      recover: () => restarted.recover(),
    });
  });

/**
 * A reserve whose request was lost before the shared budget stored it: the call is UNKNOWN (it may have been reserved) and holds its
 * money locally, but the shared budget has no entry to settle.
 */
for (const name of LEDGERS)
  for (const kind of ['local', 'cloud'] as const)
    test(`${name}: a call the ${kind} shared budget never recorded settles at 0 only, without the shared budget`, async (t) => {
      captureLogs(t);
      const h = harness(t, { reserve: new Error('request lost'), settle: 'ok', provider: ok });
      const shared = kind === 'local' ? localBudget(t, h) : cloudBudget(h.clock);
      const system = consoleSystem({ store: h.store, clock: h.clock, admin: h.f.accounts, budget: shared });
      const n = NAMES[name];
      const ledger = rig(name, h);
      assert.equal(await attempt(() => ledger.run('request-1')), n.unknown);
      const lines = recoveryLines(t);
      await assertSettlesOnlyAtZero(
        { store: h.store, clock: h.clock, budget: shared, auth: h.f.owner },
        system,
        { table: n.table as Parameters<typeof assertSettlesOnlyAtZero>[2]['table'], where: '1=1', args: [] },
        { provider: n.provider, recover: () => ledger.restart().recover(), tick: h.f.advance },
      );
      assert.deepEqual(lines, []);
      assert.equal(await attempt(() => ledger.restart().run('request-1')), 'PAID_CALL_RECONCILED');
      assert.deepEqual([h.state.providerCalls, h.state.settleCalls], [0, 0]);
    });

for (const name of LEDGERS)
  test(`${name}: a known bill without a shared entry waits 10 minutes, then is marked settled once`, async (t) => {
    captureLogs(t);
    const h = harness(t, { reserve: 'ok', settle: new Error('rpc lost'), provider: ok });
    const ledger = rig(name, h);
    for (const request of ['request-1', 'request-2', 'request-3']) await ledger.run(request);
    const shared = patchySharedBudget();
    h.budget.settle = async (...args: unknown[]) => shared.settle(args[0] as string);
    h.budget.read = async (...args: unknown[]) => shared.read(args[0] as string);
    const restarted = ledger.restart();
    await assertMarksAMissingEntry(recoveryLines(t), shared, {
      source: LISTED[name].source,
      table: NAMES[name].table,
      store: h.store,
      clock: h.clock,
      recover: () => restarted.recover(),
      tick: h.f.advance,
    });
  });
