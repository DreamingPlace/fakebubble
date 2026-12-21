import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { consoleCallRef, noteUnknownCode, noteUnknownRef } from '../admin/web-unknown-calls.ts';
import { settleUnknownBill } from './web-unknown-bill.ts';
import { NOT_RESERVED } from './web-paid-call.ts';

/**
 * An UNKNOWN provider call keeps its MONEY (held_micros stays held until the owner checks the bill) but it does not keep
 * its RUNNING-SLOT ticket. The ticket (web_external_budgets.reserved) bounds concurrent calls; holding it on
 * an UNKNOWN call would permanently reduce capacity without protecting any additional money.
 *
 * A row that went UNKNOWN carries this marker in usage_json (an unknown row has no usage yet), so the ticket is freed exactly
 * once, however the row got there, and a legacy UNKNOWN row (no marker) is recognised and freed by healLegacyUnknownTickets.
 * The console's own ledgers (预演, 审核对比, 多轮预演) follow the same rule through `TicketLedger` below.
 */
export const TICKET_FREED = '{"ticketFreed":true}';

/** One running slot: a row of web_external_budgets. */
export interface Ticket {
  provider: string;
  stage: 'text' | 'audio';
  phase: string;
}
/** Give one running-slot ticket back. Never below zero. */
export function freeTicket(store: BusinessStore, ticket: Ticket) {
  store.run(
    `UPDATE web_external_budgets SET reserved=reserved-1 WHERE provider=? AND stage=? AND phase=? AND reserved>0`,
    ticket.provider,
    ticket.stage,
    ticket.phase,
  );
}

type Selector = { operationId: string; stage?: 'text' | 'audio'; phase?: string; ordinal?: number };

/** sent -> unknown for the matching rows, freeing each ticket. Returns how many rows changed. */
export function markExternalAttemptsUnknown(store: BusinessStore, selector: Selector): number {
  const rows = store.all<{ stage: 'text' | 'audio'; phase: string; ordinal: number; provider: string }>(
    `SELECT stage,phase,ordinal,provider FROM web_external_attempts
    WHERE operation_id=? AND dispatch_state='sent'
      ${selector.stage === undefined ? '' : 'AND stage=?'}
      ${selector.phase === undefined ? '' : 'AND phase=?'}
      ${selector.ordinal === undefined ? '' : 'AND ordinal=?'}`,
    selector.operationId,
    ...(selector.stage === undefined ? [] : [selector.stage]),
    ...(selector.phase === undefined ? [] : [selector.phase]),
    ...(selector.ordinal === undefined ? [] : [selector.ordinal]),
  );
  let changed = 0;
  for (const row of rows) {
    const updated = store.run(
      `UPDATE web_external_attempts SET dispatch_state='unknown',usage_json=?
      WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='sent'`,
      TICKET_FREED,
      selector.operationId,
      row.stage,
      row.phase,
      row.ordinal,
    ).changes;
    if (updated === 1) {
      freeTicket(store, row);
      changed++;
    }
  }
  return changed;
}

/** UNKNOWN rows written without the marker still hold a ticket: free each once. Cheap (indexed by state); safe to repeat. */
export function healLegacyUnknownTickets(store: BusinessStore): number {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_external_attempts'")) return 0;
  const rows = store.all<{
    operation_id: string;
    stage: 'text' | 'audio';
    phase: string;
    ordinal: number;
    provider: string;
  }>(
    "SELECT operation_id,stage,phase,ordinal,provider FROM web_external_attempts WHERE dispatch_state='unknown' AND usage_json IS NULL LIMIT 500",
  );
  for (const row of rows) {
    const updated = store.run(
      `UPDATE web_external_attempts SET usage_json=?
      WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='unknown' AND usage_json IS NULL`,
      TICKET_FREED,
      row.operation_id,
      row.stage,
      row.phase,
      row.ordinal,
    ).changes;
    if (updated === 1) freeTicket(store, row);
  }
  return rows.length;
}

/**
 * A ledger of the console's own paid calls that takes a running-slot ticket per call (预演, 审核对比, 多轮预演). Its rows move
 * intent -> sent -> unknown | known; an UNKNOWN row gives its ticket back once and carries TICKET_FREED in `marker`. A row whose
 * shared reserve certainly reserved nothing goes intent -> known at once (`recordNotReserved`).
 */
export interface TicketLedger<Row> {
  /** Which console ledger this is (a fixed word, for the log line and the owner's list). */
  source: 'preview' | 'compare' | 'rehearsal';
  /** A fixed table name in the ledger's own code. */
  table: string;
  /** The table's primary-key columns. */
  key: readonly string[];
  /**
   * A nullable column that an UNKNOWN row never uses otherwise, that no CHECK or trigger forbids writing while the row is unknown,
   * and that no erase clears; recording the bill overwrites it.
   */
  marker: string;
  /**
   * The ticket the row took, or null when it took none (a call on the owner's own key: then it took no local hold and nothing in
   * the shared budget either). The ticket's provider is also the provider of the row's local hold.
   */
  ticket(row: Row): Ticket | null;
  /** The provider the call went to (a fixed word). */
  provider(row: Row): string;
  /** The stage the owner's list shows. */
  stage(row: Row): 'draft' | 'review' | 'judge';
  /** The ledger's code for a row that must be a known bill and is not one. */
  unconfirmed: string;
}
const identifier = /^[a-z][a-z0-9_]*$/;
function checked<Row>(ledger: TicketLedger<Row>) {
  if (![ledger.table, ledger.marker, ...ledger.key].every((name) => identifier.test(name)))
    throw new Error('WEB_TICKET_LEDGER_INVALID');
  return ledger;
}

/** The row went UNKNOWN and already gave its ticket back: recording its bill later must not give it back again. */
export const ticketFreed = <Row>(ledger: TicketLedger<Row>, row: Row) => {
  const fields = row as Record<string, unknown>;
  return fields.state === 'unknown' && fields[ledger.marker] === TICKET_FREED;
};

/** The values of the row's primary key, in the ledger's key order. */
const keyOf = <Row>(ledger: TicketLedger<Row>, row: Row) =>
  ledger.key.map((column) => (row as Record<string, unknown>)[column] as SQLInputValue);
/** The ledger's row with these primary-key values (in the ledger's key order), or undefined. */
export function ledgerRow<Row>(store: BusinessStore, ledger: TicketLedger<Row>, key: readonly SQLInputValue[]) {
  const { table, key: columns } = checked(ledger);
  return store.get<Row>(`SELECT * FROM ${table} WHERE ${columns.map((column) => `${column}=?`).join(' AND ')}`, ...key);
}
/** The short code (see unknownCallCode) the owner's list shows for a console call. */
export const consoleRef = <Row>(ledger: TicketLedger<Row>, row: Row) =>
  consoleCallRef(ledger.source, keyOf(ledger, row));

/**
 * intent/sent -> unknown for the rows `where` selects (fixed SQL of the ledger's own code, with `args` bound). Each row that took
 * a ticket gives it back once and is marked; a row that took none is only moved. The money stays held. Each row that moved writes
 * one log line (source, provider, stage and `cause`, a fixed code: never an id or content) and notes `cause` for the owner's list.
 * Returns how many moved.
 */
export function markUnknownFreeingTickets<Row>(
  store: BusinessStore,
  ledger: TicketLedger<Row>,
  cause: { code: string; now: number },
  where: string,
  ...args: SQLInputValue[]
): number {
  const { table, key, marker } = checked(ledger);
  return store.transaction(() => {
    let moved = 0;
    for (const row of store.all<Row>(
      `SELECT * FROM ${table} WHERE state IN ('intent','sent') AND (${where})`,
      ...args,
    )) {
      const ticket = ledger.ticket(row);
      const fields = row as Record<string, unknown>;
      const changed = store.run(
        `UPDATE ${table} SET state='unknown'${ticket ? `,${marker}=?` : ''}
        WHERE ${key.map((column) => `${column}=?`).join(' AND ')} AND state IN ('intent','sent')`,
        ...(ticket ? [TICKET_FREED] : []),
        ...key.map((column) => fields[column] as SQLInputValue),
      ).changes;
      if (changed !== 1) continue;
      moved++;
      if (ticket) freeTicket(store, ticket);
      noteUnknownRef(store, consoleRef(ledger, row), cause.code, cause.now);
      console.log(
        JSON.stringify({
          event: 'web_console_call_unknown',
          source: ledger.source,
          provider: ledger.provider(row),
          phase: ledger.stage(row),
          code: cause.code,
        }),
      );
    }
    return moved;
  });
}

/**
 * 已按账单核对 for a console call, exactly as for a live call (WebProviderOffline.reconcileUnknown): the owner checked the
 * provider's bill and settles the UNKNOWN row at `settled` (0 to the held amount). In one transaction the row becomes a known failed
 * bill with the reconciled receipt, the local hold goes to spent at that amount, and a ticket still held (a row that went UNKNOWN
 * before the marker existed and was not healed yet) is given back. The shared budget is settled afterwards by `settleShared`.
 */
export function reconcileUnknownCall<Row extends { held_micros: number }>(
  store: BusinessStore,
  ledger: TicketLedger<Row>,
  key: readonly SQLInputValue[],
  settled: number,
  now: number,
) {
  const { table, key: columns, marker } = checked(ledger);
  const where = columns.map((column) => `${column}=?`).join(' AND ');
  return store.transaction(() => {
    const row = ledgerRow(store, ledger, key);
    ensure(row && (row as Record<string, unknown>).state === 'unknown', 'WEB_PROVIDER_ATTEMPT_STALE');
    const ticket = ledger.ticket(row);
    // A call on the owner's own key holds nothing of the owner's: there is no bill to check.
    ensure(ticket, 'WEB_PROVIDER_ATTEMPT_STALE');
    settleUnknownBill(
      store,
      {
        table,
        where,
        key,
        also: `${marker}=NULL,`,
        provider: ticket.provider,
        heldMicros: row.held_micros,
      },
      settled,
      now,
    );
    if (!ticketFreed(ledger, row)) freeTicket(store, ticket);
    return {
      heldMicros: row.held_micros,
      settledMicros: settled,
      provider: ticket.provider,
    };
  });
}

/**
 * Settle a known bill of a console ledger in the shared budget, once: the flag is set only after the budget accepted it. A row that
 * took no ticket (the owner's own key) was never in the shared budget and is settled by definition.
 */
export async function settleShared<Row>(
  store: BusinessStore,
  ledger: TicketLedger<Row>,
  row: Row,
  settle: (id: string, fingerprint: string, micros: number, receipt: unknown) => void | Promise<void>,
) {
  const { table, key } = checked(ledger);
  const fields = row as Record<string, unknown>;
  if (fields.shared_settled) return;
  ensure(
    fields.state === 'known' && fields.charged_micros !== null && fields.receipt_json !== null,
    ledger.unconfirmed,
  );
  if (ledger.ticket(row))
    await settle(
      fields.budget_id as string,
      fields.fingerprint as string,
      fields.charged_micros as number,
      JSON.parse(fields.receipt_json as string),
    );
  store.run(
    `UPDATE ${table} SET shared_settled=1 WHERE ${key.map((column) => `${column}=?`).join(' AND ')} AND state='known'`,
    ...keyOf(ledger, row),
  );
}

/**
 * The receipt of a call whose shared reservation certainly did not happen. It is not a provider receipt: it carries no usage and no
 * request id, only the refusal's code, so no reader can take it for a provider's bill.
 */
const notReservedReceipt = (code: string) => JSON.stringify({ notReserved: code });
/** The refusal's code when `receiptJson` is the receipt of a call that was never reserved (see `recordNotReserved`), else null. */
export function notReservedCode(receiptJson: string | null): string | null {
  if (receiptJson === null) return null;
  try {
    const receipt = JSON.parse(receiptJson) as unknown;
    const code =
      receipt && typeof receipt === 'object' ? (receipt as { notReserved?: unknown }).notReserved : undefined;
    return typeof code === 'string' && NOT_RESERVED.has(code) ? code : null;
  } catch {
    return null;
  }
}
/** The refusal's code of the first of `rows` that was never reserved, or null. */
export function notReservedOf(rows: readonly { receipt_json: string | null }[]): string | null {
  for (const row of rows) {
    const code = notReservedCode(row.receipt_json);
    if (code) return code;
  }
  return null;
}
/** The error is a shared reserve that certainly reserved nothing (the budget refused, or its guard held the call back before any RPC). */
export const isNotReserved = (error: unknown): error is DomainError =>
  error instanceof DomainError && NOT_RESERVED.has(error.code);

/**
 * The shared reserve of the row `key` selects (its primary-key values, in the ledger's key order) certainly reserved nothing: the
 * call was never sent and never can be. In one transaction the row goes intent -> known, failed, charged nothing, with the
 * not-reserved receipt and marked settled (there is no shared reservation to settle), and the ticket it took and its local hold
 * (held under the ticket's provider, as each ledger takes it) go back. A row that took no ticket took no local hold either (the
 * owner's own key) and is only recorded. A row no longer in `intent` is left alone (it was made UNKNOWN meanwhile, and keeps its
 * money). Returns whether the row was recorded.
 */
export function recordNotReserved<Row extends { held_micros: number }>(
  store: BusinessStore,
  ledger: TicketLedger<Row>,
  key: readonly SQLInputValue[],
  code: string,
  now: number,
): boolean {
  const { table, key: columns } = checked(ledger);
  if (!NOT_RESERVED.has(code) || key.length !== columns.length) throw new Error('WEB_TICKET_LEDGER_INVALID');
  const where = columns.map((column) => `${column}=?`).join(' AND ');
  return store.transaction(() => {
    const row = store.get<Row>(`SELECT * FROM ${table} WHERE ${where} AND state='intent'`, ...key);
    if (!row) return false;
    store.run(
      `UPDATE ${table} SET state='known',outcome='failed',charged_micros=0,receipt_json=?,settled_at=?,shared_settled=1
      WHERE ${where} AND state='intent'`,
      notReservedReceipt(code),
      now,
      ...key,
    );
    const ticket = ledger.ticket(row);
    if (ticket) {
      if (
        store.run(
          'UPDATE web_provider_spending SET held_micros=held_micros-? WHERE provider=? AND held_micros>=?',
          row.held_micros,
          ticket.provider,
          row.held_micros,
        ).changes !== 1
      )
        throw new DomainError('WEB_PROVIDER_BUDGET_CONFLICT');
      freeTicket(store, ticket);
    }
    return true;
  });
}

/**
 * UNKNOWN rows of the ledger written without the marker each still hold the ticket they took: free each once and mark it.
 * A row that took no ticket is left as it is. Safe to repeat. Returns the tickets freed.
 */
export function healUnknownTickets<Row>(store: BusinessStore, ledger: TicketLedger<Row>): Ticket[] {
  const { table, key, marker } = checked(ledger);
  return store.transaction(() => {
    const freed: Ticket[] = [];
    for (const row of store.all<Row>(`SELECT * FROM ${table} WHERE state='unknown' AND ${marker} IS NULL`)) {
      const ticket = ledger.ticket(row);
      if (!ticket) continue;
      const fields = row as Record<string, unknown>;
      if (
        store.run(
          `UPDATE ${table} SET ${marker}=?
          WHERE ${key.map((column) => `${column}=?`).join(' AND ')} AND state='unknown' AND ${marker} IS NULL`,
          TICKET_FREED,
          ...key.map((column) => fields[column] as SQLInputValue),
        ).changes === 1
      ) {
        freeTicket(store, ticket);
        freed.push(ticket);
      }
    }
    return freed;
  });
}

/**
 * Heal provider attempts still marked `sent` after the reply ended. The external row may already be UNKNOWN; the provider
 * row must also be UNKNOWN for the held money to be visible in 未确认的调用.
 * Each such row becomes UNKNOWN once (money still held, never retried), with its reason for the owner. Cheap: the `sent` rows are
 * read through web_cost66_attempts_state (only calls in flight, a handful) and joined by primary key. Returns how many changed.
 */
export function healEndedSentCalls(store: BusinessStore, now: number): number {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_attempts'")) return 0;
  const rows = store.all<{ operation_id: string; phase: string; ordinal: number }>(
    `SELECT a.operation_id,a.phase,a.ordinal FROM web_provider_attempts a JOIN web_operations o ON o.id=a.operation_id
    WHERE a.state='sent' AND o.status IN ('published','cancelled','failed') LIMIT 100`,
  );
  let changed = 0;
  for (const row of rows)
    store.transaction(() => {
      if (
        store.run(
          "UPDATE web_provider_attempts SET state='unknown' WHERE operation_id=? AND phase=? AND ordinal=? AND state='sent'",
          row.operation_id,
          row.phase,
          row.ordinal,
        ).changes === 1
      ) {
        noteUnknownCode(
          store,
          { operationId: row.operation_id, phase: row.phase, ordinal: row.ordinal },
          'WEB_REPLY_ENDED_UNCONFIRMED',
          now,
        );
        changed++;
      }
    });
  return changed;
}
