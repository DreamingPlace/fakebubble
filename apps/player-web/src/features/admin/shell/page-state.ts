import type { AccountAdminSession } from '../../../services/account-admin-api.ts';
import type { CharacterDraft } from '../../../services/character-admin-api.ts';
import type { broadcastView } from '../broadcast-view.ts';
import type { castView } from '../cast/cast-view.ts';
import type { characterWorkbench } from '../character-workbench.ts';
import type { cocreationInbox } from '../cocreation-inbox.ts';
import type { conversationsView } from '../conversations-view.ts';
import type { costsView } from '../costs-view.ts';
import type { feedbackView } from '../feedback-view.ts';
import type { inviteTiersView } from '../invite-tiers-view.ts';
import type { membersView } from '../members-view.ts';
import type { memesView } from '../memes-view.ts';
import type { modelsView } from '../models-view.ts';
import type { overviewView } from '../overview-view.ts';
import type { pointsView } from '../points-view.ts';
import type { systemView } from '../system-view.ts';
import type { AdminPage } from './admin-nav.ts';
import type { Port } from './page-port.ts';
import type { rolePicker } from './role-picker.ts';

/**
 * What the console knows at this moment. There is one such object per open console and every part reads its fields when it needs
 * them: a value copied out of it would miss a sign-out, a navigation or the closing of the page.
 */
type PageState = {
  session: AccountAdminSession | null;
  page: AdminPage | 'login' | 'token' | 'reset';
  routeId: string | null;
  /** The console was closed: an answer that arrives later changes nothing. */
  disposed: boolean;
  /** The e-mail challenge of 绑定邮箱 and of 重置密码 while its code is awaited. */
  bindId: string | null;
  resetId: string | null;
  /** New (unread) co-creation submissions per character: the badge in the character workbench. */
  unread: Record<string, number>;
  /** Opening a page loads its list and then the role in the address; the workbench's own "view changed" reports are muted meanwhile. */
  quiet: number;
  /** The load in flight, its work and the page it opens; and the load the connection broke, which 重试 runs again. */
  loadControl: AbortController | null;
  loadWork: (() => Promise<void>) | null;
  loadPage: string | null;
  failedLoad: { page: string; again: () => void } | null;
};

/** The views of the console as its parts use them. They are complete once the page is built, before anything is painted or loaded. */
export type PageViews = {
  workbench: ReturnType<typeof characterWorkbench> | null;
  previewBench: {
    open(id: string): Promise<void>;
    syncDraft(saved: CharacterDraft): void;
    update(locked: boolean): void;
    refresh(): void;
    clear(): void;
    dispose(): void;
  } | null;
  picker: ReturnType<typeof rolePicker>;
  inbox: ReturnType<typeof cocreationInbox> | null;
  castPage: ReturnType<typeof castView>;
  memes: ReturnType<typeof memesView>;
  members: ReturnType<typeof membersView>;
  tiers: ReturnType<typeof inviteTiersView>;
  overview: ReturnType<typeof overviewView>;
  points: ReturnType<typeof pointsView>;
  broadcast: ReturnType<typeof broadcastView>;
  system: ReturnType<typeof systemView>;
  costs: ReturnType<typeof costsView>;
  reviews: ReturnType<typeof conversationsView>;
  feedbackPage: ReturnType<typeof feedbackView>;
  models: ReturnType<typeof modelsView>;
};

/** What every part of the console is built on: its element, its clients, the one state, and the listeners to remove when it closes. */
export function pageShell(root: HTMLElement, port: Port) {
  const state: PageState = {
    session: null,
    page: 'login',
    routeId: null,
    disposed: false,
    bindId: null,
    resetId: null,
    unread: {},
    quiet: 0,
    loadControl: null,
    loadWork: null,
    loadPage: null,
    failedLoad: null,
  };
  const q = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const value = (id: string) => q<HTMLInputElement>(`#${id}`).value;
  const cleanups: Array<() => void> = [];
  const listen = (element: HTMLElement, event: string, callback: (event: Event) => void) => {
    element.addEventListener(event, callback);
    cleanups.push(() => element.removeEventListener(event, callback));
  };
  return { root, port, state, q, value, cleanups, listen };
}
export type PageShell = ReturnType<typeof pageShell>;
