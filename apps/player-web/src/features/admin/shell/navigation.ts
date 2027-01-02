import type { PageAccess } from './access.ts';
import { canSeePage, firstAllowedPage, isAdminPage } from './admin-nav.ts';
import { sameRoute, type addressBar, type AdminRoute } from './admin-router.ts';
import type { PageShell, PageViews } from './page-state.ts';

const WITH_ID: readonly string[] = ['characters', 'cocreation'];

/** Going from one page to another: the menu, the links and the address bar, never past unsaved edits. */
export function pageNavigation(
  { root, state, q, cleanups, listen }: PageShell,
  { access }: PageAccess,
  {
    address,
    views,
    status,
    scroll,
    clearSecrets,
    render,
    openLoad,
  }: {
    address: ReturnType<typeof addressBar>;
    views: () => PageViews;
    status: { textContent: string };
    scroll: { reset(): void };
    clearSecrets: () => void;
    render: () => void;
    openLoad: () => void;
  },
) {
  const closeMenu = () => {
    q<HTMLElement>('#admin-account-menu').hidden = true;
    q<HTMLElement>('#admin-account-toggle').setAttribute('aria-expanded', 'false');
  };
  const toggleMenu = () => {
    const menu = q<HTMLElement>('#admin-account-menu');
    menu.hidden = !menu.hidden;
    q<HTMLElement>('#admin-account-toggle').setAttribute('aria-expanded', String(!menu.hidden));
  };
  /** Leaving the workbench with unsaved changes asks first (保存 / 不保存 / 取消); anything else leaves at once. */
  const clean = () => {
    const { workbench } = views();
    return state.page !== 'characters' || !workbench || workbench.canLeave();
  };
  /** Runs `go` at once on a clean page (no await: the click keeps its synchronous effect), else after the answer says to leave. */
  const whenLeaveOk = (go: () => void) => {
    if (clean()) return go();
    void views()
      .workbench!.confirmLeave()
      .then((ok) => {
        if (ok && !state.disposed) go();
      });
  };
  /** Which page the administrator is on, as the address bar shows it. */
  const here = (): AdminRoute | null =>
    state.session && isAdminPage(state.page) ? { page: state.page, id: state.routeId } : null;
  const navigate = (next: string, id: string | null = null, options: { replaceUrl?: boolean } = {}) => {
    const { workbench, picker } = views();
    const wanted = next === 'home' && state.session ? firstAllowedPage(access()) : next;
    const target =
      state.session && isAdminPage(wanted) && !canSeePage(wanted, access()) ? firstAllowedPage(access()) : wanted;
    const targetId =
      WITH_ID.includes(target) && target === wanted
        ? id
        : target === 'system' && wanted === 'system' && id === 'cleanup'
          ? id
          : null;
    if (
      state.page === 'characters' &&
      workbench &&
      !workbench.canLeave() &&
      !(target === 'characters' && targetId === state.routeId)
    ) {
      status.textContent = '请先保存草稿，或放弃本页修改后再切换。';
      return false;
    }
    clearSecrets();
    state.bindId = null;
    state.resetId = null;
    state.page = target as typeof state.page;
    state.routeId = targetId;
    status.textContent = '';
    closeMenu();
    if (target === 'characters') picker.select(state.routeId);
    render();
    // Another page is opened on purpose: it starts at the top. (preventScroll: focusing must not scroll by itself.)
    scroll.reset();
    q<HTMLElement>('.admin-content').focus({ preventScroll: true });
    const route = here();
    if (route) {
      if (options.replaceUrl) address.replace(route);
      else address.push(route);
    }
    return true;
  };
  /** Starts to follow the links, the account menu and the address bar. */
  const follow = () => {
    for (const button of root.querySelectorAll<HTMLElement>('[data-page]'))
      listen(button, 'click', (event) => {
        const click = event as MouseEvent;
        // Let the browser open a link in a new tab; everything else is handled here so unsaved edits are guarded.
        if (click.metaKey || click.ctrlKey || click.shiftKey || click.button === 1) return;
        event.preventDefault();
        if (state.disposed) return;
        // Already on this page: nothing to do (each page has its own refresh button).
        if (isAdminPage(button.dataset.page!) && sameRoute({ page: button.dataset.page, id: null }, here())) return;
        whenLeaveOk(() => {
          if (!navigate(button.dataset.page!)) return;
          openLoad();
        });
      });
    listen(q('#admin-account-toggle'), 'click', toggleMenu);
    const onWindowClick = (event: Event) => {
      const menu = q<HTMLElement>('#admin-account-menu');
      if (menu.hidden || q<HTMLElement>('.admin-account').contains?.(event.target as Node)) return;
      closeMenu();
    };
    const onWindowKey = (event: Event) => {
      if ((event as KeyboardEvent).key === 'Escape') closeMenu();
    };
    window.addEventListener('click', onWindowClick);
    window.addEventListener('keydown', onWindowKey);
    cleanups.push(() => {
      window.removeEventListener('click', onWindowClick);
      window.removeEventListener('keydown', onWindowKey);
    });
    // Back/Forward and edited addresses: follow the hash, but never past unsaved edits or a request in flight.
    const stopHash = address.listen(() => {
      const wanted = address.read();
      if (!state.session || state.disposed || !wanted) return;
      // An old link to a page that moved: the address is rewritten to its place today.
      if (sameRoute(wanted, here())) {
        address.replace(wanted);
        return;
      }
      const before = here();
      const { workbench } = views();
      // Back, Forward or an edited address with unsaved changes: the address goes back at once, the question is asked, and the move
      // is made only if the answer lets it.
      if (state.page === 'characters' && workbench && !workbench.canLeave()) {
        address.replace(before);
        whenLeaveOk(() => {
          if (!navigate(wanted.page, wanted.id)) return;
          openLoad();
        });
        return;
      }
      if (!navigate(wanted.page, wanted.id, { replaceUrl: true })) {
        address.replace(before);
        return;
      }
      openLoad();
    });
    cleanups.push(stopHash);
  };
  return { closeMenu, whenLeaveOk, navigate, follow };
}
