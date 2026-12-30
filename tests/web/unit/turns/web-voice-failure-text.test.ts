import assert from 'node:assert/strict';
import test from 'node:test';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { fishTransport, type FakeFish } from '../../../../apps/server/generation/web-provider-runner.ts';
import { installReplyEnds } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { WebProviderOffline } from '../../../../apps/server/generation/web-provider-offline.ts';
import { readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { chargeAdmission, ensureBalance, reconcilePoints } from '../../../../apps/server/admission/web-points.ts';
import { currentPrices } from '../../../../apps/server/admission/web-model-settings.ts';
import { syntheticTone } from '../../../../apps/server/platform/web-local-fake.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import { FishAudio } from '../../../../workers/audio/fish.ts';
import { SpeechFailure } from '../../../../workers/audio/validation-error.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { GenerationBudget, modelFixture } from '../../fixtures/model-choice.ts';
import { WebAlerts, memoryAlertState } from '../../../../apps/server/cloudflare/web-alerts.ts';
import { installWebUnknownCalls } from '../../../../apps/server/admin/web-unknown-calls.ts';
import { ALERT_DEFAULTS } from '../../../../config/web-public.ts';

/** The replies `alertsAfter` queues beside the first one, each of its own player. */
const OTHERS = ['second', 'third'];

/**
 * One reply of a player who paid for it, on the real scheduler, with the real Fish adapter; only the HTTP answers are faked. `voice`
 * answers the nth Fish call.
 */
function reply(
  t: test.TestContext,
  voice: (n: number, f: ReturnType<typeof modelFixture>) => Response,
  options: {
    twoBubbles?: boolean;
    budget?: GenerationBudget;
    fish?: FakeFish;
    hang?: true;
    model?: 's3-pro' | 'drama-3';
  } = {},
) {
  let sent = 0;
  /** Calls that never answer; they are failed when the test ends. */
  const unanswered: ((error: Error) => void)[] = [];
  const never: FakeFish = () => new Promise((_, reject) => unanswered.push(reject));
  const model = options.model ?? 's3-pro';
  const fish =
    (options.hang ? never : options.fish) ??
    fishTransport(new FishAudio({ apiKey: 'offline-only', model, fetch: async () => voice(++sent, f) }));
  const f: ReturnType<typeof modelFixture> = modelFixture(t, {
    chosen: null,
    siteVoiceModel: model,
    fish,
    fetch: (call, _n, first) => {
      const body = JSON.stringify(call.body);
      const other = OTHERS.find((id) => body.includes(`input-${id}`));
      const request = other ? readWebV7Request(f.store as unknown as WebStore, other).request : first;
      if (call.tool !== 'submit_dialogue_draft') return Response.json(acceptedAuditEnvelope(request));
      const draft = draftEnvelope(request);
      if (options.twoBubbles) {
        const fn = draft.choices[0]!.message.tool_calls[0]!.function;
        const wire = JSON.parse(fn.arguments) as { afterthoughts: { text: string; expression: string }[] };
        wire.afterthoughts = [{ text: '这是第二句。', expression: 'neutral' }];
        fn.arguments = JSON.stringify(wire);
      }
      return Response.json(draft);
    },
  });
  installReplyEnds(f.store);
  const budget = options.budget ?? f.budget;
  const runner = options.budget ? f.runnerWith(options.budget) : f.runner;
  const executors: WebProviderExecutor[] = [];
  const start_ = () => {
    const made = new WebProviderExecutor(f.store as unknown as WebStore, f.clock, runner, {
      hold: () => {},
      settled: async () => {},
    });
    executors.push(made);
    return made;
  };
  let executor = start_();
  t.after(async () => {
    for (const fail of unanswered) fail(new Error('test over'));
    for (const made of executors) await made.close();
  });
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  const start = f.clock.now();
  f.store.run(
    "UPDATE web_operations SET created_at=?,text_queued_at=?,deadline_at=? WHERE id='operation'",
    start,
    start,
    start + WEB_LIMITS.operationDeadlineMs,
  );
  ensureBalance(f.store, start, 'principal');
  const balance = () =>
    f.get<{ balance: number }>("SELECT balance FROM web_points_balance WHERE principal_id='principal'")!.balance;
  const before = balance();
  chargeAdmission(f.store, start, 'principal', 'operation', 'deepseek');
  return {
    /** The object restarts: the old coordinator's lease runs out and a new executor takes over. */
    restart() {
      f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
      executor = start_();
      return this;
    },
    f,
    budget,
    before,
    balance,
    prices: currentPrices(f.store),
    sent: () => sent,
    /** The alarm's passes, 1 s apart, then the points settlement every read of the balance makes. */
    async play(passes = 12) {
      for (let i = 0; i < passes; i++) {
        executor.managedPass('voice-failure');
        await new Promise((resolve) => setTimeout(resolve, 5));
        f.advance(1_000);
      }
      reconcilePoints(f.store, f.clock.now(), 'principal');
    },
    operation: () => ({
      ...f.get<{ status: string; quota_state: string }>(
        "SELECT status,quota_state FROM web_operations WHERE id='operation'",
      )!,
    }),
    speech: () =>
      f
        .all<{ state: string; outcome: string | null; held: number; charged: number | null; receipt: string | null }>(
          `SELECT state,outcome,held_micros held,charged_micros charged,receipt_json receipt
          FROM web_provider_attempts WHERE operation_id='operation' AND phase='speech' ORDER BY ordinal`,
        )
        .map((row) => ({ ...row, receipt: row.receipt && JSON.parse(row.receipt) })),
    bubbles: () =>
      f
        .all<{ body: string; origin: string; delivery: string; media_id: string | null }>(
          `SELECT m.body,i.origin,m.delivery,m.media_id FROM web_publication_items i JOIN messages m ON m.id=i.message_id
          WHERE i.operation_id='operation' ORDER BY i.ordinal`,
        )
        .map((row) => ({ ...row })),
    points: () =>
      f
        .all<{ source: string; reason: string; delta: number }>(
          "SELECT source,reason,delta FROM web_points_events WHERE operation_id='operation' ORDER BY rowid",
        )
        .map((row) => ({ ...row })),
    spending: () => ({ ...f.spending('fish') }),
    slots: () => f.get<{ n: number }>("SELECT reserved n FROM web_external_budgets WHERE provider='fish'")!.n,
  };
}
const wav = (body: Buffer) =>
  new Response(Uint8Array.from(body), { headers: { 'content-type': 'audio/wav', 'x-request-id': 'fish-1' } });
const truncated = () => wav(syntheticTone(300).subarray(0, 5_000));
const TRUNCATED_SHAPE = {
  bytes: 5_000,
  riffSize: 36 + 14_400,
  chunks: [
    { tag: 'fmt ', size: 16 },
    { tag: 'data', size: 14_400 },
  ],
  laterRiff: null,
};

for (const model of ['s3-pro', 'drama-3'] as const)
  test(`${model}: a voice call that ran and gave a refused WAV: the reviewed text is published as text, the bill stays, the voice points come back`, async (t) => {
    const s = reply(t, truncated, { model });
    await s.play();
    assert.deepEqual(s.operation(), { status: 'published', quota_state: 'used' });
    const bubbles = s.bubbles();
    assert.equal(bubbles.length, 1);
    assert.ok(bubbles[0]!.body.length > 0);
    assert.deepEqual([bubbles[0]!.origin, bubbles[0]!.delivery, bubbles[0]!.media_id], ['text_fallback', 'text', null]);
    assert.equal(s.sent(), 1, 'one call, never sent again');
    // The Fish bill is known and charged in full, locally and in the shared budget, once.
    const [call] = s.speech();
    assert.deepEqual([call!.state, call!.outcome], ['known', 'failed']);
    assert.ok(call!.held > 0);
    assert.equal(call!.charged, call!.held);
    assert.deepEqual(s.spending(), { held_micros: 0, spent_micros: call!.held });
    assert.deepEqual(
      [...s.budget.entries.values()].filter((entry) => entry.provider === 'fish'),
      [{ settled: true, charged: call!.held, provider: 'fish' }],
    );
    assert.equal(s.slots(), 0, 'its place is free');
    // Only the voice part of the price comes back.
    const { prices } = s;
    assert.deepEqual(s.points(), [
      { source: 'spend', reason: 'reply', delta: -(prices.perReply.deepseek + prices.voice) },
      { source: 'refund', reason: 'no_voice', delta: prices.voice },
    ]);
    assert.equal(s.balance(), s.before - prices.perReply.deepseek);
    // The receipt says what was refused.
    assert.equal(call!.receipt.failure, 'INCOMPLETE_WAV');
    assert.deepEqual(call!.receipt.wav, TRUNCATED_SHAPE);
    assert.equal(call!.receipt.providerReceipt.requestId, 'fish-1');
    assert.equal(call!.receipt.providerReceipt.model, model);
  });

test('a placeholder WAV with a LIST chunk is a voice reply: nothing is refunded', async (t) => {
  const tone = syntheticTone(300);
  const list = Buffer.from('LIST\x04\x00\x00\x00INFO', 'latin1');
  const body = Buffer.concat([tone.subarray(0, 36), list, tone.subarray(36)]);
  body.writeUInt32LE(0xffffff24, 4);
  body.writeUInt32LE(0xffffff00, 36 + list.length + 4);
  const s = reply(t, () => wav(body));
  await s.play();
  assert.deepEqual(s.operation(), { status: 'published', quota_state: 'used' });
  assert.deepEqual(
    s.bubbles().map((row) => [row.origin, row.media_id !== null]),
    [['narrative', true]],
  );
  assert.deepEqual(
    s.points().map((row) => row.reason),
    ['reply'],
  );
});

test('the second bubble gives no audio: the whole reply is text, and both calls stay billed', async (t) => {
  const s = reply(t, (n) => (n === 1 ? wav(syntheticTone(300)) : truncated()), { twoBubbles: true });
  await s.play();
  assert.equal(s.operation().status, 'published');
  assert.deepEqual(
    s.bubbles().map((row) => [row.origin, row.media_id]),
    [
      ['text_fallback', null],
      ['text_fallback', null],
    ],
  );
  assert.equal(s.sent(), 2);
  const calls = s.speech();
  assert.deepEqual(
    calls.map((row) => [row.state, row.outcome, row.charged === row.held]),
    [
      ['known', 'succeeded', true],
      ['known', 'failed', true],
    ],
  );
  assert.deepEqual(s.spending(), { held_micros: 0, spent_micros: calls[0]!.held + calls[1]!.held });
  assert.equal(
    s.f.get<{ n: number }>(
      "SELECT discarded_audio_segments n FROM web_operation_metrics WHERE operation_id='operation'",
    )!.n,
    1,
    'the paid first bubble is counted as discarded',
  );
  assert.deepEqual(
    s.points().filter((row) => row.source === 'refund'),
    [{ source: 'refund', reason: 'no_voice', delta: s.prices.voice }],
  );
});

test('silence is a refused voice too: published as text', async (t) => {
  const s = reply(t, () => wav(Buffer.concat([syntheticTone(300).subarray(0, 44), Buffer.alloc(14_400)])));
  await s.play();
  assert.equal(s.operation().status, 'published');
  assert.equal(s.speech()[0]!.receipt.failure, 'SILENT_AUDIO_RESPONSE');
  assert.equal(s.sent(), 1);
});

test('a billed call that was given up before its audio was judged fails the reply as before: no text, the bill recorded', async (t) => {
  for (const code of ['AUDIO_REQUEST_TIMEOUT', 'AUDIO_REQUEST_ABORTED'])
    await t.test(code, async (t) => {
      const s = reply(t, truncated, {
        fish: async (wire) => {
          throw new SpeechFailure(code, {
            provider: 'fish',
            model: wire.model,
            elapsedMs: 1,
            requestId: 'fish-1',
            inputCharacters: [...wire.speech.text].length,
            inputUTF8Bytes: wire.billedTextBytes,
            billedAmount: null,
          });
        },
      });
      await s.play();
      assert.deepEqual(s.operation(), { status: 'failed', quota_state: 'released' });
      assert.deepEqual(s.bubbles(), []);
      const [call] = s.speech();
      assert.deepEqual([call!.state, call!.outcome, call!.charged], ['known', 'failed', call!.held]);
      assert.equal(call!.receipt.failure, code);
      assert.deepEqual(segments(s), ['pending']);
    });
});

const segments = (s: ReturnType<typeof reply>) =>
  s.f
    .all<{ state: string }>(
      "SELECT state FROM web_provider_voice_segments WHERE operation_id='operation' ORDER BY ordinal",
    )
    .map((row) => row.state);
/** The text reached the player and the voice call stands UNKNOWN: its money held in both budgets, its place free. */
function answeredAsTextWithUnknownCall(s: ReturnType<typeof reply>) {
  assert.deepEqual(s.operation(), { status: 'published', quota_state: 'used' });
  assert.deepEqual(
    s.bubbles().map((row) => [row.origin, row.media_id]),
    [['text_fallback', null]],
  );
  const [call] = s.speech();
  assert.deepEqual([call!.state, call!.charged], ['unknown', null]);
  assert.deepEqual(s.spending(), { held_micros: call!.held, spent_micros: 0 });
  assert.deepEqual(
    [...s.budget.entries.values()].filter((entry) => entry.provider === 'fish'),
    [{ settled: false, charged: null, provider: 'fish' }],
  );
  assert.equal(
    s.f.get<{ state: string }>(
      "SELECT dispatch_state state FROM web_external_attempts WHERE operation_id='operation' AND phase='speech'",
    )!.state,
    'unknown',
  );
  assert.equal(s.slots(), 0, 'its place is free');
  assert.deepEqual(segments(s), ['pending']);
  assert.deepEqual(
    s.points().filter((row) => row.source === 'refund'),
    [{ source: 'refund', reason: 'no_voice', delta: s.prices.voice }],
  );
}

test('an UNKNOWN voice call (HTTP 500): the reviewed text is published, the call is never sent again and its money stays held', async (t) => {
  const s = reply(t, () => new Response('{}', { status: 500 }));
  await s.play();
  answeredAsTextWithUnknownCall(s);
  assert.equal(s.sent(), 1);
});

test('the second bubble is UNKNOWN: the whole reply is text, the first call stays billed and the second held', async (t) => {
  const s = reply(t, (n) => (n === 1 ? wav(syntheticTone(300)) : new Response('{}', { status: 500 })), {
    twoBubbles: true,
  });
  await s.play();
  assert.equal(s.operation().status, 'published');
  assert.deepEqual(
    s.bubbles().map((row) => row.origin),
    ['text_fallback', 'text_fallback'],
  );
  const calls = s.speech();
  assert.deepEqual(
    calls.map((row) => row.state),
    ['known', 'unknown'],
  );
  assert.deepEqual(s.spending(), { held_micros: calls[1]!.held, spent_micros: calls[0]!.held });
  assert.deepEqual(segments(s), ['complete', 'pending']);
  assert.equal(s.sent(), 2);
});

test('the voice service call throws: the same, and the owner can still settle the call from the bill', async (t) => {
  let calls = 0;
  const s = reply(t, truncated, {
    fish: async () => {
      calls++;
      throw new Error('Network connection lost.');
    },
  });
  await s.play();
  answeredAsTextWithUnknownCall(s);
  assert.equal(calls, 1);
  new WebProviderOffline(s.f.store, s.f.clock).reconcileUnknown(
    { operationId: 'operation', phase: 'speech', ordinal: 0 },
    0,
  );
  assert.deepEqual(s.spending(), { held_micros: 0, spent_micros: 0 });
  assert.equal(s.operation().status, 'published');
});

test('a voice call still open when the object restarts: UNKNOWN, and the text is published', async (t) => {
  const s = reply(t, truncated, { hang: true });
  await s.play(3);
  assert.deepEqual(segments(s), ['running']);
  await s.restart().play();
  answeredAsTextWithUnknownCall(s);
});

test('an open voice call of a reply past its deadline fails it as before, and no segment stays running', async (t) => {
  const s = reply(t, truncated, { hang: true });
  await s.play(3);
  s.f.advance(WEB_LIMITS.operationDeadlineMs);
  await s.restart().play();
  assert.deepEqual(s.operation(), { status: 'failed', quota_state: 'released' });
  assert.deepEqual(s.bubbles(), []);
  assert.equal(s.speech()[0]!.state, 'unknown');
  assert.deepEqual(segments(s), ['pending']);
});

test('the shared settlement of the failed call is lost: the text is published all the same, and the bill is not sent again', async (t) => {
  class LosesFish extends GenerationBudget {
    lost = 0;
    override settleAttempt(...args: Parameters<GenerationBudget['settleAttempt']>) {
      if (args[1].phase === 'speech') {
        this.lost++;
        throw new Error('OFFLINE_SETTLEMENT_LOST');
      }
      super.settleAttempt(...args);
    }
  }
  const budget = new LosesFish();
  const s = reply(t, truncated, { budget });
  await s.play();
  assert.equal(budget.lost, 1);
  assert.equal(s.operation().status, 'published');
  assert.deepEqual(
    s.bubbles().map((row) => row.origin),
    ['text_fallback'],
  );
  const [call] = s.speech();
  assert.deepEqual([call!.state, call!.outcome, call!.charged], ['known', 'failed', call!.held]);
  assert.equal(s.sent(), 1);
});

test("the player's content is gone when the refused voice arrives: the bill is recorded and nothing is published", async (t) => {
  const s = reply(t, (_n, f) => {
    f.store.run("DELETE FROM web_signup_bonus WHERE principal_id='principal'");
    f.store.run("UPDATE web_guest_retention SET expires_at=? WHERE principal_id='principal'", f.clock.now());
    return truncated();
  });
  await s.play();
  assert.deepEqual(s.bubbles(), []);
  assert.equal(s.operation().status, 'failed');
  const [call] = s.speech();
  assert.deepEqual([call!.state, call!.outcome, call!.charged], ['known', 'failed', call!.held]);
  assert.deepEqual(s.spending(), { held_micros: 0, spent_micros: call!.held });
});

/** Three players get one reply each while every voice call is answered by `voice`; the owner's hourly mails after that. */
async function alertsAfter(t: test.TestContext, voice: () => Response, options: Parameters<typeof reply>[2] = {}) {
  const s = reply(t, voice, options);
  installWebUnknownCalls(s.f.store);
  for (const id of OTHERS) s.f.addOperation(id, '在吗', 'deepseek', s.f.addPlayer(id));
  await s.play(60);
  const statuses = s.f
    .all<{ status: string }>('SELECT status FROM web_operations ORDER BY id')
    .map((row) => row.status);
  const mails: string[] = [];
  await new WebAlerts({
    store: s.f.store,
    clock: s.f.clock,
    config: { ...ALERT_DEFAULTS, to: 'owner@example.com', digestHourUtc: 23 },
    mail: { send: async ({ subject, text }) => void (subject.includes('没有语音') && mails.push(text)) },
    state: memoryAlertState(),
    budget: async () => [],
    emailDailyCap: null,
  }).check();
  return { statuses, mails };
}

test('the hourly alert names why the voice is gone, whichever way the call failed', async (t) => {
  const http = (status: number) => () => new Response('{}', { status });
  for (const [code, voice] of [
    ['INCOMPLETE_WAV', truncated],
    ['FISH_BALANCE_REQUIRED', http(402)],
    ['FISH_UNAVAILABLE', http(500)],
    ['FISH_RATE_LIMITED', http(429)],
  ] as const)
    await t.test(code, async (t) => {
      const { statuses, mails } = await alertsAfter(t, voice);
      assert.deepEqual(statuses, ['published', 'published', 'published']);
      assert.equal(mails.length, 1);
      assert.match(mails[0]!, new RegExp(`有 3/3 条.*只发了文字 3 条，生成失败 0 条.*失败代码：${code}（3 条）`));
    });
  await t.test('a billed call that was given up fails the replies', async (t) => {
    const { statuses, mails } = await alertsAfter(t, truncated, {
      fish: async (wire) => {
        throw new SpeechFailure('AUDIO_REQUEST_TIMEOUT', {
          provider: 'fish',
          model: wire.model,
          elapsedMs: 1,
          requestId: 'fish-1',
          inputCharacters: [...wire.speech.text].length,
          inputUTF8Bytes: wire.billedTextBytes,
          billedAmount: null,
        });
      },
    });
    assert.deepEqual(statuses, ['failed', 'failed', 'failed']);
    assert.match(mails[0]!, /只发了文字 0 条，生成失败 3 条.*失败代码：AUDIO_REQUEST_TIMEOUT（3 条）/);
  });
  await t.test('voices that work: no mail', async (t) => {
    const { statuses, mails } = await alertsAfter(t, () => wav(syntheticTone(300)));
    assert.deepEqual(statuses, ['published', 'published', 'published']);
    assert.deepEqual(mails, []);
  });
});
