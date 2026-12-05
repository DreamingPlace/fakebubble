/**
 * 世界背景 (Part 65): the screen behind the home page's 世界背景 button. The PUBLISHED world background, read only, and one box for a
 * suggestion to add or change (up to 1500 characters, three a day). One short prompt line and nothing else that explains: the
 * count and "今天还能提 N 条" are state. States: empty, typing, sent, daily limit reached. Everyone, guests included, may suggest.
 * Points come only when an administrator adopts a suggestion, so nothing here promises any. The text lives in memory only (never
 * localStorage); a send keeps its request id until the content changes, so an uncertain send can never count twice.
 */
import {
  WORLDBG_ERROR_TEXT,
  WORLDBG_LIMITS,
  worldbgTextOk,
} from '../../../../../packages/contracts/cocreation-worldbg.ts';
import { pushBackLayer } from '../nav/back-layer.ts';
import { h } from './h.ts';

export const worldCopy = {
  button: '世界背景',
  title: '世界背景',
  close: '返回',
  prompt: '哪里可以更好？写一句就行',
  placeholder: '写下你想加的或想改的',
  send: '提交',
  sending: '正在提交…',
  left: (n: number) => `今天还能提 ${n} 条`,
  thanks: '收到了，谢谢你',
  again: '再写一条',
  limit: `今天的 ${WORLDBG_LIMITS.perDay} 条都提过了，明天再来`,
  count: (n: number) => `${n} / ${WORLDBG_LIMITS.text}`,
  loadFailed: '没能加载，稍后再试试',
  errors: WORLDBG_ERROR_TEXT,
};

export interface WorldApi {
  worldbgState(): Promise<{ background: string | null; remaining: number; limit: number }>;
  submitWorldbg(input: { requestId: string; text: string }): Promise<{ duplicate: boolean; remaining: number }>;
}
export interface WorldSheetOptions {
  api: WorldApi;
  mount?: HTMLElement;
  newRequestId?: () => string;
  /** Called once, when the screen is gone (the caller forgets it). */
  onClose?: () => void;
}

/** What the player has typed and the request id of an uncertain send: kept while the page lives, never stored. */
const draft: { text: string; pending: { requestId: string; fingerprint: string } | null } = { text: '', pending: null };
export const resetWorldDraft = () => {
  draft.text = '';
  draft.pending = null;
};
/** Same rule as chat input: line breaks and other control characters become a space. */
const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/gu, ' ');

export function openWorldSheet(options: WorldSheetOptions) {
  const { api } = options;
  const mountPoint = options.mount ?? document.body;
  const opener = document.activeElement as HTMLElement | null;
  const newRequestId = options.newRequestId ?? (() => globalThis.crypto.randomUUID());

  const backButton = h('button', {
    class: 'acct-close icon-button wb-back',
    attrs: { type: 'button', 'aria-label': worldCopy.close },
    text: '‹',
  });
  const background = h('div', { class: 'wb-current', hidden: true, attrs: { 'aria-label': worldCopy.title } });
  const prompt = h('p', { class: 'wb-prompt', text: worldCopy.prompt });
  const area = h('textarea', {
    class: 'wb-area',
    attrs: { 'aria-label': worldCopy.prompt, placeholder: worldCopy.placeholder, rows: '4', autocomplete: 'off' },
  });
  const counter = h('span', { class: 'wb-count', attrs: { 'aria-live': 'off' } });
  const notice = h('p', { class: 'wb-notice', attrs: { role: 'alert' }, hidden: true });
  const sendButton = h('button', { class: 'acct-primary wb-send', text: worldCopy.send, attrs: { type: 'button' } });
  const left = h('p', { class: 'wb-left', attrs: { role: 'status', 'aria-live': 'polite' } });
  const form = h(
    'div',
    { class: 'wb-form' },
    prompt,
    h('div', { class: 'wb-box' }, area, counter),
    notice,
    sendButton,
    left,
  );
  // sent
  const thanksSub = h('span', { class: 'wb-thanks-sub' });
  const againButton = h('button', { class: 'wb-again', text: worldCopy.again, attrs: { type: 'button' } });
  const thanks = h(
    'div',
    { class: 'wb-thanks', attrs: { role: 'status', 'aria-live': 'polite' }, hidden: true },
    h('div', { class: 'wb-tick', text: '✓', attrs: { 'aria-hidden': 'true' } }),
    h('strong', { text: worldCopy.thanks }),
    thanksSub,
    againButton,
  );
  // daily limit
  const limitLine = h('p', { class: 'wb-limit', text: worldCopy.limit, attrs: { role: 'status' }, hidden: true });

  const sheet = h(
    'div',
    {
      class: 'acct-sheet mp-sheet wb-sheet',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wb-title' },
    },
    h(
      'div',
      { class: 'mp-panel wb-panel' },
      h('span', { class: 'mp-grip', attrs: { 'aria-hidden': 'true' } }),
      h(
        'header',
        { class: 'acct-head wb-head' },
        backButton,
        h('strong', { class: 'acct-title', text: worldCopy.title, attrs: { id: 'wb-title' } }),
      ),
      h('div', { class: 'acct-body wb-body' }, background, limitLine, form, thanks),
    ),
  );

  let closed = false;
  let busy = false;
  let remaining: number | null = null;
  let mode: 'write' | 'sent' | 'full' = 'write';

  const full0 = () => mode === 'full';
  const length = () => [...draft.text].length;
  const grow = () => {
    area.style.height = 'auto';
    area.style.height = `${area.scrollHeight}px`;
  };
  const show = (message: string) => {
    notice.textContent = message;
    notice.hidden = message === '';
  };
  const paint = () => {
    form.hidden = mode !== 'write' && mode !== 'full';
    thanks.hidden = mode !== 'sent';
    limitLine.hidden = mode !== 'full';
    prompt.hidden = full0();
    const full = mode === 'full';
    area.disabled = full || busy;
    const n = length();
    const over = n > WORLDBG_LIMITS.text;
    counter.textContent = worldCopy.count(n);
    counter.dataset.over = String(over);
    sendButton.disabled = full || busy || over || !worldbgTextOk(draft.text);
    sendButton.textContent = busy ? worldCopy.sending : worldCopy.send;
    left.textContent = !full && remaining !== null ? worldCopy.left(remaining) : '';
    left.hidden = left.textContent === '';
    if (!full) grow();
  };

  area.addEventListener('input', () => {
    const next = clean(area.value);
    if (next !== area.value) area.value = next;
    draft.text = next;
    show('');
    paint();
  });
  sendButton.addEventListener('click', async () => {
    if (busy || closed || !worldbgTextOk(draft.text)) return;
    const text = draft.text;
    // The same content keeps the same request id: retrying an uncertain send can never submit it twice.
    if (draft.pending?.fingerprint !== text) draft.pending = { requestId: newRequestId(), fingerprint: text };
    busy = true;
    show('');
    paint();
    try {
      const sent = await api.submitWorldbg({ requestId: draft.pending.requestId, text });
      remaining = sent.remaining;
      resetWorldDraft();
      area.value = '';
      busy = false;
      if (closed) return;
      mode = 'sent';
      thanksSub.textContent = remaining > 0 ? worldCopy.left(remaining) : worldCopy.limit;
      againButton.hidden = remaining === 0;
      paint();
      againButton.focus?.();
    } catch (error) {
      busy = false;
      const code = (error as { code?: string }).code ?? '';
      if (closed) return;
      if (code === 'WORLDBG_DAILY_LIMIT') {
        remaining = 0;
        mode = 'full';
        show('');
      } else show(worldCopy.errors[code] ?? worldCopy.errors.unknown!);
      paint();
    }
  });
  againButton.addEventListener('click', () => {
    mode = 'write';
    show('');
    paint();
    area.focus?.();
  });

  let releaseLayer: (() => void) | null = pushBackLayer(() => close(false));
  function close(fromApp = true) {
    if (closed) return;
    closed = true;
    sheet.remove();
    document.removeEventListener?.('keydown', onKey, true);
    if (fromApp) releaseLayer?.();
    releaseLayer = null;
    opener?.focus?.();
    options.onClose?.();
  }
  function onKey(event: Event) {
    if ((event as KeyboardEvent).key === 'Escape') {
      event.stopPropagation?.();
      close();
    }
  }
  backButton.addEventListener('click', () => close());
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) close();
  });
  document.addEventListener?.('keydown', onKey, true);

  area.value = draft.text;
  paint();
  mountPoint.append(sheet);
  backButton.focus?.();
  void api.worldbgState().then(
    (state) => {
      if (closed) return;
      background.textContent = state.background ?? '';
      background.hidden = !state.background;
      remaining = state.remaining;
      if (state.remaining <= 0) mode = 'full';
      paint();
    },
    () => {
      if (closed) return;
      show(worldCopy.loadFailed);
      paint();
    },
  );
  return { close, element: sheet };
}
