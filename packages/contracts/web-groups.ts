/** A player's groups as the server answers them (/api/web/provider/groups), and the limits the server and the page share. */

export const GROUPS_PER_PLAYER = 6;
export const GROUP_MEMBERS_MIN = 2;
export const GROUP_MEMBERS_MAX = 8;
export const GROUP_NAME_MAX = 20;
/** The name of a group the player did not name. */
export const GROUP_DEFAULT_NAME = '新建群聊';
/** The line of a removal: the page shows it and the members' requests carry it, in the same words. */
export const groupKickedLine = (name: string) => `你把${name}踢出了群聊`;
/** The line of a rename, which the members' requests carry. */
export const groupRenamedLine = (name: string) => `你把群名改成了${name}`;

/** The owner's numbers for group chat (admin console, 系统 → 模型与价格). */
export interface GroupSettings {
  /** A group turn costs the private price of the same turn times this: 0.1 to 10 in steps of 0.1. */
  priceMultiplier: number;
  /** The most characters that answer one turn. A turn never has more speakers than the group has members who can chat. */
  maxSpeakers: number;
  /** How likely 1, 2, ... maxSpeakers characters answer, in whole percent: one per count, 100 together. */
  speakerWeights: number[];
}
export type GroupSettingsView = GroupSettings & { canChange: boolean };

const whole = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** 0.1 to 10 in steps of 0.1. */
const isPriceMultiplier = (value: unknown): value is number =>
  typeof value === 'number' && whole(Math.round(value * 10), 1, 100) && Math.round(value * 10) / 10 === value;

/** The field of these settings that is out of range, or null: the server refuses such a save and the console says which. */
export function groupSettingsProblem(input: Record<keyof GroupSettings, unknown>): keyof GroupSettings | null {
  const { priceMultiplier, maxSpeakers, speakerWeights } = input;
  if (!isPriceMultiplier(priceMultiplier)) return 'priceMultiplier';
  if (!whole(maxSpeakers, 1, GROUP_MEMBERS_MAX)) return 'maxSpeakers';
  const weights =
    Array.isArray(speakerWeights) &&
    speakerWeights.length === maxSpeakers &&
    speakerWeights.every((weight) => whole(weight, 0, 100)) &&
    speakerWeights.reduce((sum: number, weight: number) => sum + weight, 0) === 100;
  return weights ? null : 'speakerWeights';
}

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

/** The answer of the group list: the groups, and what a turn in any of them costs (`GroupSettings.priceMultiplier`). */
export interface GroupListView {
  groups: GroupView[];
  priceMultiplier: number;
}

/** What the page shows for a group turn whose private price is `points`: times the multiplier, in whole points, rounded up. */
export const groupTurnPoints = (points: number, priceMultiplier: number) =>
  Math.ceil((points * Math.round(priceMultiplier * 10)) / 10);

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

/** The answer of the group list, or null when it is not one. */
export function parseGroupList(value: unknown): GroupListView | null {
  if (!isRecord(value) || !Array.isArray(value.groups) || !isPriceMultiplier(value.priceMultiplier)) return null;
  const groups = value.groups.map(parseGroupView);
  if (!groups.every((group) => group !== null)) return null;
  return { groups, priceMultiplier: value.priceMultiplier };
}
