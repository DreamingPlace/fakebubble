import { GROUP_MEMBERS_MAX } from '../../../packages/contracts/web-groups.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { applyStep, defineStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The owner's numbers for group chat: what a turn costs and how many characters answer it. ONE row; no row means the defaults. It
 * holds the numbers, who set them and when: no player data, no content. A digest-checked runtime step (no numbered migration).
 *
 *   priceMultiplier   a group turn costs the private price of the same turn times this. 0.1 to 10 in steps of 0.1, stored in tenths
 *   maxSpeakers       the most characters that answer one turn. A turn never has more speakers than the group has members who can
 *                     chat; that cap depends on the group, so it belongs to whoever picks the speakers
 *   speakerWeights    how likely 1, 2, ... maxSpeakers characters answer, in whole percent: one per count, 100 together
 *
 * MARKER `web_group_settings_schema`, STOP code WEB_GROUP_SETTINGS_SCHEMA_MISMATCH: one of the step's own names exists without the
 * marker, the marker holds another digest, or the stored table is not the statement below. Exactly the step's own names.
 */
const TABLE = 'web_group_settings';
const MARKER = 'web_group_settings_schema';
export const GROUP_SETTINGS_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUP_SETTINGS_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${TABLE}(id INTEGER PRIMARY KEY CHECK(id=1),
    price_multiplier_tenths INTEGER NOT NULL CHECK(price_multiplier_tenths BETWEEN 1 AND 100),
    max_speakers INTEGER NOT NULL CHECK(max_speakers BETWEEN 1 AND 8),
    speaker_weights_json TEXT NOT NULL CHECK(json_valid(speaker_weights_json)),
    changed_by TEXT NOT NULL,changed_at INTEGER NOT NULL) STRICT`,
  ],
});

export interface GroupSettings {
  priceMultiplier: number;
  maxSpeakers: number;
  speakerWeights: number[];
}
const DEFAULTS: GroupSettings = { priceMultiplier: 2, maxSpeakers: 3, speakerWeights: [45, 40, 15] };

export function installWebGroupSettings(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>) {
  applyStep(store, GROUP_SETTINGS_SCHEMA, { storedStatements: true });
}

const whole = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** The one validation: anything out of range, or weights that do not match the maximum, is GROUP_SETTINGS_INVALID. */
export function parseGroupSettings(input: Record<keyof GroupSettings, unknown>): GroupSettings {
  const { priceMultiplier, maxSpeakers, speakerWeights } = input;
  const tenths = typeof priceMultiplier === 'number' ? Math.round(priceMultiplier * 10) : NaN;
  ensure(whole(tenths, 1, 100) && tenths / 10 === priceMultiplier, 'GROUP_SETTINGS_INVALID');
  ensure(whole(maxSpeakers, 1, GROUP_MEMBERS_MAX), 'GROUP_SETTINGS_INVALID');
  ensure(
    Array.isArray(speakerWeights) &&
      speakerWeights.length === maxSpeakers &&
      speakerWeights.every((weight): weight is number => whole(weight, 0, 100)) &&
      speakerWeights.reduce((sum, weight) => sum + weight, 0) === 100,
    'GROUP_SETTINGS_INVALID',
  );
  return { priceMultiplier: tenths / 10, maxSpeakers, speakerWeights: [...speakerWeights] };
}

export function readGroupSettings(store: Pick<BusinessStore, 'get'>): GroupSettings {
  const row = store.get<{ price_multiplier_tenths: number; max_speakers: number; speaker_weights_json: string }>(
    `SELECT price_multiplier_tenths,max_speakers,speaker_weights_json FROM ${TABLE} WHERE id=1`,
  );
  if (!row) return { ...DEFAULTS, speakerWeights: [...DEFAULTS.speakerWeights] };
  return parseGroupSettings({
    priceMultiplier: row.price_multiplier_tenths / 10,
    maxSpeakers: row.max_speakers,
    speakerWeights: JSON.parse(row.speaker_weights_json),
  });
}

export function writeGroupSettings(
  store: Pick<BusinessStore, 'run'>,
  now: number,
  adminId: string,
  settings: GroupSettings,
) {
  store.run(
    `INSERT INTO ${TABLE}(id,price_multiplier_tenths,max_speakers,speaker_weights_json,changed_by,changed_at) VALUES (1,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET price_multiplier_tenths=excluded.price_multiplier_tenths,max_speakers=excluded.max_speakers,
      speaker_weights_json=excluded.speaker_weights_json,changed_by=excluded.changed_by,changed_at=excluded.changed_at`,
    Math.round(settings.priceMultiplier * 10),
    settings.maxSpeakers,
    JSON.stringify(settings.speakerWeights),
    adminId,
    now,
  );
}
