import {
  ACCESS_EXPIRED_LINE,
  adminConnection,
  INTERRUPTED_LINE,
  INTERRUPTED_LINE_READ,
  reauthUrl,
} from '../../../services/admin-connection.ts';
import { groupPages, isAdminPage, navTree } from './admin-nav.ts';
import type { PageShell } from './page-state.ts';

const pageName = (id: string) => {
  for (const group of navTree()) for (const item of groupPages(group)) if (item.page === id) return item.label;
  return id === 'account' ? '我的账号' : '这个页面';
};

/** The line that says the console cannot reach its API, and the ways back. */
export function connectionLine(
  { state, q, cleanups, listen }: PageShell,
  {
    statusLine,
    refresh,
    startLoad,
    openLoad,
  }: {
    statusLine: HTMLElement;
    refresh: () => void;
    startLoad: (work: () => Promise<void>) => void;
    openLoad: () => void;
  },
) {
  // The connection line. While the console cannot reach its API the owner is told once, can verify or sign in again in a
  // popup (the page itself stays where it is), and every 4 s the session is probed: the moment the API answers, the saves that
  // were waiting are sent again (see services/admin-connection.ts).
  const connBox = q<HTMLElement>('#admin-conn');
  const connLine = q<HTMLElement>('#admin-conn-line');
  let probe: ReturnType<typeof setInterval> | null = null;
  const stopProbe = () => {
    if (probe) clearInterval(probe);
    probe = null;
  };
  let reauthPopup: Window | null = null;
  const openReauth = () => {
    const url = reauthUrl(window.location);
    reauthPopup = window.open(url, 'fb-admin-reauth', 'popup=yes,width=560,height=720');
    // Blocked: the 重新验证 link does the same in a new tab.
    q<HTMLElement>('#admin-conn-link').hidden = !!reauthPopup;
  };
  const retryButton = q<HTMLElement>('#admin-conn-retry');
  const paintConnection = (link: 'ok' | 'interrupted', reason?: string | null) => {
    connBox.hidden = link === 'ok' || !state.session;
    // a page whose load timed out is named (the page's name only, never an id) and offers 重试.
    const naming =
      link === 'interrupted' && state.failedLoad && state.failedLoad.page === state.page ? state.failedLoad : null;
    retryButton.hidden = !naming;
    connLine.textContent =
      adminConnection.reason === 'access' || reason === 'access'
        ? ACCESS_EXPIRED_LINE
        : naming && !adminConnection.writePending
          ? `「${pageName(naming.page)}」没能加载：连接超时或中断，修改都还在`
          : adminConnection.writePending
            ? INTERRUPTED_LINE
            : INTERRUPTED_LINE_READ;
    if (link === 'interrupted' && (reason ?? adminConnection.reason) === 'access' && !reauthPopup?.closed) openReauth();
    if (link === 'ok') {
      // The API answers JSON again: the popup did its job.
      try {
        reauthPopup?.close();
      } catch {
        /* already gone */
      }
      reauthPopup = null;
      q<HTMLElement>('#admin-conn-link').hidden = true;
      retryButton.hidden = true;
      stopProbe();
      // The way is open again: the page that could not load tries once more by itself.
      const again = state.failedLoad;
      state.failedLoad = null;
      if (again && !state.disposed && again.page === state.page) again.again();
      if (!state.disposed && [INTERRUPTED_LINE, ACCESS_EXPIRED_LINE].includes(statusLine.textContent))
        statusLine.textContent = '';
    } else if (!probe) {
      probe = setInterval(refresh, 4000);
      (probe as { unref?: () => void }).unref?.();
    }
  };
  cleanups.push(adminConnection.on(paintConnection), stopProbe);
  // A read of the page being opened was interrupted (it timed out, or the connection broke): the line names that page and offers
  // 重试, and the rest of that load is cancelled (it would only wait for the same dead connection, request after request).
  cleanups.push(
    adminConnection.onLoadInterrupted((why) => {
      const work = state.loadWork,
        opened = state.loadPage;
      if (
        !state.loadControl ||
        !work ||
        !opened ||
        !state.session ||
        !isAdminPage(opened) ||
        opened !== state.page ||
        state.disposed
      )
        return;
      state.failedLoad = { page: opened, again: () => startLoad(work) };
      state.loadControl.abort();
      paintConnection('interrupted', why);
    }),
  );
  listen(q('#admin-conn-open'), 'click', openReauth);
  listen(retryButton, 'click', () => {
    const again = state.failedLoad;
    state.failedLoad = null;
    if (again && again.page === state.page) again.again();
    else openLoad();
    connBox.hidden = true;
  });
  return { paintConnection };
}
