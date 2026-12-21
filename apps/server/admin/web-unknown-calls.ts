import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';
import type { UnknownLedger } from '../budget/web-unknown-bill.ts';
import { PAID_CALL_LEDGERS } from './web-paid-call-ledgers.ts';
import { consoleLedgers } from '../characters/web-console-ledgers.ts';

/**
 * 「未确认的调用」. A provider call whose result is not known (the request may have been sent and nothing was seen
 * coming back) keeps its money HELD, is never retried and is never released automatically. This module lets the OWNER settle one
 * after checking the provider's bill: at the held amount, or at a lower amount he reads from the bill. Nothing here runs by itself.
 *
 * Installed by an idempotent, digest-checked runtime step (like the clip-takes tables): no numbered migration, `expected-migrations`
 * is unchanged. STOP code: WEB_UNKNOWN_CALLS_SCHEMA_MISMATCH.
 *
 *  - web_unknown_codes: why a call became UNKNOWN (a fixed upper-case code, never content), noted when it happens.
 *  - web_unknown_resolutions: one immutable row per settlement (the short code, held and settled micros, who, when). Never an id,
 *    an email, a nickname, an IP hash or message content.
 */
const statements = [
  `CREATE TABLE web_unknown_codes(ref TEXT PRIMARY KEY CHECK(length(ref)=10),code TEXT NOT NULL CHECK(code GLOB '[A-Z]*' AND length(code)<=64),
    noted_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE web_unknown_resolutions(ref TEXT PRIMARY KEY CHECK(length(ref)=10),held_micros INTEGER NOT NULL CHECK(held_micros>0),
    settled_micros INTEGER NOT NULL CHECK(settled_micros>=0 AND settled_micros<=held_micros),
    member_id TEXT NOT NULL,resolved_at INTEGER NOT NULL) STRICT`,
  `CREATE TRIGGER web_unknown_resolutions_no_update BEFORE UPDATE ON web_unknown_resolutions
    BEGIN SELECT RAISE(ABORT,'WEB_UNKNOWN_RESOLUTION_IMMUTABLE'); END`,
  `CREATE TRIGGER web_unknown_resolutions_no_delete BEFORE DELETE ON web_unknown_resolutions
    BEGIN SELECT RAISE(ABORT,'WEB_UNKNOWN_RESOLUTION_IMMUTABLE'); END`,
];

export const UNKNOWN_CALLS_SCHEMA = defineStep({
  marker: 'web_unknown_calls_schema',
  markerDdl:
    'CREATE TABLE web_unknown_calls_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_UNKNOWN_CALLS_SCHEMA_MISMATCH',
  statements,
});
export function installWebUnknownCalls(store: BusinessStore) {
  applyStep(store, UNKNOWN_CALLS_SCHEMA);
}
export const webUnknownCallsInstalled = (store: BusinessStore) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_unknown_calls_schema'");

/** A short code the owner can read out loud: derived from the call's key by a one-way hash, it identifies nothing outside this database. */
export const unknownCallRef = (key: { operationId: string; phase: string; ordinal: number }) =>
  createHash('sha256')
    .update(`unknown-call:${key.operationId}:${key.phase}:${key.ordinal}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
/** The same short code for a call of a console ledger (see UnknownLedger), from its source and primary key. */
export const consoleCallRef = (source: string, key: readonly unknown[]) =>
  createHash('sha256')
    .update(`unknown-call:${source}:${JSON.stringify(key)}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
/** `U-XXXXX-XXXXX`: what the page shows and what the owner types back. */
export const unknownCallCode = (ref: string) => `U-${ref.slice(0, 5)}-${ref.slice(5)}`;
export const parseUnknownCallCode = (code: unknown) => {
  const match = typeof code === 'string' ? /^U-([0-9A-F]{5})-([0-9A-F]{5})$/.exec(code) : null;
  ensure(match, 'INVALID_REQUEST');
  return match[1]! + match[2]!;
};

/** Called when a call becomes UNKNOWN; a fixed code only. Never throws (it is a note, not part of the money path). */
export function noteUnknownCode(
  store: BusinessStore,
  key: { operationId: string; phase: string; ordinal: number },
  code: string,
  now: number,
) {
  noteUnknownRef(store, unknownCallRef(key), code, now);
}
/** The same note, for a call already named by its short code. */
export function noteUnknownRef(store: BusinessStore, ref: string, code: string, now: number) {
  try {
    if (!webUnknownCallsInstalled(store) || !/^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return;
    store.run('INSERT OR IGNORE INTO web_unknown_codes(ref,code,noted_at) VALUES (?,?,?)', ref, code, now);
  } catch {
    /* a note */
  }
}

export type { UnknownCallRow, UnknownCallsView } from '../../../packages/contracts/web-system.ts';
import type { UnknownCallRow, UnknownCallsView } from '../../../packages/contracts/web-system.ts';
type Attempt = {
  operation_id: string;
  phase: 'draft' | 'review' | 'speech';
  ordinal: number;
  provider: string;
  model: string;
  held_micros: number;
  sent_at: number;
  http_status: unknown;
  error_type: unknown;
};
/** The two values of a stored receipt that name the provider's answer, checked again on the way out. */
export const answerStatus = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;
export const answerType = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : '';
const has = (store: BusinessStore, name: string) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);

export function unknownAttempts(store: BusinessStore): Attempt[] {
  if (!has(store, 'web_provider_attempts')) return [];
  return store.all<Attempt>(
    `SELECT operation_id,phase,ordinal,provider,model,held_micros,sent_at,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json,'$.httpStatus') END http_status,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json,'$.errorType') END error_type
    FROM web_provider_attempts
    WHERE state='unknown' ORDER BY sent_at,operation_id,phase,ordinal`,
  );
}

/** An UNKNOWN row of a console ledger that holds the owner's money (a call on the owner's own key holds none and is not listed). */
export type ConsoleUnknown = {
  ref: string;
  ledger: UnknownLedger<Record<string, unknown>>;
  key: SQLInputValue[];
  row: Record<string, unknown> & { model: string; held_micros: number; created_at: number };
};
export function consoleUnknownCalls(store: BusinessStore): ConsoleUnknown[] {
  const ledgers: UnknownLedger<Record<string, unknown>>[] = [
    ...consoleLedgers(store),
    ...(PAID_CALL_LEDGERS as readonly UnknownLedger<Record<string, unknown>>[]),
  ];
  return ledgers.flatMap((ledger) =>
    has(store, ledger.table)
      ? store
          .all<ConsoleUnknown['row']>(`SELECT * FROM ${ledger.table} WHERE state='unknown' ORDER BY created_at`)
          .filter((row) => ledger.holder(row) !== null)
          .map((row) => {
            const key = ledger.key.map((column) => row[column] as SQLInputValue);
            return { ref: consoleCallRef(ledger.source, key), ledger, key, row };
          })
      : [],
  );
}

export function readUnknownCalls(store: BusinessStore, now: number): UnknownCallsView {
  const codes = webUnknownCallsInstalled(store)
    ? new Map(
        store.all<{ ref: string; code: string }>('SELECT ref,code FROM web_unknown_codes').map((r) => [r.ref, r.code]),
      )
    : new Map<string, string>();
  const live = unknownAttempts(store).map((a): UnknownCallRow & { at: number } => {
    const ref = unknownCallRef({ operationId: a.operation_id, phase: a.phase, ordinal: a.ordinal });
    return {
      code: unknownCallCode(ref),
      source: 'live',
      provider: a.provider,
      model: a.model,
      stage: a.phase,
      heldMicros: a.held_micros,
      ageMs: Math.max(0, now - a.sent_at),
      errorCode: codes.get(ref) ?? 'NOT_RECORDED',
      httpStatus: answerStatus(a.http_status),
      errorType: answerType(a.error_type),
      at: a.sent_at,
    };
  });
  // A console call has no answer of its own on record: its row keeps only what it held, when it was made and, for a paid-call
  // executor, its cause. A co-creation call shows no model either.
  const console_ = consoleUnknownCalls(store).map(({ ref, ledger, row }): UnknownCallRow & { at: number } => ({
    code: unknownCallCode(ref),
    source: ledger.source,
    provider: ledger.provider(row),
    model: ledger.hideModel ? '' : row.model,
    stage: ledger.stage(row),
    heldMicros: row.held_micros,
    ageMs: Math.max(0, now - row.created_at),
    errorCode: ledger.cause?.(row) ?? codes.get(ref) ?? 'NOT_RECORDED',
    httpStatus: null,
    errorType: '',
    at: row.created_at,
  }));
  // Oldest first, live and console together (a stable sort keeps the live calls' own order).
  const calls = [...live, ...console_].sort((a, b) => a.at - b.at).map(({ at: _at, ...call }) => call);
  return {
    calls,
    other: {
      embed: has(store, 'web_embed_attempts')
        ? (store.get<{ n: number }>("SELECT count(*) n FROM web_embed_attempts WHERE state='unknown'")?.n ?? 0)
        : 0,
    },
    resolved: webUnknownCallsInstalled(store)
      ? (store.get<{ n: number }>('SELECT count(*) n FROM web_unknown_resolutions')?.n ?? 0)
      : 0,
  };
}

/**
 * The call a short code names, or null: a live attempt or a console row. The code is derived, so it is looked up among the UNKNOWN
 * calls only.
 */
export function findUnknownCall(
  store: BusinessStore,
  ref: string,
): { live: Attempt; console?: undefined } | { live?: undefined; console: ConsoleUnknown } | null {
  const live = unknownAttempts(store).find(
    (a) => unknownCallRef({ operationId: a.operation_id, phase: a.phase, ordinal: a.ordinal }) === ref,
  );
  if (live) return { live };
  const console_ = consoleUnknownCalls(store).find((c) => c.ref === ref);
  return console_ ? { console: console_ } : null;
}
