import { isByokProvider } from '../../../packages/contracts/text-route.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { asUnknownLedger, type TicketLedger } from '../budget/web-external-tickets.ts';
import type { UnknownLedger } from '../budget/web-unknown-bill.ts';
import { previewDraftColumn, previewDraftModel } from './web-preview-draft-model.ts';

/**
 * The console's own paid-call ledgers (单次预演, 审核对比, 多轮预演): which table, which key, which ticket each row took and how
 * the owner's list names it. The runners write them; 系统状态's 未确认的调用 reads and settles their UNKNOWN rows the same way.
 */

/** The cause noted when a call was in flight and its lease ran out (the process went away, or the run's deadline passed). */
export const CONSOLE_LEASE_EXPIRED = 'CONSOLE_LEASE_EXPIRED';
type PreviewRow = { preview_id: string; phase: string; price_id: string; held_micros: number };
type CompareRow = { phase: string; held_micros: number };
type RehearsalRow = { provider: string; phase: string; held_micros: number };

/** A Claude / GPT draft runs on the owner's own test key: it took no ticket, no local hold and nothing in the shared budget. */
export const previewOwnKey = (
  store: Pick<BusinessStore, 'get' | 'has'>,
  row: Pick<PreviewRow, 'preview_id' | 'phase'>,
) => {
  const key = row.phase === 'draft' ? previewDraftModel(store, row.preview_id) : null;
  // Read from the frozen key alone: a bill that is already known settles whatever the test key lists today.
  return key !== null && isByokProvider(previewDraftColumn(key).model);
};
const priceProvider = (store: Pick<BusinessStore, 'get'>, priceId: string) =>
  store.get<{ provider: string }>('SELECT provider FROM web_provider_prices WHERE id=?', priceId)!.provider;

/** 单次预演: a Claude / GPT draft took no ticket; every other attempt took one of its price row's provider. */
export function previewLedger(store: Pick<BusinessStore, 'get' | 'has'>): TicketLedger<PreviewRow> {
  return {
    source: 'preview',
    table: 'web_character_preview_attempts',
    key: ['preview_id', 'phase'],
    marker: 'output_hash',
    unconfirmed: 'PREVIEW_BILL_UNCONFIRMED',
    ticket: (row) =>
      previewOwnKey(store, row)
        ? null
        : { provider: priceProvider(store, row.price_id), stage: 'text', phase: row.phase },
    provider: (row) =>
      previewOwnKey(store, row)
        ? previewDraftColumn(previewDraftModel(store, row.preview_id)).model
        : priceProvider(store, row.price_id),
    stage: (row) => (row.phase === 'draft' ? 'draft' : 'review'),
  };
}
/** 审核对比: every call is a DeepSeek text call; it takes the ticket of its protocol stage. */
export const COMPARE_LEDGER: TicketLedger<CompareRow> = {
  source: 'compare',
  table: 'web_review_compare_attempts',
  key: ['run_id', 'ordinal', 'phase'],
  marker: 'output_hash',
  unconfirmed: 'COMPARE_BILL_UNCONFIRMED',
  ticket: (row) => ({ provider: 'deepseek', stage: 'text', phase: row.phase === 'draft' ? 'draft' : 'review' }),
  provider: () => 'deepseek',
  stage: (row) => (row.phase === 'draft' ? 'draft' : 'review'),
};
/** 多轮预演: a call on the owner's own key (Claude / GPT) took no ticket; every other call took its provider's ticket of its price stage. */
export const REHEARSAL_LEDGER: TicketLedger<RehearsalRow> = {
  source: 'rehearsal',
  table: 'web_rehearsal_calls',
  key: ['run_id', 'seq', 'phase'],
  marker: 'output_hash',
  unconfirmed: 'REHEARSAL_BILL_UNCONFIRMED',
  ticket: (row) =>
    isByokProvider(row.provider)
      ? null
      : { provider: row.provider, stage: 'text', phase: row.phase === 'draft' ? 'draft' : 'review' },
  provider: (row) => row.provider,
  stage: (row) => (row.phase === 'draft' ? 'draft' : row.phase === 'review' ? 'review' : 'judge'),
};
/** The three, as the owner's list reads and settles them, in the order it shows them after the live calls. */
export const consoleLedgers = (store: Pick<BusinessStore, 'get' | 'has'>): UnknownLedger<Record<string, unknown>>[] =>
  ([previewLedger(store), COMPARE_LEDGER, REHEARSAL_LEDGER] as unknown as TicketLedger<Record<string, unknown>>[]).map(
    asUnknownLedger,
  );
