import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { draftArgs, modelFixture, reviewArgs, wire, type FetchCall } from '../../fixtures/model-choice.ts';

/**
 * A request the provider turned away with a 4xx before running it is not billed: its hold is released and a house model
 * writes the reply. A timeout, a reset, a 5xx or an unreadable answer may have run, so those stay unknown and held.
 */
const DRAFT = 'submit_dialogue_draft';
type Handler = (
  call: FetchCall,
  n: number,
  request: Parameters<Parameters<typeof modelFixture>[1]['fetch']>[2],
) => Response;
const providers = (calls: FetchCall[]) =>
  calls.map((call) => `${call.provider}:${call.tool === DRAFT ? 'draft' : 'review'}`);
const rejected = (status: number, type = 'invalid_request_error', code = 'invalid_value') =>
  new Response(JSON.stringify({ error: { type, code, message: 'a sentence that must never be stored' } }), { status });
/** DeepSeek and Gemini answer normally; xAI answers its drafts with `xai`. */
const serve =
  (xai: () => Response): Handler =>
  (call, _n, request) => {
    if (call.provider === 'xai')
      return call.tool === DRAFT ? xai() : Response.json(wire.xai(call.tool, reviewArgs(request)));
    if (call.provider === 'gemini')
      return Response.json(wire.gemini(call.tool, call.tool === DRAFT ? draftArgs(request) : reviewArgs(request)));
    return Response.json(call.tool === DRAFT ? draftEnvelope(request) : acceptedAuditEnvelope(request));
  };
const attempt = (f: ReturnType<typeof modelFixture>) =>
  f.get<{ state: string; receipt_json: string | null }>(
    "SELECT state,receipt_json FROM web_provider_attempts WHERE phase='draft'",
  )!;

for (const status of [400, 403, 404, 413, 422]) {
  test(`HTTP ${status} on the chosen xAI model is not billed: released, the next model writes the reply`, async (t) => {
    const f = modelFixture(t, { chosen: 'xai', fetch: serve(() => rejected(status)) });
    await f.runText();
    assert.deepEqual(providers(f.calls), ['xai:draft', 'deepseek:draft', 'deepseek:review']);
    assert.deepEqual(
      f.backups().map((b) => [b.provider, b.code]),
      [['xai', 'XAI_REQUEST_REJECTED']],
    );
    assert.equal(f.spending('xai').held_micros, 0, 'the hold of the call that did not run is released');
    assert.equal(f.spending('xai').spent_micros, 0);
    assert.equal(f.attempts().find((a) => a.phase === 'draft')!.provider, 'deepseek');
  });
}

for (const [provider, chosen] of [
  ['deepseek', 'deepseek'],
  ['gemini', 'gemini'],
] as const) {
  test(`HTTP 400 on the ${provider} draft: not billed, the chain moves on`, async (t) => {
    const f = modelFixture(t, {
      chosen,
      fetch: (call, n, request) =>
        call.provider === provider && call.tool === DRAFT
          ? rejected(400)
          : serve(() => rejected(400))(call, n, request),
    });
    await f.runText();
    assert.equal(f.backups()[0]!.code, `${provider.toUpperCase()}_REQUEST_REJECTED`);
    assert.equal(f.spending(provider).held_micros, 0);
    assert.ok(f.calls.length > 1);
  });
}

test('an unlisted 4xx (409) may have run: unknown, held, never retried on another model', async (t) => {
  const f = modelFixture(t, { chosen: 'xai', fetch: serve(() => rejected(409)) });
  await assert.rejects(f.runText());
  assert.deepEqual(providers(f.calls), ['xai:draft']);
  assert.equal(attempt(f).state, 'unknown');
  assert.equal(f.backups().length, 0);
  assert.ok(f.spending('xai').held_micros > 0);
});

for (const [name, answer] of [
  ['a 500', () => new Response('{"error":"internal"}', { status: 500 })],
  ['a 504', () => new Response('timeout', { status: 504 })],
  ['an answer that is not JSON', () => new Response('<html>', { status: 200 })],
] as const) {
  test(`${name} stays unknown: held, never retried`, async (t) => {
    const f = modelFixture(t, { chosen: 'xai', fetch: serve(answer) });
    await assert.rejects(f.runText());
    assert.deepEqual(providers(f.calls), ['xai:draft']);
    assert.equal(attempt(f).state, 'unknown');
    assert.ok(f.spending('xai').held_micros > 0, 'its reservation is never released');
  });
}

test('a reset or timeout after the send stays unknown: one send, the hold kept', async (t) => {
  const f = modelFixture(t, {
    chosen: 'xai',
    fetch: () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    },
  });
  await assert.rejects(f.runText());
  assert.equal(f.calls.length, 1);
  assert.equal(attempt(f).state, 'unknown');
  assert.ok(f.spending('xai').held_micros > 0);
});

test('the HTTP status and the provider error type are recorded on the attempt, never the message', async (t) => {
  const f = modelFixture(t, { chosen: 'xai', fetch: serve(() => rejected(409, 'conflict_error', 'dup.code-1')) });
  await assert.rejects(f.runText());
  const receipt = JSON.parse(attempt(f).receipt_json!);
  assert.equal(receipt.httpStatus, 409);
  assert.equal(receipt.errorType, 'conflict_error.dup.code-1');
  assert.equal(JSON.stringify(receipt).includes('sentence'), false);
});

test('a message that is not a bare token is never stored as the error type', async (t) => {
  const f = modelFixture(t, {
    chosen: 'xai',
    fetch: serve(
      () => new Response('{"code":"Some provider sentence here","error":"Bad request: contents"}', { status: 500 }),
    ),
  });
  await assert.rejects(f.runText());
  const receipt = JSON.parse(attempt(f).receipt_json!);
  assert.equal(receipt.httpStatus, 500);
  assert.equal(receipt.errorType, undefined);
});

test('DeepSeek: the error body is read for its type, on a 500 as on a 400', async (t) => {
  const f = modelFixture(t, {
    chosen: 'deepseek',
    flag: false,
    fetch: () => new Response('{"error":{"type":"server_error","message":"x"}}', { status: 500 }),
  });
  await assert.rejects(f.runText());
  const receipt = JSON.parse(attempt(f).receipt_json!);
  assert.deepEqual([receipt.httpStatus, receipt.errorType], [500, 'server_error']);
});
