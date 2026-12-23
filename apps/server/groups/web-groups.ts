import { createHash, randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { isRegistered } from '../admission/web-free-tier.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import { requirePublishedWebCharacter, webCharacterOnline } from '../characters/web-character-catalog.ts';
import { EVERY_CHARACTER } from '../characters/web-character-deletion-audit.ts';
import { deleteLiveConversation } from '../characters/web-conversation-deletion.ts';
import { isPlayerTypedName, PLAYER_LIMITS } from '../identity/web-player-accounts.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { webGroupsInstalled } from './web-groups-schema.ts';

/**
 * A registered player's groups: create, rename, delete, list. The only writer of the group tables; nothing here calls a provider,
 * spends points or touches a private chat. What is said in a group is the turns' (turns/web-turns.ts); deleting it is done here.
 *  - Who may use it is GROUP_CHAT: absent = nobody, 'testers' = a registered player whose login address is also an administrator's
 *    (web_admin_members), 'all' = every registered player. For anyone the flag leaves out the routes do not exist.
 *  - Every read and write is scoped by principal AND world; another player's group answers NOT_FOUND.
 *  - A group is read-only while fewer than two of its members can chat. That is computed at every read, never stored: an offline
 *    character that comes back counts again, a deleted one has left the group for good. A read-only group can be listed and
 *    deleted, and still takes one of the player's places. Its messages stay readable; it takes no new bubble.
 */
export const GROUPS_PER_PLAYER = 6;
export const GROUP_MEMBERS_MIN = 2;
export const GROUP_MEMBERS_MAX = 8;
const REQUEST_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const CHARACTER_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface GroupOwner {
  principalId: string;
  world_id: string;
}
export interface GroupView {
  groupId: string;
  name: string;
  createdAt: number;
  members: { characterId: string; available: boolean }[];
  readOnly: boolean;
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
    ensure(isPlayerTypedName(name, PLAYER_LIMITS.nicknameMax), 'GROUP_NAME_INVALID');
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
      readOnly: members.filter((member) => member.available).length < GROUP_MEMBERS_MIN,
    };
  }

  private owned(owner: GroupOwner, groupId: string) {
    const row = this.store.get<GroupRow>(
      'SELECT id,name,created_at FROM web_groups WHERE id=? AND principal_id=? AND world_id=?',
      groupId,
      owner.principalId,
      owner.world_id,
    );
    ensure(row, 'NOT_FOUND');
    return row;
  }

  /** The members of a group that is about to be spoken in, and those who can answer now (never fewer than two). */
  cast(owner: GroupOwner, groupId: string): { memberIds: string[]; availableIds: string[] } {
    this.admit(owner, 'live');
    const { members, readOnly } = this.view(this.owned(owner, groupId));
    ensure(!readOnly, 'GROUP_READ_ONLY');
    return {
      memberIds: members.map((member) => member.characterId),
      availableIds: members.filter((member) => member.available).map((member) => member.characterId),
    };
  }

  /** Whether the player may read what was said in this group; NOT_FOUND also when the flag leaves the player out. */
  requireReadable(owner: GroupOwner, groupId: string) {
    this.admit(owner, 'read');
    this.owned(owner, groupId);
  }

  list(owner: GroupOwner): { groups: GroupView[] } {
    this.admit(owner, 'read');
    return {
      groups: this.store
        .all<GroupRow>(
          'SELECT id,name,created_at FROM web_groups WHERE principal_id=? AND world_id=? ORDER BY created_at,id',
          owner.principalId,
          owner.world_id,
        )
        .map((row) => this.view(row)),
    };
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
      const name = this.name(input.name);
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
      characterIds.forEach((characterId, position) => {
        this.store.run(
          'INSERT INTO web_group_members(group_id,character_id,position) VALUES (?,?,?)',
          id,
          characterId,
          position,
        );
      });
      return { group: this.view(this.owned(owner, id)), duplicate: false };
    });
  }

  rename(owner: GroupOwner, groupId: string, value: unknown): { group: GroupView } {
    return this.store.transaction(() => {
      this.admit(owner, 'live');
      const name = this.name(value);
      const row = this.owned(owner, groupId);
      ensure(!this.view(row).readOnly, 'GROUP_READ_ONLY');
      this.store.run(
        'UPDATE web_groups SET name=?,updated_at=max(updated_at,?) WHERE id=?',
        name,
        this.clock.now(),
        row.id,
      );
      return { group: this.view({ ...row, name }) };
    });
  }

  /**
   * The group, everything said in it and every member's memory of it; the voice objects are erased by the alarm sweep. Refused while
   * a reply is being made (CONVERSATION_DELETE_BUSY), as for any conversation.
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
      this.store.run('DELETE FROM web_group_members WHERE group_id=?', row.id);
      this.store.run('DELETE FROM web_groups WHERE id=?', row.id);
      return { deleted: true };
    });
  }
}
