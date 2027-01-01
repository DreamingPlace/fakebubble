// the welcome fixtures/assertions in this file moved from welcome {text,version} to welcomes [{id,text,weight}]; nothing else was changed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../apps/server/platform/store.ts';
import { migrateWebProviderOffline } from '../../../../apps/server/generation/web-provider-migration.ts';
import { localTime } from '../../../../packages/domain/schedule.ts';
import type { WebRuntimeStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { configureWebProvider } from '../../../../apps/server/generation/web-provider-configuration.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';
import { WebAccountAdmin } from '../../../../apps/server/admin/web-account-admin.ts';
import { WebCharacterAdmin } from '../../../../apps/server/characters/web-character-admin.ts';
import { installWebCharacterCatalog } from '../../../../apps/server/characters/web-character-catalog.ts';
import { WebCharacterPreviews, readWebPreview } from '../../../../apps/server/characters/web-character-preview.ts';
import { WebCharacterPreviewExecutor } from '../../../../apps/server/characters/web-character-preview-executor.ts';
import { installWebCharacterPreviews } from '../../../../apps/server/characters/web-character-preview-schema.ts';
import {
  WebCharacterPreviewRunner,
  type WebPreviewBudget,
} from '../../../../apps/server/characters/web-character-preview-runner.ts';
import { WebProviderBudget } from '../../../../apps/server/budget/web-provider-budget.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { promptMessages } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import { acceptedAuditEnvelope, draftEnvelope, plainEnvelope, writerCheckEnvelope } from '../../../text-fixtures.ts';
import {
  installNaturalWriterSetting,
  writeNaturalWriter,
} from '../../../../apps/server/generation/web-natural-writer.ts';
import { installWriterSetting, writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { WRITER_CHOICES, type WriterChoice } from '../../../../packages/contracts/web-writer.ts';
import { installMemeStore } from '../../../../apps/server/memes/web-meme-store.ts';
import { installMemeLibrary, setMemesEnabled } from '../../../../apps/server/memes/web-meme-library.ts';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { writeMemeUse } from '../../../../packages/contracts/web-memes.ts';
import { installWebAdminSchema } from '../../../../apps/server/admin/web-admin-schema.ts';
import { installRehearsal } from '../../../../apps/server/characters/web-rehearsal-schema.ts';
import { installRehearsalErase } from '../../../../apps/server/characters/web-rehearsal-erase.ts';
import { installReviewCompare } from '../../../../apps/server/characters/web-review-compare-schema.ts';
import { installWebOwnerOps } from '../../../../apps/server/admin/web-owner-ops-schema.ts';
import { TICKET_FREED } from '../../../../apps/server/budget/web-external-tickets.ts';
import { NOT_RESERVED } from '../../../../apps/server/budget/web-paid-call.ts';
import { WebBudgetGuard, BUDGET_BREAKER_FAILURES } from '../../../../apps/server/cloudflare/web-budget-guard.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { assertSettlesLikeLive, assertSettlesOnlyAtZero, consoleSystem } from '../../fixtures/console-unknown.ts';
import {
  assertMarksAMissingEntry,
  assertRecoversPastAFailure,
  patchySharedBudget,
  recoveryLines,
  refusingSettle,
} from '../../fixtures/recovery-pass.ts';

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
  store.run("INSERT INTO web_instance(singleton,instance_id) VALUES (1,'preview-instance')");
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
  installWebCharacterPreviews(store);
  const chars = new WebCharacterAdmin(store, clock, admin),
    previews = new WebCharacterPreviews(store, clock);
  installWebOwnerOps(store);
  installRehearsal(store);
  installRehearsalErase(store);
  installReviewCompare(store);
  chars.enablePreviews(previews);
  const login = admin.login(admin.issueLoginGrant().token, 'https://fixture.invalid');
  const auth = { cookie: login.cookie, csrf: login.csrf, origin: 'https://fixture.invalid' };
  const profile = chars.detail(auth, 'wei-guagua').published!.profile;
  profile.template.version++;
  profile.template.persona += '修改后的角色';
  const saved = chars.save(auth, 'wei-guagua', { expectedRevision: null, profile });
  const input = {
    requestId: 'preview-one',
    draftRevision: saved.revision,
    profileHash: saved.contentHash,
    message: '今天好吗',
  };
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'character-preview-'))),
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
  const calls: string[] = [];
  let mode = 'normal',
    onCall: (() => void | Promise<void>) | undefined;
  const generator = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    fetch: async (_url, init) => {
      const tool = JSON.parse(String(init!.body)).tools?.[0].function;
      const name: string = tool?.name ?? 'plain';
      calls.push(name);
      // The request is read when the call leaves, so a hook that ends the preview meanwhile still gets its answer.
      const row = store.get<{ request_json: string }>(
        "SELECT request_json FROM admin_previews WHERE status='generating'",
      )!;
      await onCall?.();
      if (mode === 'unknown') throw new Error('offline network interrupted');
      const request = JSON.parse(row.request_json);
      const response =
        name === 'plain'
          ? plainEnvelope('好呀\n我在呢')
          : name === 'submit_reply_check'
            ? writerCheckEnvelope(tool.parameters.properties)
            : name === 'submit_dialogue_draft'
              ? draftEnvelope(request)
              : acceptedAuditEnvelope(request);
      return Response.json(mode === 'invalid' ? { ...response, choices: [] } : response);
    },
  });
  const runner = (authority: WebPreviewBudget = budget) =>
    new WebCharacterPreviewRunner(store, clock, generator, authority);
  const start = () => chars.startPreview(auth, 'wei-guagua', input);
  return {
    store,
    admin,
    chars,
    previews,
    auth,
    profile,
    input,
    budget,
    calls,
    runner,
    start,
    clock,
    tick: (ms: number) => {
      now += ms;
    },
    mode: (v: string) => {
      mode = v;
    },
    onCall: (f: () => void | Promise<void>) => {
      onCall = f;
    },
  };
}
const signal = () => new AbortController().signal;

test('isolated durable preview freezes input, bills exactly twice, never creates a player world, and keeps exact idempotency', async (t) => {
  const f = fixture(t),
    before = f.store.get<{ n: number }>('SELECT count(*) n FROM worlds')!.n;
  assert.deepEqual(f.chars.detail(f.auth, 'wei-guagua').previews, []);
  const job = f.start();
  assert.deepEqual(f.start(), job);
  assert.deepEqual(f.chars.detail(f.auth, 'wei-guagua').previews, [job]);
  assert.equal(f.chars.detail(f.auth, 'wei-guagua').previewAvailable, true);
  assert.throws(
    () => f.chars.startPreview(f.auth, 'wei-guagua', { ...f.input, message: 'changed' }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.throws(
    () => f.store.run("UPDATE admin_previews SET request_json='{}' WHERE id=?", job.previewId),
    /IMMUTABLE/,
  );
  const r = f.runner(),
    claim = r.claim()!;
  await r.run(claim, signal());
  const result = f.chars.previewStatus(f.auth, 'wei-guagua', job.previewId);
  assert.deepEqual(f.chars.detail(f.auth, 'wei-guagua').previews, [result]);
  assert.equal(result.status, 'succeeded', JSON.stringify(result));
  assert.equal(f.calls.length, 2);
  assert.equal(result.result.stages.length, 2);
  assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM worlds')!.n, before);
  assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_operations')!.n, 0);
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
  assert.ok(f.budget.summary()[0]!.spentMicros > 0);
  const local = f.store.get<{ spent_micros: number; held_micros: number }>(
    "SELECT * FROM web_provider_spending WHERE provider='deepseek'",
  )!;
  assert.equal(local.spent_micros, f.budget.summary()[0]!.spentMicros);
  assert.equal(local.held_micros, 0);
  assert.equal(
    f.store.get<{ n: number }>("SELECT sum(reserved) n FROM web_external_budgets WHERE provider='deepseek'")!.n,
    0,
  );
  assert.equal(f.runner().claim(), null);
  await f.runner().recoverBills();
  assert.equal(f.calls.length, 2);
});

test('unknown and lost reservation replies retain shared/local money across runner restart and free the capacity ticket once; never resend', async (t) => {
  for (const lostReserve of [false, true]) {
    const f = fixture(t),
      job = f.start();
    if (!lostReserve) f.mode('unknown');
    const authority: WebPreviewBudget = {
      read: (...args) => f.budget.read(...args),
      reserve: (...args) => {
        f.budget.reserve(...args);
        throw new Error('lost RPC reply');
      },
      settle: (...args) => f.budget.settle(...args),
    };
    const r = f.runner(lostReserve ? authority : f.budget);
    await r.run(r.claim()!, signal());
    assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
    assert.equal(readWebPreview(f.store, job.previewId).error_code, 'PREVIEW_CALL_UNKNOWN');
    assert.equal(f.calls.length, lostReserve ? 0 : 1);
    const held = f.budget.summary()[0]!.heldMicros;
    assert.ok(held > 0);
    f.tick(180_000);
    assert.equal(f.runner().claim(), null);
    assert.equal(f.budget.summary()[0]!.heldMicros, held);
    assert.equal(
      f.store.get<{ reserved: number }>(
        "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND phase='draft'",
      )!.reserved,
      0,
      'the running-slot ticket was given back when the call went unknown',
    );
  }
});

test('lost known settlement response resumes review only, including an idempotent shared settlement retry', async (t) => {
  const f = fixture(t),
    job = f.start();
  let lost = true;
  const authority: WebPreviewBudget = {
    read: (...args) => f.budget.read(...args),
    reserve: (...a) => f.budget.reserve(...a),
    settle: (...a) => {
      f.budget.settle(...a);
      if (lost) {
        lost = false;
        throw new Error('lost known bill reply');
      }
    },
  };
  let r = f.runner(authority);
  await r.run(r.claim()!, signal());
  assert.equal(f.calls.length, 1);
  assert.equal(readWebPreview(f.store, job.previewId).status, 'queued');
  const paid = f.budget.summary()[0]!.spentMicros;
  f.tick(10_000);
  r = f.runner();
  await r.recoverBills();
  assert.equal(f.budget.summary()[0]!.spentMicros, paid);
  await r.run(r.claim()!, signal());
  assert.equal(readWebPreview(f.store, job.previewId).status, 'succeeded');
  assert.deepEqual(f.calls, ['submit_dialogue_draft', 'submit_dialogue_audit']);
});

test('revocation during budget await prevents dispatch without ending the admin session', async (t) => {
  const f = fixture(t);
  const grant = f.admin.issueMember(f.auth.cookie, f.auth.csrf, f.auth.origin, {
    requestId: 'member',
    label: 'Reviewer',
    memberId: null,
    permissions: ['characters.read:wei-guagua', 'characters.preview:wei-guagua'],
  });
  const login = f.admin.login(grant.token, f.auth.origin),
    auth = { ...f.auth, cookie: login.cookie, csrf: login.csrf };
  const job = f.chars.startPreview(auth, 'wei-guagua', f.input);
  const authority: WebPreviewBudget = {
    read: (...args) => f.budget.read(...args),
    reserve: (...a) => {
      f.budget.reserve(...a);
      f.admin.setPermissions(f.auth.cookie, f.auth.csrf, f.auth.origin, grant.memberId, []);
    },
    settle: (...a) => f.budget.settle(...a),
  };
  const r = f.runner(authority);
  await r.run(r.claim()!, signal());
  assert.equal(f.calls.length, 0);
  assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
  assert.equal(f.admin.session(auth.cookie).member.id, grant.memberId);
  assert.throws(() => f.chars.previewStatus(auth, 'wei-guagua', job.previewId), /PERMISSION/);
});

test('draft editing during a known draft response settles its bill but cannot send review or publish', async (t) => {
  const f = fixture(t),
    job = f.start();
  f.onCall(() => {
    f.profile.template.persona += '另一个版本';
    f.chars.save(f.auth, 'wei-guagua', { expectedRevision: 1, profile: f.profile });
  });
  const r = f.runner();
  await r.run(r.claim()!, signal());
  assert.equal(f.calls.length, 1);
  assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
  assert.ok(f.budget.summary()[0]!.spentMicros > 0);
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
});

test('stale lease, current permission, prices, and shared capacity are closed dispatch gates', async (t) => {
  const f = fixture(t),
    job = f.start(),
    r = f.runner(),
    claim = r.claim()!;
  f.tick(151_000);
  await r.run(claim, signal());
  assert.equal(f.calls.length, 0);
  assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
  const f2 = fixture(t);
  f2.start();
  f2.store.run("UPDATE web_external_budgets SET reserved=capacity WHERE provider='deepseek' AND phase='draft'");
  const r2 = f2.runner();
  await r2.run(r2.claim()!, signal());
  assert.equal(f2.calls.length, 0);
  assert.equal(f2.budget.summary()[0]!.heldMicros, 0);
  const f3 = fixture(t);
  f3.start();
  f3.tick(8 * 60 * 60_000);
  assert.equal(f3.runner().claim(), null);
  assert.equal(f3.calls.length, 0);
});

test('known invalid output is charged once but never becomes a publishable review', async (t) => {
  const f = fixture(t),
    job = f.start();
  f.mode('invalid');
  const r = f.runner();
  await r.run(r.claim()!, signal());
  assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
  assert.equal(f.calls.length, 1);
  assert.ok(f.budget.summary()[0]!.spentMicros > 0);
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
  assert.equal(
    f.store.get<{ outcome: string }>('SELECT outcome FROM web_character_preview_attempts')!.outcome,
    'failed',
  );
  f.tick(160_000);
  assert.equal(f.runner().claim(), null);
  await f.runner().recoverBills();
  assert.equal(f.calls.length, 1);
});

test('crash lease classification during a pending reservation fences the late callback, without guessing a zero bill', async (t) => {
  const f = fixture(t),
    job = f.start();
  let release!: () => void, reserved!: () => void;
  const blocked = new Promise<void>((resolve) => {
      release = resolve;
    }),
    reached = new Promise<void>((resolve) => {
      reserved = resolve;
    });
  const authority: WebPreviewBudget = {
    read: (...args) => f.budget.read(...args),
    reserve: async (...args) => {
      f.budget.reserve(...args);
      reserved();
      await blocked;
    },
    settle: (...args) => f.budget.settle(...args),
  };
  const r = f.runner(authority),
    task = r.run(r.claim()!, signal());
  await reached;
  assert.equal(f.runner().claim(), null, 'cannot steal an unexpired preview lease');
  f.tick(151_000);
  assert.equal(f.runner().claim(), null);
  release();
  await task;
  assert.equal(f.calls.length, 0);
  assert.equal(readWebPreview(f.store, job.previewId).status, 'failed');
  assert.equal(f.store.get<{ state: string }>('SELECT state FROM web_character_preview_attempts')!.state, 'unknown');
  assert.ok(f.budget.summary()[0]!.heldMicros > 0);
});

test('existing shared consumption is honored; a new preview instance cannot reset the allowance', async (t) => {
  const f = fixture(t);
  f.budget.reserve('other-instance', 'deepseek', 'a'.repeat(64), 2_999_999);
  f.start();
  const r = f.runner();
  await r.run(r.claim()!, signal());
  assert.equal(f.calls.length, 0);
  assert.equal(f.budget.summary()[0]!.heldMicros, 2_999_999);
  assert.equal(f.budget.summary()[0]!.remainingMicros, 1);
});

test('idle preview execution does not create an endless alarm loop; schema and completed receipts stay immutable', async (t) => {
  const f = fixture(t);
  let held = 0,
    woke = 0;
  const idle = new WebCharacterPreviewExecutor(f.runner(), {
    hold: () => {
      held++;
    },
    settled: async () => {
      woke++;
    },
  });
  idle.kick();
  await idle.close();
  assert.equal(held, 0);
  assert.equal(woke, 0);
  const job = f.start(),
    r = f.runner();
  await r.run(r.claim()!, signal());
  assert.equal(readWebPreview(f.store, job.previewId).status, 'succeeded');
  assert.throws(() => f.store.run("UPDATE web_character_preview_attempts SET state='sent'"), /IMMUTABLE/);
  assert.throws(() => f.store.run('DELETE FROM web_character_preview_jobs'), /IMMUTABLE/);
  installWebCharacterPreviews(f.store);
  f.store.run("UPDATE web_character_preview_schema SET sha256='wrong'");
  assert.throws(() => installWebCharacterPreviews(f.store), /SCHEMA_MISMATCH/);
});

test('late old worker cannot mark the successor review UNKNOWN after a known-draft lease recovery', async (t) => {
  const f = fixture(t),
    job = f.start();
  let releaseOld!: () => void, oldSettled!: () => void;
  const oldWait = new Promise<void>((r) => {
      releaseOld = r;
    }),
    reached = new Promise<void>((r) => {
      oldSettled = r;
    });
  const oldBudget: WebPreviewBudget = {
    read: (...args) => f.budget.read(...args),
    reserve: (...a) => f.budget.reserve(...a),
    settle: async (...a) => {
      f.budget.settle(...a);
      oldSettled();
      await oldWait;
    },
  };
  const old = f.runner(oldBudget),
    oldTask = old.run(old.claim()!, signal());
  await reached;
  f.tick(151_000);
  let releaseReview!: () => void, reviewing!: () => void;
  const reviewWait = new Promise<void>((r) => {
      releaseReview = r;
    }),
    sent = new Promise<void>((r) => {
      reviewing = r;
    });
  f.onCall(async () => {
    reviewing();
    await reviewWait;
  });
  const successor = f.runner(),
    nextClaim = successor.claim()!;
  assert.ok(nextClaim);
  const nextTask = successor.run(nextClaim, signal());
  await sent;
  releaseOld();
  await oldTask;
  assert.equal(
    f.store.get<{ state: string }>("SELECT state FROM web_character_preview_attempts WHERE phase='review'")!.state,
    'sent',
  );
  assert.equal(readWebPreview(f.store, job.previewId).status, 'generating');
  releaseReview();
  await nextTask;
  assert.equal(readWebPreview(f.store, job.previewId).status, 'succeeded');
  assert.equal(f.calls.length, 2);
  assert.equal(f.budget.summary()[0]!.heldMicros, 0);
});

test('admin preview list and status return the stored input text, send time and whether publish takes it as proof, nothing else new', (t) => {
  const f = fixture(t),
    started = f.start();
  assert.equal(started.input, '今天好吗');
  const [listed] = f.chars.detail(f.auth, 'wei-guagua').previews as Array<typeof started>;
  assert.equal(listed!.input, '今天好吗');
  assert.equal(listed!.createdAt, 1_800_000_000_000);
  assert.deepEqual(Object.keys(listed!).sort(), [
    'characterId',
    'createdAt',
    'draftRevision',
    'errorCode',
    'input',
    'previewId',
    'profileHash',
    'publishProof',
    'result',
    'status',
  ]);
  assert.equal(listed!.publishProof, true);
  const status = f.chars.previewStatus(f.auth, 'wei-guagua', started.previewId) as typeof started;
  assert.equal(status.input, '今天好吗');
  assert.equal(readWebPreview(f.store, started.previewId).request_json.includes('今天好吗'), true);
});

test('a preview is the start of a chat, so it says the DRAFT welcome line as its opening, through the same prompt code', (t) => {
  const f = fixture(t),
    job = f.start();
  const row = f.store.get<{ request_json: string }>(
    'SELECT request_json FROM admin_previews WHERE id=?',
    job.previewId,
  )!;
  const request = JSON.parse(row.request_json);
  assert.deepEqual(request.opening, { text: f.profile.presentation.welcomes[0]!.text });
  const messages = promptMessages(request);
  assert.deepEqual(JSON.parse(messages[1]!.content).opening, [
    { authorKind: 'character', delivery: 'voice', text: f.profile.presentation.welcomes[0]!.text },
  ]);
});

// ---- an UNKNOWN attempt gives its running-slot ticket back exactly once; its money stays held ---------------------------------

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
const draftAttempt = (f: ReturnType<typeof fixture>, id: string) =>
  f.store.get<{ state: string; output_hash: string | null; held_micros: number }>(
    "SELECT state,output_hash,held_micros FROM web_character_preview_attempts WHERE preview_id=? AND phase='draft'",
    id,
  )!;
const localHeld = (f: ReturnType<typeof fixture>) =>
  f.store.get<{ held_micros: number }>("SELECT held_micros FROM web_provider_spending WHERE provider='deepseek'")!
    .held_micros;

test('an UNKNOWN preview attempt frees its ticket once (lost reserve reply, failed send boundary, failed send) and keeps its money', async (t) => {
  for (const failure of ['reserve', 'boundary', 'send'] as const) {
    const f = fixture(t);
    withOtherCall(f);
    const job = f.start();
    const controller = new AbortController();
    const authority: WebPreviewBudget = {
      read: (...args) => f.budget.read(...args),
      reserve: (...args) => {
        f.budget.reserve(...args);
        if (failure === 'reserve') throw new Error('lost RPC reply');
        if (failure === 'boundary') controller.abort();
      },
      settle: (...args) => f.budget.settle(...args),
    };
    if (failure === 'send') f.mode('unknown');
    const r = f.runner(authority);
    await r.run(r.claim()!, controller.signal);
    const attempt = draftAttempt(f, job.previewId);
    assert.deepEqual([attempt.state, attempt.output_hash], ['unknown', TICKET_FREED], failure);
    assert.equal(draftTickets(f), 1, `${failure}: the ticket is back, once`);
    assert.equal(localHeld(f), attempt.held_micros, `${failure}: the local hold stays`);
    assert.equal(f.budget.summary()[0]!.heldMicros, attempt.held_micros, `${failure}: the shared reservation stays`);
    assert.equal(f.calls.length, failure === 'send' ? 1 : 0);
    // Recovery passes and a restart never give it back again, and nothing is resent.
    f.tick(180_000);
    assert.equal(f.runner().claim(), null);
    await f.runner().recoverBills();
    f.runner().healUnknownTickets();
    assert.equal(draftTickets(f), 1, `${failure}: still once`);
    assert.equal(localHeld(f), attempt.held_micros);
    assert.equal(f.calls.length, failure === 'send' ? 1 : 0);
  }
});

test('a preview lease that expires mid-call frees the ticket then; the late bill is recorded without freeing it again', async (t) => {
  for (const legacy of [false, true]) {
    const f = fixture(t);
    withOtherCall(f);
    const job = f.start();
    let atExpiry: number | null = null;
    f.onCall(() => {
      if (atExpiry !== null) return;
      // The call is in flight when another pass finds the lease expired: the attempt goes UNKNOWN.
      f.tick(200_000);
      f.runner().claim();
      atExpiry = draftTickets(f);
      // A row that went UNKNOWN without the marker (written before the marker existed) still holds its ticket.
      if (legacy) {
        f.store.run(
          "UPDATE web_character_preview_attempts SET output_hash=NULL WHERE preview_id=? AND phase='draft'",
          job.previewId,
        );
        f.store.run(
          "UPDATE web_external_budgets SET reserved=reserved+1 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
        );
      }
    });
    const r = f.runner();
    await r.run(r.claim()!, signal());
    assert.equal(atExpiry, 1, 'freed when the call went unknown');
    const attempt = draftAttempt(f, job.previewId);
    assert.equal(attempt.state, 'known', 'the late bill is recorded');
    assert.notEqual(attempt.output_hash, TICKET_FREED);
    assert.equal(draftTickets(f), 1, legacy ? 'an unmarked row is freed by its bill, as before' : 'not freed twice');
    assert.equal(localHeld(f), 0, 'the bill moved the hold to spent');
    assert.equal(f.calls.length, 1, 'never resent');
  }
});

test('legacy UNKNOWN preview attempts (no marker) are healed once per object start, through the executor pass; logs counts only', async (t) => {
  const f = fixture(t);
  withOtherCall(f);
  const job = f.start();
  f.mode('unknown');
  const r = f.runner();
  await r.run(r.claim()!, signal());
  // As written before the marker existed: unknown, no marker, ticket still held.
  f.store.run(
    "UPDATE web_character_preview_attempts SET output_hash=NULL WHERE preview_id=? AND phase='draft'",
    job.previewId,
  );
  f.store.run(
    "UPDATE web_external_budgets SET reserved=2 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  );
  const logged = t.mock.method(console, 'log', () => {});
  const restarted = f.runner();
  const executor = new WebCharacterPreviewExecutor(restarted);
  executor.kick();
  await executor.close();
  assert.equal(draftTickets(f), 1, 'freed once');
  assert.equal(draftAttempt(f, job.previewId).output_hash, TICKET_FREED);
  assert.equal(draftAttempt(f, job.previewId).state, 'unknown', 'still unknown: its money stays held');
  assert.equal(localHeld(f), draftAttempt(f, job.previewId).held_micros);
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(
    lines.filter((line) => line.includes('unknown_tickets')),
    [JSON.stringify({ event: 'web_console_unknown_tickets_freed', counts: { 'deepseek.draft': 1 } })],
  );
  assert.ok(!lines.some((line) => line.includes(job.previewId)), 'no id in any line');
  // Safe to repeat: the same object does not scan again, and a new one finds nothing to free.
  assert.equal(restarted.healUnknownTickets(), 0);
  assert.equal(f.runner().healUnknownTickets(), 0);
  assert.equal(draftTickets(f), 1);
});

// ---- a shared reserve that certainly reserved nothing: a known failure that charged nothing ------------------------------------

type PhaseRow = {
  state: string;
  outcome: string | null;
  charged_micros: number | null;
  receipt_json: string | null;
  shared_settled: number;
  settled_at: number | null;
  budget_id: string;
  fingerprint: string;
};
const phaseRow = (f: ReturnType<typeof fixture>, id: string, phase: string) =>
  f.store.get<PhaseRow>('SELECT * FROM web_character_preview_attempts WHERE preview_id=? AND phase=?', id, phase)!;
const tickets = (f: ReturnType<typeof fixture>, phase: string) =>
  f.store.get<{ reserved: number }>(
    "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND stage='text' AND phase=?",
    phase,
  )!.reserved;
/** A budget guard whose breaker is open: every call fails at once with WEB_BUDGET_UNAVAILABLE, before any RPC. */
async function openBreaker(f: ReturnType<typeof fixture>) {
  const down = async () => {
    throw new Error('budget worker down');
  };
  const guard = new WebBudgetGuard(
    { reserve: down, settle: down, read: down, summary: down } as unknown as ConstructorParameters<
      typeof WebBudgetGuard
    >[0],
    f.clock,
  );
  for (let i = 0; i < BUDGET_BREAKER_FAILURES; i++)
    await guard.reserve(`warm-${i}`, 'deepseek', 'f', 1).catch(() => undefined);
  return guard;
}

test('a preview call the shared budget certainly did not reserve is known, failed, charged nothing; hold and ticket come back', async (t) => {
  for (const code of [...NOT_RESERVED, 'breaker'])
    for (const phase of ['draft', 'review'] as const) {
      const f = fixture(t);
      // Other calls already hold one ticket of each phase, so a ticket freed twice shows as 0 and one never freed as 2.
      f.store.run("UPDATE web_external_budgets SET reserved=1 WHERE provider='deepseek' AND stage='text'");
      const job = f.start();
      const guard = code === 'breaker' ? await openBreaker(f) : null;
      let settles = 0;
      const authority: WebPreviewBudget = {
        read: (...args) => f.budget.read(...args),
        reserve: async (...args) => {
          const [id] = args;
          if (!id.endsWith(`"${phase}"]`)) return f.budget.reserve(...args);
          if (guard) return guard.reserve(...args);
          throw new DomainError(code);
        },
        settle: (...args) => {
          settles++;
          return f.budget.settle(...args);
        },
      };
      const r = f.runner(authority);
      await r.run(r.claim()!, signal());
      const label = `${code} ${phase}`;
      const expected = code === 'breaker' ? 'WEB_BUDGET_UNAVAILABLE' : code;
      const row = phaseRow(f, job.previewId, phase);
      assert.deepEqual(
        [row.state, row.outcome, row.charged_micros, row.shared_settled],
        ['known', 'failed', 0, 1],
        label,
      );
      assert.equal(row.receipt_json, JSON.stringify({ notReserved: expected }), `${label}: not a provider receipt`);
      assert.equal(row.settled_at, f.clock.now(), label);
      assert.equal(f.budget.read(row.budget_id, row.fingerprint), undefined, `${label}: no shared calls row`);
      assert.equal(localHeld(f), 0, `${label}: the local hold is back`);
      assert.equal(tickets(f, phase), 1, `${label}: the ticket is back, once`);
      assert.equal(f.calls.length, phase === 'draft' ? 0 : 1, `${label}: the refused call was never sent`);
      const preview = readWebPreview(f.store, job.previewId);
      assert.deepEqual([preview.status, preview.error_code], ['failed', expected], label);
      // The recovery pass and a restart never offer it to the shared settle, never send it, never give anything back twice.
      const before = settles;
      await f.runner(authority).recoverBills();
      f.tick(180_000);
      assert.equal(f.runner(authority).claim(), null, label);
      await f.runner(authority).recoverBills();
      f.runner(authority).healUnknownTickets();
      assert.equal(settles, before, `${label}: never settled`);
      assert.equal(f.budget.read(row.budget_id, row.fingerprint), undefined, label);
      assert.deepEqual(phaseRow(f, job.previewId, phase), row, `${label}: the record does not move`);
      assert.equal(localHeld(f), 0, label);
      assert.equal(tickets(f, phase), 1, label);
      assert.equal(f.calls.length, phase === 'draft' ? 0 : 1, label);
    }
});

test('a timeout during the preview reserve stays UNKNOWN, whether or not the reservation was made: the money stays held', async (t) => {
  for (const reserved of [true, false]) {
    const f = fixture(t);
    withOtherCall(f);
    const job = f.start();
    const authority: WebPreviewBudget = {
      read: (...args) => f.budget.read(...args),
      reserve: (...args) => {
        if (reserved) f.budget.reserve(...args);
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
      settle: (...args) => f.budget.settle(...args),
    };
    const r = f.runner(authority);
    await r.run(r.claim()!, signal());
    const row = phaseRow(f, job.previewId, 'draft');
    assert.deepEqual([row.state, row.receipt_json, row.shared_settled], ['unknown', null, 0], String(reserved));
    assert.equal(localHeld(f), draftAttempt(f, job.previewId).held_micros, 'the local hold stays');
    assert.equal(draftTickets(f), 1, 'the ticket is back, once');
    assert.equal(readWebPreview(f.store, job.previewId).error_code, 'PREVIEW_CALL_UNKNOWN');
    assert.equal(f.calls.length, 0);
  }
});

test('系统状态 lists an UNKNOWN preview call with its cause and the owner settles it exactly as a live call; one log line, codes only', async (t) => {
  const f = fixture(t);
  const system = consoleSystem(f);
  const job = f.start();
  f.mode('unknown');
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
        source: 'preview',
        provider: 'deepseek',
        phase: 'draft',
        code: 'TEXT_NETWORK_ERROR',
      }),
    ],
  );
  assert.ok(!lines.some((line) => line.includes(job.previewId)), 'no id in any line');
  await assertSettlesLikeLive(
    f,
    system,
    {
      table: 'web_character_preview_attempts',
      where: "preview_id=? AND phase='draft'",
      args: [job.previewId],
    },
    {
      source: 'preview',
      provider: 'deepseek',
      stage: 'draft',
      cause: 'TEXT_NETWORK_ERROR',
      secrets: [job.previewId],
      recover: () => f.runner().recoverBills(),
    },
  );
});

test('a call whose lease runs out mid-call logs one line with the lease cause, codes only', async (t) => {
  const f = fixture(t);
  const job = f.start();
  const logged = t.mock.method(console, 'log', () => {});
  let expired = false;
  f.onCall(() => {
    if (expired) return;
    expired = true;
    f.tick(200_000);
    f.runner().claim();
  });
  const r = f.runner();
  await r.run(r.claim()!, signal());
  const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
  logged.mock.restore();
  assert.deepEqual(
    lines.filter((line) => line.includes('web_console_call_unknown')),
    [
      JSON.stringify({
        event: 'web_console_call_unknown',
        source: 'preview',
        provider: 'deepseek',
        phase: 'draft',
        code: 'CONSOLE_LEASE_EXPIRED',
      }),
    ],
  );
  assert.ok(!lines.some((line) => line.includes(job.previewId)), 'no id in any line');
});

/** Previews whose draft bill is known and was never accepted by the shared budget. */
async function unsettledPreviews(f: ReturnType<typeof fixture>, requests: string[]) {
  const lost = f.runner({
    read: (...args) => f.budget.read(...args),
    reserve: (...args) => f.budget.reserve(...args),
    settle: () => {
      throw new Error('rpc lost');
    },
  });
  for (const requestId of requests) {
    f.chars.startPreview(f.auth, 'wei-guagua', { ...f.input, requestId });
    await lost.run(lost.claim()!, signal());
  }
}
const unsettled = (f: ReturnType<typeof fixture>) =>
  f.store
    .all<{ budget_id: string }>(
      "SELECT budget_id FROM web_character_preview_attempts WHERE state='known' AND shared_settled=0 ORDER BY rowid",
    )
    .map((row) => row.budget_id);

test('a preview bill the shared budget refuses never keeps the other preview bills from being settled', async (t) => {
  const f = fixture(t);
  await unsettledPreviews(f, ['preview-1', 'preview-2', 'preview-3']);
  const settle = refusingSettle();
  const runner = f.runner({
    read: (...args) => f.budget.read(...args),
    reserve: (...args) => f.budget.reserve(...args),
    settle: (...args) => {
      settle.check(args[0]);
      f.budget.settle(...args);
    },
  });
  await assertRecoversPastAFailure(recoveryLines(t), settle, {
    source: 'preview',
    pending: () => unsettled(f),
    recover: () => runner.recoverBills(),
  });
});

test('a failing bill neither stops the queue and the ledgers after it, nor wakes the owner before the recovery is due again', async (t) => {
  const f = fixture(t);
  await unsettledPreviews(f, ['preview-1', 'preview-2']);
  recoveryLines(t);
  const [bad] = unsettled(f);
  const settle = refusingSettle();
  settle.refused.add(bad!);
  let others = 0,
    woke = 0;
  const runner = f.runner({
    read: (...args) => f.budget.read(...args),
    reserve: (...args) => f.budget.reserve(...args),
    settle: (...args) => {
      settle.check(args[0]);
      f.budget.settle(...args);
    },
  });
  // The ledger that recovers after this one.
  runner.useSpeech({
    recoverBills: async () => {
      others++;
      return { recovered: 0, failed: 0 };
    },
    nextDue: () => null,
  } as unknown as Parameters<typeof runner.useSpeech>[0]);
  const pass = async () => {
    const executor = new WebCharacterPreviewExecutor(runner, {
      hold: () => {},
      settled: async () => {
        woke++;
      },
    });
    executor.kick();
    await executor.close();
    return executor.lastError;
  };
  assert.equal(await pass(), null);
  assert.deepEqual([unsettled(f), others], [[bad], 1], 'the other bill is settled and the next ledger was asked');
  assert.equal(woke, 0, 'a pass with a failed bill does not wake the owner, although another bill was settled');
  assert.equal(runner.nextDue(), f.clock.now() + 10_000, 'the failed bill is due again when a pending bill always was');
  // New work goes on next to the failed bill.
  f.chars.startPreview(f.auth, 'wei-guagua', { ...f.input, requestId: 'preview-3' });
  const claimed = runner.claim();
  assert.ok(claimed);
  await runner.run(claimed, signal());
  // A pass that settles everything wakes the owner, as before.
  settle.refused.clear();
  await pass();
  assert.deepEqual([unsettled(f), woke], [[], 1]);
});

test('a preview call the shared budget never recorded settles at 0 only, without the shared budget', async (t) => {
  const f = fixture(t);
  const system = consoleSystem(f);
  const job = f.start();
  const r = f.runner({
    read: (...args) => f.budget.read(...args),
    reserve: () => {
      throw new Error('request lost');
    },
    settle: () => assert.fail('nothing to settle'),
  });
  await r.run(r.claim()!, signal());
  await assertSettlesOnlyAtZero(
    f,
    system,
    { table: 'web_character_preview_attempts', where: 'preview_id=?', args: [job.previewId] },
    { provider: 'deepseek', recover: () => f.runner().recoverBills(), tick: f.tick },
  );
});

test('a known preview bill without a shared entry waits 10 minutes, then is marked settled once', async (t) => {
  const f = fixture(t);
  await unsettledPreviews(f, ['preview-1', 'preview-2', 'preview-3']);
  const shared = patchySharedBudget();
  const runner = f.runner({ ...shared, reserve: (...args) => f.budget.reserve(...args) });
  await assertMarksAMissingEntry(recoveryLines(t), shared, {
    source: 'preview',
    table: 'web_character_preview_attempts',
    store: f.store,
    clock: f.clock,
    recover: () => runner.recoverBills(),
    tick: f.tick,
  });
});

// ---- a 预演 is written, and proves a publish, in the style players get ----------------------------------------------------------

/** What a reply freezes under each setting: the 回复写法, and 自然度新版 only where it has a path. */
const FLAGS: Record<WriterChoice, Partial<TextGenerationRequest>> = {
  v7: {},
  v8: { writer: 'v8' },
  v8p: { writer: 'v8', writerProfile: true },
  v8m: { writer: 'v8', writerProfile: true, writerMemes: true },
};
type Setting = { writer: WriterChoice; natural: boolean };
const SETTINGS: Setting[] = WRITER_CHOICES.flatMap((writer) => [
  { writer, natural: false },
  { writer, natural: true },
]);
const flagsUnder = ({ writer, natural }: Setting) => ({
  ...FLAGS[writer],
  ...(natural && (writer === 'v8p' || writer === 'v8m') ? { naturalWriter: true as const } : {}),
});
const flagsOf = (request: TextGenerationRequest) =>
  Object.fromEntries(
    (['writer', 'writerProfile', 'writerMemes', 'naturalWriter'] as const)
      .filter((key) => request[key] !== undefined)
      .map((key) => [key, request[key]]),
  );
/** What a proof is compared on: 网络梗 is left out, so 新+档案 and 新+档案+梗 prove each other. */
const proofStyle = (setting: Setting) => JSON.stringify({ ...flagsUnder(setting), writerMemes: undefined });
const label = ({ writer, natural }: Setting) => `${writer} 自然度新版 ${natural ? 'on' : 'off'}`;

/** The fixture with the two style switches, the 网络梗 library and approved clips, so a publish depends on its proof alone. */
function publishable(t: test.TestContext) {
  const f = fixture(t);
  installWriterSetting(f.store);
  installNaturalWriterSetting(f.store);
  installMemeStore(f.store);
  installMemeLibrary(f.store);
  const bundle = f.store.get<{ voice_version: string }>(
    "SELECT voice_version FROM web_provider_voice_bindings WHERE character_id='wei-guagua'",
  )!.voice_version;
  const line = f.profile.presentation.welcomes[0]!;
  f.store.run(
    `INSERT INTO web_provider_welcome_assets(character_id,voice_version,text_version,body,media_id,origin,sha256,byte_length,
    duration_ms,audio_bytes,created_at) VALUES ('wei-guagua',?,?,?,'welcome','operator_approved','a',1,1,x'00',1)`,
    bundle,
    line.id,
    line.text,
  );
  f.store.run(
    `INSERT INTO web_provider_footer_assets(character_id,voice_version,media_id,origin,body,sha256,byte_length,
    duration_ms,audio_bytes,created_at) VALUES ('wei-guagua',?,'footer','operator_approved','a','a',1,1,x'00',1)`,
    bundle,
  );
  const live = ({ writer, natural }: Setting) => {
    writeWriter(f.store, f.clock.now(), 'owner', writer);
    writeNaturalWriter(f.store, f.clock.now(), 'owner', natural);
  };
  const preview = async (message = f.input.message) => {
    const job = f.chars.startPreview(f.auth, 'wei-guagua', { ...f.input, message });
    const r = f.runner();
    await r.run(r.claim()!, signal());
    const row = readWebPreview(f.store, job.previewId);
    assert.equal(row.status, 'succeeded', String(row.error_code));
    return { previewId: job.previewId, request: JSON.parse(row.request_json) as TextGenerationRequest };
  };
  const offered = (previewId: string) =>
    f.chars.detail(f.auth, 'wei-guagua').previews.find((p) => p.previewId === previewId)!.publishProof;
  const publish = (previewId: string) =>
    f.chars.publish(f.auth, 'wei-guagua', {
      requestId: 'publish-one',
      draftRevision: f.input.draftRevision,
      profileHash: f.input.profileHash,
      previewId,
      acknowledgeReview: true,
    });
  return { ...f, live, preview, offered, publish };
}

for (const setting of SETTINGS)
  test(`a 预演 under ${label(setting)} is written in that style and proves a publish only while that style is live, 网络梗 aside`, async (t) => {
    const f = publishable(t);
    f.live(setting);
    const { previewId, request } = await f.preview();
    assert.deepEqual(flagsOf(request), flagsUnder(setting), 'the request freezes the live style');
    for (const other of SETTINGS) {
      f.live(other);
      const same = proofStyle(other) === proofStyle(setting);
      assert.equal(f.offered(previewId), same, `the 发布 list under ${label(other)}`);
      if (!same) assert.throws(() => f.publish(previewId), /VALID_PREVIEW_REQUIRED/, `publish under ${label(other)}`);
    }
    f.live(setting);
    assert.equal(f.publish(previewId).previewId, previewId);
  });

for (const natural of [false, true])
  for (const [before, after] of [
    ['v8p', 'v8m'],
    ['v8m', 'v8p'],
  ] as const)
    test(`a proof made under ${label({ writer: before, natural })} still proves after 网络梗 is switched ${after === 'v8m' ? 'on' : 'off'}`, async (t) => {
      const f = publishable(t);
      f.live({ writer: before, natural });
      const { previewId, request } = await f.preview();
      assert.equal(request.writerMemes === true, before === 'v8m');
      f.live({ writer: after, natural });
      assert.equal(f.offered(previewId), true);
      assert.equal(f.publish(previewId).previewId, previewId);
    });

test('switching the 网络梗 library alone keeps a proof: the matched entry is frozen, not compared', async (t) => {
  const f = publishable(t);
  f.live({ writer: 'v8m', natural: true });
  setMemesEnabled(f.store, f.clock.now(), ['00后整顿职场'], true);
  const { previewId, request } = await f.preview('今天真的00后整顿职场了');
  assert.deepEqual(
    request.memeHits?.map((hit) => hit.term),
    ['00后整顿职场'],
  );
  setMemesEnabled(f.store, f.clock.now(), ['00后整顿职场'], false);
  assert.equal(f.offered(previewId), true);
  assert.equal(f.publish(previewId).previewId, previewId);
});

test('a style switched while a 预演 waits does not reach it: it runs as it was frozen', async (t) => {
  const f = publishable(t);
  const migrations = new URL('../../../../apps/server/web-migrations/', import.meta.url);
  f.store.db.exec(readFileSync(new URL('119_preview_workbench.sql', migrations), 'utf8'));
  f.live({ writer: 'v8p', natural: true });
  const job = f.start();
  f.live({ writer: 'v7', natural: false });
  const r = f.runner();
  await r.run(r.claim()!, signal());
  assert.equal(readWebPreview(f.store, job.previewId).status, 'succeeded');
  assert.deepEqual(f.calls, ['plain', 'submit_reply_check']);
  // The run page reads the plain draft as bubbles, and claims nothing about what a 新 reply answered.
  const detail = f.chars.previewDetail(f.auth, 'wei-guagua', job.previewId);
  assert.deepEqual(
    detail.draft?.bubbles?.map((b) => b.text),
    ['好呀', '我在呢'],
  );
  assert.deepEqual(detail.final?.coverage, []);
});

test("a character's own 网络梗 levels never reach the 预演 request, and its proof still publishes", async (t) => {
  const f = publishable(t);
  f.live({ writer: 'v8m', natural: false });
  const profile = structuredClone(f.profile);
  profile.template = writeMemeUse(profile.template, { level: 'use', overrides: {} });
  const saved = f.chars.save(f.auth, 'wei-guagua', { expectedRevision: f.input.draftRevision, profile });
  Object.assign(f.input, { draftRevision: saved.revision, profileHash: saved.contentHash });
  const { previewId, request } = await f.preview();
  assert.ok(!JSON.stringify(request.character).includes('memeLevel'));
  assert.equal(f.publish(previewId).previewId, previewId);
});

test('a 预演 of a draft with 近期动态 carries only the recent items, and its proof still publishes', async (t) => {
  const f = publishable(t);
  f.live({ writer: 'v8p', natural: true });
  const profile = structuredClone(f.profile);
  const today = localTime(f.clock.now(), profile.template.schedule.timeZone).date;
  const old = { date: '2020-01-01', text: '很久以前的事' };
  profile.template.recentNews = [old, { date: today, text: '今天的事' }];
  const saved = f.chars.save(f.auth, 'wei-guagua', { expectedRevision: f.input.draftRevision, profile });
  Object.assign(f.input, { draftRevision: saved.revision, profileHash: saved.contentHash });
  const { previewId, request } = await f.preview();
  assert.ok(!JSON.stringify(request).includes(old.text));
  assert.equal('recentNews' in request.character, false);
  assert.deepEqual(request.recentNews, [{ date: today, text: '今天的事' }]);
  assert.equal(f.publish(previewId).previewId, previewId);
});

test('once an item of 近期动态 ends, a 预演 from before is no proof of the card any more, and a new one of the same draft is', async (t) => {
  const f = publishable(t);
  f.live({ writer: 'v8p', natural: true });
  const profile = structuredClone(f.profile);
  const today = Date.parse(localTime(f.clock.now(), profile.template.schedule.timeZone).date);
  const eighth = new Date(today - 8 * 86_400_000).toISOString().slice(0, 10);
  profile.template.recentNews = [
    { date: eighth, text: '录完了新歌', lasting: { field: 'publicFacts', text: '录过歌' } },
    { date: eighth, text: '新戏杀青', lasting: { field: 'profileFacts', text: '饰演过的角色：白雪' } },
  ];
  const saved = f.chars.save(f.auth, 'wei-guagua', { expectedRevision: f.input.draftRevision, profile });
  Object.assign(f.input, { draftRevision: saved.revision, profileHash: saved.contentHash });
  const before = await f.preview();
  assert.equal(before.request.recentNews?.length, 2);
  const calledSnow = (request: typeof before.request) => !!request.ownNames?.some(({ text }) => text === '白雪');
  assert.equal(calledSnow(before.request), false);
  assert.equal(f.offered(before.previewId), true);
  f.tick(86_400_000);
  // A session does not last a day: the owner signs in again.
  const { id } = f.store.get<{ id: string }>("SELECT id FROM web_admin_members WHERE role='owner'")!;
  const { cookie, csrf } = f.admin.login(f.admin.issueRecoveryGrant(id).token, f.auth.origin);
  Object.assign(f.auth, { cookie, csrf });
  assert.equal(f.offered(before.previewId), false);
  assert.throws(() => f.publish(before.previewId), /VALID_PREVIEW_REQUIRED/);
  f.input.requestId = 'preview-again';
  const after = await f.preview('再来一次');
  assert.equal(calledSnow(after.request), true, 'her names are those of the card as it reads now');
  assert.deepEqual([after.request.character.publicFacts, after.request.recentNews], [['录过歌'], undefined]);
  assert.equal(f.offered(after.previewId), true);
  assert.equal(f.publish(after.previewId).previewId, after.previewId);
});
