import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';
import { noteUnknownCode } from '../admin/web-unknown-calls.ts';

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
 * intent -> sent -> unknown | known; an UNKNOWN row gives its ticket back once and carries TICKET_FREED in `marker`.
 */
export interface TicketLedger<Row> {
  /** A fixed table name in the ledger's own code. */
  table: string;
  /** The table's primary-key columns. */
  key: readonly string[];
  /**
   * A nullable column that an UNKNOWN row never uses otherwise, that no CHECK or trigger forbids writing while the row is unknown,
   * and that no erase clears; recording the bill overwrites it.
   */
  marker: string;
  /** The ticket the row took, or null when it took none (a call on the owner's own key). */
  ticket(row: Row): Ticket | null;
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

/**
 * intent/sent -> unknown for the rows `where` selects (fixed SQL of the ledger's own code, with `args` bound). Each row that took
 * a ticket gives it back once and is marked; a row that took none is only moved. The money stays held. Returns how many moved.
 */
export function markUnknownFreeingTickets<Row>(
  store: BusinessStore,
  ledger: TicketLedger<Row>,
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
    }
    return moved;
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
