import type { PreviewAdminClient } from '../../../services/preview-admin-api.ts';
import type { RehearsalReplyClip, RehearsalReplyIssue, SpeechEstimate } from '../../../services/speech-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { ERROR_SENTENCES } from '../error-sentences.ts';
import { micros } from '../preview/copy.ts';
import { clipUrls, playUrl } from '../ui/clip-player.ts';
import { errorLine } from '../ui/error-line.ts';
import { paidButton } from '../ui/paid-button.ts';

/**
 * 配音 on a finished 多轮预演 reply. One click on the shared paid button voices that one reply (the first click names the cost, the
 * second sends); a voiced reply shows a free 播放 instead, so listening again never pays again. Only one reply is voiced at a time:
 * every other 配音 is off while one runs. The state lives here, not in the cells, because a poll replaces a cell.
 */
export type ReplyVoiceHost = {
  api: Pick<PreviewAdminClient, 'rehearsalEstimates' | 'speakReply' | 'replyClips' | 'clipAudio'>;
  characterId: () => string | null;
  /** `preview` on this character. */
  allowed: () => boolean;
  /** The site runs the admin speech path at all (the character's detail says so); nothing is asked or drawn while it does not. */
  available: () => boolean;
  newId: () => string;
  disposed: () => boolean;
  /** The page's one lock for a click that starts a request. */
  run: (work: () => Promise<void>) => Promise<void>;
  /** Plays one clip; resolves when it ends. Injected in tests. */
  play?: (url: string, signal: AbortSignal) => Promise<void>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};
export type ReplyRef = { runId: string; model: string; turn: number };

export const REPLY_VOICE_REASONS: Record<string, string> = {
  NO_VOICE_REFERENCE: '先填音色编号',
  PRICE_MISSING: 'Fish 价格未生效，先到「系统」续期价格',
  TEXT_INVALID: '气泡含不能朗读的符号，或太长',
  NOT_SUCCEEDED: '这条回复还没有结果',
  NO_REVISION: '线上版本没有可用的音色记录，先新建草稿再配音',
  UNAVAILABLE: '这条回复暂时读不到价格，刷新后再试',
};
/** What does not depend on the reply: the one line above the table says it once, and no button is drawn. */
const RUN_WIDE = new Set(['NO_VOICE_REFERENCE', 'PRICE_MISSING', 'NO_REVISION']);
export const VOICING_REASON = '正在配音';
/** What the run's read failed with when the page has no code for it (no answer at all). */
export const READ_FAILED_CODE = 'SPEECH_ESTIMATE_FAILED';

/**
 * Why a reply's 配音 is off (a hover tip), '' when it is on. A read that failed says so with its own sentence: it is never the
 * sentence for a reply that has no result, because the replies are all there.
 */
export function replyOffReason(state: {
  allowed: boolean;
  voicing: boolean;
  estimate: SpeechEstimate | undefined;
  /** The run's estimates were read (successfully or not). */
  loaded: boolean;
  /** The code the run's read failed with. */
  readFailure: string | undefined;
}): string {
  if (!state.allowed) return '你没有预演权限';
  if (state.voicing) return VOICING_REASON;
  const e = state.estimate;
  if (e) return e.ok ? '' : (REPLY_VOICE_REASONS[e.reason] ?? '暂不能配音');
  if (state.readFailure !== undefined) return ERROR_SENTENCES[state.readFailure] ?? ERROR_SENTENCES[READ_FAILED_CODE]!;
  return state.loaded ? '这条回复还没有结果' : '正在读取';
}
const keyOf = (r: ReplyRef) => `${r.runId}|${r.model}|${r.turn}`;
const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
/** Codes the page itself handles (session, access); everything else stays on the reply's own line. */
const PAGE_LEVEL = /^(ADMIN_|ACCESS_|ORIGIN_|RATE_LIMITED)/;

type Footer = { root: HTMLElement; paint: () => void };
let counter = 0;

export function replyVoice(host: ReplyVoiceHost) {
  const estimates = new Map<string, SpeechEstimate>();
  const clips = new Map<string, RehearsalReplyClip>();
  const issues = new Map<string, RehearsalReplyIssue>();
  const errors = new Map<string, string>();
  const loaded = new Set<string>();
  const readFailures = new Map<string, string>();
  const asked = new Set<string>();
  const watched = new Set<string>();
  const footers = new Set<Footer>();
  const urls = clipUrls((callId) => host.api.clipAudio(host.characterId() ?? '', callId));
  let voicing: string | null = null;
  let playing: string | null = null;
  let controller: AbortController | null = null;
  let disposed = false;
  const reading = new Set<string>();
  const stale = new Set<string>();
  const gone = () => disposed || host.disposed();
  const repaint = () => {
    for (const footer of [...footers]) {
      if (!footer.root.isConnected) footers.delete(footer);
      else footer.paint();
    }
  };

  /** Reads what voicing each finished reply of the run costs and which are voiced already (reads only; never a `run`). */
  async function read(runId: string) {
    const id = host.characterId();
    if (!id || !host.available()) return;
    asked.add(runId);
    if (reading.has(runId)) {
      // A read already under way started before this reply was finished: ask once more when it ends.
      if (loaded.has(runId)) stale.add(runId);
      return;
    }
    reading.add(runId);
    try {
      do {
        stale.delete(runId);
        const [list, voiced] = await Promise.all([
          host.api.rehearsalEstimates(id, runId),
          host.api.replyClips(id, runId),
        ]);
        if (gone()) return;
        for (const e of list) estimates.set(keyOf({ runId, model: e.model, turn: e.turn }), e.estimate);
        for (const key of [...clips.keys()]) if (key.startsWith(`${runId}|`)) clips.delete(key);
        for (const key of [...issues.keys()]) if (key.startsWith(`${runId}|`)) issues.delete(key);
        for (const c of voiced.clips) clips.set(keyOf({ runId, model: c.modelKey, turn: c.turn }), c);
        for (const i of voiced.issues) issues.set(keyOf({ runId, model: i.modelKey, turn: i.turn }), i);
        readFailures.delete(runId);
        loaded.add(runId);
      } while (stale.has(runId));
    } catch (error) {
      // The run's replies are all there; it is the read that failed, and the buttons say so with the code's own sentence.
      readFailures.set(runId, codeOf(error) || READ_FAILED_CODE);
      loaded.add(runId);
    } finally {
      reading.delete(runId);
    }
    if (!gone()) repaint();
  }

  /** The run-wide reason (no voice, no price) when every reply says the same; '' otherwise. */
  const runNote = (runId: string): string => {
    const own = [...estimates].filter(([key]) => key.startsWith(`${runId}|`)).map(([, e]) => e);
    if (!own.length || !own.every((e) => !e.ok && RUN_WIDE.has(e.reason))) return '';
    const first = own[0]!;
    return !first.ok ? (REPLY_VOICE_REASONS[first.reason] ?? '') : '';
  };

  async function playClip(key: string) {
    const clip = clips.get(key);
    if (!clip) return;
    controller?.abort();
    const mine = new AbortController();
    controller = mine;
    playing = key;
    repaint();
    try {
      await (host.play ?? playUrl)(await urls.urlOf(clip), mine.signal);
      errors.delete(key);
    } catch {
      errors.set(key, 'AUDIO_PLAY_FAILED');
    } finally {
      if (controller === mine) {
        controller = null;
        playing = null;
      }
      if (!gone()) repaint();
    }
  }

  async function speak(ref: ReplyRef, acknowledgeMicros: number) {
    const key = keyOf(ref);
    const id = host.characterId();
    if (!id || voicing !== null) return;
    voicing = key;
    errors.delete(key);
    repaint();
    try {
      await host.run(async () => {
        try {
          const clip = await host.api.speakReply(id, {
            requestId: host.newId(),
            runId: ref.runId,
            model: ref.model,
            turn: ref.turn,
            acknowledgeMicros,
          });
          clips.set(key, { ...clip, modelKey: ref.model, turn: ref.turn });
          issues.delete(key);
        } catch (error) {
          const code = codeOf(error);
          if (PAGE_LEVEL.test(code)) throw error;
          // A call may or may not have run: the line says so, and the next read shows what the ledger recorded.
          errors.set(key, code || 'SPEECH_CALL_UNKNOWN');
        }
      });
    } finally {
      voicing = null;
    }
    if (gone()) return;
    // What the server recorded (a voiced line, or an UNKNOWN / released call) is the truth the line shows.
    await read(ref.runId);
    repaint();
    if (clips.has(key) && !errors.has(key)) await playClip(key);
  }

  /** The footer of one finished reply: 配音 (cost shown before the click), or 播放 once it is voiced. */
  function footer(ref: ReplyRef): HTMLElement {
    const key = keyOf(ref);
    const id = `reply-${++counter}`;
    const estimate = () => estimates.get(key);
    const cost = () => {
      const e = estimate();
      return e?.ok ? micros(e.estimateMicros) : '';
    };
    const reason = (): string =>
      replyOffReason({
        allowed: host.allowed(),
        voicing: voicing !== null,
        estimate: estimate(),
        loaded: loaded.has(ref.runId),
        readFailure: readFailures.get(ref.runId),
      });
    const bar = paidButton({
      name: id,
      label: () => (cost() ? `配音 · 约 ${cost()}` : '配音'),
      confirmLabel: () => `确认付费 · ${cost()}`,
      reason,
      reasonAsTip: true,
      onConfirm: () => {
        const e = estimate();
        if (e?.ok) void speak(ref, e.estimateMicros);
      },
      ...(host.setTimer ? { setTimer: host.setTimer } : {}),
      ...(host.clearTimer ? { clearTimer: host.clearTimer } : {}),
    });
    const play = h('button', { class: 'pw-play', text: '播放', attrs: { type: 'button', 'data-pw-play': id } });
    const stop = h('button', { class: 'pw-cancel', text: '停止', attrs: { type: 'button' } });
    const status = h('span', { class: 'pw-listen-status', attrs: { 'aria-live': 'polite' } });
    const fault = h('span', { class: 'rh-voice-fault' });
    const root = h(
      'div',
      { class: 'pw-listen rh-voice', attrs: { 'data-voice': id, 'data-state': 'idle' } },
      bar.root,
      play,
      stop,
      status,
      fault,
    );
    const paint = () => {
      const clip = clips.get(key);
      const busy = voicing === key;
      const isPlaying = playing === key;
      root.dataset.state = busy ? 'speaking' : isPlaying ? 'playing' : clip ? 'ready' : 'idle';
      root.hidden = !host.available();
      bar.root.hidden = !!clip;
      play.hidden = !clip || isPlaying;
      stop.hidden = !isPlaying;
      status.textContent = busy
        ? '配音中…'
        : isPlaying
          ? '播放中'
          : clip
            ? `已配音 · ${(clip.durationMs / 1000).toFixed(1)} 秒`
            : '';
      bar.refresh();
      // One line: the page's own error, else what the ledger recorded for an earlier call on this reply.
      const code = errors.get(key) ?? (issues.has(key) && !clip ? issueCode(issues.get(key)!) : '');
      fault.replaceChildren();
      if (code && !busy)
        fault.append(errorLine(code, { sentence: ERROR_SENTENCES[code] ?? '配音没有成功，可再点一次。' }));
    };
    play.addEventListener('click', () => void playClip(key));
    stop.addEventListener('click', () => controller?.abort());
    const self: Footer = { root, paint };
    footers.add(self);
    paint();
    watched.add(ref.runId);
    if (!estimates.has(key)) void read(ref.runId);
    return root;
  }
  const issueCode = (issue: RehearsalReplyIssue) => (issue.state === 'unknown' ? 'SPEECH_CALL_UNKNOWN' : issue.code);

  return {
    footer,
    /** The character's detail changed: ask for the runs shown while the speech path was unknown, and repaint. */
    refresh() {
      if (gone()) return;
      for (const runId of watched) if (!asked.has(runId)) void read(runId);
      repaint();
    },
    /** The one line above a run's table when no reply can be voiced for a reason that is the same for all. */
    noteLine(runId: string): HTMLElement {
      const line = h('p', { class: 'rh-voice-note admin-hint', attrs: { 'data-voice-note': '1' }, hidden: true });
      const paint = () => {
        const text = host.available() ? runNote(runId) : '';
        line.textContent = text;
        line.hidden = text === '';
      };
      footers.add({ root: line, paint });
      watched.add(runId);
      paint();
      void read(runId);
      return line;
    },
    dispose() {
      disposed = true;
      controller?.abort();
      urls.dispose();
      footers.clear();
    },
  };
}
