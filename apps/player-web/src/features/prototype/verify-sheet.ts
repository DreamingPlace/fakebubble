import type { LiveBinding } from './provider-binding.ts';
import { isCheckFailure, type SessionGate } from './session-gate.ts';
import type { TurnstilePhase } from '../../services/turnstile-widget.ts';

/** The sheet's one line per state. No paragraph, no explanation: the player page says nothing else about verification. */
export const verifyCopy = {
  connecting: '正在验证…',
  interactive: '请完成安全验证',
  failed: '验证没有完成',
  /** The session failed for another reason than the check (the network, the server): still one line, still 重试. */
  unreachable: '连接没有成功',
  retry: '重试',
  close: '关闭',
};
/** A verification that finishes within this time never shows the sheet at all (a tap just continues). */
const SHOW_AFTER_MS = 350;

export interface VerifySheet {
  /** Where the Turnstile widget's box goes (it stays in the sheet: moving it would reload Cloudflare's frame). */
  widgetHost: HTMLElement;
  /** Every Turnstile check reports here (a guest's, a code's, a login's): one that asks for a click opens the sheet until it is done. */
  onPhase(phase: TurnstilePhase, cancel: () => void): void;
  /** An action that needs a session calls this: resolves with the session, shows the sheet while it is not ready yet. */
  request(): Promise<LiveBinding>;
}

/**
 * the small sheet that appears at the moment the player first does something that needs a session while the background
 * check is still running or has failed, and whenever a Turnstile check asks for a click, over any other sheet (sign-up and login run
 * their check from the account sheet). It holds the Turnstile widget, one short line, and 重试 after a failure. When the session arrives
 * or the click is accepted it closes by itself and the tapped action continues; closing it by hand (× / Escape / the dim background)
 * drops the waiting action and ends the check that asked. A sheet that asks for a click may have opened by itself under the player's
 * finger, so then the dim background does not close it.
 */
export function mountVerifySheet(gate: SessionGate, doc: Document = document): VerifySheet {
  const root = doc.createElement('div');
  root.className = 'vs-root';
  root.innerHTML = `<div class="vs-scrim"></div>
    <div class="vs-sheet" role="dialog" aria-modal="true" aria-labelledby="vs-line" tabindex="-1">
      <button class="vs-close" type="button" aria-label="${verifyCopy.close}"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
      <p class="vs-line" id="vs-line" role="status" aria-live="polite"></p>
      <div class="vs-widget"></div>
      <button class="vs-retry" type="button">${verifyCopy.retry}</button>
    </div>`;
  doc.body.append(root);
  const sheet = root.querySelector<HTMLElement>('.vs-sheet')!;
  const line = root.querySelector<HTMLElement>('.vs-line')!;
  const retry = root.querySelector<HTMLButtonElement>('.vs-retry')!;
  const widgetHost = root.querySelector<HTMLElement>('.vs-widget')!;
  let wanted = false;
  /** The checks that have asked for a click and are not done yet, by their `cancel`, and whether each waits for the click now. */
  const asking = new Map<() => void, boolean>();
  let timer = 0;
  let returnFocus: Element | null = null;
  const setOpen = (open: boolean) => {
    if ((root.dataset.open === 'true') === open) return;
    root.dataset.open = String(open);
    // The page behind a modal sheet is inert, exactly like the other sheets of the page.
    sheet.inert = !open;
    if (open) {
      returnFocus = doc.activeElement;
      queueMicrotask(() => (retry.hidden ? sheet : retry).focus({ preventScroll: true }));
    } else if (returnFocus instanceof HTMLElement && returnFocus.isConnected) {
      returnFocus.focus({ preventScroll: true });
      returnFocus = null;
    }
  };
  const render = () => {
    clearTimeout(timer);
    const state = [...asking.values()].includes(true) ? 'interactive' : asking.size ? 'connecting' : gate.state;
    const failed = state === 'failed';
    root.dataset.state = state;
    line.textContent = failed
      ? isCheckFailure(gate.error)
        ? verifyCopy.failed
        : verifyCopy.unreachable
      : state === 'interactive'
        ? verifyCopy.interactive
        : verifyCopy.connecting;
    // While a rate limit holds there is no 重试; it comes back by itself when the limit is over.
    retry.hidden = !failed || !gate.canRetry;
    if (asking.size) {
      setOpen(true);
      return;
    }
    if (!wanted || state === 'ready' || state === 'idle') {
      wanted = wanted && state !== 'ready';
      setOpen(false);
      return;
    }
    // A failure shows the sheet at once; a check that is just running gets a moment to finish unseen.
    if (failed) setOpen(true);
    else timer = window.setTimeout(() => setOpen(wanted && gate.state !== 'ready'), SHOW_AFTER_MS);
  };
  const dismiss = () => {
    wanted = false;
    gate.cancel();
    const checks = [...asking.keys()];
    asking.clear();
    for (const cancel of checks) cancel();
    render();
  };
  gate.onChange(render);
  retry.addEventListener('click', () => gate.retry());
  root.querySelector('.vs-close')!.addEventListener('click', dismiss);
  root.querySelector('.vs-scrim')!.addEventListener('click', () => {
    if (!asking.size) dismiss();
  });
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && root.dataset.open === 'true') dismiss();
  });
  sheet.inert = true;
  render();
  return {
    widgetHost,
    onPhase(phase, cancel) {
      if (phase === 'done') asking.delete(cancel);
      // A check that never asked stays unseen; one that did keeps the sheet while it finishes, or runs again after its reset.
      else if (phase === 'interactive' || asking.has(cancel)) asking.set(cancel, phase === 'interactive');
      else return;
      render();
    },
    request() {
      const session = gate.require();
      if (gate.state !== 'ready') {
        wanted = true;
        render();
      }
      return session;
    },
  };
}
