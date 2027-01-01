import type { PaidCallSpec } from '../budget/web-paid-call.ts';
import type { UnknownLedger, UnknownStage } from '../budget/web-unknown-bill.ts';
import { ADMIN_SPEECH_CALLS } from '../characters/web-admin-speech.ts';
import { CLIP_DIRECTION_CALLS } from '../characters/web-clip-direction.ts';
import { CARD_TIDY_CALLS } from '../cocreation/web-card-tidy.ts';
import { COCREATION_TIDY_CALLS } from '../cocreation/web-cocreation-tidy.ts';
import { COCREATION_WORDING_CALLS } from '../cocreation/web-cocreation-wordings-gen.ts';

/**
 * The ledgers of the paid-call executors (`WebPaidCall`) as 系统状态 → 未确认的调用 reads and settles them, from each executor's own
 * spec (source, table, provider, bill code). Each row is one call on the executor's one provider: its local hold and its shared reservation
 * are that provider's, it took no running-slot ticket, and it keeps its own cause in `error_code` when it goes UNKNOWN.
 */
type PaidCallRow = { error_code: string | null };
const paidCallLedger = (
  spec: Pick<PaidCallSpec<string>, 'source' | 'table' | 'provider' | 'codes'>,
  stage: UnknownStage,
  hideModel = false,
): UnknownLedger<PaidCallRow> => ({
  source: spec.source,
  table: spec.table,
  key: ['id'],
  holder: () => spec.provider,
  provider: () => spec.provider,
  stage: () => stage,
  unconfirmed: spec.codes.billUnconfirmed,
  ...(hideModel ? { hideModel } : {}),
  cause: (row) => row.error_code,
});

/** 朗读 (欢迎词 / 结尾, 单次预演 试听, 多轮预演 配音), 按反馈重录, and the three co-creation calls (整理, AI 整理入卡, 生成), in the order the list reads them. */
export const PAID_CALL_LEDGERS: readonly UnknownLedger<PaidCallRow>[] = [
  paidCallLedger(ADMIN_SPEECH_CALLS, 'speech'),
  paidCallLedger(CLIP_DIRECTION_CALLS, 'text'),
  // The co-creation calls: the list shows no model, only where, provider, stage, time, amount and cause.
  paidCallLedger(COCREATION_TIDY_CALLS, 'text', true),
  paidCallLedger(CARD_TIDY_CALLS, 'text', true),
  paidCallLedger(COCREATION_WORDING_CALLS, 'text', true),
];
