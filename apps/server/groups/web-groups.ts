import { createHash, randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import {
  GROUP_DEFAULT_NAME,
  GROUP_MEMBERS_MAX,
  GROUP_MEMBERS_MIN,
  GROUP_NAME_MAX,
  GROUPS_PER_PLAYER,
  type GroupListView,
  type GroupView,
} from '../../../packages/contracts/web-groups.ts';
import type { WebProviderGroupEvent } from '../../../packages/contracts/web-provider.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { isRegistered } from '../admission/web-free-tier.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import { requirePublishedWebCharacter, webCharacterOnline } from '../characters/web-character-catalog.ts';
import { EVERY_CHARACTER } from '../characters/web-character-deletion-audit.ts';
import { deleteLiveConversation } from '../characters/web-conversation-deletion.ts';
import { isPlayerTypedName } from '../identity/web-player-accounts.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { groupEvents } from './web-group-conversation.ts';
import { readGroupSettings } from './web-group-settings.ts';
import { purgeGroupEvents, webGroupsInstalled } from './web-groups-schema.ts';

/**
 * A registered player's groups: create, rename, add and remove members, delete, list. The only writer of the group tables; nothing
 * here calls a provider, spends points or touches a private chat. What is said in a group is the turns' (turns/web-turns.ts);
 * deleting it is done here.
 *  - Who may use it is GROUP_CHAT: absent = nobody, 'testers' = a registered player whose login address is also an administrator's
 *    (web_admin_members), 'all' = every registered player. For anyone the flag leaves out the routes do not exist.
 *  - Every read and write is scoped by principal AND world; another player's group answers NOT_FOUND.
 *  - A group is never read-only: it can always be renamed and changed, and deleted unless a member is replying. Only a new turn needs
 *    two members who can chat (`requireTurn`). That is computed at every read, never stored: an offline character stays a member and
 *    counts again when it comes back, a deleted one has left the group for good.
 *  - The player's own changes keep a group at 2 to 8 members, offline ones included; only a character's deletion can leave fewer.
 */
const REQUEST_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const CHARACTER_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface GroupOwner {
  principalId: string;
  world_id: string;
}
type GroupRow = { id: string; name: string; created_at: number };

export class WebGroups {
  private readonly store: WebRuntimeStore;
  private readonly clock: Clock;
  constructor(store: WebRuntimeStore, clock: Clock) {
    this.store = store;
    this.clock = clock;
  }

  /** Whether the group routes exist for this player. False answers exactly what an unknown path answers. */
  open(principalId: string): boolean {
    if (!this.store.groupChat || !webGroupsInstalled(this.store)) return false;
    return this.store.groupChat === 'all' || this.isTester(principalId);
  }

  /** Both addresses are stored in the one normal form (identity/email-address.ts), so they compare exactly. */
  private isTester(principalId: string) {
    return (
      isRegistered(this.store, principalId) &&
      !!this.store.get(
        'SELECT 1 FROM web_player_logins l JOIN web_admin_members m ON m.email=l.email_norm WHERE l.principal_id=?',
        principalId,
      )
    );
  }

  private admit(owner: GroupOwner, access: 'live' | 'read') {
    ensure(this.open(owner.principalId), 'NOT_FOUND');
    requireWebContent(this.store, this.clock, owner.principalId, owner.world_id, access);
    ensure(isRegistered(this.store, owner.principalId), 'PLAYER_LOGIN_REQUIRED');
  }

  private name(value: unknown) {
    const name = typeof value === 'string' ? value.trim() : '';
    ensure(isPlayerTypedName(name, GROUP_NAME_MAX), 'GROUP_NAME_INVALID');
    return name;
  }

  private view(row: GroupRow): GroupView {
    const members = this.store
      .all<{ character_id: string }>(
        'SELECT character_id FROM web_group_members WHERE group_id=? ORDER BY position',
        row.id,
      )
      .map(({ character_id }) => ({
        characterId: character_id,
        available: webCharacterOnline(this.store, character_id),
      }));
    return {
      groupId: row.id,
      name: row.name,
      createdAt: row.created_at,
      members,
      canChat: members.filter((member) => member.available).length >= GROUP_MEMBERS_MIN,
    };
  }

  private find(owner: GroupOwner, groupId: string) {
    return this.store.get<GroupRow>(
      'SELECT id,name,created_at FROM web_groups WHERE id=? AND principal_id=? AND world_id=?',
      groupId,
      owner.principalId,
      owner.world_id,
    );
  }

  private owned(owner: GroupOwner, groupId: string) {
    const row = this.find(owner, groupId);
    ensure(row, 'NOT_FOUND');
    return row;
  }

  /** Whether this id is a group of the player's, one the flag lets the player have. */
  has(owner: GroupOwner, groupId: string) {
    return this.open(owner.principalId) && !!this.find(owner, groupId);
  }

  /** Whether the player may read what was said in this group; NOT_FOUND also when the flag leaves the player out. */
  requireReadable(owner: GroupOwner, groupId: string) {
    this.admit(owner, 'read');
    this.owned(owner, groupId);
  }

  /** The removals from `since` (included) until `until` (excluded), for the player's page. It does not show renames. */
  events(owner: GroupOwner, groupId: string, since: number, until: number): WebProviderGroupEvent[] {
    this.requireReadable(owner, groupId);
    return groupEvents(this.store, owner.world_id, groupId, since, until).filter(
      (event) => event.kind === 'member-removed',
    );
  }

  /** The groups, with the multiplier a turn in them is priced with now. */
  list(owner: GroupOwner): GroupListView {
    this.admit(owner, 'read');
    return {
      groups: this.store
        .all<GroupRow>(
          'SELECT id,name,created_at FROM web_groups WHERE principal_id=? AND world_id=? ORDER BY created_at,id',
          owner.principalId,
          owner.world_id,
        )
        .map((row) => this.view(row)),
      priceMultiplier: readGroupSettings(this.store).priceMultiplier,
    };
  }

  /** Writes the member list in this order, whatever it was before: positions are 0 to 7 without a gap. */
  private setMembers(groupId: string, characterIds: readonly string[]) {
    this.store.run('DELETE FROM web_group_members WHERE group_id=?', groupId);
    characterIds.forEach((characterId, position) => {
      this.store.run(
        'INSERT INTO web_group_members(group_id,character_id,position) VALUES (?,?,?)',
        groupId,
        characterId,
        position,
      );
    });
  }

  private touch(groupId: string) {
    this.store.run('UPDATE web_groups SET updated_at=max(updated_at,?) WHERE id=?', this.clock.now(), groupId);
  }

  /** Idempotent per (player, request id): a repeat answers the group it made, another body under the same id is a conflict. */
  create(
    owner: GroupOwner,
    input: { requestId: unknown; name: unknown; characterIds: unknown },
  ): { group: GroupView; duplicate: boolean } {
    const { requestId, characterIds } = input;
    ensure(typeof requestId === 'string' && REQUEST_ID.test(requestId), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      this.admit(owner, 'live');
      const name = input.name === undefined ? GROUP_DEFAULT_NAME : this.name(input.name);
      ensure(
        Array.isArray(characterIds) &&
          characterIds.length >= GROUP_MEMBERS_MIN &&
          characterIds.length <= GROUP_MEMBERS_MAX &&
          characterIds.every((id): id is string => typeof id === 'string' && CHARACTER_ID.test(id)) &&
          new Set(characterIds).size === characterIds.length,
        'GROUP_MEMBERS_INVALID',
      );
      const hash = createHash('sha256')
        .update(JSON.stringify([name, characterIds]))
        .digest('hex');
      const prior = this.store.get<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM web_groups WHERE principal_id=? AND request_id=?',
        owner.principalId,
        requestId,
      );
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return { group: this.view(this.owned(owner, prior.id)), duplicate: true };
      }
      const held = this.store.get<{ n: number }>(
        'SELECT count(*) n FROM web_groups WHERE principal_id=? AND world_id=?',
        owner.principalId,
        owner.world_id,
      )!.n;
      ensure(held < GROUPS_PER_PLAYER, 'GROUP_LIMIT_REACHED');
      for (const id of characterIds) requirePublishedWebCharacter(this.store, id);
      const id = randomUUID(),
        now = this.clock.now();
      this.store.run(
        `INSERT INTO web_groups(id,principal_id,world_id,name,request_id,request_hash,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?)`,
        id,
        owner.principalId,
        owner.world_id,
        name,
        requestId,
        hash,
        now,
        now,
      );
      this.setMembers(id, characterIds);
      return { group: this.view(this.owned(owner, id)), duplicate: false };
    });
  }

  /** The place of the next event in the group's one sequence, whichever of the two tables it goes to. */
  private nextEventSeq(groupId: string) {
    return this.store.get<{ seq: number }>(
      `SELECT coalesce(max(seq),0)+1 seq FROM (SELECT seq FROM web_group_events WHERE group_id=?
      UNION ALL SELECT seq FROM web_group_renames WHERE group_id=?)`,
      groupId,
      groupId,
    )!.seq;
  }

  /** The new name and its one event are stored together; saving the name the group already has is no event. */
  rename(owner: GroupOwner, groupId: string, value: unknown): { group: GroupView } {
    return this.store.transaction(() => {
      this.admit(owner, 'live');
      const name = this.name(value);
      const row = this.owned(owner, groupId);
      this.store.run('UPDATE web_groups SET name=? WHERE id=?', name, row.id);
      if (name !== row.name)
        this.store.run(
          'INSERT INTO web_group_renames(group_id,seq,old_name,new_name,created_at) VALUES (?,?,?,?,?)',
          row.id,
          this.nextEventSeq(row.id),
          row.name,
          name,
          this.clock.now(),
        );
      this.touch(row.id);
      return { group: this.view({ ...row, name }) };
    });
  }

  /** The new member goes last. It must be online: an unknown, offline or deleted character answers NOT_FOUND, as in `create`. */
  addMember(owner: GroupOwner, groupId: string, characterId: unknown): { group: GroupView } {
    ensure(typeof characterId === 'string' && CHARACTER_ID.test(characterId), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      this.admit(owner, 'live');
      const row = this.owned(owner, groupId);
      const members = this.view(row).members.map((member) => member.characterId);
      ensure(!members.includes(characterId), 'GROUP_MEMBER_EXISTS');
      ensure(members.length < GROUP_MEMBERS_MAX, 'GROUP_MEMBERS_FULL');
      requirePublishedWebCharacter(this.store, characterId);
      this.setMembers(row.id, [...members, characterId]);
      this.touch(row.id);
      return { group: this.view(row) };
    });
  }

  /** The removal and its one event are stored together, so a repeat (NOT_FOUND) never stores a second event. */
  removeMember(owner: GroupOwner, groupId: string, characterId: unknown): { group: GroupView } {
    ensure(typeof characterId === 'string' && CHARACTER_ID.test(characterId), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      this.admit(owner, 'live');
      const row = this.owned(owner, groupId);
      const members = this.view(row).members.map((member) => member.characterId);
      ensure(members.includes(characterId), 'NOT_FOUND');
      ensure(members.length > GROUP_MEMBERS_MIN, 'GROUP_MEMBERS_MINIMUM');
      this.setMembers(
        row.id,
        members.filter((id) => id !== characterId),
      );
      this.store.run(
        "INSERT INTO web_group_events(group_id,seq,kind,character_id,created_at) VALUES (?,?,'member-removed',?,?)",
        row.id,
        this.nextEventSeq(row.id),
        characterId,
        this.clock.now(),
      );
      this.touch(row.id);
      return { group: this.view(row) };
    });
  }

  /** The gate of a new turn: the members who can chat, or GROUP_CHAT_NEEDS_MEMBERS while there are fewer than two. */
  requireTurn(owner: GroupOwner, groupId: string): string[] {
    this.admit(owner, 'live');
    const group = this.view(this.owned(owner, groupId));
    ensure(group.canChat, 'GROUP_CHAT_NEEDS_MEMBERS');
    return group.members.filter((member) => member.available).map((member) => member.characterId);
  }

  /**
   * The group, everything said in it and every member's memory of it; the voice objects are erased by the alarm sweep. Refused while
   * a member is replying (CONVERSATION_DELETE_BUSY), as for any conversation.
   */
  delete(owner: GroupOwner, groupId: string): { deleted: true } {
    return this.store.transaction(() => {
      this.admit(owner, 'read');
      const row = this.owned(owner, groupId);
      // A group nobody has spoken in yet has no conversation.
      if (this.store.get('SELECT 1 FROM conversations WHERE world_id=? AND id=?', owner.world_id, row.id))
        deleteLiveConversation(this.store, this.clock, {
          principalId: owner.principalId,
          worldId: owner.world_id,
          conversationId: row.id,
          characterId: EVERY_CHARACTER,
        });
      purgeGroupEvents(this.store, row.id);
      this.store.run('DELETE FROM web_group_members WHERE group_id=?', row.id);
      this.store.run('DELETE FROM web_groups WHERE id=?', row.id);
      return { deleted: true };
    });
  }
}
