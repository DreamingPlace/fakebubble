import {
  canCreateCharacter,
  hasCastPermission,
  hasCharacterPermission,
  hasCocreationPermission,
  hasInvitePermission,
  type CocreationAdminPermission,
  type InviteAdminPermission,
} from '../../../../../../packages/contracts/web-admin-permissions.ts';
import type { NavAccess } from './admin-nav.ts';
import type { PageShell } from './page-state.ts';

/** What the signed-in administrator may see and do here. It only decides what is shown: the server checks every request again. */
export function pageAccess({ state, port }: PageShell) {
  const can = (permission: InviteAdminPermission) =>
    state.session?.member.role === 'owner' ||
    (!!state.session && hasInvitePermission(state.session.member.permissions, permission));
  const access = (): NavAccess => ({
    owner: state.session?.member.role === 'owner',
    permissions: state.session?.member.permissions ?? [],
    inbox: !!port.cocreation,
    cast: !!port.cast,
    models: !!port.modelSettings,
    system: !!port.overview && !!port.systemStatus,
    broadcast: !!port.broadcast,
    feedback: !!port.feedback,
    conversations: !!port.conversations && state.session?.features?.chatReview === true,
  });
  const canCreateRole = () =>
    state.session?.member.role === 'owner' || (!!state.session && canCreateCharacter(state.session.member.permissions));
  /** The same gate the server applies before it reads the body: cast.edit, and the right to create or to edit characters. */
  const canImportProfiles = () => {
    const member = state.session?.member;
    if (!member || !port.profileImport) return false;
    if (member.role === 'owner') return true;
    const grants = member.permissions;
    return (
      hasCastPermission(grants, 'cast.edit') &&
      (canCreateCharacter(grants) ||
        grants.includes('category.characters') ||
        grants.some((p) => p.startsWith('characters.edit:')))
    );
  };
  const canEditCharacter = (characterId: string) =>
    state.session?.member.role === 'owner' ||
    (!!state.session && hasCharacterPermission(state.session.member.permissions, 'edit', characterId));
  const canCocreation = (permission: CocreationAdminPermission) =>
    !!port.cocreation &&
    (state.session?.member.role === 'owner' ||
      (!!state.session && hasCocreationPermission(state.session.member.permissions, permission)));
  const canPreview = (characterId: string) =>
    state.session?.member.role === 'owner' ||
    (!!state.session &&
      hasCharacterPermission(state.session.member.permissions, 'read', characterId) &&
      hasCharacterPermission(state.session.member.permissions, 'preview', characterId));
  return { can, access, canCreateRole, canImportProfiles, canEditCharacter, canCocreation, canPreview };
}
export type PageAccess = ReturnType<typeof pageAccess>;
