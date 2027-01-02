import { zoneText } from '../system-format.ts';
import { disclosureChevron } from '../ui/disclosure.ts';
import type { PageAccess } from './access.ts';
import { canSeePage, groupPages, navTree } from './admin-nav.ts';
import type { PageShell, PageViews } from './page-state.ts';
import type { WorkbenchStage } from './workbench-stage.ts';

/** `render`: shows the open page and what this administrator may use on it, and disables only what a save has locked. */
export function pagePaint(
  { root, port, state, q }: PageShell,
  { can, access, canCreateRole, canImportProfiles }: PageAccess,
  {
    views,
    stage,
    accessNotice,
    lockedBy,
    lockedWithin,
    closeMenu,
  }: {
    views: () => PageViews;
    stage: () => WorkbenchStage;
    accessNotice: HTMLElement;
    lockedBy: (control: HTMLElement) => boolean;
    lockedWithin: (host: HTMLElement | null | undefined) => boolean;
    closeMenu: () => void;
  },
) {
  return () => {
    const { workbench, previewBench, inbox, members } = views();
    const { editorHost, previewHost, newRole, importRoles, arcButton } = stage();
    for (const panel of root.querySelectorAll<HTMLElement>('[data-panel]'))
      panel.hidden = panel.dataset.panel !== state.page;
    const who = state.session ? (state.session.member.email ?? state.session.member.label) : '';
    q<HTMLElement>('.admin-identity').textContent = state.session
      ? `${state.session.member.role === 'owner' ? '主管理员' : '管理员'} · ${who}`
      : '';
    const toggle = q<HTMLElement>('#admin-account-toggle');
    // the name, then the shared chevron (drawn first by the CSS: it is the first thing the eye meets, like every disclosure)
    toggle.textContent = who ?? '';
    if (who) {
      toggle.className = /\bdc\b/.test(toggle.className) ? toggle.className : `${toggle.className} dc`;
      toggle.append(disclosureChevron());
    }
    q<HTMLElement>('.admin-account').hidden = !state.session;
    q<HTMLElement>('#admin-zone').hidden = !state.session;
    q<HTMLElement>('#admin-zone').textContent = zoneText(Date.now());
    if (!state.session) closeMenu();
    q<HTMLElement>('.admin-nav').hidden = !state.session;
    // Hidden, never disabled: an item the administrator may not use is simply not there.
    const visible = access();
    for (const group of navTree()) {
      let any = false;
      for (const item of groupPages(group)) {
        const show = !!state.session && canSeePage(item.page, visible);
        q<HTMLElement>(`[data-page="${item.page}"]`).hidden = !show;
        any ||= show;
      }
      q<HTMLElement>(`[data-group="${group.id}"]`).hidden = !any;
    }
    if (state.page === 'cocreation') inbox?.activate();
    else inbox?.deactivate();
    q<HTMLElement>('#admin-account-continue').hidden = !!state.session?.member.email;
    q<HTMLElement>('#admin-bind-start').hidden = !!state.session?.member.email || !!state.bindId;
    q<HTMLElement>('#admin-bind-finish').hidden = !state.bindId;
    q<HTMLElement>('#admin-reset-start').hidden = !!state.resetId;
    q<HTMLElement>('#admin-reset-finish').hidden = !state.resetId;
    q<HTMLElement>('#admin-account-info').textContent = state.session?.member.email
      ? `已绑定：${state.session.member.email}`
      : state.session?.emailDeliveryAvailable
        ? '你已可以管理。'
        : '你已可以管理。邮件服务尚未就绪，暂不能绑定邮箱。';
    // Why the page is quiet (the mail service is not ready) is a reason and stays; what binding is for is the label's tip.
    q<HTMLElement>('#admin-account-info').dataset.reason = 'true';
    // 邀请与额度 needs the owner role or invites.manage (the server checks again); anyone else sees why the page is empty.
    q<HTMLElement>('#admin-no-permissions').hidden = can('invites.manage');
    q<HTMLElement>('#admin-invites').hidden = !can('invites.manage');
    for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(
      'button,input,select,textarea',
    ))
      control.disabled = lockedBy(control) || control.dataset.locked === 'true';
    q<HTMLButtonElement>('#admin-bind-start button').disabled =
      lockedBy(q<HTMLButtonElement>('#admin-bind-start button')) || !state.session?.emailDeliveryAvailable;
    members.paintIssue();
    q<HTMLElement>('main').setAttribute('data-surface', state.session ? state.page : 'login');
    // 系统 → 模型与价格 is the one page that is usable on a phone: its route lifts the desktop-only notice (and the login in front of it).
    // The Access notice is usable on a phone as well: it is the only thing shown until Access has been passed.
    if (window.location?.hash?.startsWith('#/models') === true || !accessNotice.hidden)
      q<HTMLElement>('main').setAttribute('data-mobile-ok', '');
    else q<HTMLElement>('main').removeAttribute('data-mobile-ok');
    if (accessNotice.hidden) q<HTMLElement>('main').removeAttribute('data-access');
    else q<HTMLElement>('main').setAttribute('data-access', '');
    workbench?.update(lockedWithin(editorHost));
    previewBench?.update(lockedWithin(previewHost));
    newRole.hidden = !state.session || !canCreateRole();
    importRoles.hidden = !canImportProfiles();
    arcButton.hidden =
      !port.owner ||
      !state.session ||
      !(state.session.member.role === 'owner' || state.session.member.permissions.includes('category.characters'));
    for (const nav of root.querySelectorAll<HTMLElement>('.admin-nav [data-page]')) {
      if (nav.dataset.page === state.page) nav.setAttribute('aria-current', 'page');
      else nav.removeAttribute('aria-current');
    }
  };
}
