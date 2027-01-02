import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderApi, ProviderApiError } from '../../../src/services/provider-api.ts';
import { turnstileCheck } from '../../../src/services/turnstile-widget.ts';
import { openAccountSheet, loginError } from '../../../src/features/account/account-sheet.ts';
import { renderSignedOut, type SignedOutApi } from '../../../src/features/account/signed-out-page.ts';
import { providerStartFailure } from '../../../src/features/prototype/provider-start-error.ts';
import { type FakeElement, flush, installFakeDom } from '../fake-dom.ts';

type Widget = Record<string, (value?: string) => void>;
/** What one challenge (a render or a reset) does; 'silent' never answers, 'click' asks for a click and waits. */
type Outcome = 'pass' | 'silent' | 'click' | 'expired' | 'timeout' | { error: string };
const NOT_PASSED = '人机验证没通过，请再试一次。';
const NOT_LOADED = '人机验证加载不出来，换个浏览器或网络再试。';
const EXPIRED = '验证过期了，请刷新页面再试。';

/** A Turnstile whose challenges end as listed, in order. Every pass gives a new token, as Cloudflare's does. */
function turnstile(t: test.TestContext, outcomes: Outcome[]) {
  const doc = installFakeDom(t);
  const calls: string[] = [];
  const options: Record<string, unknown>[] = [];
  let widget: Widget = {};
  let issued = 0;
  const run = () => {
    const outcome = outcomes.shift() ?? 'silent';
    queueMicrotask(() => {
      if (outcome === 'pass') widget.callback!(`token-${++issued}`);
      else if (outcome === 'expired') widget['expired-callback']!();
      else if (outcome === 'timeout') widget['timeout-callback']!();
      else if (outcome === 'click') widget['before-interactive-callback']!();
      else if (outcome !== 'silent') widget['error-callback']!(outcome.error);
    });
  };
  const api = {
    render(_box: unknown, given: Record<string, unknown>) {
      calls.push('render');
      options.push(given);
      widget = given as Widget;
      run();
      return 'w1';
    },
    reset(id: string) {
      calls.push(`reset ${id}`);
      run();
    },
    remove(id: string) {
      calls.push(`remove ${id}`);
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { turnstile: api } });
  t.after(() => Reflect.deleteProperty(globalThis, 'window'));
  return { doc, calls, options, widget: () => widget };
}

/** A server that, like TurnstileGate, accepts a token once; `refuse` tokens never pass. */
function server(refuse: string[] = []) {
  const sent: string[] = [];
  const api = new ProviderApi(async (url, init) => {
    if (String(url).endsWith('/account'))
      return Response.json({ signupEnabled: true, signedIn: false, features: { turnstileSiteKey: '0x4AAAAAAA' } });
    const token = (init!.headers as Record<string, string>)['X-Turnstile-Token'];
    if (!token) return Response.json({ error: { code: 'TURNSTILE_REQUIRED' } }, { status: 403 });
    const used = sent.includes(token);
    sent.push(token);
    return used || refuse.includes(token)
      ? Response.json({ error: { code: 'TURNSTILE_FAILED' } }, { status: 403 })
      : Response.json({ challengeId: 'c1', expiresAt: 5, resendAfterMs: 60_000 });
  });
  return { api, sent };
}
const code = { purpose: 'signup', email: 'p@example.com' } as const;

for (const [name, first] of [
  ['an error', { error: '300010' }],
  ['a timeout', 'timeout'],
  ['an expiry', 'expired'],
  ['no answer at all', 'silent'],
] as [string, Outcome][])
  test(`${name}, then a pass: the widget is reset once and one fresh token is sent`, async (t) => {
    const { calls, options } = turnstile(t, [first, 'pass']);
    const { api, sent } = server();
    api.setHumanCheck(turnstileCheck({ solveMs: 20 }));
    await api.requestEmailCode(code);
    assert.deepEqual(calls, ['render', 'reset w1', 'remove w1']);
    assert.deepEqual(sent, ['token-1']);
    // Turnstile's own repeats are off: with them on, a second reset would run beside this one.
    assert.deepEqual(
      ['retry', 'refresh-expired', 'refresh-timeout'].map((key) => options[0]![key]),
      ['never', 'never', 'never'],
    );
  });

for (const [name, outcomes, line, failure] of [
  ['two errors', [{ error: '300010' }, { error: '600010' }], NOT_PASSED, 'TURNSTILE_FAILED'],
  ['two expiries', ['expired', 'expired'], EXPIRED, 'TURNSTILE_EXPIRED'],
  ['two timeouts', ['timeout', 'timeout'], EXPIRED, 'TURNSTILE_EXPIRED'],
  ['two silences', ['silent', 'silent'], EXPIRED, 'TURNSTILE_EXPIRED'],
  ["Cloudflare's own time limits", [{ error: '110600' }, { error: '110620' }], EXPIRED, 'TURNSTILE_EXPIRED'],
  ["Cloudflare's frame not loading", [{ error: '200500' }, { error: '200500' }], NOT_LOADED, 'TURNSTILE_LOAD_FAILED'],
] as [string, Outcome[], string, string][])
  test(`${name}: no third try, no token sent, and 发送验证码 shows the line for that cause`, async (t) => {
    const { doc, calls } = turnstile(t, outcomes);
    const { api, sent } = server();
    let reason: unknown;
    const check = turnstileCheck({ solveMs: 20 });
    api.setHumanCheck((...args) =>
      check(...args).catch((error: unknown) => {
        reason = error;
        throw error;
      }),
    );
    openAccountSheet({ api, mode: 'signup', signupEnabled: true, mount: doc.body as unknown as HTMLElement });
    doc.body.querySelector('input[name="email"]')!.value = 'p@example.com';
    doc.body.querySelector('form')!.dispatch('submit');
    const status = doc.body.querySelector('.acct-status')!;
    while (!status.textContent) await flush();
    assert.equal(status.textContent, line);
    assert.equal((reason as ProviderApiError).code, failure);
    assert.deepEqual(calls, ['render', 'reset w1', 'remove w1']);
    assert.deepEqual(sent, []);
  });

/** A check that asks for a click, left alone for five times the solve limit; `phases` is what the page is told, in order. */
async function waitingForClick(t: test.TestContext, outcomes: Outcome[]) {
  const page = turnstile(t, outcomes);
  const phases: string[] = [];
  let cancel = () => {};
  let ended = false;
  const check = turnstileCheck({
    solveMs: 20,
    onPhase: (phase, stop) => {
      phases.push(phase);
      cancel = stop;
    },
  })('0x4AAAAAAA', 'code').finally(() => (ended = true));
  check.catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(ended, false, 'the solve limit does not run while the widget waits for a click');
  assert.deepEqual([page.calls, phases], [['render'], ['solving', 'interactive']]);
  return { ...page, check, phases, cancel: () => cancel() };
}

test('a wanted click has no time limit; after the click the check passes', async (t) => {
  const { widget, check, phases, calls } = await waitingForClick(t, ['click']);
  widget()['after-interactive-callback']!();
  widget().callback!('token-click');
  assert.equal(await check, 'token-click');
  assert.deepEqual(phases, ['solving', 'interactive', 'solving', 'done']);
  assert.deepEqual(calls, ['render', 'remove w1']);
});

test('the solve limit runs again once the click is made: silence after it is reset once, then fails', async (t) => {
  const { widget, check, phases, calls } = await waitingForClick(t, ['click', 'silent']);
  widget()['after-interactive-callback']!();
  await assert.rejects(check, (e: ProviderApiError) => e.code === 'TURNSTILE_EXPIRED');
  assert.deepEqual(phases, ['solving', 'interactive', 'solving', 'solving', 'done']);
  assert.deepEqual(calls, ['render', 'reset w1', 'remove w1']);
});

test('cancelling a check that waits for a click ends it as not passed, with no reset', async (t) => {
  const { cancel, check, phases, calls } = await waitingForClick(t, ['click']);
  cancel();
  await assert.rejects(check, (e: ProviderApiError) => e.code === 'TURNSTILE_FAILED');
  assert.equal(phases.at(-1), 'done');
  assert.deepEqual(calls, ['render', 'remove w1']);
});

test('the script does not load: the check says so, nothing is rendered, and every try uses the exact address', async (t) => {
  const { doc: page, calls } = turnstile(t, ['pass']);
  const loaded = window.turnstile;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  type Script = { src: string; onload(): void; onerror(): void };
  const asked: string[] = [];
  let answer = (script: Script) => script.onerror();
  const doc = {
    createElement: (tag: string) => (tag === 'script' ? { remove() {} } : page.createElement(tag)),
    body: page.body,
    head: {
      append: (script: Script) => {
        asked.push(script.src);
        queueMicrotask(() => answer(script));
      },
    },
  } as unknown as Document;
  const { api, sent } = server();
  const loadFailed = (e: ProviderApiError) => e.code === 'TURNSTILE_LOAD_FAILED';
  api.setHumanCheck(turnstileCheck({ doc }));
  await assert.rejects(api.requestEmailCode(code), loadFailed);
  const exact = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  assert.deepEqual(asked, [exact, exact], 'a failed load is repeated once, at once');
  // and a script that hangs until the limit
  answer = () => {};
  api.setHumanCheck(turnstileCheck({ doc, loadMs: 5 }));
  await assert.rejects(api.requestEmailCode(code), loadFailed);
  assert.deepEqual([calls, sent], [[], []]);
  // the next try fails once more, and its repeat passes
  answer = (script) => {
    answer = (repeat) => {
      window.turnstile = loaded!;
      repeat.onload();
    };
    script.onerror();
  };
  await api.requestEmailCode(code);
  assert.deepEqual(asked.slice(2), [exact, exact, exact], 'the one that hung, then the failed one and its repeat');
  assert.deepEqual([calls, sent], [['render', 'remove w1'], ['token-1']]);
});

test('a check nobody waits for any more ends and takes its widget away', async (t) => {
  const { calls } = turnstile(t, ['click']);
  const stop = new AbortController();
  const check = turnstileCheck()('0x4AAAAAAA', 'guest', undefined, stop.signal);
  await flush();
  stop.abort();
  await assert.rejects(check, (e: ProviderApiError) => e.code === 'TURNSTILE_FAILED');
  assert.deepEqual(calls, ['render', 'remove w1']);
  await assert.rejects(turnstileCheck()('0x4AAAAAAA', 'guest', undefined, stop.signal));
  assert.deepEqual(calls, ['render', 'remove w1'], 'one that was ended before its script came renders nothing');
});

test('a used token is never sent twice: after a refusal, and for the next request, a new one is made', async (t) => {
  turnstile(t, ['pass', { error: '300010' }, 'pass', 'pass']);
  const { api, sent } = server(['token-1']);
  api.setHumanCheck(turnstileCheck());
  await assert.rejects(api.requestEmailCode(code), (e: ProviderApiError) => e.code === 'TURNSTILE_FAILED');
  assert.deepEqual(sent, ['token-1'], "the server's refusal is not repeated with the same token");
  await api.requestEmailCode(code);
  await api.requestEmailCode(code);
  assert.deepEqual(sent, ['token-1', 'token-2', 'token-3']);
});

test('the login sheet, the signed-out page and the start screen show the same three causes', async (t) => {
  const doc = installFakeDom(t);
  for (const [failure, line, title] of [
    ['TURNSTILE_LOAD_FAILED', NOT_LOADED, '人机验证加载不出来'],
    ['TURNSTILE_EXPIRED', EXPIRED, '验证过期了'],
    ['TURNSTILE_FAILED', NOT_PASSED, '人机验证没通过'],
    ['TURNSTILE_REQUIRED', NOT_PASSED, '人机验证没通过'],
  ] as const) {
    const error = new ProviderApiError(0, failure);
    assert.equal(loginError(error), line);
    assert.equal(providerStartFailure(error).title, title);
    const root = doc.createElement('div');
    const page = renderSignedOut(root as unknown as HTMLElement, {
      api: {
        account: async () => ({ signupEnabled: true, signedIn: false }),
        abandonSession: async () => {},
        bootstrap: async () => {
          throw error;
        },
      } as unknown as SignedOutApi,
      reload: () => assert.fail('no reload after a failed check'),
    });
    await page.ready;
    (root as FakeElement).querySelectorAll('button')[2]!.click();
    await flush();
    assert.equal(root.querySelector('.signed-out-notice')!.textContent, line);
  }
});
