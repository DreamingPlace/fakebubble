import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  ERROR_SENTENCES,
  REFUSED,
  UNKNOWN_OUTCOME,
} from '../../../apps/player-web/src/features/admin/error-sentences.ts';
import { adminAccountError } from '../../../apps/player-web/src/features/admin/account-admin-page.ts';
import { PAID_CALL_RECONCILED } from '../../../apps/server/budget/web-unknown-bill.ts';
import { REFUSAL_STATUS } from '../../../apps/server/platform/web-refusal-status.ts';
import { statusFailure } from '../../../apps/server/generation/text-wire.ts';
import { InviteLocalApiError } from '../../../apps/player-web/src/services/invite-local-api.ts';

/**
 * every code the server can answer the character workbench with has a client sentence. The codes are collected from the
 * server's own source (the `ensure(..., 'CODE')` and `new DomainError('CODE')` calls of the workbench's paths: save, discard,
 * 预演, runs, materials, publish, restore, 下线/上线, code, checklist, profile import, deletion), so a new code cannot slip through.
 */
const root = new URL('../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const SERVER = [
  ...readdirSync(new URL('apps/server/characters/', root))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => `apps/server/characters/${name}`),
  'packages/domain/schedule.ts',
  'packages/domain/autonomy.ts',
];
const CODE =
  /(?:ensure\((?:[^;]*?),\s*|new (?:Domain|Detailed|RetryAfter)Error\(\s*)'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/gs;
/** codes that only a corrupted store or a programming error can raise; the admin is told to contact the owner via the generic text. */
const INTERNAL = new Set<string>([]);

test('every server code on the workbench paths has a client sentence', () => {
  const missing = new Set<string>();
  for (const file of SERVER)
    for (const match of read(file).matchAll(CODE)) {
      const code = match[1]!;
      if (!ERROR_SENTENCES[code] && !INTERNAL.has(code)) missing.add(`${code} (${file})`);
    }
  assert.deepEqual([...missing].sort(), [], 'add a sentence to features/admin/error-sentences.ts');
});

test('the generic "unconfirmed" text is only for an outcome that is really unknown', () => {
  assert.equal(adminAccountError(new InviteLocalApiError(409, 'DRAFT_CONFLICT')), ERROR_SENTENCES.DRAFT_CONFLICT);
  assert.match(ERROR_SENTENCES.DRAFT_CONFLICT!, /草稿已在别处更新/);
  assert.equal(
    adminAccountError(new InviteLocalApiError(409, 'CONFLICTING_BIRTH_DATE')),
    ERROR_SENTENCES.CONFLICTING_BIRTH_DATE,
  );
  assert.equal(adminAccountError(new InviteLocalApiError(500, 'INTERNAL_ERROR')), UNKNOWN_OUTCOME);
  assert.equal(adminAccountError(new InviteLocalApiError(503, 'WHATEVER')), UNKNOWN_OUTCOME);
  assert.equal(adminAccountError(new Error('network')), UNKNOWN_OUTCOME);
  assert.equal(adminAccountError(new InviteLocalApiError(409, 'NOT_A_KNOWN_CODE')), REFUSED);
  for (const [code, text] of Object.entries(ERROR_SENTENCES)) {
    assert.ok(text.length > 0 && text.length <= 60, `${code}: short`);
    assert.notEqual(text, UNKNOWN_OUTCOME);
  }
});

test('a call the owner settled from the bill never reads as free of charge, and a failed text call names its cause', () => {
  // The owner may have settled it at any amount up to the hold, so the sentence says neither that it cost nothing nor what it cost.
  assert.match(ERROR_SENTENCES[PAID_CALL_RECONCILED]!, /已由管理员按账单核对/);
  assert.doesNotMatch(ERROR_SENTENCES[PAID_CALL_RECONCILED]!, /扣费|费用/);
  // The cause 按反馈重录 keeps on its UNKNOWN call when DeepSeek answers a server error; the slot shows it.
  assert.equal(statusFailure('deepseek', 500), 'DEEPSEEK_UNAVAILABLE');
  assert.match(ERROR_SENTENCES.DEEPSEEK_UNAVAILABLE!, /结果未确认，不会重发/);
  // The cause a voice call keeps while it is UNKNOWN: its money is held, so the slot's hover never says that nothing was charged.
  assert.match(ERROR_SENTENCES.SPEECH_PROVIDER_FAILED!, /结果未确认，不会重发.*预留的金额保留，直到管理员按账单核对/);
  assert.doesNotMatch(ERROR_SENTENCES.SPEECH_PROVIDER_FAILED!, /扣费/);
});

test('a bill for a call that never reached the provider is refused with its own sentence', () => {
  assert.equal(ERROR_SENTENCES.UNKNOWN_CALL_NOT_SENT, '这次调用没有到达供应商，只能按 0 核对。');
  assert.equal(REFUSAL_STATUS.UNKNOWN_CALL_NOT_SENT, 409);
});

test('a console call too recent to settle without a shared entry is refused with its own sentence', () => {
  assert.equal(ERROR_SENTENCES.UNKNOWN_CALL_TOO_RECENT, '这次调用刚刚发生，请 10 分钟后再核对。');
  assert.equal(REFUSAL_STATUS.UNKNOWN_CALL_TOO_RECENT, 409);
});
