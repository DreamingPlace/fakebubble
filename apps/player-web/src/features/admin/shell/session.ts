import type { AccountAdminSession } from '../../../services/account-admin-api.ts';
import { isInterrupted } from '../../../services/admin-connection.ts';
import { isCancelled } from '../../../services/invite-admin-api.ts';
import { InviteLocalApiError } from '../../../services/invite-local-api.ts';
import { clearAllKeptEdits } from '../ui/edit-keeper.ts';
import type { PageAccess } from './access.ts';
import { canSeePage, firstAllowedPage, isAdminPage } from './admin-nav.ts';
import type { addressBar, AdminRoute } from './admin-router.ts';
import type { PageShell, PageViews } from './page-state.ts';

/** The administrator's session from the first restore to the sign-out: adopted, kept alive, lost. */
export function pageSession(
  { port, state, q, cleanups, listen }: PageShell,
  { access }: PageAccess,
  {
    address,
    views,
    status,
    accessNotice,
    report,
    run,
    render,
    whenLeaveOk,
    navigate,
    loader,
    openLoad,
    cancelLoad,
    clearSecrets,
    clearManagement,
  }: {
    address: ReturnType<typeof addressBar>;
    views: () => PageViews;
    status: { textContent: string };
    accessNotice: HTMLElement;
    report: (error: unknown) => void;
    run: (work: () => Promise<void>) => Promise<void>;
    render: () => void;
    whenLeaveOk: (go: () => void) => void;
    navigate: (next: string) => boolean;
    loader: () => (() => Promise<void>) | null;
    openLoad: () => void;
    cancelLoad: () => void;
    clearSecrets: () => void;
    clearManagement: () => void;
  },
) {
  /** What went wrong in a load or a save: the page's one place for it (sign-in lost, a missing permission, an interruption). */
  const handleError = async (error: unknown) => {
    if (state.disposed || isCancelled(error)) return;
    if (
      !isInterrupted(error) &&
      error instanceof InviteLocalApiError &&
      error.status === 401 &&
      error.code !== 'ADMIN_LOGIN_INVALID'
    ) {
      state.session = null;
      state.page = 'login';
      cancelLoad();
      clearSecrets();
      clearManagement();
    }
    report(error);
    if (error instanceof InviteLocalApiError && error.code === 'ADMIN_PERMISSION_REQUIRED') {
      try {
        adoptSession(await port.restore());
      } catch {
        /* Keep the error; the next request still rechecks server authority. */
      }
    }
  };
  const active = async (result: AccountAdminSession) => {
    if (state.disposed) return;
    state.session = result;
    clearSecrets();
    state.bindId = null;
    state.resetId = null;
    // This is the verification / sign-in popup the connection line opened: it did its job, the page that asked carries on.
    if (window.location?.hash === '#/reauth' && window.opener) {
      window.close();
      if (window.closed) return;
    }
    // Reload keeps the place (the address bar); otherwise the first page this administrator may use.
    const wanted = address.read();
    const landing: AdminRoute =
      wanted && canSeePage(wanted.page, access())
        ? wanted
        : { page: result.member.email ? firstAllowedPage(access()) : 'account', id: null };
    state.page = landing.page;
    state.routeId = landing.id;
    address.replace(landing);
    // The load of the first page runs on its own (the newest click wins); the sign-in itself is already done.
    openLoad();
  };
  const adoptSession = (current: AccountAdminSession) => {
    // The same administrator signing in again (another tab, a re-verification) only brings a new CSRF token: nothing is reset
    // (it used to clear the page and send it to 我的账号). A DIFFERENT administrator resets everything, and their kept edits go.
    if (state.session && state.session.member.id !== current.member.id) {
      clearAllKeptEdits();
      clearSecrets();
      clearManagement();
      state.bindId = null;
      state.resetId = null;
      state.page = 'account';
      status.textContent = '登录身份或会话已改变，已清除上一会话的本页资料与请求；没有自动提交。';
    }
    state.session = current;
  };
  /**
   * Returning to the tab refreshes the session in the background so a slow response cannot block the controls.
   * The request has a 15 s deadline; an interruption only raises the connection line.
   */
  let refreshing = false;
  const refresh = () => {
    if (!state.session || state.disposed || refreshing) return;
    refreshing = true;
    void port
      .restore()
      .then((current) => {
        if (state.disposed) return;
        const before = JSON.stringify([state.session?.member.role, state.session?.member.permissions]);
        adoptSession(current);
        if (JSON.stringify([current.member.role, current.member.permissions]) === before) return;
        if (current.member.role !== 'owner') {
          views().members.clear();
          if (state.page === 'members') state.page = 'account';
        }
        // A page whose permission was just taken away is no longer offered; the pages that explain themselves stay.
        if (
          isAdminPage(state.page) &&
          state.page !== 'invites' &&
          state.page !== 'characters' &&
          !canSeePage(state.page, access())
        ) {
          state.page = 'account';
          state.routeId = null;
          address.replace({ page: state.page, id: null });
        }
        render();
      })
      .catch(() => {
        /* an interruption raises the connection line; anything else is tried again at the next return */
      })
      .finally(() => {
        refreshing = false;
      });
  };
  /** Signing out, and the timers and listeners that keep the session and the open page fresh. */
  const watch = () => {
    listen(q('#admin-logout'), 'click', () => {
      whenLeaveOk(() => {
        void run(async () => {
          cancelLoad();
          clearSecrets();
          // An explicit sign-out removes the edits this browser kept (a session that merely expired keeps them).
          clearAllKeptEdits();
          await port.logout();
          if (state.disposed) return;
          state.session = null;
          clearManagement();
          navigate('login');
          address.replace(null);
          status.textContent = '已退出登录。';
        });
      });
    });
    // 总览 and 系统状态 reload by themselves every 60 s while the tab is visible and nothing else is running.
    const tick = setInterval(() => {
      if (!state.session || state.disposed || (state.page !== 'overview' && state.page !== 'system')) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      // Never under the administrator's hands: not while a field has focus (the repaint would take it away).
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement?.tagName ?? '')) return;
      // A quiet reload: the controls are not disabled for it, and a failure is simply tried again a minute later.
      void loader()?.().catch(() => {});
    }, 60_000);
    (tick as { unref?: () => void }).unref?.();
    cleanups.push(() => clearInterval(tick));
    window.addEventListener('focus', refresh);
    cleanups.push(() => window.removeEventListener('focus', refresh));
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisible));
    // The admin session slides (8 h after the last request, 24 h at most). While the console is in use but quiet (reading,
    // typing a long text) a request every 10 minutes keeps it alive, so an active owner is never logged out mid-edit.
    let lastActive = Date.now();
    const touched = () => {
      lastActive = Date.now();
    };
    for (const type of ['pointerdown', 'keydown', 'scroll'])
      document.addEventListener(type, touched, { passive: true, capture: true });
    cleanups.push(() => {
      for (const type of ['pointerdown', 'keydown', 'scroll']) document.removeEventListener(type, touched, true);
    });
    const keepAlive = setInterval(() => {
      if (state.session && !state.disposed && Date.now() - lastActive < 10 * 60_000) refresh();
    }, 10 * 60_000);
    (keepAlive as { unref?: () => void }).unref?.();
    cleanups.push(() => clearInterval(keepAlive));
  };
  /** The first read of the session: the console opens where the address says, or asks to sign in. */
  const restore = () => {
    void port
      .restore()
      .then((result) => active(result))
      .catch((error) => {
        if (!state.disposed && error instanceof InviteLocalApiError && error.status === 401) {
          state.session = null;
          state.page = 'login';
          clearSecrets();
          clearManagement();
        }
        if (!state.disposed) {
          if (error instanceof InviteLocalApiError && error.status === 401) {
            accessNotice.hidden = true;
            status.textContent = '请使用管理员邮箱登录，或选择一次性凭据。';
          } else report(error);
        }
      })
      .finally(() => {
        if (!state.disposed) render();
      });
  };
  return { handleError, active, refresh, watch, restore };
}
