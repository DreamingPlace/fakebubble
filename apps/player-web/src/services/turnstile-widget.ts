import { ProviderApiError, type HumanCheck } from './provider-api.ts';

/**
 * The page side of Cloudflare Turnstile (only used when GET /account names a site key). The widget is rendered on demand
 * in "interaction-only" mode: in the normal case it solves itself in the background and the player sees nothing; only if
 * Cloudflare wants a click does a small box appear, centred in the window (desktop and phone). One widget per token, removed right after.
 * Nothing is stored; a failure rejects with the code its message is chosen by: TURNSTILE_LOAD_FAILED (the script or its frame did not load),
 * TURNSTILE_EXPIRED (it expired or timed out) or TURNSTILE_FAILED (it did not pass).
 *
 * the check runs in the BACKGROUND and its box lives in the verification sheet (`host`), which opens as soon as a check asks for a
 * click (`onPhase`). Time limits: the script 10 s, the challenge 15 s. The limit stands still while the widget waits for a click (the
 * player may take as long as they need; they can also `cancel`) and starts again when the click is made. A challenge that errors, times
 * out or expires is reset ONCE and runs again with the full time, so one network blip does not fail the check; the second failure
 * rejects the promise. Turnstile's own `retry` and `refresh-*` options repeat without a limit, so they are off and `reset` is called
 * here. A failure is never silent.
 */
const TURNSTILE_SCRIPT_MS = 10_000;
const TURNSTILE_SOLVE_MS = 15_000;
const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
/** `interactive`: the widget waits for a click. `done`: the check is over, passed or not. */
export type TurnstilePhase = 'solving' | 'interactive' | 'done';
type TurnstileApi = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
  remove(id: string): void;
};
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<TurnstileApi> | null = null;
/**
 * How often the script has failed on this page. The document preloads the script (a Link header), and when that fetch fails WebKit gives
 * the failure to every later <script> of the same address without asking the network again, even after a reload. So only the first try
 * uses the preloaded address; each one after a failure has an address of its own, and the first failure is followed by one at once.
 */
let failures = 0;
function load(doc: Document, timeoutMs: number): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    let script: HTMLScriptElement;
    const fail = () => {
      clearTimeout(timer);
      loading = null;
      failures++;
      script.onload = script.onerror = null;
      script.remove();
      reject(new ProviderApiError(0, 'TURNSTILE_LOAD_FAILED'));
    };
    const request = () => {
      const preloaded = failures === 0;
      script = doc.createElement('script');
      script.src = preloaded ? SCRIPT : `${SCRIPT}&retry=${failures}`;
      script.async = true;
      script.defer = true;
      script.onload = () => {
        if (!window.turnstile) return fail();
        clearTimeout(timer);
        resolve(window.turnstile);
      };
      script.onerror = () => {
        if (!preloaded) return fail();
        failures++;
        script.remove();
        request();
      };
      doc.head.append(script);
    };
    // (one limit for both tries)
    const timer = setTimeout(fail, timeoutMs);
    request();
  });
  return loading;
}

/** Start loading Cloudflare's script now (async, no widget): called when the public site key is known, before it is needed. */
export function warmTurnstile(doc: Document = document, loadMs = TURNSTILE_SCRIPT_MS) {
  load(doc, loadMs).catch(() => {
    /* the real check reports a failure itself, with its retry */
  });
}

/** Cloudflare's error code: 110600 and 110620 are its own time limits (the challenge, the click), 200500 is its frame not loading. */
const failureOf = (error: string) =>
  error === '110600' || error === '110620'
    ? 'TURNSTILE_EXPIRED'
    : error === '200500'
      ? 'TURNSTILE_LOAD_FAILED'
      : 'TURNSTILE_FAILED';

export function turnstileCheck(
  options: {
    doc?: Document;
    loadMs?: number;
    solveMs?: number;
    /** Where the widget's box goes (the verification sheet). Without it the box is the old window-centred one. */
    host?: HTMLElement;
    /** What the check is doing. `cancel` ends this check as not passed; it is the same function for the whole check, so it also names it. */
    onPhase?: (phase: TurnstilePhase, cancel: () => void) => void;
  } = {},
): HumanCheck {
  const doc = options.doc ?? document;
  return async (siteKey, action, onRender, signal) => {
    const api = await load(doc, options.loadMs ?? TURNSTILE_SCRIPT_MS);
    if (signal?.aborted) throw new ProviderApiError(0, 'TURNSTILE_FAILED');
    const box = doc.createElement('div');
    box.className = options.host ? 'vs-widget-box' : 'human-check';
    box.setAttribute('aria-live', 'polite');
    (options.host ?? doc.body).append(box);
    let widget: string | null = null;
    let cancel = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        const solveMs = options.solveMs ?? TURNSTILE_SOLVE_MS;
        let retried = false;
        const startTimer = () => {
          clearTimeout(timer);
          timer = setTimeout(() => fail('TURNSTILE_EXPIRED'), solveMs);
        };
        const fail = (code: ReturnType<typeof failureOf>) => {
          if (retried || widget === null) {
            reject(new ProviderApiError(0, code));
            return;
          }
          retried = true;
          options.onPhase?.('solving', cancel);
          startTimer();
          api.reset(widget);
        };
        cancel = () => reject(new ProviderApiError(0, 'TURNSTILE_FAILED'));
        signal?.addEventListener('abort', cancel);
        options.onPhase?.('solving', cancel);
        startTimer();
        widget = api.render(box, {
          sitekey: siteKey,
          action,
          // The check runs as soon as it is rendered and stays invisible unless Cloudflare needs a click.
          execution: 'render',
          appearance: 'interaction-only',
          retry: 'never',
          'refresh-expired': 'never',
          'refresh-timeout': 'never',
          callback: resolve,
          // The widget now wants a click: no limit of ours runs while the player has it in front of them.
          'before-interactive-callback': () => {
            clearTimeout(timer);
            options.onPhase?.('interactive', cancel);
          },
          'after-interactive-callback': () => {
            startTimer();
            options.onPhase?.('solving', cancel);
          },
          'error-callback': (error?: unknown) => fail(failureOf(String(error))),
          'expired-callback': () => fail('TURNSTILE_EXPIRED'),
          'timeout-callback': () => fail('TURNSTILE_EXPIRED'),
        });
        onRender?.();
      });
    } finally {
      clearTimeout(timer);
      if (widget !== null) {
        try {
          api.remove(widget);
        } catch {
          /* already gone */
        }
      }
      box.remove();
      options.onPhase?.('done', cancel);
    }
  };
}
