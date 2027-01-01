import type { WebProviderGroupEvent } from '../../../packages/contracts/web-provider.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { emptySession } from '../../../packages/domain/schedule.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { GroupOwner, WebGroups } from './web-groups.ts';

/**
 * Where a group's messages and memories live: an ordinary `conversations` row of kind 'group' whose id IS the group's id, made with
 * the first bubble. Messages, memories, operations and publications are keyed by conversation (and character), so a group's never
 * mix with a private chat's. The prototype's `group_*` tables are not read or written.
 *
 * `participants` holds every character that has had a place in the conversation, until the character is deleted; who is in the group
 * now is `web_group_members`.
 */

/** The character of a turn row of a group: nobody yet, the speakers are picked when the turn closes (see web-group-chain.ts). */
export const GROUP_TURN = '';

/**
 * SQL: the conversation `c` is one this character answers in, its own private chat or a group it takes part in. `character` is a
 * column expression, never a value.
 */
export const answersInSql = (character: string) =>
  `((c.kind='private' AND c.private_character_id=${character}) OR (c.kind='group' AND EXISTS (SELECT 1 FROM participants g
    WHERE g.world_id=c.world_id AND g.conversation_id=c.id AND g.character_id=${character})))`;

/** The group behind a conversation of kind 'group', its members in the player's order. */
export function groupOf(
  store: Pick<BusinessStore, 'get' | 'all'>,
  worldId: string,
  conversationId: string,
): { name: string; memberIds: string[] } {
  const group = store.get<{ name: string }>(
    'SELECT name FROM web_groups WHERE id=? AND world_id=?',
    conversationId,
    worldId,
  );
  ensure(group, 'NOT_FOUND');
  return {
    name: group.name,
    memberIds: store
      .all<{ character_id: string }>(
        'SELECT character_id FROM web_group_members WHERE group_id=? ORDER BY position',
        conversationId,
      )
      .map((row) => row.character_id),
  };
}

/** The player renamed the group. Only the members' requests carry it: the player's page does not show it. */
interface GroupRename {
  seq: number;
  kind: 'renamed';
  oldName: string;
  newName: string;
  createdAt: number;
}

/**
 * What happened in the group from `since` (included) until `until` (excluded), in order: the members the player removed and the
 * names the player gave it. A character being deleted is not named any more, although its rows go only when the deletion gets to them.
 */
export function groupEvents(
  store: BusinessStore,
  worldId: string,
  groupId: string,
  since: number,
  until: number,
): (WebProviderGroupEvent | GroupRename)[] {
  const removals = store
    .all<WebProviderGroupEvent>(
      `SELECT e.seq,e.kind,e.character_id characterId,e.created_at createdAt FROM web_group_events e
      JOIN web_groups g ON g.id=e.group_id AND g.world_id=?
      WHERE e.group_id=? AND e.created_at>=? AND e.created_at<? ORDER BY e.seq`,
      worldId,
      groupId,
      since,
      until,
    )
    .filter((event) => !webCharacterDeleted(store, event.characterId));
  const renames = store.all<GroupRename>(
    `SELECT r.seq,'renamed' kind,r.old_name oldName,r.new_name newName,r.created_at createdAt FROM web_group_renames r
    JOIN web_groups g ON g.id=r.group_id AND g.world_id=?
    WHERE r.group_id=? AND r.created_at>=? AND r.created_at<?`,
    worldId,
    groupId,
    since,
    until,
  );
  return [...removals, ...renames].sort((a, b) => a.seq - b.seq);
}

/**
 * The gate of a group's turn: the members, and those who can answer now. Every member gets its place in the conversation, the one the
 * player added since the last bubble too. The caller holds the transaction.
 */
export function openGroupTurn(
  store: Pick<BusinessStore, 'get' | 'all' | 'run'>,
  groups: Pick<WebGroups, 'requireTurn'>,
  owner: GroupOwner,
  groupId: string,
) {
  const availableIds = groups.requireTurn(owner, groupId);
  const { memberIds } = groupOf(store, owner.world_id, groupId);
  openGroupConversation(store, owner.world_id, groupId, memberIds);
  return { memberIds, availableIds };
}

/** Makes the group's conversation and gives each of its members a place in it. Idempotent; the caller holds the transaction. */
export function openGroupConversation(
  store: Pick<BusinessStore, 'run'>,
  worldId: string,
  groupId: string,
  memberIds: readonly string[],
) {
  store.run("INSERT OR IGNORE INTO conversations(world_id,id,kind) VALUES (?,?,'group')", worldId, groupId);
  for (const characterId of memberIds) {
    // A character published after the player's last visit has no row in this world yet.
    store.run(
      "INSERT OR IGNORE INTO world_characters(world_id,character_id,relationship) VALUES (?,?,'new')",
      worldId,
      characterId,
    );
    store.run('INSERT OR IGNORE INTO participants VALUES (?,?,?)', worldId, groupId, characterId);
    store.run(
      'INSERT OR IGNORE INTO contacts VALUES (?,?,?,?)',
      worldId,
      groupId,
      characterId,
      JSON.stringify(emptySession()),
    );
  }
}
