/**
 * the data the offline fixture cannot produce for 系统状态, so its tables can be measured with real rows: fourteen days
 * of 技术指标, a cleanup failure, three 未确认的调用 (one with a long error code), seven days of 回复结束 with its 群聊 table and
 * a 失败回复诊断 of two conversations. Applied by intercepting the reads; nothing is stored and nothing reaches a provider. `page` is a Playwright page.
 */
/** The sections of 系统状态 that ask for their rows when they come on screen, with what each shows once it has them. */
const ON_SCREEN_SECTIONS = [
  ['.sys-reply-ends', '.admin-table-region'],
  ['.sys-failed-replies', '.admin-table-region'],
  ['.system-metrics', '.ops-grid'],
] as const;
/** Brings each of those sections on screen, waits for its tables, and goes back to the top of the page. */
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
export async function showSystemSections(page: any) {
  for (const [section, table] of ON_SCREEN_SECTIONS) {
    await page.locator(section).scrollIntoViewIfNeeded();
    await page.locator(`${section} ${table}`).first().waitFor({ timeout: 10_000 });
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
export async function mockSystemRows(page: any) {
  const pct = (s: number, a: number, b: number) => ({ samples: s, p50Ms: s ? a : null, p95Ms: s ? b : null });
  const day = (i: number) => ({
    day: `2026-11-${String(20 - i).padStart(2, '0')}`,
    operations: 1234 + i * 77,
    textQueueWait: pct(120 + i, 420, 2310),
    audioQueueWait: pct(90, 1840, 9120),
    textStage: pct(120, 3100, 12800),
    audioStage: pct(0, 0, 0),
    rateLimitRetries: i,
    fallbacks: 2 * i,
    review: { samples: 118, changed: 23 + i, rate: 0.19 },
    memoryDropped: { topics: 3, facts: 12 },
    cache: {
      draft: { calls: 100, hitTokens: 120000, missTokens: 30000, hitRatio: 0.8 },
      review: { calls: 100, hitTokens: 12000, missTokens: 30000, hitRatio: 0.29 },
    },
    embedding: { calls: 321, texts: 400, failures: 2, unknowns: 1, queryFallbacks: 0, queryTimeouts: 0 },
  });
  const groups = (n: number) => ({
    turns: 412 * n,
    oneReply: 190 * n,
    twoReplies: 150 * n,
    threeOrMoreReplies: 60 * n,
    cutSafety: 2 * n,
    cutSuperseded: 31 * n,
    failed: 9 * n,
    skipped: 14 * n,
    unknown: n,
    groupPoints: 9_888 * n,
    privatePoints: 41_236 * n,
  });
  // biome-ignore lint/suspicious/noExplicitAny: Playwright route
  await page.route('**/admin/system/status', async (route: any) => {
    const response = await route.fetch();
    const body = await response.json();
    body.retention = {
      failing: 2,
      oldestAgeBucket: '1-7d',
      lastSuccessAt: Date.UTC(2026, 10, 19, 3, 0),
      purging: 1,
      oldestPurgingMinutes: 20,
      failures: [
        {
          code: 'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
          phase: 'purge',
          sub: 'chat',
          errorName: 'TypeError',
          messageShape: 'Cannot read properties of undefined',
          table: 'web_messages',
          count: 3,
        },
        {
          code: 'WEB_RETENTION_FAILED',
          phase: 'sweep',
          sub: 'audio',
          errorName: 'Error',
          messageShape: 'database is locked',
          count: 1,
        },
      ],
    };
    return route.fulfill({ response, json: body });
  });
  // biome-ignore lint/suspicious/noExplicitAny: Playwright route
  await page.route('**/admin/system/reply-ends', (route: any) =>
    route.fulfill({
      json: {
        replyEnds: {
          days: Array.from({ length: 7 }, (_, i) => ({
            day: `2026-11-${String(14 + i).padStart(2, '0')}`,
            failed: 3 + i * 4,
            cancelled: i,
            batchRefused: i % 3,
            breakerOpen: i === 5 ? 2 : 0,
            alarmNoProgress: i === 6 ? 1 : 0,
          })),
          top: [
            { kind: 'failed', code: 'QUEUE_LANE_BUSY', stage: 'queue', n: 31, avgRunMs: 0 },
            { kind: 'failed', code: 'DISPATCH_REFUSED', stage: 'dispatch', n: 12, avgRunMs: 61_000 },
            { kind: 'failed', code: 'PROVIDER_UNCONFIRMED', stage: 'review', n: 4, avgRunMs: 18_400 },
            { kind: 'cancelled', code: 'PLAYER_CANCELLED', stage: 'draft', n: 3, avgRunMs: 2_100 },
            { kind: 'batch_refused', code: 'WEB_DAILY_LIMIT_REACHED', stage: 'batching', n: 2, avgRunMs: 0 },
          ],
          events: [
            { kind: 'breaker_open', code: 'WEB_BUDGET_BREAKER_OPEN', n: 2, maxMs: 60_000 },
            { kind: 'alarm_no_progress', code: 'turns,retention', n: 1, maxMs: 300_000 },
          ],
          groups: { today: groups(1), last24h: groups(3) },
        },
      },
    }),
  );
  // biome-ignore lint/suspicious/noExplicitAny: Playwright route
  await page.route('**/admin/system/stage-latency', (route: any) =>
    route.fulfill({ json: { days: Array.from({ length: 14 }, (_, i) => day(i)) } }),
  );
  // biome-ignore lint/suspicious/noExplicitAny: Playwright route
  await page.route('**/admin/system/failed-replies', async (route: any) => {
    const at = Date.UTC(2026, 10, 20, 9, 0);
    const base = {
      status: 'failed',
      deadlineAt: 0,
      endedAtKind: 'estimated',
      endCode: null,
      endStage: null,
      endDetail: null,
      endHttpStatus: null,
      endErrorType: '',
      lastStage: 'queue',
      quota: 'released',
      queueMs: 60_000,
      runMs: null,
      guardRefused: null,
      queuedAtAdmission: 0,
      chosenModel: 'deepseek',
      writer: null,
      attempts: [],
    };
    const rows = Array.from({ length: 12 }, (_, i) => ({
      ...base,
      conversation: i % 3 === 2 ? 'C2' : 'C1',
      createdAt: at + i * 240_000,
      deadlineAt: at + i * 240_000 + 300_000,
      endedAt: at + i * 240_000 + 60_000,
      endedAtKind: i > 8 ? 'recorded' : 'estimated',
      endCode: i > 8 ? 'QUEUE_LANE_BUSY' : null,
      endStage: i > 8 ? 'queue' : null,
      openAtAdmission: i % 2,
      lengthBucket: i % 3 === 2 ? '20-79' : '200+',
      sincePreviousMs: i ? 240_000 : null,
    }));
    return route.fulfill({
      json: {
        days: 30,
        rows,
        truncated: false,
        conversations: [
          {
            conversation: 'C1',
            failed: 8,
            published: 0,
            firstAt: at,
            lastAt: at + 11 * 240_000,
            lengthBucket: '200+',
            codes: [
              { code: null, n: 6 },
              { code: 'QUEUE_LANE_BUSY', n: 2 },
            ],
            lastStages: [{ stage: 'queue', n: 8 }],
            maxOpenAtAdmission: 1,
            longestRun: 8,
          },
          {
            conversation: 'C2',
            failed: 4,
            published: 1,
            firstAt: at + 2 * 240_000,
            lastAt: at + 11 * 240_000,
            lengthBucket: '20-79',
            codes: [{ code: null, n: 4 }],
            lastStages: [{ stage: 'queue', n: 4 }],
            maxOpenAtAdmission: 0,
            longestRun: 3,
          },
        ],
      },
    });
  });
  // biome-ignore lint/suspicious/noExplicitAny: Playwright route
  await page.route('**/admin/system/unknown-calls', async (route: any) => {
    const calls = (
      [
        [
          'live',
          'U7K2-9QXM',
          'deepseek',
          'deepseek-v4-pro',
          'review',
          1_320_000,
          86_400_000 * 2.4,
          'WEB_PROVIDER_RESULT_UNKNOWN',
        ],
        ['live', 'H3P8-2DLA', 'fish', 's2.1-pro', 'speech', 45_100, 3_600_000 * 5, 'SPEECH_CALL_UNKNOWN'],
        [
          'live',
          'B6T1-5NWC',
          'gemini',
          'gemini-3.8-flash',
          'draft',
          220_000,
          540_000,
          'WEB_PROVIDER_TIMEOUT_AFTER_SEND',
        ],
        ['rehearsal', 'R4M9-7KZE', 'deepseek', 'deepseek-v4-pro', 'judge', 310_000, 3_600_000, 'CONSOLE_LEASE_EXPIRED'],
        ['clip', 'C2X5-8RTB', 'deepseek', 'deepseek-v4-pro', 'text', 1_400, 7_200_000, 'DEEPSEEK_UNAVAILABLE'],
        // A co-creation call comes without its model.
        ['tidy', 'T9E3-4KJW', 'deepseek', '', 'text', 52_000, 900_000, 'COCREATION_TIDY_PROVIDER_FAILED'],
      ] as const
    ).map(([source, code, provider, model, stage, heldMicros, ageMs, errorCode]) => ({
      code,
      source,
      provider,
      model,
      stage,
      heldMicros,
      ageMs,
      errorCode,
      httpStatus: null,
      errorType: '',
    }));
    return route.fulfill({ json: { calls, other: { embed: 2 }, resolved: 4 } });
  });
}
