import { randomUUID } from 'node:crypto';
import type {
  AcceptedV7StageOutput,
  Clock,
  TextGenerationResult,
  TextGenerationStage,
} from '../../../packages/contracts/index.ts';
import type {
  ProviderCallSpec,
  ProviderMeter,
  ProviderObservation,
} from '../../../packages/contracts/provider-calls.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { DeepSeekTextGenerator } from '../generation/deepseek.ts';
import { DROP_INVALID_METADATA } from '../generation/accepted-text-protocol.ts';
import { applyReview, parseDraft } from '../generation/writer-v8.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import {
  healUnknownTickets as healTickets,
  isNotReserved,
  markUnknownFreeingTickets,
  notReservedOf,
  recordNotReserved,
  recoverShared,
  settleShared,
  ticketFreed,
  type Ticket,
} from '../budget/web-external-tickets.ts';
import { causeCode, recoverEach, UnsettledBills, type RecoveryTally } from '../budget/web-recovery-pass.ts';
import { CONSOLE_LEASE_EXPIRED, previewLedger, previewOwnKey } from './web-console-ledgers.ts';
import { currentWebPreview, previewDigest, previewPolicy, readWebPreview } from './web-character-preview.ts';
import { webCharacterDeleted } from './web-character-deleted.ts';
import { webOwnPreviewsRunning } from './web-character-preview-schema.ts';
import { WebReviewCompareRunner, type CompareClaim } from './web-review-compare-runner.ts';
import { WebRehearsalRunner, type RehearsalClaim, type RehearsalJudgeModel } from './web-rehearsal-runner.ts';
import type { WebAdminSpeech } from './web-admin-speech.ts';
import type { WebClipDirection } from './web-clip-direction.ts';
import type { WebCardTidy } from '../cocreation/web-card-tidy.ts';
import type { WebCocreationTidy } from '../cocreation/web-cocreation-tidy.ts';
import type { WebCocreationWordingGen } from '../cocreation/web-cocreation-wordings-gen.ts';
import { previewReviewModel } from '../admission/web-review-model.ts';
import { DEFAULT_REVIEW_MODEL } from '../../../packages/contracts/review-model.ts';
import { DEFAULT_TEXT_MODELS } from '../platform/config.ts';
import { isByokProvider, type ModelRef } from '../../../packages/contracts/text-route.ts';
import { rehearsalDraftRef } from '../generation/web-text-routing.ts';
import { previewDraftColumn, previewDraftModel } from './web-preview-draft-model.ts';

/** Same authority used by chat and material generation; no new allowance or budget reset. */
export interface WebPreviewBudget {
  reserve(id: string, provider: 'deepseek', fingerprint: string, micros: number): void | Promise<void>;
  settle(id: string, fingerprint: string, micros: number, receipt: unknown): void | Promise<void>;
  /** The reservation as the budget has it, or undefined: a recovery asks before it gives up on a bill. */
  read(id: string, fingerprint: string): unknown;
}
type Generator = Pick<
  DeepSeekTextGenerator,
  'textProtocol' | 'policyHash' | 'generateAcceptedStages' | 'generateAcceptedReviewFromKnownDraft'
>;
type Phase = 'draft' | 'review';
interface Attempt {
  preview_id: string;
  phase: Phase;
  budget_id: string;
  fingerprint: string;
  wire_hash: string;
  lease_token: string;
  model: string;
  price_id: string;
  max_units: number;
  held_micros: number;
  state: string;
  outcome: string | null;
  charged_micros: number | null;
  receipt_json: string | null;
  output_json: string | null;
  output_hash: string | null;
  metadata_json: string | null;
  shared_settled: number;
}
/** Rejected-output bound per stage (UTF-8 bytes), before the short truncation marker. */
export const PREVIEW_REJECTED_MAX_BYTES = 32768;
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

/** One bounded isolated preview, sharing phase capacity and cumulative spend with player work. */
export class WebCharacterPreviewRunner {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly generator: Generator;
  private readonly budget: WebPreviewBudget;
  private readonly nextId: () => string;
  private readonly hasRuns: boolean;
  /** The attempt ledger as a ticket holder: an UNKNOWN attempt gives its running-slot ticket back once (marked in output_hash). */
  private readonly tickets: ReturnType<typeof previewLedger>;
  private readonly unsettled: UnsettledBills<Attempt>;
  /** The legacy UNKNOWN attempts of the three console ledgers have been healed in this object's lifetime. */
  private healed = false;
  /** The 审核对比 runs in this queue's single text slot (preview claims first). */
  private readonly compare: WebReviewCompareRunner;
  /** The 多轮预演 runs in the same single text slot (preview, then compare, then rehearsal). */
  private readonly rehearsal: WebRehearsalRunner;
  /**
   * The admin speech path shares this owner's timer. It adds no queue; this runner only drives its recovery
   * (an interrupted call becomes unknown, a known bill that was not settled is settled) next to the 预演 bills.
   */
  speech: WebAdminSpeech | null = null;
  /** The text-model half of 按反馈重录 shares the same recovery (an interrupted call becomes unknown; known bills settle). */
  direction: WebClipDirection | null = null;
  useDirection(direction: WebClipDirection) {
    this.direction = direction;
  }
  /** The 整理 call of the co-creation inbox shares the same recovery (never resent; known bills settle). */
  tidy: WebCocreationTidy | null = null;
  useTidy(tidy: WebCocreationTidy) {
    this.tidy = tidy;
  }
  /** The AI 整理入卡 call shares the same recovery (never resent; known bills settle). */
  cardTidy: WebCardTidy | null = null;
  useCardTidy(tidy: WebCardTidy) {
    this.cardTidy = tidy;
  }
  /** The 生成 call of the co-creation 「题目」 shares the same recovery (never resent; known bills settle). */
  wordingGen: WebCocreationWordingGen | null = null;
  useWordingGen(gen: WebCocreationWordingGen) {
    this.wordingGen = gen;
  }
  /** The judge model of 多轮预演 (hint writing and verdicts). Without it a unit that needs a judge fails before anything is reserved. */
  useRehearsalJudge(judge: RehearsalJudgeModel) {
    this.rehearsal.useJudge(judge);
  }
  useSpeech(speech: WebAdminSpeech) {
    this.speech = speech;
  }
  constructor(
    store: BusinessStore,
    clock: Clock,
    generator: Generator,
    budget: WebPreviewBudget,
    nextId: () => string = randomUUID,
  ) {
    ensure(
      generator.textProtocol === 'accepted-v7' && generator.policyHash === previewPolicy,
      'PREVIEW_PROVIDER_CHANGED',
    );
    this.store = store;
    this.clock = clock;
    this.generator = generator;
    this.budget = budget;
    this.nextId = nextId;
    this.compare = new WebReviewCompareRunner(store, clock, generator, budget, nextId);
    this.rehearsal = new WebRehearsalRunner(store, clock, generator, budget, nextId);
    this.hasRuns = store.has('web_preview_rejected', 'table');
    this.tickets = previewLedger(store);
    this.unsettled = new UnsettledBills(this.tickets.table);
  }
  /**
   * Admin-only diagnosis (schema 119): keep the model's raw words of a stage that completed with usage but failed
   * validation. Bounded, written after the known bill is durable and in its own transaction, so a failure here can
   * never change how the bill is settled (it is swallowed).
   */
  private keepRejected(id: string, phase: Phase, rejected: { raw: string; errorCode: string } | undefined) {
    if (!this.hasRuns || !rejected) return;
    try {
      const bytes = Buffer.from(rejected.raw, 'utf8');
      const cut = bytes.length > PREVIEW_REJECTED_MAX_BYTES;
      const kept =
        (cut
          ? bytes
              .subarray(0, PREVIEW_REJECTED_MAX_BYTES)
              .toString('utf8')
              .replace(/\uFFFD+$/u, '')
          : rejected.raw) + (cut ? `\n[truncated; original ${bytes.length} bytes]` : '');
      this.store.transaction(() => {
        // A character deleted while this call was in flight has already had its previews' diagnosis purged.
        const owner = this.store.get<{ character_id: string }>(
          'SELECT character_id FROM admin_previews WHERE id=?',
          id,
        );
        if (!owner || webCharacterDeleted(this.store, owner.character_id)) return;
        this.store.run(
          `INSERT OR IGNORE INTO web_preview_rejected(preview_id,phase,error_code,raw_output,raw_bytes,truncated,created_at)
          VALUES (?,?,?,?,?,?,?)`,
          id,
          phase,
          rejected.errorCode.slice(0, 100) || 'UNKNOWN',
          kept,
          bytes.length,
          cut ? 1 : 0,
          this.now(),
        );
      });
    } catch {
      /* diagnosis only: never affects the bill or the preview's outcome */
    }
  }
  private now() {
    const now = this.clock.now();
    ensure(natural(now), 'INVALID_TIME');
    return now;
  }
  /**
   * The draft model a 单次预演 was queued with, or null for the default (DeepSeek, the generator's own route). Read from what was
   * frozen when it was queued, so a retry drafts with the same model and a later switch never reaches it.
   */
  private draftChoice(id: string): ModelRef | null {
    const key = previewDraftModel(this.store, id);
    return key ? rehearsalDraftRef(this.store, previewDraftColumn(key)) : null;
  }
  /**
   * A draft on Claude / GPT runs on the owner's own test key: no price row of its own, no capacity ticket, no money hold and
   * nothing settled in the shared budget (the same rule as a 多轮预演 cell). Its attempt row borrows the house reviewer's price
   * row for its foreign key and holds one micro-unit that is never charged.
   */
  private ownKey(id: string, phase: string) {
    return previewOwnKey(this.store, { preview_id: id, phase });
  }
  /** The provider that drafted this 预演 (from the frozen key, so a bill or a result never depends on today's key list). */
  private draftProvider(id: string) {
    const key = previewDraftModel(this.store, id);
    return key ? previewDraftColumn(key).model : 'deepseek';
  }
  private reviewerOf(id: string) {
    return previewReviewModel(this.store, id);
  }
  private attempts(id: string) {
    return this.store.all<Attempt>(
      'SELECT * FROM web_character_preview_attempts WHERE preview_id=? ORDER BY phase',
      id,
    );
  }
  private fail(id: string, code: string) {
    this.store.run(
      `UPDATE admin_previews SET status='failed',finished_at=?,error_code=? WHERE id=? AND status IN ('queued','generating')`,
      this.now(),
      code,
      id,
    );
  }
  private live(id: string, token: string) {
    const row = readWebPreview(this.store, id);
    ensure(
      row.status === 'generating' && row.lease_token === token && row.lease_until! > this.now(),
      'PREVIEW_LEASE_STALE',
    );
    return { row, request: currentWebPreview(this.store, this.now(), row) };
  }
  /** Uncertain reservations/sends keep their money and are never resent; each gives its running-slot ticket back once. */
  private uncertain(id: string, token: string | null, code: string) {
    markUnknownFreeingTickets(
      this.store,
      this.tickets,
      { code, now: this.now() },
      'preview_id=? AND lease_token=?',
      id,
      token,
    );
  }
  /**
   * UNKNOWN calls of the three console ledgers recorded without the marker each still hold a running-slot ticket: free each once.
   * These tables have no index on state, so the scan runs once per object (a restart), not on every pass: only `uncertain` writes
   * 'unknown', and it marks every row that took a ticket, so no unmarked one appears later. Logs codes and counts only.
   */
  healUnknownTickets() {
    if (this.healed) return 0;
    const freed: Ticket[] = [
      ...healTickets(this.store, this.tickets),
      ...this.compare.healUnknownTickets(),
      ...this.rehearsal.healUnknownTickets(),
    ];
    this.healed = true;
    if (freed.length) {
      const counts: Record<string, number> = {};
      for (const { provider, phase } of freed)
        counts[`${provider}.${phase}`] = (counts[`${provider}.${phase}`] ?? 0) + 1;
      console.log(JSON.stringify({ event: 'web_console_unknown_tickets_freed', counts }));
    }
    return freed.length;
  }
  /** A preview first; when none is due, one case of a 审核对比 run. */
  claim(): { id: string; token: string; compare?: CompareClaim; rehearsal?: RehearsalClaim } | null {
    const preview = this.claimPreview();
    if (preview) return preview;
    const compare = this.compare.claim();
    if (compare) return { id: `compare-${compare.runId}-${compare.ordinal}`, token: compare.token, compare };
    const rehearsal = this.rehearsal.claim();
    return rehearsal
      ? { id: `rehearsal-${rehearsal.runId}-${rehearsal.seq}`, token: rehearsal.token, rehearsal }
      : null;
  }
  private claimPreview() {
    return this.store.transaction(() => {
      const now = this.now();
      for (const { id } of this.store.all<{ id: string }>(
        `SELECT p.id FROM admin_previews p JOIN web_character_preview_jobs j ON j.preview_id=p.id
        WHERE p.status IN ('queued','generating') AND (j.deadline_at<=? OR p.status='generating' AND p.lease_until<=?)`,
        now,
        now,
      )) {
        const row = readWebPreview(this.store, id);
        this.uncertain(id, row.lease_token, CONSOLE_LEASE_EXPIRED);
        const attempts = this.attempts(id);
        if (row.deadline_at <= now || attempts.some((a) => a.state !== 'known' || a.outcome !== 'succeeded'))
          this.fail(
            id,
            row.deadline_at <= now ? 'PREVIEW_EXPIRED' : (notReservedOf(attempts) ?? 'PREVIEW_INTERRUPTED'),
          );
        else this.store.run("UPDATE admin_previews SET status='queued',lease_until=NULL WHERE id=?", id);
      }
      // A 预演 is never starved by a 多轮预演 or a 审核对比: only another 预演 and the live chat's own limit hold it back.
      if (
        webOwnPreviewsRunning(this.store) >= 1 ||
        this.store.get<{ n: number }>("SELECT count(*) n FROM web_operations WHERE status='text_running'")!.n >=
          webConcurrency(this.store).maxTextRunning
      )
        return null;
      // A run's previews share one created_at: they are taken in ordinal order (schema 119; older ones have no runs).
      const next = this.store.get<{ id: string }>(
        this.hasRuns
          ? `SELECT p.id FROM admin_previews p JOIN web_character_preview_jobs j ON j.preview_id=p.id
        LEFT JOIN web_preview_run_items i ON i.preview_id=p.id
        WHERE p.status='queued' AND j.retry_at<=? ORDER BY p.created_at,coalesce(i.ordinal,0),p.id LIMIT 1`
          : `SELECT p.id FROM admin_previews p JOIN web_character_preview_jobs j ON j.preview_id=p.id
        WHERE p.status='queued' AND j.retry_at<=? ORDER BY p.created_at,p.id LIMIT 1`,
        now,
      );
      if (!next) return null;
      const row = readWebPreview(this.store, next.id);
      try {
        currentWebPreview(this.store, now, row);
      } catch (error) {
        this.fail(row.id, error instanceof DomainError ? error.code : 'PREVIEW_INVALID');
        return null;
      }
      const token = this.nextId();
      this.store.run(
        "UPDATE admin_previews SET status='generating',lease_until=? WHERE id=?",
        Math.min(now + 150_000, row.deadline_at),
        row.id,
      );
      this.store.run('UPDATE web_character_preview_jobs SET lease_token=? WHERE preview_id=?', token, row.id);
      return { id: row.id, token };
    });
  }
  nextDue() {
    const own = this.previewDue(),
      other = this.compare.nextDue(),
      more = this.rehearsal.nextDue();
    const at = Math.min(own ?? Infinity, other ?? Infinity, more ?? Infinity);
    return Number.isFinite(at) ? at : null;
  }
  private previewDue() {
    const row = this.store.get<{ due: number | null }>(
      `SELECT min(min(j.deadline_at,
      CASE p.status WHEN 'queued' THEN max(j.retry_at,?) ELSE p.lease_until END)) due
      FROM web_character_preview_jobs j JOIN admin_previews p ON p.id=j.preview_id WHERE p.status IN ('queued','generating')`,
      this.now() + 1000,
    );
    // Known billing recovery is independent of permissions and may outlive the preview.
    const pending = this.store.get(
      "SELECT 1 FROM web_character_preview_attempts WHERE state='known' AND shared_settled=0 LIMIT 1",
    );
    const at = Math.min(
      row?.due ?? Infinity,
      pending ? this.now() + 10_000 : Infinity,
      this.speech?.nextDue() ?? Infinity,
      this.direction?.pending() ? this.clock.now() + 10_000 : Infinity,
      this.tidy?.pending() ? this.clock.now() + 10_000 : Infinity,
      this.cardTidy?.pending() ? this.clock.now() + 10_000 : Infinity,
      this.wordingGen?.pending() ? this.clock.now() + 10_000 : Infinity,
    );
    return Number.isFinite(at) ? at : null;
  }
  /** Settle a known bill in the shared budget, once (a Claude / GPT draft was never in it: settled by definition). */
  private async settle(row: Attempt) {
    await settleShared(this.store, this.tickets, row, (...args) => this.budget.settle(...args));
  }
  /** Every console ledger's recovery, each row on its own: a row that fails never keeps the others waiting. */
  async recoverBills(): Promise<RecoveryTally> {
    const total: RecoveryTally = { recovered: 0, failed: 0 };
    const now = this.now();
    const own = () =>
      recoverEach(
        this.tickets.source,
        this.unsettled
          .next(this.store)
          .map((row) => () => recoverShared(this.store, this.tickets, row, now, this.budget)),
      );
    for (const pass of [
      () => this.compare.recoverBills(),
      () => this.rehearsal.recoverBills(),
      own,
      () => this.speech?.recoverBills(),
      () => this.direction?.recoverBills(),
      () => this.tidy?.recoverBills(),
      () => this.cardTidy?.recoverBills(),
      () => this.wordingGen?.recoverBills(),
    ]) {
      const tally = await pass();
      total.recovered += tally?.recovered ?? 0;
      total.failed += tally?.failed ?? 0;
    }
    return total;
  }
  private reserve(id: string, token: string, spec: ProviderCallSpec, wireHash: string, bytes: number) {
    return this.store.transaction(() => {
      const { row } = this.live(id, token),
        now = this.now();
      // The draft is the model this 预演 was queued with (DeepSeek unless asked); the review is always the house reviewer.
      const chosen = spec.stage === 'draft' ? this.draftChoice(id) : null;
      const ownKey = this.ownKey(id, spec.stage);
      ensure(
        (chosen ? spec.provider === chosen.provider && spec.model === chosen.model : spec.provider === 'deepseek') &&
          (spec.stage === 'draft' || spec.stage === 'review') &&
          spec.bounds.unit === 'tokens' &&
          natural(spec.bounds.inputTokens) &&
          natural(spec.bounds.outputTokens) &&
          /^[a-f0-9]{64}$/.test(wireHash) &&
          natural(bytes) &&
          bytes > 0,
        'PREVIEW_STAGE_INVALID',
      );
      ensure(!this.attempts(id).some((a) => a.phase === spec.stage), 'PREVIEW_ATTEMPT_UNRESOLVED');
      if (spec.stage === 'review')
        ensure(
          this.attempts(id).some(
            (a) => a.phase === 'draft' && a.state === 'known' && a.outcome === 'succeeded' && a.shared_settled === 1,
          ),
          'PREVIEW_OUTPUT_UNCONFIRMED',
        );
      const price = this.store.get<{ id: string; upper_micros_per_unit: number }>(
        `SELECT * FROM web_provider_prices
        WHERE provider=? AND phase=? AND model=? AND currency='USD' AND unit='token' AND valid_from<=? AND valid_until>?
        ORDER BY version DESC LIMIT 1`,
        ownKey ? 'deepseek' : spec.provider,
        ownKey ? 'review' : spec.stage,
        ownKey ? this.reviewerOf(id) : spec.model,
        now,
        now,
      );
      ensure(price, 'WEB_PROVIDER_PRICE_REQUIRED');
      const max = Math.min(spec.bounds.inputTokens, bytes) + spec.bounds.outputTokens,
        held = ownKey ? 1 : max * price.upper_micros_per_unit;
      ensure(natural(max) && max > 0 && natural(held) && held > 0, 'PREVIEW_STAGE_INVALID');
      if (!ownKey) {
        ensure(
          this.store.run(
            `UPDATE web_external_budgets SET reserved=reserved+1
        WHERE provider=? AND stage='text' AND phase=? AND reserved<capacity`,
            spec.provider,
            spec.stage,
          ).changes === 1,
          'WEB_DISPATCH_CAPACITY',
        );
        ensure(
          this.store.run(
            `UPDATE web_provider_spending SET held_micros=held_micros+?
        WHERE provider=? AND (limit_micros IS NULL OR held_micros+spent_micros+?<=limit_micros)
        AND held_micros<=9007199254740991-spent_micros-?`,
            held,
            spec.provider,
            held,
            held,
          ).changes === 1,
          'WEB_PROVIDER_BUDGET_EXHAUSTED',
        );
      }
      const instance = this.store.get<{ instance_id: string }>(
        'SELECT instance_id FROM web_instance WHERE singleton=1',
      );
      ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
      const budgetId = JSON.stringify([instance.instance_id, 'admin-preview', id, spec.stage]);
      const fingerprint = budgetHash([
        row.memberId,
        row.sessionId,
        row.character_id,
        row.revision,
        row.profile_hash,
        row.request_digest,
        row.prompt_hash,
        wireHash,
        spec.model,
        price.id,
        max,
        held,
      ]);
      this.store.run(
        `INSERT INTO web_character_preview_attempts(preview_id,phase,budget_id,fingerprint,wire_hash,lease_token,model,price_id,
        max_units,held_micros,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'intent',?)`,
        id,
        spec.stage,
        budgetId,
        fingerprint,
        wireHash,
        token,
        spec.model,
        price.id,
        max,
        held,
        now,
      );
      return this.attempts(id).find((a) => a.phase === spec.stage)!;
    });
  }
  private confirm(id: string, phase: Phase, observation: ProviderObservation, stage?: AcceptedV7StageOutput) {
    return this.store.transaction(() => {
      const attempt = this.attempts(id).find((a) => a.phase === phase),
        job = readWebPreview(this.store, id),
        usage = observation.usage;
      ensure(
        attempt &&
          ['sent', 'unknown'].includes(attempt.state) &&
          usage.unit === 'tokens' &&
          natural(usage.inputTokens) &&
          natural(usage.outputTokens),
        'PREVIEW_BILL_UNCONFIRMED',
      );
      const units = usage.inputTokens + usage.outputTokens;
      ensure(natural(units) && units <= attempt.max_units, 'PREVIEW_USAGE_INVALID');
      if (stage) {
        const meta = stage.metadata;
        ensure(
          observation.outcome === 'succeeded' &&
            stage.jobId === id &&
            stage.stage === phase &&
            stage.requestDigest === job.request_digest &&
            stage.policyHash === job.prompt_hash &&
            stage.wireRequestHash === attempt.wire_hash &&
            meta.stage === phase &&
            meta.model === attempt.model &&
            meta.status === 'succeeded' &&
            meta.usage?.inputTokens === usage.inputTokens &&
            meta.usage.outputTokens === usage.outputTokens &&
            meta.usage.totalTokens === units,
          'PREVIEW_STAGE_UNCONFIRMED',
        );
        const request = JSON.parse(job.request_json);
        if (phase === 'draft') parseDraft(stage.payload, request);
        else {
          const draft = this.known(id, 'draft');
          applyReview(stage.payload, parseDraft(draft.payload, request), request, DROP_INVALID_METADATA);
        }
      }
      const ownKey = this.ownKey(id, phase);
      const price = this.store.get<{ provider: string; upper_micros_per_unit: number }>(
        'SELECT provider,upper_micros_per_unit FROM web_provider_prices WHERE id=?',
        attempt.price_id,
      )!;
      // The owner's own key pays for a Claude / GPT draft: nothing is charged against any budget.
      const charged = ownKey ? 0 : units * price.upper_micros_per_unit,
        now = this.now();
      ensure(natural(charged) && charged <= attempt.held_micros, 'PREVIEW_USAGE_INVALID');
      const output = stage ? JSON.stringify(stage.payload) : null;
      this.store.run(
        `UPDATE web_character_preview_attempts SET state='known',outcome=?,charged_micros=?,receipt_json=?,
        output_json=?,output_hash=?,metadata_json=?,settled_at=? WHERE preview_id=? AND phase=?`,
        stage ? 'succeeded' : 'failed',
        charged,
        JSON.stringify(observation),
        output,
        output ? previewDigest(output) : null,
        stage ? JSON.stringify(stage.metadata) : null,
        now,
        id,
        phase,
      );
      if (!ownKey) {
        ensure(
          this.store.run(
            `UPDATE web_provider_spending SET held_micros=held_micros-?,spent_micros=spent_micros+?
        WHERE provider=? AND held_micros>=?`,
            attempt.held_micros,
            charged,
            price.provider,
            attempt.held_micros,
          ).changes === 1,
          'PREVIEW_BUDGET_CORRUPT',
        );
        // An attempt that went UNKNOWN gave its ticket back then; one recorded without the marker still holds it.
        if (!ticketFreed(this.tickets, attempt))
          ensure(
            this.store.run(
              `UPDATE web_external_budgets SET reserved=reserved-1
        WHERE provider=? AND stage='text' AND phase=? AND reserved>0`,
              price.provider,
              phase,
            ).changes === 1,
            'PREVIEW_BUDGET_CORRUPT',
          );
      }
      return this.attempts(id).find((a) => a.phase === phase)!;
    });
  }
  private known(id: string, phase: Phase) {
    const row = this.attempts(id).find((a) => a.phase === phase),
      job = readWebPreview(this.store, id);
    ensure(
      row?.state === 'known' &&
        row.outcome === 'succeeded' &&
        row.output_json &&
        row.metadata_json &&
        previewDigest(row.output_json) === row.output_hash,
      'PREVIEW_OUTPUT_UNCONFIRMED',
    );
    return {
      payload: JSON.parse(row.output_json),
      metadata: JSON.parse(row.metadata_json) as TextGenerationStage,
      requestDigest: job.request_digest,
      policyHash: job.prompt_hash,
    };
  }
  private commit(id: string, token: string) {
    return this.store.transaction(() => {
      const { request } = this.live(id, token),
        draft = this.known(id, 'draft'),
        review = this.known(id, 'review');
      ensure(
        this.attempts(id).every((a) => a.shared_settled === 1),
        'PREVIEW_BILL_UNCONFIRMED',
      );
      const reply = applyReview(review.payload, parseDraft(draft.payload, request), request, DROP_INVALID_METADATA);
      const stages = [draft.metadata, review.metadata];
      const usage = stages.reduce(
        (sum, stage) => ({
          inputTokens: sum.inputTokens + stage.usage!.inputTokens,
          outputTokens: sum.outputTokens + stage.usage!.outputTokens,
          totalTokens: sum.totalTokens + stage.usage!.totalTokens,
        }),
        { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      );
      const result: TextGenerationResult = {
        reply,
        provider: this.draftProvider(id),
        model: draft.metadata.model!,
        requestId: review.metadata.requestId,
        elapsedMs: stages.reduce((sum, stage) => sum + stage.elapsedMs, 0),
        usage,
        stages,
      };
      this.store.run(
        "UPDATE admin_previews SET status='succeeded',finished_at=?,result_json=?,error_code=NULL WHERE id=?",
        this.now(),
        JSON.stringify(result),
        id,
      );
    });
  }
  async run(
    claim: { id: string; token: string; compare?: CompareClaim; rehearsal?: RehearsalClaim },
    signal: AbortSignal,
  ) {
    if (claim.compare) return this.compare.run(claim.compare, signal);
    if (claim.rehearsal) return this.rehearsal.run(claim.rehearsal, signal);
    const { id, token } = claim,
      observations = new Map<Phase, ProviderObservation>(),
      rejected = new Map<Phase, { raw: string; errorCode: string }>();
    try {
      const { request } = this.live(id, token);
      for (const attempt of this.attempts(id)) {
        ensure(attempt.state === 'known' && attempt.outcome === 'succeeded', 'PREVIEW_ATTEMPT_UNRESOLVED');
        await this.settle(attempt);
        this.live(id, token);
      }
      if (this.attempts(id).some((a) => a.phase === 'review')) {
        this.commit(id, token);
        return;
      }
      const known = this.attempts(id).some((a) => a.phase === 'draft') ? this.known(id, 'draft') : null;
      const meter: ProviderMeter = {
        reserve: (specs) => {
          const expected = known ? ['review'] : ['draft', 'review'];
          ensure(
            specs.length === expected.length && specs.every((spec, i) => spec.stage === expected[i]),
            'PREVIEW_STAGE_INVALID',
          );
          return {
            start: async (phase, hash, bytes) => {
              ensure(
                !signal.aborted && (phase === 'draft' || phase === 'review') && hash && bytes,
                'PREVIEW_STAGE_INVALID',
              );
              const spec = specs.find((s) => s.stage === phase)!;
              const attempt = this.reserve(id, token, spec, hash, bytes);
              // A Claude / GPT draft has nothing in the shared budget ledger to reserve.
              if (!this.ownKey(id, phase))
                try {
                  await this.budget.reserve(attempt.budget_id, 'deepseek', attempt.fingerprint, attempt.held_micros);
                } catch (error) {
                  // Certainly not reserved: nothing was sent, so the attempt is a known failure that charged nothing.
                  if (isNotReserved(error))
                    recordNotReserved(this.store, this.tickets, [id, phase], error.code, this.now());
                  throw error;
                }
              this.store.transaction(() => {
                ensure(!signal.aborted, 'PREVIEW_INTERRUPTED');
                this.live(id, token);
                ensure(
                  this.store.run(
                    `UPDATE web_character_preview_attempts SET state='sent'
              WHERE preview_id=? AND phase=? AND lease_token=? AND state='intent'`,
                    id,
                    phase,
                    token,
                  ).changes === 1,
                  'PREVIEW_LEASE_STALE',
                );
              });
              return {
                rejected: (output) => {
                  rejected.set(phase, output);
                },
                finish: async (observation) => {
                  observations.set(phase, observation);
                  if (
                    observation.outcome !== 'succeeded' &&
                    observation.usage.unit === 'tokens' &&
                    natural(observation.usage.inputTokens) &&
                    natural(observation.usage.outputTokens)
                  ) {
                    const attempt = this.confirm(id, phase, observation);
                    this.keepRejected(id, phase, rejected.get(phase));
                    await this.settle(attempt);
                  }
                },
              };
            },
            close: () => {},
          };
        },
      };
      const accept = async (stage: AcceptedV7StageOutput) => {
        const observation = observations.get(stage.stage);
        ensure(observation, 'PREVIEW_STAGE_UNCONFIRMED');
        // Known bills survive revocation/expiry. Authority is rechecked before any next send or success publication.
        await this.settle(this.confirm(id, stage.stage, observation, stage));
        ensure(!signal.aborted, 'PREVIEW_INTERRUPTED');
        this.live(id, token);
      };
      // The reviewer frozen when this 预演 was queued. V4 Pro uses the default route.
      const reviewer = this.reviewerOf(id);
      const chosen = this.draftChoice(id);
      const route =
        reviewer === DEFAULT_REVIEW_MODEL && !chosen
          ? undefined
          : {
              draft: [chosen ?? { provider: 'deepseek' as const, model: DEFAULT_TEXT_MODELS.draft }],
              review: [{ provider: 'deepseek' as const, model: reviewer }],
            };
      if (known)
        await this.generator.generateAcceptedReviewFromKnownDraft(request, signal, known, accept, meter, route);
      else await this.generator.generateAcceptedStages(request, signal, accept, meter, route);
      ensure(!signal.aborted, 'PREVIEW_INTERRUPTED');
      this.commit(id, token);
    } catch (error) {
      // A complete response with usage but no accepted payload is still a known failed bill.
      for (const attempt of this.attempts(id)) {
        const observation = observations.get(attempt.phase);
        if (
          attempt.lease_token === token &&
          attempt.state === 'sent' &&
          observation?.usage.unit === 'tokens' &&
          natural(observation.usage.inputTokens) &&
          natural(observation.usage.outputTokens)
        ) {
          try {
            const confirmed = this.confirm(id, attempt.phase, observation);
            this.keepRejected(id, attempt.phase, rejected.get(attempt.phase));
            await this.settle(confirmed);
          } catch {
            /* Durable receipt/hold remains. */
          }
        }
      }
      this.store.transaction(() => {
        this.uncertain(id, token, causeCode(error, 'PREVIEW_GENERATION_FAILED'));
        const row = readWebPreview(this.store, id);
        if (row.lease_token !== token || row.status !== 'generating') return;
        const attempts = this.attempts(id);
        let retry =
          !signal.aborted &&
          attempts.length > 0 &&
          attempts.every((a) => a.state === 'known' && a.outcome === 'succeeded');
        try {
          currentWebPreview(this.store, this.now(), row);
        } catch {
          retry = false;
        }
        if (retry) {
          this.store.run("UPDATE admin_previews SET status='queued',lease_until=NULL WHERE id=?", id);
          this.store.run(
            'UPDATE web_character_preview_jobs SET retry_at=? WHERE preview_id=?',
            this.now() + 10_000,
            id,
          );
        } else
          this.fail(
            id,
            attempts.some((a) => a.state === 'unknown')
              ? 'PREVIEW_CALL_UNKNOWN'
              : (notReservedOf(attempts) ?? (error instanceof DomainError ? error.code : 'PREVIEW_GENERATION_FAILED')),
          );
      });
    }
  }
}
