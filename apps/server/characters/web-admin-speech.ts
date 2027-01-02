import { createHash, randomUUID } from 'node:crypto';
import { EXPRESSIONS, SOUND_CUES } from '../../../packages/contracts/index.ts';
import type { Clock, Expression, SoundCue } from '../../../packages/contracts/index.ts';
import { spokenText } from '../../../packages/contracts/emoji.ts';
import type { FishModel, VoiceIdentity, WavShape } from '../../../packages/contracts/audio.ts';
import { characterVoiceChoice, siteVoiceModel } from '../generation/web-voice-model-setting.ts';
import { DetailedError, DomainError, ensure } from '../../../packages/domain/errors.ts';
import { fishSpeechRequest } from '../../../workers/audio/fish.ts';
import { finalizeFishWav, inspectPCM, WavRejection } from '../../../workers/audio/wav.ts';
import { billedRejection } from '../../../workers/audio/validation-error.ts';
import { WebPaidCall, type PaidCallBudget, type PaidCallSpec, type PaidRow } from '../budget/web-paid-call.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import type { FakeFish } from '../generation/web-provider-runner.ts';
import { webSpeechRequest } from '../generation/web-speech-request.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { contentHash } from './admin-content-hash.ts';
import { webCharacterDeleted } from './web-character-deleted.ts';
import { readWebPreview } from './web-character-preview.ts';
import { identifier } from './template-validation.ts';
import { effectiveVoice } from './web-clip-manifest.ts';
import type { VoiceBinding } from '../../../packages/contracts/media.ts';
import { REHEARSAL_TURNS_MAX } from '../../../packages/contracts/web-rehearsal.ts';
import { rehearsalReplyPrefix, rehearsalReplyTarget } from './web-admin-speech-schema.ts';
import { rehearsalInstalled } from './web-rehearsal-schema.ts';
import { rehearsalNotErased } from './web-rehearsal-erase.ts';

/** Same shared authority the live reply and the 预演 use. Provider is always 'fish' here. */
export type WebAdminSpeechBudget = PaidCallBudget<'fish'>;
export type SpeechPurpose = 'material-welcome' | 'material-footer' | 'preview';
type Actor = { memberId: string; sessionId: string };
/** One line of text is bounded so one clip always fits a database row (a welcome line may be 200 characters). */
export const ADMIN_SPEECH_TEXT_MAX = 200;
const AUDIO_MAX_BYTES = 1_900_000;
/** A preview is at most this many bubbles; each is one Fish call. */
export const ADMIN_SPEECH_BUBBLES_MAX = 12;

/**
 * Share one admin speech path so callers can choose the character, draft revision, text and purpose without choosing
 * the voice, model, price, reservation or bill themselves. Each welcome line can use the same path independently.
 *
 * Money, exactly as for a live reply: the Fish price row must be in force (else a located refusal, before anything is held);
 * the local hold and the shared-budget reservation are made before the provider is called; once a call may have been sent a
 * failure or a missing receipt leaves it UNKNOWN: it is never sent again and its reservation is never released; a complete answer
 * whose audio is refused is a known bill, and its receipt keeps the shape of the refused body; a known bill is settled in the
 * shared budget exactly once, and `recoverBills` finishes that after a restart.
 */
/** The ledger's paid-call spec (its log line adds the call's purpose): 系统状态's list of unknown calls reads the same. */
export const ADMIN_SPEECH_CALLS: Omit<PaidCallSpec<'fish'>, 'logFields'> = {
  source: 'speech',
  table: 'web_speech_admin_calls',
  provider: 'fish',
  codes: {
    unknown: 'SPEECH_CALL_UNKNOWN',
    invalid: 'SPEECH_REQUEST_INVALID',
    billUnconfirmed: 'SPEECH_BILL_UNCONFIRMED',
    providerFailed: 'SPEECH_PROVIDER_FAILED',
    restarted: 'SPEECH_RESTARTED',
    inProgress: 'SPEECH_IN_PROGRESS',
    busy: 'SPEECH_BUSY',
  },
  logEvent: 'admin_speech_unknown',
};
export class WebAdminSpeech {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly fish: FakeFish;
  private readonly paid: WebPaidCall<'fish'>;
  private readonly nextId: () => string;
  constructor(
    store: BusinessStore,
    clock: Clock,
    fish: FakeFish,
    budget: WebAdminSpeechBudget,
    nextId: () => string = randomUUID,
  ) {
    this.store = store;
    this.clock = clock;
    this.fish = fish;
    this.paid = new WebPaidCall(store, clock, budget, {
      ...ADMIN_SPEECH_CALLS,
      // The purpose is one of three fixed words.
      logFields: (id) => ({
        purpose:
          store.get<{ purpose: string }>('SELECT purpose FROM web_speech_admin_calls WHERE id=?', id)?.purpose ??
          'unknown',
      }),
    });
    this.nextId = nextId;
  }
  /** The model a character's voice clips are made with now: the one chosen for her, else the site's (read again at every call). */
  private voiceModelOf(characterId: string): FishModel {
    const choice = characterVoiceChoice(this.store, characterId);
    return choice === 'site' ? this.siteModel : choice;
  }
  /** The model every un-pinned voice speaks with now: the owner's site setting, read again at every call. */
  get siteModel(): FishModel {
    return siteVoiceModel(this.store);
  }
  private now() {
    const now = this.clock.now();
    ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
    return now;
  }

  // ---- what a call would be ---------------------------------------------------------------------------------------
  /** The voice of a draft: its binding exactly, else the one derived from the Fish id a profile import recorded. */
  voiceFor(characterId: string, revision: number): VoiceIdentity | null {
    const draft = this.store.get<{ profile_json: string }>(
      'SELECT profile_json FROM web_character_revisions WHERE character_id=? AND revision=?',
      characterId,
      revision,
    );
    if (!draft) return null;
    const effective = effectiveVoice(
      this.store,
      characterId,
      (JSON.parse(draft.profile_json) as { template?: { voice?: VoiceBinding } }).template ?? {},
    );
    return effective
      ? {
          profileId: effective.binding.profileId,
          version: effective.binding.version,
          referenceId: effective.referenceId,
        }
      : null;
  }
  private price(model: FishModel) {
    const now = this.now();
    return this.store.get<{ id: string; upper_micros_per_unit: number }>(
      `SELECT id,upper_micros_per_unit FROM web_provider_prices
      WHERE provider='fish' AND model=? AND phase='speech' AND unit='byte' AND currency='USD' AND valid_from<=? AND valid_until>?
      ORDER BY version DESC LIMIT 1`,
      model,
      now,
      now,
    );
  }
  private requirePrice(model: FishModel) {
    const price = this.price(model);
    // A located refusal: it names the provider and the model whose price row is not in force, before anything is held.
    if (!price) throw new DetailedError('SPEECH_PRICE_REQUIRED', { provider: 'fish', model, unit: 'byte' });
    return price;
  }
  /** One call on ONE model: the caller resolves it (`call.model ?? this.siteModel`) once and sends, reserves and prices with it. */
  private speech(call: Call, voice: VoiceIdentity, jobId: string, model: FishModel) {
    ensure(
      typeof call.text === 'string' &&
        spokenText(call.text).trim() &&
        [...call.text].length <= ADMIN_SPEECH_TEXT_MAX &&
        // The wire format reserves brackets and angle marks for direction text; the builder refuses them too.
        !/[[\]<>]/u.test(call.text),
      'SPEECH_TEXT_INVALID',
    );
    ensure(EXPRESSIONS.includes(call.expression ?? 'neutral'), 'SPEECH_TEXT_INVALID');
    ensure(call.soundCue === undefined || SOUND_CUES.includes(call.soundCue), 'SPEECH_TEXT_INVALID');
    const request = webSpeechRequest({
      jobId,
      text: call.text,
      expression: call.expression ?? 'neutral',
      voice,
      model,
      deliveryStyle: 'conversational',
      ...(call.soundCue === undefined ? {} : { soundCue: call.soundCue }),
      // Admin-bound voices were heard and chosen by a person: the same quality guard as a live reply on such a voice.
      userSelected: true,
      ...(call.markup === undefined ? {} : { markup: call.markup }),
    });
    return { request, prepared: fishSpeechRequest(request, model), model };
  }
  /** What one call would cost, without holding anything. Never throws for a state the page can show (it says why instead). */
  estimateCalls(characterId: string, revision: number, calls: Call[]) {
    const voice = this.voiceFor(characterId, revision);
    if (!voice) return { ok: false as const, reason: 'NO_VOICE_REFERENCE' };
    const model = calls[0]?.model ?? this.siteModel;
    const price = this.price(model);
    if (!price) return { ok: false as const, reason: 'PRICE_MISSING' };
    let bytes = 0,
      characters = 0;
    try {
      for (const call of calls) {
        bytes += this.speech(call, voice, 'estimate', model).prepared.bytes;
        characters += [...call.text].length;
      }
    } catch {
      return { ok: false as const, reason: 'TEXT_INVALID' };
    }
    return {
      ok: true as const,
      calls: calls.length,
      characters,
      bytes,
      microsPerUnit: price.upper_micros_per_unit,
      estimateMicros: bytes * price.upper_micros_per_unit,
      model,
    };
  }

  // ---- the call ---------------------------------------------------------------------------------------------------
  /**
   * Speak one text. Idempotent per (requestId, ordinal): a replay returns the same clip and spends nothing; a replay of a
   * call that is unknown, failed or still running never sends again. `acknowledgeMicros` must equal the estimate the person
   * confirmed, or nothing is held (the price or the text changed since they looked).
   */
  async speak(
    authorize: () => Actor,
    input: Call & { acknowledgeMicros: number | null },
  ): Promise<{ clip: AdminClip; audio: Uint8Array }> {
    const actor = authorize();
    identifier(input.requestId);
    ensure(Number.isSafeInteger(input.ordinal) && input.ordinal >= 0 && input.ordinal < 64, 'SPEECH_REQUEST_INVALID');
    ensure(
      Number.isSafeInteger(input.revision) && input.revision > 0 && !webCharacterDeleted(this.store, input.characterId),
      'CHARACTER_DELETED',
    );
    const voice = input.voice ?? this.voiceFor(input.characterId, input.revision);
    ensure(voice, 'SPEECH_VOICE_REQUIRED');
    const requestHash = contentHash([
      actor.memberId,
      input.characterId,
      input.revision,
      input.purpose,
      input.targetId,
      input.ordinal,
      createHash('sha256').update(input.text).digest('hex'),
      input.expression ?? 'neutral',
      input.soundCue ?? null,
      voice,
      ...(input.model === undefined ? [] : [input.model]),
      ...(input.markup === undefined ? [] : [input.markup]),
    ]);
    const prior = this.byRequest(input.requestId, input.ordinal);
    if (prior) return this.replay(prior, requestHash);
    this.paid.assertCapacity();
    const callModel = input.model ?? this.siteModel;
    const price = this.requirePrice(callModel);
    const callId = this.nextId();
    const { request, prepared } = this.speech(input, voice, `adm-${callId}`, callModel);
    const held = prepared.bytes * price.upper_micros_per_unit;
    ensure(Number.isSafeInteger(held) && held > 0, 'SPEECH_TEXT_INVALID');
    ensure(input.acknowledgeMicros === held, 'SPEECH_ESTIMATE_CHANGED');
    const instance = this.store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
    ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
    const budgetId = JSON.stringify([instance.instance_id, 'admin-speech', callId]);
    const fingerprint = budgetHash([
      actor.memberId,
      input.characterId,
      input.revision,
      input.requestId,
      input.ordinal,
      requestHash,
      prepared.requestHash,
      callModel,
      price.id,
      prepared.bytes,
      held,
    ]);
    // 1. The local hold and the intent row are one transaction; the price, the permission and the draft are checked in it.
    this.paid.hold(
      held,
      () => {
        const current = authorize();
        ensure(!webCharacterDeleted(this.store, input.characterId), 'CHARACTER_DELETED');
        ensure(
          this.store.get(
            'SELECT 1 FROM web_character_revisions WHERE character_id=? AND revision=?',
            input.characterId,
            input.revision,
          ),
          'NOT_FOUND',
        );
        ensure(this.byRequest(input.requestId, input.ordinal) === undefined, 'SPEECH_REQUEST_INVALID');
        return current;
      },
      (current) =>
        this.store.run(
          `INSERT INTO web_speech_admin_calls(id,request_id,ordinal,request_hash,character_id,revision,purpose,target_id,
          text_sha256,characters,model,wire_hash,price_id,max_units,held_micros,budget_id,fingerprint,state,member_id,session_id,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'intent',?,?,?)`,
          callId,
          input.requestId,
          input.ordinal,
          requestHash,
          input.characterId,
          input.revision,
          input.purpose,
          input.targetId,
          createHash('sha256').update(input.text).digest('hex'),
          [...input.text].length,
          callModel,
          prepared.requestHash,
          price.id,
          prepared.bytes,
          held,
          budgetId,
          fingerprint,
          current.memberId,
          current.sessionId,
          this.now(),
        ),
    );
    const { landed } = await this.paid.execute({
      id: callId,
      budgetId,
      fingerprint,
      held,
      maxUnits: prepared.bytes,
      authorize,
      atBoundary: () => ensure(!webCharacterDeleted(this.store, input.characterId), 'CHARACTER_DELETED'),
      // The send gate, exactly as a live reply passes one: the provider Worker calls it at the last moment before the
      // request leaves. A missing gate is refused by the transport (WEB_PROVIDER_SEND_GATE_REQUIRED).
      atGate: () => ensure(!webCharacterDeleted(this.store, input.characterId), 'CHARACTER_DELETED'),
      send: async (gate) => {
        const refused = (
          error: { code: string; wav: WavShape | null },
          providerReceipt: unknown,
          usageUnits: number,
        ) => ({
          audio: null,
          usageUnits,
          // An answer without a receipt is not a bill, whatever its audio is.
          receipt:
            providerReceipt === undefined
              ? undefined
              : { providerReceipt, failure: error.code, ...(error.wav ? { wav: error.wav } : {}) },
        });
        let answer: Awaited<ReturnType<FakeFish>>;
        try {
          answer = await this.fish(
            {
              body: prepared.body,
              wireRequestHash: prepared.requestHash,
              model: callModel,
              billedTextBytes: prepared.bytes,
              speech: request,
            },
            new AbortController().signal,
            gate,
          );
        } catch (error) {
          if (!billedRejection(error, { model: callModel, bytes: prepared.bytes, text: input.text })) throw error;
          return refused(error, error.generation, prepared.bytes);
        }
        try {
          return { ...answer, audio: finalizeFishWav(answer.audio).audio };
        } catch (error) {
          if (!(error instanceof WavRejection)) throw error;
          return refused(error, answer.receipt, answer.usageUnits);
        }
      },
      // The transport itself refuses an answer that is not for this request, so there is no wire check here.
      bill: (answer) => ({ wire: true, units: answer.usageUnits, receipt: answer.receipt }),
      // Whatever the audio turns out to be, the bill is recorded once and settled once.
      judge: ({ audio }) => {
        const durationMs = audio ? Math.round(inspectPCM(audio, 60_000).durationMs) : 0;
        if (!audio || !(durationMs > 0) || audio.length > AUDIO_MAX_BYTES)
          return { code: 'SPEECH_AUDIO_INVALID', columns: () => ({ output_sha256: null }) };
        return {
          code: null,
          land: () => this.keepAudio(callId, audio, durationMs),
          columns: () => ({ output_sha256: createHash('sha256').update(audio).digest('hex') }),
        };
      },
    });
    return { clip: this.clipOf(callId), audio: landed! };
  }

  /** Whether a call with this request id and ordinal was ever made (a replay would spend nothing). */
  hasRequest(requestId: string, ordinal = 0) {
    return this.byRequest(requestId, ordinal) !== undefined;
  }
  /** The slot's clip is a generated one: a succeeded call of this character and purpose whose output is exactly these bytes. */
  generatedFor(characterId: string, purpose: SpeechPurpose, sha256: string) {
    return !!this.store.get(
      "SELECT 1 FROM web_speech_admin_calls WHERE character_id=? AND purpose=? AND outcome='succeeded' AND output_sha256=? LIMIT 1",
      characterId,
      purpose,
      sha256,
    );
  }
  private byRequest(requestId: string, ordinal: number) {
    return this.store.get<CallRow>(
      'SELECT * FROM web_speech_admin_calls WHERE request_id=? AND ordinal=?',
      requestId,
      ordinal,
    );
  }
  private replay(prior: CallRow, requestHash: string) {
    return this.paid.replay(prior, requestHash, (row) => {
      ensure(row.outcome === 'succeeded', row.error_code ?? 'SPEECH_AUDIO_INVALID');
      const audio = this.store.get<{ audio: Uint8Array }>(
        'SELECT audio FROM web_speech_admin_audio WHERE call_id=?',
        row.id,
      );
      ensure(audio, 'SPEECH_AUDIO_GONE');
      return { clip: this.clipOf(row.id), audio: audio.audio };
    });
  }
  /** The audio of a succeeded call, in the transaction that records its bill. */
  private keepAudio(callId: string, audio: Uint8Array, durationMs: number) {
    this.store.run(
      'INSERT INTO web_speech_admin_audio(call_id,sha256,byte_length,duration_ms,audio,created_at) VALUES (?,?,?,?,?,?)',
      callId,
      createHash('sha256').update(audio).digest('hex'),
      audio.length,
      durationMs,
      audio,
      this.now(),
    );
    return audio;
  }
  /** After a restart: a call that may have been sent becomes unknown (kept), a known bill that was not settled is settled. */
  recoverBills() {
    return this.paid.recoverBills();
  }
  /** Wake-up for the owner's timer: something to recover soon, else null. */
  nextDue() {
    return this.paid.pending() ? this.now() + 10_000 : null;
  }

  // ---- reading ----------------------------------------------------------------------------------------------------
  private clipOf(id: string): AdminClip {
    const row = this.store.get<CallRow & { sha256: string; byte_length: number; duration_ms: number }>(
      `SELECT c.*,a.sha256,a.byte_length,a.duration_ms FROM web_speech_admin_calls c
      JOIN web_speech_admin_audio a ON a.call_id=c.id WHERE c.id=?`,
      id,
    );
    ensure(row, 'SPEECH_AUDIO_GONE');
    return {
      callId: row.id,
      ordinal: row.ordinal,
      purpose: row.purpose,
      sha256: row.sha256,
      byteLength: row.byte_length,
      durationMs: row.duration_ms,
      chargedMicros: row.charged_micros ?? 0,
      settled: row.shared_settled === 1,
    };
  }
  /** The clips of one purpose target (a 预演, a 素材版本 slot) that still have their audio, in order. */
  clips(characterId: string, purpose: SpeechPurpose, targetId: string): AdminClip[] {
    return this.store
      .all<{ id: string }>(
        `SELECT c.id FROM web_speech_admin_calls c JOIN web_speech_admin_audio a ON a.call_id=c.id
        WHERE c.character_id=? AND c.purpose=? AND c.target_id=? ORDER BY c.created_at,c.ordinal`,
        characterId,
        purpose,
        targetId,
      )
      .map((row) => this.clipOf(row.id));
  }
  /**
   * Calls of a 素材版本's slots that ended UNKNOWN or released, with the underlying code (a fixed string). An UNKNOWN call is
   * never resent and keeps its hold, so the slot shows it for as long as it has no clip.
   */
  slotIssues(characterId: string, materialId: string) {
    return this.store
      .all<{ purpose: string; target_id: string; state: string; error_code: string | null }>(
        `SELECT purpose,target_id,state,error_code FROM web_speech_admin_calls
        WHERE character_id=? AND purpose IN ('material-welcome','material-footer') AND (target_id=? OR target_id GLOB ?)
        AND state IN ('unknown','released') ORDER BY created_at DESC,id`,
        characterId,
        materialId,
        `${materialId}#*`,
      )
      .map((row) => ({
        kind: row.purpose === 'material-footer' ? ('footer' as const) : ('welcome' as const),
        lineId: row.target_id.includes('#') ? row.target_id.slice(row.target_id.indexOf('#') + 1) : null,
        state: row.state as 'unknown' | 'released',
        code: row.error_code ?? (row.state === 'unknown' ? 'SPEECH_CALL_UNKNOWN' : 'WEB_SHARED_BUDGET_EXHAUSTED'),
      }));
  }
  /** Admin-only audio of one call, scoped to the character in the URL. */
  audio(characterId: string, callId: unknown) {
    identifier(callId);
    const row = this.store.get<{ audio: Uint8Array; sha256: string; duration_ms: number }>(
      `SELECT a.audio,a.sha256,a.duration_ms FROM web_speech_admin_audio a JOIN web_speech_admin_calls c ON c.id=a.call_id
      WHERE c.id=? AND c.character_id=?`,
      callId,
      characterId,
    );
    ensure(row, 'NOT_FOUND');
    return {
      mimeType: 'audio/wav' as const,
      sha256: row.sha256,
      durationMs: row.duration_ms,
      base64: Buffer.from(row.audio).toString('base64'),
    };
  }

  // ---- 预演 试听 --------------------------------------------------------------------------------------------------
  /** The final bubbles of a succeeded 预演 of this character, as calls. */
  previewCalls(characterId: string, previewId: string, requestId: string): { revision: number; calls: Call[] } {
    const row = readWebPreview(this.store, previewId);
    ensure(row.character_id === characterId, 'NOT_FOUND');
    ensure(row.status === 'succeeded' && row.result_json, 'SPEECH_PREVIEW_NOT_READY');
    const reply = (JSON.parse(row.result_json) as { reply?: { bubbles?: unknown } }).reply;
    const bubbles = Array.isArray(reply?.bubbles) ? (reply.bubbles as Record<string, unknown>[]) : [];
    ensure(bubbles.length > 0 && bubbles.length <= ADMIN_SPEECH_BUBBLES_MAX, 'SPEECH_PREVIEW_NOT_READY');
    return {
      revision: row.revision,
      calls: bubbles.map((b, ordinal) => ({
        characterId,
        revision: row.revision,
        purpose: 'preview' as const,
        targetId: previewId,
        requestId,
        ordinal,
        text: typeof b.text === 'string' ? b.text : '',
        expression: (EXPRESSIONS as readonly string[]).includes(b.expression as string)
          ? (b.expression as Expression)
          : 'neutral',
        ...((SOUND_CUES as readonly string[]).includes(b.soundCue as string)
          ? { soundCue: b.soundCue as SoundCue }
          : {}),
      })),
    };
  }
  estimatePreview(characterId: string, previewId: string) {
    const row = readWebPreview(this.store, previewId);
    ensure(row.character_id === characterId, 'NOT_FOUND');
    if (row.status !== 'succeeded') return { ok: false as const, reason: 'NOT_SUCCEEDED' };
    let planned;
    try {
      planned = this.previewCalls(characterId, previewId, 'estimate');
    } catch {
      return { ok: false as const, reason: 'NO_BUBBLES' };
    }
    return this.estimateCalls(characterId, planned.revision, planned.calls);
  }
  /** Speak every final bubble in order. One request id covers the whole listen; each bubble is its own bill. */
  async listenPreview(
    authorize: () => Actor,
    characterId: string,
    previewId: string,
    requestId: string,
    acknowledgeMicros: unknown,
  ) {
    identifier(requestId);
    const planned = this.previewCalls(characterId, previewId, requestId);
    const voice = this.voiceFor(characterId, planned.revision);
    ensure(voice, 'SPEECH_VOICE_REQUIRED');
    // Bubbles already spoken under this request id are replayed for free; the rest are what the person confirmed.
    const fresh = planned.calls.filter((call) => !this.byRequest(requestId, call.ordinal));
    // One listen is one purchase on one model: a switch made while it runs applies to the next listen, not to its later bubbles.
    const model = this.siteModel;
    const total = fresh.reduce((sum, call) => sum + this.speech(call, voice, 'estimate', model).prepared.bytes, 0);
    const price = fresh.length ? this.requirePrice(model) : null;
    ensure(
      fresh.length === 0 ||
        (Number.isSafeInteger(acknowledgeMicros) && acknowledgeMicros === total * price!.upper_micros_per_unit),
      'SPEECH_ESTIMATE_CHANGED',
    );
    const clips: AdminClip[] = [];
    for (const call of planned.calls) {
      const prepared = this.speech(call, voice, 'estimate', model).prepared;
      const { clip } = await this.speak(authorize, {
        ...call,
        model,
        acknowledgeMicros: price ? prepared.bytes * price.upper_micros_per_unit : null,
      });
      clips.push(clip);
    }
    return { clips };
  }

  // ---- 多轮预演 配音 ------------------------------------------------------------------------------------------------
  /**
   * One finished reply of a 多轮预演 as ONE call: its bubbles, in order, read as one line. A run keeps only the bubbles' text, so the
   * line is spoken neutral and without a sound cue. The voice is the character's own and the model is the one chosen for her (else
   * the site's), exactly as a clip made for her.
   */
  private rehearsalReply(characterId: string, runId: unknown, modelKey: unknown, turn: unknown, requestId: string) {
    identifier(runId);
    ensure(rehearsalInstalled(this.store), 'SPEECH_REPLY_NOT_READY');
    ensure(
      typeof modelKey === 'string' && modelKey.length > 0 && modelKey.length <= 200 && Number.isSafeInteger(turn),
      'SPEECH_REQUEST_INVALID',
    );
    ensure((turn as number) >= 1 && (turn as number) <= REHEARSAL_TURNS_MAX, 'SPEECH_REQUEST_INVALID');
    const run = this.store.get<{ character_id: string; draft_revision: number; frozen_json: string }>(
      `SELECT character_id,draft_revision,frozen_json FROM web_rehearsal_runs r WHERE id=?${rehearsalNotErased(this.store)}`,
      runId,
    );
    ensure(run && run.character_id === characterId, 'NOT_FOUND');
    const unit = this.store.get<{ seq: number; status: string; result_json: string | null }>(
      "SELECT seq,status,result_json FROM web_rehearsal_units WHERE run_id=? AND kind='cell' AND model_key=? AND turn=?",
      runId,
      modelKey as string,
      turn as number,
    );
    ensure(unit, 'NOT_FOUND');
    ensure(unit.status === 'done' && unit.result_json, 'SPEECH_REPLY_NOT_READY');
    const bubbles = (JSON.parse(unit.result_json) as { bubbles?: unknown }).bubbles;
    const lines = Array.isArray(bubbles) ? bubbles.filter((b): b is string => typeof b === 'string' && !!b.trim()) : [];
    ensure(lines.length > 0, 'SPEECH_REPLY_NOT_READY');
    const revision = this.voiceRevisionOfRun(characterId, run);
    ensure(revision, 'SPEECH_VOICE_REQUIRED');
    const call: Call = {
      characterId,
      revision,
      purpose: 'preview',
      targetId: rehearsalReplyTarget(runId as string, unit.seq),
      requestId,
      ordinal: 0,
      text: lines.join(' '),
      model: this.voiceModelOf(characterId),
    };
    return { revision, call };
  }
  /**
   * The revision whose voice a run's replies are spoken with: the run's own draft revision; for a run on the LIVE version (it has
   * none) the current draft's; and when she has no open draft (a publication removes it) the revision her live version was published
   * from, where the publication kept a record of it. Undefined when none of these exists.
   */
  private voiceRevisionOfRun(characterId: string, run: { draft_revision: number; frozen_json: string }) {
    const known = (revision: number) =>
      this.store.get('SELECT 1 FROM web_character_revisions WHERE character_id=? AND revision=?', characterId, revision)
        ? revision
        : undefined;
    const own = known(run.draft_revision);
    if (own) return own;
    const draft = this.store.get<{ revision: number }>(
      'SELECT revision FROM web_character_drafts WHERE character_id=?',
      characterId,
    )?.revision;
    if (draft) return draft;
    const live = (JSON.parse(run.frozen_json) as { liveVersion?: unknown }).liveVersion;
    if (!Number.isSafeInteger(live)) return undefined;
    const published = this.store.get<{ revision: number }>(
      'SELECT revision FROM web_character_publications WHERE character_id=? AND version=?',
      characterId,
      live as number,
    )?.revision;
    return published === undefined ? undefined : known(published);
  }
  /** What voicing one reply would cost, without holding anything; or why it is not offered. */
  estimateRehearsalReply(characterId: string, runId: unknown, modelKey: unknown, turn: unknown) {
    let planned;
    try {
      planned = this.rehearsalReply(characterId, runId, modelKey, turn, 'estimate');
    } catch (error) {
      if (error instanceof DomainError && error.code === 'SPEECH_REPLY_NOT_READY')
        return { ok: false as const, reason: 'NOT_SUCCEEDED' };
      // No revision to take her voice from (a live version published without a record, and no open draft).
      if (error instanceof DomainError && error.code === 'SPEECH_VOICE_REQUIRED')
        return { ok: false as const, reason: 'NO_REVISION' };
      throw error;
    }
    return this.estimateCalls(characterId, planned.revision, [planned.call]);
  }
  /**
   * What voicing each finished reply of a run would cost, in one read (the page shows the price on every 配音 button before the
   * click). A reply that cannot be voiced right now says why; the rest carry the same numbers as a single estimate.
   */
  estimateRehearsalRun(characterId: string, runId: unknown) {
    identifier(runId);
    if (!rehearsalInstalled(this.store)) return { replies: [] };
    const run = this.store.get<{ character_id: string }>(
      `SELECT character_id FROM web_rehearsal_runs r WHERE id=?${rehearsalNotErased(this.store)}`,
      runId,
    );
    ensure(run && run.character_id === characterId, 'NOT_FOUND');
    const done = this.store.all<{ model_key: string; turn: number }>(
      "SELECT model_key,turn FROM web_rehearsal_units WHERE run_id=? AND kind='cell' AND status='done' ORDER BY seq",
      runId,
    );
    return {
      replies: done.map((u) => ({
        model: u.model_key,
        turn: u.turn,
        estimate: this.estimateOneOfRun(characterId, runId, u),
      })),
    };
  }
  /** One reply of a run read: a reply that cannot be priced says so for itself and never fails the read of the others. */
  private estimateOneOfRun(characterId: string, runId: unknown, u: { model_key: string; turn: number }) {
    try {
      return this.estimateRehearsalReply(characterId, runId, u.model_key, u.turn);
    } catch {
      return { ok: false as const, reason: 'UNAVAILABLE' };
    }
  }
  /**
   * 配音: speak ONE reply (one click = one Fish call = one clip). The caller confirms the estimate it was shown. Another click
   * for a reply that is being voiced is refused, and so is one for a reply that already has its clip (it plays, it is not paid again).
   * A call that ended UNKNOWN is never sent again and keeps its reservation; a new click is a new call with its own estimate.
   */
  async speakRehearsalReply(
    authorize: () => Actor,
    characterId: string,
    input: { requestId: unknown; runId: unknown; modelKey: unknown; turn: unknown; acknowledgeMicros: unknown },
  ) {
    identifier(input.requestId);
    const planned = this.rehearsalReply(
      characterId,
      input.runId,
      input.modelKey,
      input.turn,
      input.requestId as string,
    );
    if (!this.byRequest(planned.call.requestId, 0)) {
      ensure(
        !this.store.get(
          "SELECT 1 FROM web_speech_admin_calls WHERE purpose='preview' AND target_id=? AND state IN ('intent','sent') LIMIT 1",
          planned.call.targetId,
        ),
        'SPEECH_IN_PROGRESS',
      );
      ensure(this.clips(characterId, 'preview', planned.call.targetId).length === 0, 'SPEECH_ALREADY_SPOKEN');
    }
    ensure(Number.isSafeInteger(input.acknowledgeMicros), 'SPEECH_ESTIMATE_CHANGED');
    const { clip } = await this.speak(authorize, {
      ...planned.call,
      acknowledgeMicros: input.acknowledgeMicros as number,
    });
    return { clips: [clip] };
  }
  /**
   * The voiced replies of one run that still have their audio, and the replies whose call ended UNKNOWN or released (an UNKNOWN
   * call keeps its reservation and is never sent again, so the page keeps saying so).
   */
  rehearsalClips(characterId: string, runId: unknown): { clips: RehearsalReplyClip[]; issues: RehearsalReplyIssue[] } {
    identifier(runId);
    if (!rehearsalInstalled(this.store)) return { clips: [], issues: [] };
    const run = this.store.get<{ character_id: string }>(
      'SELECT character_id FROM web_rehearsal_runs WHERE id=?',
      runId,
    );
    ensure(run && run.character_id === characterId, 'NOT_FOUND');
    const prefix = rehearsalReplyPrefix(runId as string);
    const cells = new Map(
      this.store
        .all<{ seq: number; model_key: string; turn: number }>(
          "SELECT seq,model_key,turn FROM web_rehearsal_units WHERE run_id=? AND kind='cell'",
          runId,
        )
        .map((u) => [rehearsalReplyTarget(runId as string, u.seq), { modelKey: u.model_key, turn: u.turn }]),
    );
    const calls = this.store.all<{ id: string; target_id: string; state: string; error_code: string | null }>(
      `SELECT id,target_id,state,error_code FROM web_speech_admin_calls
      WHERE character_id=? AND purpose='preview' AND substr(target_id,1,?)=? ORDER BY created_at,id`,
      characterId,
      prefix.length,
      prefix,
    );
    const clips: RehearsalReplyClip[] = [];
    const issues: RehearsalReplyIssue[] = [];
    for (const call of calls) {
      const cell = cells.get(call.target_id);
      if (!cell) continue;
      if (call.state === 'known' && this.store.get('SELECT 1 FROM web_speech_admin_audio WHERE call_id=?', call.id))
        clips.push({ ...this.clipOf(call.id), ...cell });
      else if (call.state === 'unknown' || call.state === 'released')
        issues.push({
          ...cell,
          state: call.state,
          code: call.error_code ?? (call.state === 'unknown' ? 'SPEECH_CALL_UNKNOWN' : 'WEB_SHARED_BUDGET_EXHAUSTED'),
        });
    }
    return { clips, issues };
  }
}
export interface RehearsalReplyIssue {
  modelKey: string;
  turn: number;
  state: 'unknown' | 'released';
  code: string;
}

/** One voiced 多轮预演 reply, as the run page lists it: which cell it is and the clip that speaks it. */
export interface RehearsalReplyClip extends AdminClip {
  modelKey: string;
  turn: number;
}
export type Call = {
  characterId: string;
  revision: number;
  purpose: SpeechPurpose;
  /** What the clip is for: a 素材版本 id or a 预演 id. */
  targetId: string;
  requestId: string;
  ordinal: number;
  text: string;
  expression?: Expression;
  soundCue?: SoundCue;
  /** Direction markup may change delivery, not the words: stripping it must recover the original text. */
  markup?: string;
  /** Overrides the draft's voice (a 素材版本 speaks in the voice it was prepared with). */
  voice?: VoiceIdentity;
  /** The model that will actually speak (a 素材版本's resolved model). Absent: the site's voice model. */
  model?: FishModel;
};
export interface AdminClip {
  callId: string;
  ordinal: number;
  purpose: SpeechPurpose;
  sha256: string;
  byteLength: number;
  durationMs: number;
  chargedMicros: number;
  settled: boolean;
}
interface CallRow extends PaidRow {
  request_id: string;
  ordinal: number;
  character_id: string;
  revision: number;
  purpose: SpeechPurpose;
  target_id: string;
  model: string;
  price_id: string;
  max_units: number;
}
