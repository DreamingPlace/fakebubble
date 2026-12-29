import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
  ALERT_COOLDOWN_MS,
  HOUR_MS,
  WebAlerts,
  memoryAlertState,
  recordAlarmStuck,
  type AlertBudgetRow,
} from '../../../../apps/server/cloudflare/web-alerts.ts';
import { ALERT_DEFAULTS, webPublicFromEnv, type WebAlertConfig } from '../../../../config/web-public.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import type { SchemaObjectType } from '../../../../apps/server/platform/store-contract.ts';
import { databaseHas } from '../../../../apps/server/platform/store.ts';
import { installWebByok } from '../../../../apps/server/byok/web-byok-schema.ts';
import { WebByok } from '../../../../apps/server/byok/web-byok.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { WebStageQueue } from '../../../../apps/server/admission/web-stage-queue.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';

const T0 = Date.parse('2026-10-11T00:30:00.000Z');
const config: WebAlertConfig = {
  to: 'owner@example.com',
  errorsPerHour: 5,
  dailySpendMicros: 1_000_000,
  budgetPercent: 80,
  validationFailPercent: 20,
  validationMinSamples: 10,
  digestHourUtc: 1,
};

function fixture(overrides: Partial<WebAlertConfig> = {}, budget: AlertBudgetRow[] = []) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE web_operations(id TEXT PRIMARY KEY,status TEXT,created_at INTEGER,audio_queued_at INTEGER);
    CREATE TABLE web_operation_metrics(operation_id TEXT PRIMARY KEY,fallback_used INTEGER,fallback_reason TEXT);
    CREATE TABLE web_provider_attempts(operation_id TEXT,state TEXT,settled_at INTEGER,charged_micros INTEGER,
      phase TEXT,ordinal INTEGER,outcome TEXT,receipt_json TEXT);
    CREATE TABLE web_embed_attempts(id TEXT,state TEXT,settled_at INTEGER,charged_micros INTEGER);
    CREATE TABLE web_external_attempts(operation_id TEXT,dispatch_state TEXT);
    CREATE TABLE web_player_email_daily(day TEXT PRIMARY KEY,sends INTEGER);
    CREATE TABLE web_player_logins(principal_id TEXT PRIMARY KEY,email_norm TEXT,created_at INTEGER);
  `);
  const store = {
    get: (sql: string, ...args: never[]) => db.prepare(sql).get(...args),
    all: (sql: string, ...args: never[]) => db.prepare(sql).all(...args),
    has: (name: string, type?: SchemaObjectType) => databaseHas(db, name, type),
  };
  let now = T0;
  const mails: { subject: string; text: string }[] = [];
  const failing = { value: false };
  const state = memoryAlertState();
  const make = (emailDailyCap: number | null = 200) =>
    new WebAlerts({
      store: store as never,
      clock: { now: () => now },
      config: { ...config, ...overrides },
      mail: {
        send: async (message) => {
          mails.push(message);
          if (failing.value) throw new Error('mail down: owner@example.com');
        },
      },
      state,
      budget: async () => budget,
      emailDailyCap,
    });
  let ops = 0;
  return {
    db,
    state,
    mails,
    failing,
    alerts: make(),
    make,
    advance: (ms: number) => void (now += ms),
    now: () => now,
    op: (status: string, ageMs = 1000) =>
      db
        .prepare('INSERT INTO web_operations(id,status,created_at) VALUES (?,?,?)')
        .run(`op-${++ops}`, status, now - ageMs),
    /** A reply whose text went on to its voice `ageMs` ago: voiced, published as text only, or ended with `status`. */
    voice: (how: 'voiced' | 'text' | 'failed' | 'cancelled' | 'audio_running', code?: string, ageMs = 1000) => {
      const id = `op-${++ops}`;
      db.prepare('INSERT INTO web_operations VALUES (?,?,?,?)').run(
        id,
        how === 'voiced' || how === 'text' ? 'published' : how,
        now - ageMs,
        now - ageMs,
      );
      if (how === 'text') db.prepare("INSERT INTO web_operation_metrics VALUES (?,1,'rate_limited')").run(id);
      if (code)
        db.prepare(
          `INSERT INTO web_provider_attempts(operation_id,state,phase,ordinal,outcome,receipt_json)
          VALUES (?,'known','speech',0,'failed',?)`,
        ).run(id, JSON.stringify({ failure: code }));
      return id;
    },
    spend: (micros: number, ageMs = 1000) =>
      db
        .prepare(
          "INSERT INTO web_provider_attempts(operation_id,state,settled_at,charged_micros) VALUES ('x','known',?,?)",
        )
        .run(now - ageMs, micros),
    unknown: (table: 'web_provider_attempts' | 'web_embed_attempts' | 'web_external_attempts') =>
      db.exec(
        table === 'web_external_attempts'
          ? "INSERT INTO web_external_attempts VALUES ('x','unknown')"
          : `INSERT INTO ${table}(state) VALUES ('unknown')`,
      ),
  };
}
const quiet = (alert: { subject: string; text: string }) => {
  // No player content: no address, no long hex id/token, no token-like string, no chat text.
  assert.doesNotMatch(alert.text + alert.subject, /@|[a-f0-9]{16,}|[A-Za-z0-9_-]{32,}/);
  // The product is Burbur: the owner's alert and digest subjects start with its name.
  assert.match(alert.subject, /^Burbur /);
};

test('nothing fires below the thresholds, and the hour gate runs the pass once per hour', async () => {
  const f = fixture({ digestHourUtc: 23 });
  for (let i = 0; i < 9; i++) f.op('published');
  assert.deepEqual(await f.alerts.check(), { ran: true, sent: [] });
  assert.deepEqual(await f.alerts.check(), { ran: false, sent: [] }, 'same hour: skipped');
  f.advance(HOUR_MS - 1);
  assert.equal((await f.alerts.check()).ran, false);
  f.advance(1);
  assert.equal((await f.alerts.check()).ran, true);
  assert.equal(f.mails.length, 0);
});

test('every alert type fires, once per 6 hours, in plain Chinese with no player data', async () => {
  const budget: AlertBudgetRow[] = [
    { provider: 'deepseek', allowanceMicros: 1_000_000, spentMicros: 700_000, heldMicros: 100_000 },
    { provider: 'fish', allowanceMicros: null, spentMicros: 5, heldMicros: 0 },
  ];
  const f = fixture({}, budget);
  // 5xx count
  for (let i = 0; i < 5; i++) await f.alerts.recordError();
  // daily spend, unknown attempts (one per source), email cap, 10 replies of which 3 failed
  f.spend(1_500_000);
  for (const table of ['web_provider_attempts', 'web_embed_attempts', 'web_external_attempts'] as const)
    f.unknown(table);
  f.db
    .prepare('INSERT INTO web_player_email_daily VALUES (?,?)')
    .run(new Date(f.now()).toISOString().slice(0, 10), 200);
  for (let i = 0; i < 7; i++) f.op('published');
  for (let i = 0; i < 3; i++) f.op('failed');
  // a message that must never appear in a mail
  f.db.prepare('INSERT INTO web_player_logins VALUES (?,?,?)').run('principal-1', 'someone@example.com', f.now());

  const first = await f.alerts.check();
  assert.deepEqual(first.sent.sort(), [
    'budget-cap',
    'daily-spend',
    'email-cap',
    'errors',
    'unknown-attempt',
    'validation-rate',
  ]);
  assert.equal(f.mails.length, 6);
  for (const mail of f.mails) quiet(mail);
  const bySubject = (needle: string) => f.mails.find((mail) => mail.subject.includes(needle))!.text;
  assert.match(bySubject('服务错误'), /5 次错误.*阈值 5/);
  assert.match(bySubject('今日花费'), /1\.50.*1\.00/);
  assert.match(bySubject('结果未知'), /文字\/语音 1 条，外部 1 条，向量 1 条/);
  assert.match(bySubject('预算'), /已达预算上限的 80%（阈值 80%）/);
  assert.match(bySubject('验证邮件'), /200 封/);
  assert.match(bySubject('失败率'), /3\/10.*30%.*20%/);

  // Inside the 6-hour cooldown the same conditions send nothing, however often the hourly pass runs.
  for (let hour = 1; hour <= 5; hour++) {
    f.advance(HOUR_MS);
    assert.deepEqual(
      (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
      [],
      `hour ${hour}`,
    );
  }
  assert.equal(f.mails.filter((mail) => !mail.subject.includes('日报')).length, 6);
  // After 6 hours the standing conditions send again (unknown only when a NEW unknown appeared).
  f.advance(HOUR_MS);
  const again = await f.alerts.check();
  // (the errors and the failed replies are older than an hour by now, so those conditions no longer hold)
  assert.deepEqual(again.sent.filter((type) => type !== 'digest').sort(), ['budget-cap', 'daily-spend', 'email-cap']);
  f.unknown('web_embed_attempts');
  f.advance(ALERT_COOLDOWN_MS);
  assert.ok((await f.alerts.check()).sent.includes('unknown-attempt'));
});

test('a failed mail is claimed first and never retried inside the window', async () => {
  const f = fixture();
  f.failing.value = true;
  f.unknown('web_provider_attempts');
  assert.deepEqual(await f.alerts.check(), { ran: true, sent: [] });
  assert.equal(f.mails.length, 1, 'one attempt');
  // The mailer recovers; the next hourly passes (inside the window) do not retry.
  f.failing.value = false;
  for (let i = 0; i < 5; i++) {
    f.advance(HOUR_MS);
    await f.alerts.check();
  }
  assert.equal(f.mails.filter((mail) => mail.subject.includes('结果未知')).length, 1);
  // A restart (a new object over the same stored state) does not resend either.
  const restarted = f.make();
  f.advance(1000);
  await restarted.check();
  assert.equal(f.mails.filter((mail) => mail.subject.includes('结果未知')).length, 1);
  // The error text of the failing mailer (it contained an address) was never put into any mail or report.
  for (const mail of f.mails) assert.ok(!mail.text.includes('mail down'));
});

test('a throwing evaluator does not stop the others, and its error text is not reported', async () => {
  const reports: string[] = [];
  const f = fixture();
  f.db.exec('DROP TABLE web_operations');
  for (let i = 0; i < 5; i++) await f.alerts.recordError();
  const alerts = new WebAlerts({
    store: {
      get: (sql: string, ...a: never[]) => f.db.prepare(sql).get(...a),
      all: () => [],
      has: (name: string, type?: SchemaObjectType) => databaseHas(f.db, name, type),
    } as never,
    clock: { now: () => f.now() },
    config,
    mail: { send: async (message) => void f.mails.push(message) },
    state: f.state,
    budget: async () => {
      throw new Error('budget down');
    },
    emailDailyCap: 200,
    report: (event) => void reports.push(event),
  });
  const result = await alerts.check();
  assert.deepEqual(result.sent, ['errors']);
  assert.ok(reports.some((event) => event.startsWith('alert_evaluate_failed:')));
  assert.ok(reports.every((event) => !event.includes('down')));
});

test('daily digest: once per UTC day at the configured hour, short and without player data', async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) f.op('published');
  f.op('failed');
  f.spend(250_000);
  f.db.prepare('INSERT INTO web_player_logins VALUES (?,?,?)').run('p1', 'a@example.com', f.now());
  f.db.prepare('INSERT INTO web_player_logins VALUES (?,?,?)').run('p2', 'b@example.com', f.now());
  assert.deepEqual((await f.alerts.check()).sent, [], '00:30 UTC is before the digest hour');
  f.advance(HOUR_MS); // 01:30
  assert.deepEqual((await f.alerts.check()).sent, ['digest']);
  const digest = f.mails.at(-1)!;
  quiet(digest);
  assert.match(digest.text, /回复：4 条/);
  assert.match(digest.text, /新注册：2 人/);
  assert.match(digest.text, /约 0\.25/);
  assert.match(digest.text, /失败回复：1 条/);
  for (let i = 0; i < 5; i++) {
    f.advance(HOUR_MS);
    assert.deepEqual((await f.alerts.check()).sent, [], 'no second digest the same UTC day');
  }
  // The next day's digest.
  f.advance(24 * HOUR_MS);
  assert.deepEqual((await f.alerts.check()).sent, ['digest']);
});

test('a low sample is not a failure rate, and an unlimited budget never alerts', async () => {
  const f = fixture({}, [{ provider: 'deepseek', allowanceMicros: null, spentMicros: 9e12, heldMicros: 0 }]);
  f.op('failed');
  f.op('failed');
  assert.deepEqual(await f.alerts.check(), { ran: true, sent: [] });
});

test('voice-lost: at least 3 replies reached their voice in the last hour and more than half have none', async () => {
  const quietHour = { digestHourUtc: 23, validationMinSamples: 100 };
  const sent = async (fill: (f: ReturnType<typeof fixture>) => void) => {
    const f = fixture(quietHour);
    fill(f);
    return (await f.alerts.check()).sent;
  };
  const times = (n: number, run: () => unknown) => Array.from({ length: n }, run);
  assert.deepEqual(await sent((f) => times(2, () => f.voice('text'))), [], 'two replies are too few');
  assert.deepEqual(await sent((f) => times(3, () => f.voice('text'))), ['voice-lost']);
  assert.deepEqual(
    await sent((f) => {
      times(2, () => f.voice('text'));
      times(2, () => f.voice('voiced'));
    }),
    [],
    'exactly half is not more than half',
  );
  assert.deepEqual(
    await sent((f) => {
      times(2, () => f.voice('text'));
      times(2, () => f.voice('text', undefined, HOUR_MS + 1));
      f.voice('voiced');
      f.voice('voiced');
    }),
    [],
    'older than an hour does not count',
  );
  assert.deepEqual(
    await sent((f) => {
      times(2, () => f.voice('text'));
      times(3, () => f.voice('cancelled'));
      times(3, () => f.voice('audio_running'));
      times(3, () => f.op('failed'));
    }),
    [],
    'cancelled, still running, or failed before the voice: not counted',
  );
});

test('voice-lost: the mail counts both ways to lose the voice and names the top code, once per 6 hours', async () => {
  const f = fixture({ digestHourUtc: 23, validationMinSamples: 100 });
  f.voice('voiced');
  f.voice('text', 'INCOMPLETE_WAV');
  f.voice('text', 'INCOMPLETE_WAV');
  f.voice('failed', 'AUDIO_REQUEST_TIMEOUT');
  f.voice('text', 'someone@example.com said hi');
  assert.deepEqual((await f.alerts.check()).sent, ['voice-lost']);
  const mail = f.mails.at(-1)!;
  quiet(mail);
  assert.match(mail.subject, /多数回复没有语音/);
  assert.match(mail.text, /有 4\/5 条.*只发了文字 3 条，生成失败 1 条/);
  assert.match(mail.text, /最常见的失败代码：INCOMPLETE_WAV（2 条）/);
  for (let hour = 1; hour < 6; hour++) {
    f.advance(HOUR_MS);
    for (let i = 0; i < 3; i++) f.voice('text');
    assert.deepEqual((await f.alerts.check()).sent, [], `hour ${hour}`);
  }
  f.advance(HOUR_MS);
  for (let i = 0; i < 3; i++) f.voice('text');
  assert.deepEqual((await f.alerts.check()).sent, ['voice-lost']);
  assert.match(f.mails.at(-1)!.text, /失败代码：未记录（3 条）/);
});

/** A registered player on the real pipeline with fake providers, in private and in a group. `silent`: every voice is refused. */
function pipelineFixture(t: TestContext, silent: boolean) {
  const f = groupChatFixture(t);
  const { store, clock, application } = f;
  const player = f.player('a@example.com');
  store.run('UPDATE web_points_balance SET balance=10000 WHERE principal_id=?', player.principalId);
  // The fake writer of the pipeline answers in this style, which every group reply has whatever the setting.
  writeWriter(store, clock.now(), 'owner', 'v8');
  const pipeline = groupReplies(f, { singleCall: true, silent: () => silent });
  const mails: { subject: string; text: string }[] = [];
  const ipHash = 'a'.repeat(64);
  let requests = 0;
  return {
    ...f,
    player,
    pipeline,
    mails,
    admit: () =>
      application.admission.admit({
        principalId: player.principalId,
        requestId: `private-${++requests}`,
        characterId: CAST[0],
        text: '在吗',
        ipHash,
      }),
    /** One group message, answered by two characters. */
    async groupTurn() {
      writeGroupSettings(store, clock.now(), 'owner', {
        priceMultiplier: 2,
        maxSpeakers: 3,
        speakerWeights: [0, 100, 0],
      });
      const { groupId } = application.groups.create(player, {
        requestId: 'group',
        name: '周末小队',
        characterIds: [...CAST],
      }).group;
      application.turns.addGroupBubble(player, { requestId: 'bubble', groupId, text: '在吗', mentions: [], ipHash });
      f.advance(TURN_QUIET_MS);
      application.turns.pass();
      while (await pipeline.reply()) application.turns.pass();
    },
    check: () =>
      new WebAlerts({
        store,
        clock,
        config: { ...config, digestHourUtc: 23, dailySpendMicros: 1e12, validationMinSamples: 100 },
        mail: { send: async (message) => void mails.push(message) },
        state: memoryAlertState(),
        budget: async () => [],
        emailDailyCap: null,
      }).check(),
  };
}

test('voice-lost: a private reply and the replies of a group turn count alike', async (t) => {
  const f = pipelineFixture(t, true);
  f.admit();
  await f.pipeline.reply();
  assert.deepEqual((await f.check()).sent, []);
  await f.groupTurn();
  assert.deepEqual((await f.check()).sent, ['voice-lost']);
  quiet(f.mails[0]!);
  assert.match(f.mails[0]!.text, /有 3\/3 条.*失败代码：WEB_PROVIDER_VOICE_UNAPPROVED（3 条）/);
});

test('voice-lost: a reply on a player key that was admitted without voice is not a lost voice', async (t) => {
  const f = pipelineFixture(t, false);
  installWebByok(f.store, f.clock.now(), 2);
  const byok = new WebByok(f.store, f.clock, Buffer.alloc(32, 5), {
    enabled: true,
    list: async () => ({ ok: true, models: [{ id: 'grok-9', name: 'Grok 9' }] }),
  });
  f.application.admission.useByok(byok);
  f.pipeline.runner.useByok(byok);
  const owner = { principalId: f.player.principalId, worldId: f.player.world_id };
  const saved = await byok.save(owner, {
    requestId: 'req-00000001',
    provider: 'xai',
    key: 'sk-player-0123456789abcdef',
  });
  assert.ok(saved.ok);
  await byok.select(owner, { keyId: saved.key.id, model: 'grok-9' });
  f.store.run('UPDATE web_points_balance SET balance=0 WHERE principal_id=?', f.player.principalId);
  const replies = () =>
    f.store.all<{ status: string; fallback_used: number }>(
      'SELECT o.status,m.fallback_used FROM web_operations o JOIN web_operation_metrics m ON m.operation_id=o.id',
    );
  const queue = new WebStageQueue(f.store, f.clock, randomUUID);
  for (let i = 0; i < 3; i++) {
    f.admit();
    const operationId = await f.pipeline.reply();
    const lease = queue.acquireCoordinator('publisher');
    await f.pipeline.runner.publishTextFallback(lease, operationId!);
    queue.releaseCoordinator(lease);
  }
  assert.deepEqual(
    replies().map((row) => [row.status, row.fallback_used]),
    Array(3).fill(['published', 1]),
  );
  assert.deepEqual((await f.check()).sent, []);
});

test('the alarm asks to wake an hour after the last pass', async () => {
  const f = fixture();
  assert.equal(f.alerts.nextDue(), T0 + HOUR_MS);
  await f.alerts.check();
  assert.equal(f.alerts.nextDue(), T0 + HOUR_MS);
  f.advance(10 * 60_000);
  await f.alerts.check();
  assert.equal(f.alerts.nextDue(), T0 + HOUR_MS, 'gated: still an hour after the real pass');
});

test('thresholds are Worker vars with safe defaults, validated, and everything is off by default', () => {
  assert.equal(webPublicFromEnv({}).alerts, null);
  assert.equal(webPublicFromEnv({ ALERTS_ENABLED: 'false', ALERT_EMAIL_TO: 'owner@example.com' }).alerts, null);
  const on = webPublicFromEnv({ ALERTS_ENABLED: 'true', ALERT_EMAIL_TO: 'owner@example.com' }).alerts!;
  assert.deepEqual(
    { ...on, to: undefined },
    { ...ALERT_DEFAULTS, to: undefined },
    'the documented defaults apply when no threshold is set',
  );
  assert.equal(
    webPublicFromEnv({ ALERTS_ENABLED: 'true', ALERT_EMAIL_TO: 'owner@example.com', ALERT_ERRORS_PER_HOUR: '3' })
      .alerts!.errorsPerHour,
    3,
  );
  for (const bad of [
    { ALERT_EMAIL_TO: 'not an address' },
    {},
    { ALERT_EMAIL_TO: 'a@b.co', ALERT_BUDGET_PERCENT: '0' },
    { ALERT_EMAIL_TO: 'a@b.co', ALERT_ERRORS_PER_HOUR: 'many' },
    { ALERT_EMAIL_TO: 'a@b.co', ALERT_DIGEST_HOUR_UTC: '24' },
  ])
    assert.throws(
      () => webPublicFromEnv({ ALERTS_ENABLED: 'true', ...bad }),
      (error) => error instanceof DomainError,
    );
});

test('price-expiry alert: fires under 7 days (and when already expired), once per 6-hour window; the digest shows the earliest expiry', async () => {
  const { PROVIDER_PRICES } = await import('../../../../apps/server/generation/web-provider-configuration.ts');
  const f = fixture({ digestHourUtc: 23 });
  f.db.exec(
    'CREATE TABLE web_provider_prices(id TEXT,provider TEXT,model TEXT,phase TEXT,valid_from INTEGER,valid_until INTEGER)',
  );
  const insert = f.db.prepare('INSERT INTO web_provider_prices VALUES (?,?,?,?,?,?)');
  const DAY = 24 * HOUR_MS;
  PROVIDER_PRICES.forEach((p, i) =>
    insert.run(`row-${i}`, p.provider, p.model, p.phase, f.now() - DAY, f.now() + (i === 0 ? 8 : 40) * DAY),
  );
  assert.deepEqual((await f.alerts.check()).sent, [], '8 days left is outside the window');
  f.advance(DAY + HOUR_MS); // 6.96 days left for the earliest price
  assert.deepEqual((await f.alerts.check()).sent, ['price-expiry']);
  quiet(f.mails.at(-1)!);
  assert.match(f.mails.at(-1)!.text, /7 天内到期/);
  for (let i = 0; i < 5; i++) {
    f.advance(HOUR_MS);
    assert.deepEqual((await f.alerts.check()).sent, [], 'no second mail inside the 6-hour window');
  }
  f.advance(HOUR_MS);
  assert.deepEqual((await f.alerts.check()).sent, ['price-expiry'], 'a new window mails again');
  // Digest: the earliest expiry.
  const g = fixture({ digestHourUtc: 0 });
  g.db.exec(
    'CREATE TABLE web_provider_prices(id TEXT,provider TEXT,model TEXT,phase TEXT,valid_from INTEGER,valid_until INTEGER)',
  );
  g.db
    .prepare('INSERT INTO web_provider_prices VALUES (?,?,?,?,?,?)')
    .run('row', PROVIDER_PRICES[1].provider, PROVIDER_PRICES[1].model, PROVIDER_PRICES[1].phase, 0, g.now() - HOUR_MS);
  const sent = (await g.alerts.check()).sent;
  assert.deepEqual(sent.sort(), ['digest', 'price-expiry'], 'an already expired price alerts too');
  assert.match(g.mails.find((m) => m.subject.includes('日报'))!.text, /最早的价格到期：UTC 2026-10-10/);
});

/** The same fixture with the retention ledger's held count wired in (production: business.ts). */
function heldFixture() {
  const f = fixture({ digestHourUtc: 23 });
  const held = { value: 0 };
  const store = {
    get: (sql: string, ...args: never[]) => f.db.prepare(sql).get(...args),
    all: (sql: string, ...args: never[]) => f.db.prepare(sql).all(...args),
    has: (name: string, type?: SchemaObjectType) => databaseHas(f.db, name, type),
  };
  const alerts = new WebAlerts({
    store: store as never,
    clock: { now: () => f.now() },
    config: { ...config, digestHourUtc: 23 },
    mail: { send: async (message) => void f.mails.push(message) },
    state: f.state,
    budget: async () => [],
    emailDailyCap: 200,
    retentionHeld: async () => held.value,
  });
  return { ...f, alerts, held };
}

test('66b purge-held: one mail per newly held guest (a high-water mark), none while the count stands or falls', async () => {
  const f = heldFixture();
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    [],
    'nothing held',
  );
  f.held.value = 1;
  f.advance(HOUR_MS);
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    ['purge-held'],
  );
  const mail = f.mails.at(-1)!;
  quiet(mail);
  assert.match(mail.subject, /无法清除/);
  assert.match(mail.text, /1 位/);
  for (let hour = 0; hour < 30; hour++) {
    f.advance(HOUR_MS);
    assert.deepEqual(
      (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
      [],
      `the same guest held, hour ${hour}: no repeat`,
    );
  }
  f.held.value = 0; // the owner's 重试清除 purged it
  f.advance(HOUR_MS);
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    [],
  );
  f.held.value = 1; // a new one
  f.advance(HOUR_MS);
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    ['purge-held'],
  );
});

test('66b alarm-stuck: the no-progress guard mails once per source per UTC day, naming only the fixed source', async () => {
  const f = heldFixture();
  await recordAlarmStuck(f.state, 'retention', f.now());
  await recordAlarmStuck(f.state, 'deletion,turns', f.now());
  await recordAlarmStuck(f.state, 'not a source; DROP', f.now()); // never a free text: ignored
  const first = await f.alerts.check();
  assert.deepEqual(
    first.sent.filter((type) => type !== 'digest'),
    ['alarm-stuck', 'alarm-stuck'],
  );
  for (const mail of f.mails) quiet(mail); // (the daily digest, if any, is quiet too)
  assert.ok(f.mails.some((mail) => mail.text.includes('来源：retention')));
  assert.ok(f.mails.some((mail) => mail.text.includes('来源：deletion,turns')));
  // The guard engages again the same day: no second mail.
  for (let hour = 0; hour < 10; hour++) {
    f.advance(HOUR_MS);
    await recordAlarmStuck(f.state, 'retention', f.now());
    assert.deepEqual(
      (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
      [],
      `hour ${hour}`,
    );
  }
  // The next UTC day it is mailed again (once), and only if it engaged within the last day.
  f.advance(14 * HOUR_MS);
  await recordAlarmStuck(f.state, 'retention', f.now());
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    ['alarm-stuck'],
  );
  f.advance(2 * 24 * HOUR_MS);
  assert.deepEqual(
    (await f.alerts.check()).sent.filter((type) => type !== 'digest'),
    [],
    'not engaged for a day: nothing',
  );
});
