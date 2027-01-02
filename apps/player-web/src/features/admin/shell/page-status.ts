import { InviteLocalApiError } from '../../../services/invite-local-api.ts';
import {
  ACCESS_EXPIRED_LINE,
  adminConnection,
  INTERRUPTED_LINE,
  INTERRUPTED_LINE_READ,
  isInterrupted,
} from '../../../services/admin-connection.ts';
import type { PageShell } from './page-state.ts';

/** What the console says back: the live region with its toast, and the notice that Cloudflare Access has to be passed first. */
export function pageStatus({ state, q }: PageShell, adminAccountError: (error: unknown) => string) {
  const statusLine = q<HTMLElement>('.invite-admin-status');
  // Feedback appears where it happened, one message at a time (the toast), and stays readable by a screen reader in the live
  // region; there is no status bar. Messages that only say "fine" are not shown at all.
  let toastSink: ((text: string, tone: 'info' | 'danger') => void) | null = null;
  const status = {
    get textContent() {
      return statusLine.textContent ?? '';
    },
    set textContent(text: string) {
      statusLine.textContent = text;
      if (text) toastSink?.(text, 'info');
    },
  };
  const accessNotice = q<HTMLElement>('#admin-access');
  // The browser has no Cloudflare Access cookie yet: the notice carries its own text, so the status line stays empty.
  q<HTMLButtonElement>('#admin-access-enter').addEventListener('click', () =>
    window.location.assign('/api/web/provider/admin/enter'),
  );
  const report = (error: unknown) => {
    // An interruption of a console that is signed in is not a failure: the connection line says it (edits are kept).
    if (isInterrupted(error) && state.session) {
      accessNotice.hidden = true;
      statusLine.textContent =
        adminConnection.reason === 'access'
          ? ACCESS_EXPIRED_LINE
          : adminConnection.writePending
            ? INTERRUPTED_LINE
            : INTERRUPTED_LINE_READ;
      return;
    }
    // a request that timed out (or lost its connection) before any sign-in is not an Access problem: the form is simply
    // still there, and the owner is told to try again.
    const timedOut = isInterrupted(error) && error.reason === 'network';
    const needsAccess = !timedOut && error instanceof InviteLocalApiError && error.code === 'ACCESS_REQUIRED';
    accessNotice.hidden = !needsAccess;
    statusLine.textContent = timedOut ? '连接超时，请再试一次。' : needsAccess ? '' : adminAccountError(error);
    if (!needsAccess) toastSink?.(statusLine.textContent, 'danger');
  };
  return {
    status,
    statusLine,
    accessNotice,
    report,
    /** The toasts are made after the views; until then a message only stands in the live region. */
    toastTo: (sink: NonNullable<typeof toastSink>) => {
      toastSink = sink;
    },
  };
}
