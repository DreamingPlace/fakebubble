/** A player's groups as the server answers them (/api/web/provider/groups), and the limits the server and the page share. */

export const GROUPS_PER_PLAYER = 6;
export const GROUP_MEMBERS_MIN = 2;
export const GROUP_MEMBERS_MAX = 8;
export const GROUP_NAME_MAX = 20;
/** The name of a group the player did not name. */
export const GROUP_DEFAULT_NAME = '新建群聊';

export interface GroupMemberView {
  characterId: string;
  /** False while the character is offline: it stays a member. */
  available: boolean;
}
export interface GroupView {
  groupId: string;
  name: string;
  createdAt: number;
  members: GroupMemberView[];
  /** Enough members can chat for a new turn. */
  canChat: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** One group of an answer, or null when it is not one. */
export function parseGroupView(value: unknown): GroupView | null {
  if (!isRecord(value)) return null;
  const { groupId, name, createdAt, members, canChat } = value;
  if (typeof groupId !== 'string' || !groupId || typeof name !== 'string' || !Number.isSafeInteger(createdAt))
    return null;
  if (typeof canChat !== 'boolean' || !Array.isArray(members)) return null;
  const read: GroupMemberView[] = [];
  for (const member of members) {
    if (!isRecord(member) || typeof member.characterId !== 'string' || typeof member.available !== 'boolean')
      return null;
    read.push({ characterId: member.characterId, available: member.available });
  }
  return { groupId, name, createdAt: createdAt as number, members: read, canChat };
}
