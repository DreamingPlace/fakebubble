import { ICON_PATHS, iconTool } from '../ui/icon-tool.ts';
import { listRead } from '../ui/list-read.ts';
import type { PageAccess } from './access.ts';
import type { PageShell, PageViews } from './page-state.ts';

/** The places of 角色工作台 (the rail, the editor and its 预演) and the opening of one role in them. */
export function workbenchStage(
  { state, q }: PageShell,
  { canPreview }: PageAccess,
  { views, openLoad }: { views: () => PageViews; openLoad: () => void },
) {
  // 角色工作台: a row of role pills, then the editor (one section at a time) and the paid 预演 beside it (under it on a narrow window);
  // the shell opens a role in both.
  const stage = q('#admin-characters');
  // 导入角色资料 opens in this row, between the title row and the rail / editor (no drawer).
  const importHost = document.createElement('div');
  importHost.id = 'wb-import-host';
  // (the component tests' small DOM has no before(): the host then simply follows the stage)
  if (typeof stage.before === 'function') stage.before(importHost);
  else stage.parentNode?.appendChild(importHost);
  const newRole = document.createElement('button');
  newRole.type = 'button';
  newRole.id = 'wb-new';
  newRole.hidden = true;
  const importRoles = document.createElement('button');
  importRoles.type = 'button';
  importRoles.id = 'wb-import';
  importRoles.hidden = true;
  // 首页顺序, an inline panel like 导入角色资料; the owner or anyone with the 角色 category may set it.
  const arcHost = document.createElement('div');
  arcHost.id = 'wb-arc-host';
  if (typeof stage.before === 'function') stage.before(arcHost);
  else stage.parentNode?.appendChild(arcHost);
  const arcButton = document.createElement('button');
  arcButton.type = 'button';
  arcButton.id = 'wb-arc';
  arcButton.hidden = true;
  // 新建 / 导入 / 排序 are three icon buttons in ONE row at the foot of the rail; the name is the aria-label and the hover tip.
  const tools = document.createElement('div');
  tools.className = 'wb-tools';
  tools.setAttribute('role', 'group');
  tools.setAttribute('aria-label', '角色操作');
  iconTool(newRole, '新建角色', ICON_PATHS.add);
  iconTool(importRoles, '导入角色资料', ICON_PATHS.import);
  iconTool(arcButton, '首页顺序', ICON_PATHS.sort);
  tools.append(newRole, importRoles, arcButton);
  const rolesHost = document.createElement('div');
  rolesHost.id = 'wb-roles';
  rolesHost.className = 'wb-roles';
  const roster = document.createElement('div');
  roster.className = 'wb-roster';
  roster.setAttribute('role', 'group');
  roster.setAttribute('aria-label', '角色');
  roster.append(rolesHost, tools);
  const editorHost = document.createElement('div');
  editorHost.id = 'wb-editor';
  editorHost.className = 'wb-editor';
  const previewHost = document.createElement('aside');
  previewHost.id = 'wb-preview';
  previewHost.className = 'wb-preview';
  previewHost.setAttribute('aria-label', '预演');
  previewHost.hidden = true;
  // 预演 is the editor's last section: the workbench mounts this element there.
  const split = document.createElement('div');
  split.className = 'wb';
  // The roles and the open role are read before the editor can show: where they are is said in its place.
  const editorRead = listRead({
    content: [editorHost],
    retry: () => openLoad(),
    disposed: () => state.disposed,
    rows: 6,
  });
  split.append(editorRead.node, editorHost);
  stage.append(roster, split);
  /** A read that fills the editor. With unsaved edits the workbench refuses it, and says why: that is not a failed read. */
  const readEditor = (ask: () => Promise<void>): Promise<boolean> =>
    views().workbench!.canLeave() ? editorRead.read(ask, () => {}) : ask().then(() => true);
  const openRole = async (characterId: string) => {
    const { workbench, picker } = views();
    state.quiet++;
    let read = false;
    try {
      read = await readEditor(() => workbench!.open(characterId));
    } finally {
      state.quiet--;
      // The role that was open before does not stand under the address of one that could not be read.
      if (!read && state.routeId === characterId && workbench!.canLeave() && workbench!.shown() !== characterId)
        editorRead.drop();
    }
    if (!read || state.disposed || state.routeId !== characterId) return;
    picker.select(characterId);
    await showPreview(characterId);
  };
  /** The 预演 column shows for a role this administrator may preview; for anyone else it is not there. */
  const showPreview = async (characterId: string | null) => {
    const { previewBench } = views();
    const column = previewHost;
    column.hidden = !characterId || !previewBench || !canPreview(characterId);
    if (column.hidden) {
      previewBench?.clear();
      return;
    }
    await previewBench!.open(characterId!);
  };
  return {
    importHost,
    arcHost,
    newRole,
    importRoles,
    arcButton,
    rolesHost,
    editorHost,
    previewHost,
    editorRead,
    readEditor,
    openRole,
    showPreview,
  };
}
export type WorkbenchStage = ReturnType<typeof workbenchStage>;
