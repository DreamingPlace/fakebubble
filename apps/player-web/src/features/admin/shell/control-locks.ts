import type { PageShell } from './page-state.ts';

/** Saves and the controls they lock. */
export function controlLocks(
  { root, state, q, cleanups, listen }: PageShell,
  { render, handleError }: { render: () => void; handleError: (error: unknown) => Promise<void> },
) {
  /**
   * A save locks only its own form (the scope below); a load locks nothing. A page-wide lock would let a stalled request
   * freeze the entire console, including the login form.
   */
  const inFlight = new Set<HTMLElement>();
  const running = new Set<unknown>();
  const lockedBy = (control: HTMLElement) => {
    for (const scope of inFlight) if (scope === control || scope.contains?.(control)) return true;
    return false;
  };
  /** A save lock touches this element (it is inside a locked form, or contains one). */
  const lockedWithin = (host: HTMLElement | null | undefined) => {
    if (!host) return false;
    for (const scope of inFlight) if (scope === host || scope.contains?.(host) || host.contains?.(scope)) return true;
    return false;
  };
  // What the owner touched last: the save that starts a moment later belongs to that form (or, without a form, to that control).
  let touchedAt = 0;
  let touchedEl: HTMLElement | null = null;
  const SCOPE =
    'form, [data-save-scope], #wb-editor, #wb-preview, #wb-import-host, #wb-arc-host, [role="dialog"], dialog';
  const markTouch = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== 'function') return;
    touchedEl = target;
    touchedAt = Date.now();
  };
  for (const type of ['click', 'submit', 'keydown', 'change']) {
    root.addEventListener(type, markTouch, true);
    cleanups.push(() => root.removeEventListener(type, markTouch, true));
  }
  const scopeOfTouch = (): HTMLElement | null => {
    const el = touchedEl;
    if (!el || Date.now() - touchedAt > 10_000) return null;
    const form = el.closest(SCOPE) as HTMLElement | null;
    if (form) return form;
    return el.matches?.('button,input,select,textarea') ? el : null;
  };
  /**
   * A SAVE (or any action a click starts). It locks only the form it came from (never two saves of one form at once); navigation,
   * sign-out and every other field stay usable. A load is not a `run`: see `startLoad`.
   */
  const run = async (work: () => Promise<void>) => {
    if (state.disposed) return;
    const scope = scopeOfTouch();
    // One save per form: the form itself, or (when no event told which one) the same piece of code, is the key.
    const key: unknown = scope ?? work.toString();
    if (running.has(key)) return;
    running.add(key);
    if (scope) {
      inFlight.add(scope);
      render();
    }
    try {
      await work();
    } catch (error) {
      await handleError(error);
    } finally {
      running.delete(key);
      if (scope) inFlight.delete(scope);
      if (!state.disposed) render();
    }
  };
  const submit = (selector: string, work: () => Promise<void>) =>
    listen(q(selector), 'submit', (event) => {
      event.preventDefault();
      void run(work);
    });
  return { lockedBy, lockedWithin, run, submit };
}
