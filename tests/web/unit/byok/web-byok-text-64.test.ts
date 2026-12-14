import assert from 'node:assert/strict';
import test from 'node:test';
import type { AcceptedV7StageOutput, TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import type { ProviderMeter } from '../../../../packages/contracts/provider-calls.ts';
import { PLAYER_MODEL_IDS } from '../../../../packages/contracts/player-models.ts';
import type { ByokProviderId, TextRoute } from '../../../../packages/contracts/text-route.ts';
import { BYOK_ENDPOINTS, buildByokRequest, usableByokKey } from '../../../../apps/server/generation/byok-text.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { TextGenerationFailure } from '../../../../apps/server/generation/text-generation-error.ts';
import { NOT_BILLED_CODES, isNotBilled, statusFailure } from '../../../../apps/server/generation/text-wire.ts';
import { listPriceMicros } from '../../../../apps/server/generation/model-list-prices.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

/** Claude and GPT as BYOK-only text providers, on any model id the player's key lists. A fake fetch answers; no network, no real key. */
const KEYS: Record<ByokProviderId, string> = { anthropic: 'sk-ant-SECRET-KEY-0001', openai: 'sk-proj-SECRET-KEY-0002' };
const MODELS = {
  anthropic: { fast: 'claude-fast-x', strong: 'claude-strong-x', review: 'claude-review-x' },
  openai: { fast: 'gpt-fast-x', strong: 'gpt-strong-x', review: 'gpt-review-x' },
};
const v8 = (): TextGenerationRequest => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8' } as TextGenerationRequest;
};
const RAW = '【读到】对方想被陪着\n【目的】被关心：先接住\n【回复】在呢\n我陪你';
const GUARD = { fixes: [], mode: 'casual', endsSession: false, topics: [], factOps: [] };

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string };
const answer = (provider: ByokProviderId, stageTool: string | null) => {
  if (provider === 'anthropic')
    return stageTool
      ? {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-fast-x',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 't1', name: stageTool, input: GUARD }],
          usage: { input_tokens: 90, output_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
        }
      : {
          id: 'msg_0',
          type: 'message',
          role: 'assistant',
          model: 'claude-fast-x',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: RAW }],
          usage: { input_tokens: 100, output_tokens: 40 },
        };
  return stageTool
    ? {
        id: 'resp_1',
        object: 'response',
        status: 'completed',
        model: 'gpt-fast-x',
        output: [
          { type: 'reasoning', id: 'r' },
          { type: 'function_call', call_id: 'c1', name: stageTool, arguments: JSON.stringify(GUARD) },
        ],
        usage: { input_tokens: 90, output_tokens: 70, total_tokens: 160, input_tokens_details: { cached_tokens: 10 } },
      }
    : {
        id: 'resp_0',
        object: 'response',
        status: 'completed',
        model: 'gpt-fast-x',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: RAW }] }],
        usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
      };
};

function harness(provider: ByokProviderId, respond?: (n: number, seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const generator = new DeepSeekTextGenerator({
    apiKey: 'deepseek-offline',
    callTimeoutMs: 5_000,
    fetch: async (url, init) => {
      const raw = String(init?.body);
      const entry: Seen = {
        url: String(url),
        headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
        body: JSON.parse(raw),
        raw,
      };
      seen.push(entry);
      if (respond) return respond(seen.length, entry);
      const tool = (entry.body.tools as { name?: string; function?: { name: string } }[] | undefined)?.[0];
      return Response.json(answer(provider, tool ? (tool.name ?? tool.function!.name) : null));
    },
  });
  const route = (model: string): TextRoute => ({
    draft: [{ provider, model }],
    // The check runs on the same model the player picked.
    review: [{ provider, model }],
  });
  return { generator, seen, route };
}
const run = async (
  h: ReturnType<typeof harness>,
  provider: ByokProviderId,
  options: { keys?: Partial<Record<ByokProviderId, string>>; meter?: ProviderMeter } = {},
) => {
  const stages: AcceptedV7StageOutput[] = [];
  const result = await h.generator.generateAcceptedStages(
    v8(),
    new AbortController().signal,
    async (stage) => {
      stages.push(stage);
    },
    options.meter,
    h.route(MODELS[provider].fast),
    // The ONE key mechanism is a ByokCall (provider + key) for this call; `keys: {}` still means "no key".
    options.keys
      ? options.keys[provider]
        ? { provider, key: options.keys[provider]! }
        : undefined
      : { provider, key: KEYS[provider] },
  );
  return { result, stages };
};

for (const provider of ['anthropic', 'openai'] as const) {
  test(`64 ${provider}: request shape (endpoint, key header only, plain draft without a tool, forced tool for the check)`, async () => {
    const h = harness(provider);
    await run(h, provider);
    assert.equal(h.seen.length, 2);
    const [draft, review] = h.seen as [Seen, Seen];
    assert.equal(draft.url, BYOK_ENDPOINTS[provider]);
    assert.equal(review.url, BYOK_ENDPOINTS[provider]);
    if (provider === 'anthropic') {
      assert.equal(draft.headers['x-api-key'], KEYS.anthropic);
      assert.equal(draft.headers['anthropic-version'], '2023-06-01');
      assert.equal(draft.headers.Authorization, undefined);
      assert.equal(draft.body.model, 'claude-fast-x');
      assert.equal(typeof draft.body.system, 'string');
      assert.equal(draft.body.tools, undefined, 'the v8 draft is plain text');
      assert.deepEqual(
        (draft.body.messages as { role: string }[]).map((m) => m.role),
        ['user'],
      );
      assert.equal(typeof draft.body.max_tokens, 'number');
      const tool = (review.body.tools as { name: string; input_schema: unknown }[])[0]!;
      assert.equal(tool.name, 'submit_reply_check');
      assert.ok(tool.input_schema);
      assert.deepEqual(review.body.tool_choice, { type: 'tool', name: 'submit_reply_check' });
      assert.equal(review.body.model, 'claude-fast-x', 'the check runs on the model the player picked');
    } else {
      assert.equal(draft.headers.Authorization, `Bearer ${KEYS.openai}`);
      assert.equal(draft.body.model, 'gpt-fast-x');
      assert.equal(typeof draft.body.instructions, 'string');
      assert.equal(draft.body.store, false);
      assert.equal(draft.body.tools, undefined);
      assert.equal(typeof draft.body.max_output_tokens, 'number');
      assert.ok(Array.isArray(draft.body.input));
      const tool = (review.body.tools as { type: string; name: string; parameters: unknown; strict: boolean }[])[0]!;
      assert.equal(tool.type, 'function');
      assert.equal(tool.name, 'submit_reply_check');
      assert.deepEqual(review.body.tool_choice, { type: 'function', name: 'submit_reply_check' });
      assert.equal(review.body.model, 'gpt-fast-x', 'the check runs on the model the player picked');
    }
    // The key is in a header and nowhere else: not in either body.
    for (const seen of h.seen) assert.ok(!seen.raw.includes(KEYS[provider]));
  });

  test(`64 ${provider}: response shape → reply, usage split (cache read, reasoning inside output), hidden plan stripped and stored`, async () => {
    const h = harness(provider);
    const { result, stages } = await run(h, provider);
    // The reply the player sees: no marker, no plan text.
    const shown = JSON.stringify({ text: result.reply.text, bubbles: result.reply.bubbles });
    for (const leak of ['【', '】', '读到', '目的', '被关心', '对方想被陪着']) assert.ok(!shown.includes(leak), leak);
    assert.ok(shown.includes('在呢') && shown.includes('我陪你'));
    // The plan is kept beside the reply, for the owner only.
    assert.deepEqual((result.reply as { plan?: unknown }).plan, {
      read: '对方想被陪着',
      aim: '被关心：先接住',
      aims: ['被关心'],
    });
    // The stored draft keeps the model's own words, plan included, for the owner (stripped only when it is read).
    const draft = stages.find((stage) => stage.stage === 'draft')!;
    assert.equal((draft.payload as { text: string }).text, RAW);
    assert.equal(draft.metadata.model, MODELS[provider].fast);
    assert.deepEqual(
      [draft.metadata.usage?.inputTokens, draft.metadata.usage?.outputTokens],
      [100, 40],
      'usage of the draft',
    );
    const review = stages.find((stage) => stage.stage === 'review')!;
    // Anthropic reports the cached part of the prompt beside input_tokens (90 + 10 read); the split adds it back, as GPT's total does.
    assert.equal(review.metadata.usage?.inputTokens, provider === 'anthropic' ? 100 : 90);
    assert.equal(review.metadata.usage?.cacheHitInputTokens, 10);
    assert.equal(review.metadata.usage?.outputTokens, provider === 'anthropic' ? 20 : 70);
    assert.equal(result.provider, provider);
    assert.equal(result.model, MODELS[provider].fast);
  });

  test(`64 ${provider}: the same v8 prompt, no addendum line (the v8 pin is unchanged)`, () => {
    const plain = writerDraftMessages(v8())[0]!.content;
    assert.equal(writerDraftMessages(v8(), provider)[0]!.content, plain);
  });

  test(`64 ${provider}: a player's own key hands the stages to the caller's own meter only; no key = unavailable, nothing sent`, async () => {
    // A ByokCall goes through the caller's meter, which is the business object's own bookkeeping ('byok' pseudo-provider, nothing
    // held from the owner's budget). The generator calls that meter once for both stages; it never reaches a provider budget itself.
    let reserved = 0;
    const meter: ProviderMeter = {
      reserve: async (calls) => {
        reserved++;
        assert.equal(calls.length, 2);
        return { start: async () => ({ finish() {}, rejected() {} }), close() {} } as never;
      },
    };
    const h = harness(provider);
    await run(h, provider, { meter });
    assert.equal(reserved, 1);
    // No key at all.
    const none = harness(provider);
    await assert.rejects(
      () => run(none, provider, { keys: {} }),
      (error: unknown) =>
        (error instanceof TextGenerationFailure && error.code === 'MODEL_UNAVAILABLE') ||
        (error instanceof DomainError && error.code === 'TEXT_ROUTE_INVALID'),
    );
    assert.equal(none.seen.length, 0, 'nothing was sent without a key');
    // A model id is the player's to choose: any well-formed id is sent as it is; a malformed one, or a route that names another
    // provider, a second model or a different model for the check, is refused before anything is sent.
    const arbitrary = harness(provider);
    await run(arbitrary, provider);
    assert.equal(arbitrary.seen[0]!.body.model, MODELS[provider].fast);
    const refused = async (route: TextRoute) => {
      const stray = harness(provider);
      await assert.rejects(
        () =>
          stray.generator.generateAcceptedStages(v8(), new AbortController().signal, async () => {}, undefined, route, {
            provider,
            key: KEYS[provider],
          }),
        (error: unknown) => error instanceof DomainError && error.code === 'TEXT_ROUTE_INVALID',
      );
      assert.equal(stray.seen.length, 0);
    };
    const ref = (model: string, p: ByokProviderId | 'deepseek' = provider) => ({ provider: p, model });
    await refused({ draft: [ref('bad model!')], review: [ref('bad model!')] });
    await refused({
      draft: [ref(MODELS[provider].fast, 'deepseek')],
      review: [ref(MODELS[provider].fast, 'deepseek')],
    });
    await refused({ draft: [ref(MODELS[provider].fast)], review: [ref(MODELS[provider].review)] });
    await refused({
      draft: [ref(MODELS[provider].fast), ref('deepseek-v4-pro', 'deepseek')],
      review: [ref(MODELS[provider].fast)],
    });
  });

  test(`64 ${provider}: errors map into the existing categories; only definitely-not-billed ones may move on; everything else is UNKNOWN and never retried`, async () => {
    const P = provider.toUpperCase();
    const cases: [number, string, string, boolean][] = [
      [401, '{"error":{"message":"bad key"}}', `${P}_AUTH_FAILED`, true],
      [402, '{"error":{"message":"payment required"}}', `${P}_BALANCE_REQUIRED`, true],
      [
        provider === 'openai' ? 429 : 400,
        provider === 'openai'
          ? '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}'
          : '{"error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API"}}',
        `${P}_BALANCE_REQUIRED`,
        true,
      ],
      [429, '{"error":{"type":"rate_limit_error"}}', `${P}_RATE_LIMITED`, true],
      [500, 'oops', `${P}_UNAVAILABLE`, false],
      [503, 'busy', `${P}_UNAVAILABLE`, false],
      [529, 'overloaded', `${P}_UNAVAILABLE`, false],
      [400, '{"error":{"message":"bad request"}}', `${P}_REQUEST_REJECTED`, false],
      [404, '{"error":{"message":"model not found"}}', `${P}_REQUEST_REJECTED`, false],
      [422, '{"error":{"message":"unsupported parameter"}}', `${P}_REQUEST_REJECTED`, false],
    ];
    for (const [status, text, code, notBilled] of cases) {
      assert.equal(statusFailure(provider, status, text), code);
      assert.equal(isNotBilled(code), notBilled, code);
      // On a player's own key a refusal of the request itself means the model rejected it: that reply fails ONCE as known zero
      // charge (BYOK_MODEL_REJECTED), the model is marked 不可用 by the business object, nothing is retried.
      const modelRejected = code.endsWith('_REQUEST_REJECTED');
      const seenCode = modelRejected ? 'BYOK_MODEL_REJECTED' : code;
      if (modelRejected) assert.ok(isNotBilled(seenCode), 'known zero charge');
      const h = harness(provider, () => new Response(text, { status }));
      await assert.rejects(
        () => run(h, provider),
        (error: unknown) => {
          assert.ok(error instanceof TextGenerationFailure);
          assert.equal(error.code, seenCode);
          // Never a key, in the code or the message or the stage record.
          assert.ok(!JSON.stringify([error.code, error.message, error.generation]).includes(KEYS[provider]));
          return true;
        },
      );
      assert.equal(h.seen.length, 1, `${status}: exactly one send, never retried`);
    }
  });

  test(`64 ${provider}: a timeout is UNKNOWN: TEXT_REQUEST_TIMEOUT, one send, never retried`, async () => {
    // AbortSignal.timeout timers do not keep the process alive; this one does until the test ends.
    const keepAlive = setInterval(() => {}, 1000);
    const h = harness(provider);
    const slow = new DeepSeekTextGenerator({
      apiKey: 'deepseek-offline',
      callTimeoutMs: 40,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          h.seen.push({ url: String(_url), headers: {}, body: {}, raw: '' });
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    });
    await assert
      .rejects(
        () =>
          slow.generateAcceptedStages(
            v8(),
            new AbortController().signal,
            async () => {},
            undefined,
            h.route(MODELS[provider].fast),
            { provider, key: KEYS[provider] },
          ),
        (error: unknown) => error instanceof TextGenerationFailure && error.code === 'TEXT_REQUEST_TIMEOUT',
      )
      .finally(() => clearInterval(keepAlive));
    assert.equal(h.seen.length, 1);
    assert.ok(!isNotBilled('TEXT_REQUEST_TIMEOUT'));
  });

  test(`64 ${provider}: a malformed or unrelated answer is rejected, not guessed at`, async () => {
    for (const body of [{}, { choices: [] }, { type: 'error' }, { output: 'x' }, []]) {
      const h = harness(provider, () => Response.json(body));
      await assert.rejects(
        () => run(h, provider),
        (error: unknown) => error instanceof TextGenerationFailure && !isNotBilled(error.code),
      );
      assert.equal(h.seen.length, 1);
    }
  });
}

test('64 the key never appears in an error, a log line or the stage record, whatever the provider answers', async () => {
  const lines: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    for (const provider of ['anthropic', 'openai'] as const) {
      // A provider that echoes the key back in its error body must not get it into ours.
      for (const status of [401, 402, 429, 500]) {
        const h = harness(provider, () => new Response(`{"error":"bad key ${KEYS[provider]}"}`, { status }));
        try {
          await run(h, provider);
          assert.fail('must fail');
        } catch (error) {
          assert.ok(error instanceof TextGenerationFailure);
          const dump = JSON.stringify({ code: error.code, message: error.message, generation: error.generation });
          assert.ok(!dump.includes(KEYS[provider]) && !dump.includes('SECRET'));
          assert.match(error.code, /^[A-Z0-9_]+$/);
        }
      }
      const good = harness(provider);
      const { result, stages } = await run(good, provider);
      assert.ok(!JSON.stringify([result, stages]).includes(KEYS[provider]));
    }
  } finally {
    Object.assign(console, originals);
  }
  assert.ok(!lines.join('\n').includes('SECRET'));
  // A key of the wrong shape is "no key" and is never echoed.
  assert.equal(usableByokKey('has space inside'), undefined);
  assert.equal(usableByokKey('short'), undefined);
  assert.throws(
    () =>
      buildByokRequest('openai', 'bad key\nwith newline', {
        model: 'm',
        messages: [],
        tool: null,
        maxTokens: 1,
        user: 'u',
      }),
    (error: unknown) =>
      error instanceof Error && error.message === 'MODEL_UNAVAILABLE' && !error.message.includes('bad'),
  );
});

test('64 BYOK-only: never in the owner-paid list, never routable for a player without a key', () => {
  assert.ok(!(PLAYER_MODEL_IDS as readonly string[]).includes('anthropic'));
  assert.ok(!(PLAYER_MODEL_IDS as readonly string[]).includes('openai'));
  // Not billed-as-owner: no key means nothing is sent (see the per-provider test); the test key is not reachable from a route that
  // does not say so, and a player's own key is not read from the constructor.
  const generator = new DeepSeekTextGenerator({
    apiKey: 'deepseek-offline',
    testKeys: { anthropic: KEYS.anthropic, openai: KEYS.openai },
    fetch: async () => assert.fail('nothing may be sent'),
  });
  return assert.rejects(
    () =>
      generator.generateAcceptedStages(v8(), new AbortController().signal, async () => {}, undefined, {
        draft: [{ provider: 'anthropic', model: MODELS.anthropic.fast }],
        review: [{ provider: 'anthropic', model: MODELS.anthropic.fast }],
      }),
    (error: unknown) =>
      (error instanceof TextGenerationFailure && error.code === 'MODEL_UNAVAILABLE') ||
      (error instanceof DomainError && error.code === 'TEXT_ROUTE_INVALID'),
  );
});

test('64 every refusal that proves nothing ran is in the not-billed set; nothing else is', () => {
  for (const p of ['ANTHROPIC', 'OPENAI'])
    for (const kind of ['RATE_LIMITED', 'REGION_UNSUPPORTED', 'AUTH_FAILED', 'BALANCE_REQUIRED'])
      assert.ok(NOT_BILLED_CODES.has(`${p}_${kind}`));
  for (const p of ['ANTHROPIC', 'OPENAI'])
    for (const kind of ['UNAVAILABLE', 'OVERLOADED', 'REQUEST_REJECTED'])
      assert.ok(!NOT_BILLED_CODES.has(`${p}_${kind}`));
  // A model that rejected the request on a player's key is proven not run: known zero charge.
  assert.ok(NOT_BILLED_CODES.has('BYOK_MODEL_REJECTED'));
});

test('64 prices: usage reports stay complete for any model id (provider-wide list price, informational, blocks nothing)', () => {
  for (const provider of ['anthropic', 'openai']) {
    const priced = listPriceMicros(provider, 'a-model-that-did-not-exist-yesterday', {
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 500,
    });
    assert.ok(priced > 0, provider);
  }
  // Providers without a BYOK table keep costing an unknown model at 0.
  assert.equal(listPriceMicros('deepseek', 'unknown', { inputTokens: 1, outputTokens: 1 }), 0);
});
