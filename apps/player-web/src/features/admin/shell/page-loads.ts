import { adminConnection, isInterrupted } from '../../../services/admin-connection.ts';
import { setRoster } from '../ui/character-colour.ts';
import type { PageAccess } from './access.ts';
import { canSeePage, isAdminPage } from './admin-nav.ts';
import type { PageShell, PageViews } from './page-state.ts';
import type { WorkbenchStage } from './workbench-stage.ts';

/** Reading what a page shows: what opening it loads, and the one load that is in flight. */
export function pageLoads(
  { port, state }: PageShell,
  { can, access, canCocreation }: PageAccess,
  {
    views,
    stage,
    render,
    report,
    handleError,
    paintConnection,
  }: {
    views: () => PageViews;
    stage: () => WorkbenchStage;
    render: () => void;
    report: (error: unknown) => void;
    handleError: (error: unknown) => Promise<void>;
    paintConnection: (link: 'ok' | 'interrupted', reason?: string | null) => void;
  },
) {
  const refreshCounts = async () => {
    if (!port.cocreation || !canCocreation('cocreation.read')) {
      state.unread = {};
      return;
    }
    try {
      const counts = await port.cocreation.counts();
      if (!state.disposed) state.unread = counts;
    } catch {
      /* The badge is a convenience; the inbox itself reports real errors. */
    }
  };
  /** The pages that show their list's state from the moment they open (`loader`). */
  const pageViews = (): Partial<Record<string, { opening: () => void }>> => {
    const { castPage, memes, members, tiers, overview, points, broadcast, system, costs, reviews, models } = views();
    return {
      characters: stage().editorRead,
      cast: castPage,
      memes,
      members,
      invites: tiers,
      overview,
      points,
      broadcast,
      system,
      costs,
      conversations: reviews,
      models,
    };
  };
  /** One roster read (names and 主色, never profiles) before any page but the workbench paints, so every dot is the character's own colour. */
  let rosterRead: Promise<void> | null = null;
  const readRoster = () =>
    (rosterRead ??= (async () => {
      const api = port.characters;
      if (!api || typeof api.list !== 'function') return;
      try {
        setRoster((await api.list()).characters);
      } catch {
        /* a convenience: without it the ids are dealt the palette (and the next page-open tries once more) */
        rosterRead = null;
      }
    })());
  /** What opening the current page has to load, or null when it only shows what is already there. */
  const loader = (): (() => Promise<void>) | null => {
    const load = pageLoader();
    if (!load) return null;
    const { opening } = pageViews()[state.page] ?? {};
    return async () => {
      // What the page is about to read says so from the first moment, before the roster has answered.
      opening?.();
      if (state.page !== 'characters') await readRoster();
      await load();
    };
  };
  const pageLoader = (): (() => Promise<void>) | null => {
    if (!state.session) return null;
    const { workbench, picker, inbox, castPage, memes, members, tiers } = views();
    const { overview, points, broadcast, system, costs, reviews, feedbackPage, models } = views();
    const { editorRead, readEditor, openRole, showPreview } = stage();
    if (state.page === 'characters')
      return async () => {
        await refreshCounts();
        state.quiet++;
        try {
          if (!(await readEditor(() => workbench!.load()))) return;
          picker.select(state.routeId);
          if (state.routeId) {
            // The directory's own line (pick a role) does not stand while the role is read.
            editorRead.clear();
            editorRead.opening();
            await openRole(state.routeId);
          } else showPreview(null);
        } finally {
          state.quiet--;
        }
      };
    if (state.page === 'cast' && port.cast && canSeePage('cast', access())) return () => castPage.load();
    if (state.page === 'memes' && port.cast && canSeePage('memes', access())) return () => memes.load();
    if (state.page === 'cocreation' && inbox && canCocreation('cocreation.read'))
      return () => {
        // #/cocreation/<id> is the inbox filtered to that character (the badge on its card); plain #/cocreation keeps the filter.
        if (state.routeId) inbox!.showCharacter(state.routeId);
        return inbox!.load();
      };
    if (state.page === 'members') return members.load;
    if (state.page === 'invites' && can('invites.manage') && port.inviteBatches) return () => tiers.load();
    if (state.page === 'overview' && canSeePage('overview', access())) return () => overview.load();
    if (state.page === 'points' && canSeePage('points', access())) return () => points.load();
    if (state.page === 'broadcast' && canSeePage('broadcast', access())) return () => broadcast.load();
    if (state.page === 'system' && canSeePage('system', access()))
      return async () => {
        await system.load();
        // #/system/cleanup (the 总览 warning) lands on the cleanup section with its failure table in view.
        if (state.routeId === 'cleanup') system.reveal('cleanup');
      };
    if (state.page === 'costs' && canSeePage('costs', access())) return () => costs.load();
    if (state.page === 'conversations' && canSeePage('conversations', access())) return () => reviews.load();
    if (state.page === 'feedback' && canSeePage('feedback', access())) return () => feedbackPage.load();
    if (state.page === 'models' && port.modelSettings) return () => models.load();
    return null;
  };
  /**
   * Opening a page (or a role, a tab) is a LOAD. It never locks the page; the newest click wins: starting one cancels the load that
   * is still in flight (its reads are aborted), and a cancelled load shows nothing. A load that times out (20 s) or loses the
   * connection raises the connection line with the page's name and 重试.
   */
  const startLoad = (work: () => Promise<void>) => {
    if (state.disposed) return;
    state.loadControl?.abort();
    const control = new AbortController();
    state.loadControl = control;
    state.loadWork = work;
    state.loadPage = state.page;
    state.failedLoad = null;
    // The older line (naming the page that could not load) is repainted at once: it no longer names the page being opened.
    if (adminConnection.state === 'interrupted') paintConnection('interrupted', adminConnection.reason);
    port.setLoadSignal?.(control.signal);
    const opened = state.page;
    void (async () => {
      try {
        await work();
      } catch (error) {
        if (control.signal.aborted || state.disposed) return;
        if (isInterrupted(error) && state.session && isAdminPage(opened)) {
          state.failedLoad = { page: opened, again: () => startLoad(work) };
          report(error);
          paintConnection('interrupted', adminConnection.reason);
          return;
        }
        await handleError(error);
      } finally {
        if (state.loadControl === control) {
          state.loadControl = null;
          port.setLoadSignal?.(null);
          if (!state.disposed) render();
        }
      }
    })();
  };
  /** A click that opens something: it runs now and the newest wins (the older load is cancelled). */
  const runLatest = (work: () => Promise<void>) => startLoad(work);
  const cancelLoad = () => {
    state.loadControl?.abort();
    state.loadControl = null;
    state.failedLoad = null;
    port.setLoadSignal?.(null);
  };
  /** Opens the current page: its load starts (the newest click wins); a page with nothing to load cancels the older load. */
  const openLoad = () => {
    const load = loader();
    if (load) startLoad(load);
    else cancelLoad();
  };
  return { refreshCounts, loader, startLoad, runLatest, cancelLoad, openLoad };
}
