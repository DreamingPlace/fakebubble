import { applyStep, defineStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * A registered player's own groups, a digest-checked runtime step (no numbered migration). Installed at every business-object
 * start whatever GROUP_CHAT says, so turning the flag on needs no schema change. An older Worker starts
 * with the tables there, but it does not know them: its audits refuse to purge a player who has a group (nothing is lost, see
 * docs/DEPLOYMENT.md).
 *
 *   web_groups          the group: its owner (principal + world), the name the player typed, and the create request that made it
 *                       (a repeat of the request answers the same group)
 *   web_group_members   which characters are in it, in the order the player picked them. No world_id: a member belongs to its
 *                       group, and the foreign key keeps a member from outliving it, so members are deleted first.
 *
 * The step's MARKER is `web_groups_schema` (version 1 + the sha256 of the statements). STOP code: WEB_GROUPS_SCHEMA_MISMATCH - one
 * of the step's own names exists without the marker, the marker holds another digest, or a stored statement is not the one below.
 * Name guard: exactly the step's own names. The prototype's `group_*` tables are another feature and are never read or written here.
 */
const GROUPS = 'web_groups';
const MEMBERS = 'web_group_members';
const MARKER = 'web_groups_schema';
const statements = [
  `CREATE TABLE ${GROUPS}(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,world_id TEXT NOT NULL,name TEXT NOT NULL,
    request_id TEXT NOT NULL,request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
    created_at INTEGER NOT NULL CHECK(created_at>=0),updated_at INTEGER NOT NULL CHECK(updated_at>=created_at),
    UNIQUE(principal_id,request_id)) STRICT`,
  `CREATE INDEX web_groups_world ON ${GROUPS}(world_id)`,
  `CREATE TABLE ${MEMBERS}(group_id TEXT NOT NULL REFERENCES ${GROUPS}(id),character_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 7),
    PRIMARY KEY(group_id,character_id),UNIQUE(group_id,position)) STRICT`,
  `CREATE INDEX web_group_members_character ON ${MEMBERS}(character_id)`,
];
export const GROUPS_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUPS_SCHEMA_MISMATCH',
  statements,
});

/**
 * The members the player removed, in a step of its own (an installed step's DDL never changes). `seq` orders everything that
 * happened in the group: the renames below count in the same sequence. The row names the character and holds no text: the page
 * words it. Reached only through its group, so it is deleted before it. MARKER `web_group_events_schema`,
 * STOP code WEB_GROUP_EVENTS_SCHEMA_MISMATCH, exact names as above.
 */
const EVENTS = 'web_group_events';
const EVENTS_MARKER = 'web_group_events_schema';
export const GROUP_EVENTS_SCHEMA = defineStep({
  marker: EVENTS_MARKER,
  markerDdl: `CREATE TABLE ${EVENTS_MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUP_EVENTS_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${EVENTS}(group_id TEXT NOT NULL REFERENCES ${GROUPS}(id),seq INTEGER NOT NULL CHECK(seq>=1),
    kind TEXT NOT NULL CHECK(kind IN ('member-removed')),character_id TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK(created_at>=0),PRIMARY KEY(group_id,seq)) STRICT`,
  ],
});

/**
 * The times the player renamed a group. A table of its own, because the `kind` the events table allows is part of an installed
 * step's DDL. Both names are text the player typed, so a row goes with its group, which the foreign key enforces. `seq` continues
 * the group's one sequence with the removals. MARKER `web_group_renames_schema`, STOP code WEB_GROUP_RENAMES_SCHEMA_MISMATCH,
 * exactly the step's own two names.
 */
const RENAMES = 'web_group_renames';
const RENAMES_MARKER = 'web_group_renames_schema';
export const GROUP_RENAMES_SCHEMA = defineStep({
  marker: RENAMES_MARKER,
  markerDdl: `CREATE TABLE ${RENAMES_MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUP_RENAMES_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${RENAMES}(group_id TEXT NOT NULL REFERENCES ${GROUPS}(id),seq INTEGER NOT NULL CHECK(seq>=1),
    old_name TEXT NOT NULL,new_name TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK(created_at>=0),PRIMARY KEY(group_id,seq)) STRICT`,
  ],
});

/** The three steps have run: each needs the one before it, so the last marker answers for all. */
export const webGroupsInstalled = (store: Pick<BusinessStore, 'has'>) => store.has(RENAMES_MARKER, 'table');

/** Installs the step when it has not run and checks it either way. Idempotent. */
export function installWebGroups(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction' | 'has'>) {
  applyStep(store, GROUPS_SCHEMA, { storedStatements: true });
}

/** Installs the events step when it has not run and checks it either way. Idempotent; it references the groups, so it runs after them. */
export function installWebGroupEvents(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction' | 'has'>) {
  applyStep(store, GROUP_EVENTS_SCHEMA, { storedStatements: true });
}

/** Installs the renames step when it has not run and checks it either way. Idempotent; it runs after the events step. */
export function installWebGroupRenames(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction' | 'has'>) {
  applyStep(store, GROUP_RENAMES_SCHEMA, { storedStatements: true });
}

/** What happened in one group, gone with everything said in it. */
export function purgeGroupEvents(store: Pick<BusinessStore, 'run' | 'has'>, groupId: string) {
  if (!webGroupsInstalled(store)) return;
  for (const table of [EVENTS, RENAMES]) store.run(`DELETE FROM ${table} WHERE group_id=?`, groupId);
}

/** Every group of the world goes with the player (an expired guest, an inactive account, 删除我的账号). */
export function purgeGroupsWorld(store: Pick<BusinessStore, 'get' | 'run' | 'has'>, worldId: string) {
  if (!webGroupsInstalled(store)) return;
  for (const table of [EVENTS, RENAMES, MEMBERS])
    store.run(`DELETE FROM ${table} WHERE group_id IN (SELECT id FROM ${GROUPS} WHERE world_id=?)`, worldId);
  store.run(`DELETE FROM ${GROUPS} WHERE world_id=?`, worldId);
}

/**
 * A deleted character leaves every group without an event, and the events that name it go too: nothing can say who it was any more.
 * The groups stay, and so do their renames, which name no character.
 */
export function purgeGroupsCharacter(store: Pick<BusinessStore, 'get' | 'run' | 'has'>, characterId: string) {
  if (!webGroupsInstalled(store)) return;
  for (const table of [EVENTS, MEMBERS]) store.run(`DELETE FROM ${table} WHERE character_id=?`, characterId);
}
