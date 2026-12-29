import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Miniflare, type MiniflareOptions } from 'miniflare';
import { testModules } from './modules.ts';
import type { PreviewMode } from '../web/fixtures/worker-fixture.ts';

type WorkerArgs = [
  entry: string,
  objects: Record<string, string>,
  buckets?: string[],
  services?: { binding: string; entry: string; entrypoint: string }[],
  flags?: string[],
];

type Fixture =
  | { fixture: 'retention'; chatReview?: boolean }
  | { fixture: 'http'; publicFreeTier?: boolean; chatReview?: boolean; preview?: PreviewMode }
  /** The console's system pages on the real budget object (see WebCrossPathFixture), with the generation Worker for `preview`. */
  | { fixture: 'system'; preview: 'direction' };

function fixtureBinding(options: Fixture) {
  if (options.fixture === 'system') return { preview: options.preview };
  const chatReview = options.chatReview === true;
  if (options.fixture === 'retention') return { chatReview };
  return {
    chatReview,
    publicFreeTier: options.publicFreeTier === true,
    ...(options.preview ? { preview: options.preview } : {}),
  };
}

function fixtureArgs(options: Fixture): WorkerArgs {
  if (options.fixture === 'retention')
    return [
      'tests/web/fixtures/cloudflare-retention-worker.ts',
      { STATE: options.chatReview ? 'WebRetentionReviewFixture' : 'WebRetentionFixture' },
      ['MEDIA'],
    ];
  if (options.fixture === 'system')
    return [
      'tests/web/fixtures/cloudflare-cross-path-worker.ts',
      { STATE: 'WebCrossPathFixture', PREVIEW_BUDGET: 'PreviewBudgetFixture' },
      ['MEDIA'],
      [
        {
          binding: 'GENERATION',
          entry: 'tests/web/fixtures/cloudflare-generation-worker.ts',
          entrypoint: 'SyntheticWebGenerationService',
        },
      ],
      ['enable_request_signal'],
    ];

  const { publicFreeTier, chatReview, preview } = options;
  const state = publicFreeTier
    ? chatReview
      ? 'WebHTTPAllFixture'
      : 'WebHTTPBonusFixture'
    : chatReview
      ? 'WebHTTPReviewFixture'
      : 'WebHTTPFixture';
  const generation =
    preview === 'rehearsal' || preview === 'rehearsal-byok'
      ? 'tests/web/fixtures/cloudflare-rehearsal-generation-worker.ts'
      : 'tests/web/fixtures/cloudflare-generation-worker.ts';
  const entrypoint =
    preview === 'rehearsal-byok' ? 'SyntheticTestKeyGenerationService' : 'SyntheticWebGenerationService';
  return [
    'tests/web/fixtures/cloudflare-http-worker.ts',
    { STATE: state, ...(preview ? { PREVIEW_BUDGET: 'PreviewBudgetFixture' } : {}) },
    ['MEDIA'],
    preview ? [{ binding: 'GENERATION', entry: generation, entrypoint }] : [],
    ['enable_request_signal'],
  ];
}

export function offlineWorker(entry: string, flags: string[], onOutbound: () => void, body: string | null = null) {
  return {
    modules: testModules(entry),
    modulesRoot: resolve('.'),
    compatibilityDate: '2026-07-30',
    compatibilityFlags: ['nodejs_compat', ...flags],
    outboundService: () => {
      onOutbound();
      return new Response(body, { status: 403 });
    },
  };
}

/** Only a restart of this runtime reuses its store. Options include the bindings set after namespace discovery. */
export function persistentRuntime(prefix: string, options: MiniflareOptions) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const config = { ...options, durableObjectsPersist: dir, r2Persist: join(dir, 'r2') };
  let mf = new Miniflare(config);
  return {
    get mf() {
      return mf;
    },
    async restart() {
      await mf.dispose();
      mf = new Miniflare(config);
    },
    async dispose() {
      await mf.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function localRuntime(t: TestContext, ...args: WorkerArgs | [options: Fixture]) {
  const [entry, objects, buckets = [], services = [], flags = []] = args.length === 1 ? fixtureArgs(args[0]) : args;
  const migrations = readdirSync('apps/server/migrations')
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort()
    .map((name, i) => ({ version: i + 1, sql: readFileSync(join('apps/server/migrations', name), 'utf8') }));
  let externalRequests = 0;
  const worker = (path: string) => offlineWorker(path, flags, () => externalRequests++, 'Forbidden');
  const options = {
    ...worker(entry),
    durableObjects: Object.fromEntries(
      Object.entries(objects).map(([name, className]) => [name, { className, useSQLite: true }]),
    ),
    r2Buckets: buckets,
    bindings: {
      MIGRATIONS: JSON.stringify(migrations),
      ...(args.length === 1 ? { FIXTURE: fixtureBinding(args[0]) } : {}),
    },
  };
  const config = services.length
    ? {
        workers: [
          {
            ...options,
            name: 'business',
            serviceBindings: Object.fromEntries(
              services.map((s) => [s.binding, { name: s.binding, entrypoint: s.entrypoint }]),
            ),
          },
          ...services.map((s) => ({ name: s.binding, ...worker(s.entry) })),
        ],
      }
    : options;
  const runtime = persistentRuntime('cf2-local-', config);
  t.after(async () => {
    await runtime.dispose();
    assert.equal(externalRequests, 0);
  });
  return {
    request: (url: string, init?: Parameters<Miniflare['dispatchFetch']>[1]) => runtime.mf.dispatchFetch(url, init),
    async call<T>(path: string, body?: unknown, status = 200, bearer?: string): Promise<T> {
      const response = await runtime.mf.dispatchFetch('http://localhost' + path, {
        ...(bearer ? { headers: { authorization: bearer } } : {}),
        ...(body === undefined ? {} : { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }),
      });
      const bodyText = await response.text();
      assert.equal(response.status, status, bodyText);
      return JSON.parse(bodyText) as T;
    },
    restart: runtime.restart,
  };
}
