import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  ERROR_SENTENCES,
  REFUSED,
  UNKNOWN_OUTCOME,
} from '../../../apps/player-web/src/features/admin/error-sentences.ts';
import { adminAccountError } from '../../../apps/player-web/src/features/admin/account-admin-page.ts';
import { UNNAMED_FAILURE } from '../../../apps/player-web/src/features/admin/ui/error-line.ts';
import { NOT_RESERVED } from '../../../apps/server/budget/web-paid-call.ts';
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

test('every text-call cause that can reach a 按反馈重录 slot maps to its own honest sentence', () => {
  // DeepSeek HTTP status failures from completePlain() -> statusFailure('deepseek', status, ...).
  assert.equal(statusFailure('deepseek', 401), 'DEEPSEEK_AUTH_FAILED');
  assert.equal(statusFailure('deepseek', 402), 'DEEPSEEK_BALANCE_REQUIRED');
  assert.equal(statusFailure('deepseek', 429), 'DEEPSEEK_RATE_LIMITED');
  assert.equal(statusFailure('deepseek', 503), 'DEEPSEEK_OVERLOADED');
  assert.equal(statusFailure('deepseek', 500), 'DEEPSEEK_UNAVAILABLE');
  assert.equal(statusFailure('deepseek', 400), 'DEEPSEEK_REQUEST_REJECTED');
  assert.equal(statusFailure('deepseek', 408), 'DEEPSEEK_UNEXPECTED_STATUS');
  assert.equal(statusFailure('deepseek', 403, 'region not supported'), 'DEEPSEEK_REGION_UNSUPPORTED');

  // Every text-call cause recorded as state='unknown' keeps its hold until the owner checks the bill.
  const unknownHeld: Record<string, string> = {
    DEEPSEEK_UNAVAILABLE: 'DeepSeek 服务出错，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_AUTH_FAILED: 'DeepSeek 鉴权失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_BALANCE_REQUIRED: 'DeepSeek 余额不足，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_RATE_LIMITED: 'DeepSeek 限流，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_OVERLOADED: 'DeepSeek 服务过载，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_REQUEST_REJECTED: 'DeepSeek 拒绝了请求，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_UNEXPECTED_STATUS: 'DeepSeek 返回异常状态，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_REGION_UNSUPPORTED:
      'DeepSeek 不支持当前地区，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    DEEPSEEK_KEY_MISSING: '未配置 DeepSeek 密钥，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    INVALID_DEEPSEEK_KEY: 'DeepSeek 密钥无效，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    PROVIDER_CONNECT_FAILED: '无法连接供应商，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    INVALID_TEXT_RESPONSE: '供应商返回的文字结果无效，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    TEXT_RESPONSE_TOO_LARGE: '供应商返回的文字结果过大，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    TEXT_REQUEST_ABORTED: '文字调用被取消，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_PROVIDER_ABORTED: '调用已被取消，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_PROVIDER_LIVE_OPT_IN_REQUIRED:
      '此环境未开启外部调用，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    GENERATION_SESSION_CLOSED: '生成会话已关闭，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_GENERATION_ROUTE_MISSING:
      '生成服务版本不支持此操作，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_GENERATION_CALLBACK_FAILED: '生成服务回调失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    GENERATION_SERVICE_FAILED: '生成服务调用失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_PROVIDER_WIRE_MISMATCH:
      '供应商返回的内容与请求不一致，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    WEB_PROVIDER_USAGE_MISMATCH: '供应商返回的用量异常，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
    SPEECH_RESTARTED: '服务重启时调用中断，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。',
  };
  for (const [code, expected] of Object.entries(unknownHeld)) {
    const actual = ERROR_SENTENCES[code] ?? UNNAMED_FAILURE;
    assert.equal(actual, expected, code);
    assert.notEqual(actual, UNNAMED_FAILURE, code);
    assert.match(actual, /结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对/, code);
    assert.doesNotMatch(actual, /扣费|免费/, code);
  }

  // Every released cause (NOT_RESERVED) sent nothing and charged nothing.
  const releasedNotCharged: Record<string, string> = {
    WEB_SHARED_BUDGET_EXHAUSTED: '共用预算已用完，没有发起调用，不会扣费。',
    WEB_BUDGET_BACKOFF: '预算服务正在退避，没有发起调用，不会扣费。',
    WEB_BUDGET_UNAVAILABLE: '暂时联系不上预算服务，没有发起调用，不会扣费。',
  };
  assert.deepEqual([...NOT_RESERVED].sort(), Object.keys(releasedNotCharged).sort());
  for (const [code, expected] of Object.entries(releasedNotCharged)) {
    const actual = ERROR_SENTENCES[code] ?? UNNAMED_FAILURE;
    assert.equal(actual, expected, code);
    assert.match(actual, /没有发起调用，不会扣费/, code);
  }
});

test('a bill for a call that never reached the provider is refused with its own sentence', () => {
  assert.equal(ERROR_SENTENCES.UNKNOWN_CALL_NOT_SENT, '这次调用没有到达供应商，只能按 0 核对。');
  assert.equal(REFUSAL_STATUS.UNKNOWN_CALL_NOT_SENT, 409);
});

test('a console call too recent to settle without a shared entry is refused with its own sentence', () => {
  assert.equal(ERROR_SENTENCES.UNKNOWN_CALL_TOO_RECENT, '这次调用刚刚发生，请 10 分钟后再核对。');
  assert.equal(REFUSAL_STATUS.UNKNOWN_CALL_TOO_RECENT, 409);
});
