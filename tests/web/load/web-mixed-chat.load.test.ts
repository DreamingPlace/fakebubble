import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { REALISTIC, topology54, type Player, type Topology54 } from '../fixtures/topology-54.ts';

/**
 * ACCEPTANCE: private and group chat together on the real edge, business Durable Object, budget and generation Workers in
 * workerd, with the production limits and realistic provider latency (draft 2-5 s, review 2-5 s, voice 3-8 s, every 20th call 15 s).
 * A burst of N player messages inside 10 seconds, sent as the page sends them (bubbles; the reply is a turn that closes after 4 s of
 * quiet): half go to private chats and half to groups of three, where 1, 2 or 3 characters answer, each with 1 or 2 voice bubbles.
 * One player in four sends a second message to another chat while the first is being answered. Every 10th speech call is refused
 * with HTTP 429 and every 10th first message of a kind is refused by the text provider. The same N messages, all private, run next
 * on fresh Workers: private chat must fare about the same in both.
 *
 * MIXED_LOAD_SCALE multiplies every provider wait and the send window (1 = the real figures); the 4 s quiet period, the 15 s voice
 * wait and the Workers' own time do not scale. MIXED_LOAD_SIZES picks the values of N, for example 50,100,200. The numbers are
 * printed as `MIXEDLOAD {...}`. CHECK_TIMING_BUDGET=off (GitHub CI) prints the p95 wait comparison without asserting it; p50 and
 * every other assertion stay on.
 */
const SCALE = Number(process.env.MIXED_LOAD_SCALE ?? 0.1);
const SIZES = (process.env.MIXED_LOAD_SIZES ?? '100').split(',').map(Number);
const LIMITS = {
  MAX_TEXT_RUNNING: '60',
  MAX_AUDIO_RUNNING: '14',
  MAX_WAITING_OPERATIONS: '400',
  AUDIO_FALLBACK_WAIT_MS: '15000',
};
const ENV = {
  ...LIMITS,
  CONNECTION_LIMIT: '6',
  CONNECTION_HUNG_MS: '90000',
  SIGNUP_BONUS_ENABLED: 'true',
  PLAYER_MODEL_CHOICE_ENABLED: 'true',
  PLAYER_TEXT_MODELS: 'deepseek',
  GROUP_CHAT: 'all',
};
const API = '/api/web/provider';
const MEMBERS = ['wei-guagua', 'jojo', 'chen-jimi'];
const TEXT = '压力测试：今天过得怎么样？';
const REFUSED = '【拒绝】';

type Kind = 'private' | 'group';
interface Message {
  player: number;
  kind: Kind;
  /** The private chat it goes to (ignored for a group). */
  character: string;
  at: number;
  /** The player's second message, sent while the first is being answered. */
  second: boolean;
  refused: boolean;
}
interface Ledger {
  bubbles: { message_id: string; state: string; operation_id: string | null; created_at: number }[];
  replies: {
    id: string;
    principal: string;
    status: string;
    created_at: number;
    leased: number;
    started_at: number | null;
    published_at: number | null;
    ended_at: number | null;
    end_code: string | null;
    end_stage: string | null;
    detail: string | null;
    fallback_reason: string | null;
    audio_rate_limit_retries: number | null;
    bubbles: number;
    voiced: number;
  }[];
  turns: { id: string; state: string; end_code: string | null }[];
  speakers: { turn_id: string; operation_id: string | null }[];
  capacity: { provider: string; stage: string; phase: string; capacity: number; reserved: number }[];
  /** Provider calls with no known bill: each row's money is held. */
  openCalls: {
    operation_id: string;
    phase: string;
    ordinal: number;
    provider: string;
    state: string;
    held_micros: number;
  }[];
  runningSegments: number;
  thrown: string[];
  noted: { code: string | null; detail: string | null; note_code: string | null }[];
}

/** N messages inside 10 seconds. `mixed` false sends the same messages from the same players, every one to a private chat. */
function schedule(n: number, mixed: boolean) {
  let seed = 61;
  const rand = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const seconds = Math.round(n / 5);
  const players = n - seconds;
  const messages: Message[] = [];
  const ordinal: Record<Kind, number> = { private: 0, group: 0 };
  for (let player = 0; player < players; player++) {
    const kind: Kind = mixed && player % 2 ? 'group' : 'private';
    const at = rand() * 8_000 * SCALE;
    messages.push({ player, kind, character: 'wei-guagua', at, second: false, refused: ordinal[kind]++ % 10 === 5 });
    // The second message goes to the other kind of chat, or in the private-only run to another character.
    if (player < seconds)
      messages.push({
        player,
        kind: mixed && kind === 'private' ? 'group' : 'private',
        character: 'jojo',
        at: at + 1_500 * SCALE,
        second: true,
        refused: false,
      });
  }
  return { players, messages: messages.sort((a, b) => a.at - b.at) };
}

async function post(f: Topology54, player: Player, path: string, body: unknown, status: number) {
  const response = await f.call(
    {
      action: 'edge',
      path: API + path,
      method: 'POST',
      headers: {
        cookie: player.cookie,
        origin: 'https://fixture.invalid',
        'x-csrf-token': player.csrf,
        'content-type': 'application/json',
        'cf-connecting-ip': player.ip,
      },
      body,
    },
    status,
  );
  return (await response.json()) as any;
}

/** The page's polling while a reply is on the way. Counts the polls the server refused for its request caps (HTTP 429). */
async function watch(f: Topology54, player: Player, path: string, deadline: number) {
  let refused = 0,
    error: string | null = null;
  while (Date.now() < deadline) {
    await sleep(1_200 + Math.random() * 600);
    try {
      const response = await f.call({
        action: 'edge',
        path: API + path + '/turn',
        headers: { cookie: player.cookie, 'cf-connecting-ip': player.ip },
      });
      const turn = (await response.json()) as { state: string };
      if (turn.state === 'idle' || turn.state === 'refused') break;
    } catch (failure) {
      // Kept, not thrown: nothing awaits this promise until the burst has drained.
      if ((failure as { actual?: unknown }).actual !== 429) {
        error = (failure as Error).message;
        break;
      }
      refused++;
    }
  }
  return { refused, error };
}

const ledger = (f: Topology54) => f.business('/__test/replies') as Promise<Ledger>;
const settled = ({ bubbles, replies, turns }: Ledger) =>
  bubbles.every((b) => b.state !== 'pending') &&
  turns.every((t) => t.state === 'ended') &&
  replies.every((r) => ['published', 'failed', 'cancelled', 'unknown'].includes(r.status));

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]! : null;
};
const spread = (ms: number[]) => ({ n: ms.length, p50: percentile(ms, 50), p95: percentile(ms, 95) });
const tally = (values: readonly (string | number)[]) =>
  values.reduce<Record<string, number>>((a, v) => ((a[v] = (a[v] ?? 0) + 1), a), {});

/** One burst on fresh Workers; asserts what must hold whatever the mix, and answers the numbers. */
async function run(t: TestContext, n: number, mixed: boolean) {
  const f = await topology54(t, undefined, ENV);
  await f.install();
  await f.configure({
    ...REALISTIC,
    scale: SCALE,
    speech429Every: 10,
    refuseMarker: REFUSED,
    mixedBubbles: true,
  });
  const { players: count, messages } = schedule(n, mixed);
  const players: Player[] = [];
  for (let from = 0; from < count; from += 20)
    players.push(
      ...(await Promise.all(Array.from({ length: Math.min(20, count - from) }, (_, i) => f.newPlayer(from + i)))),
    );
  assert.equal((await f.business('/__test/register')).registered, count);
  // Equal shares, so that every speaker count is measured (the console's default is 45 / 40 / 15).
  await f.business('/__test/group-settings', { priceMultiplier: 2, maxSpeakers: 3, speakerWeights: [34, 33, 33] });
  const groups = new Map<number, string>();
  for (const { player, kind } of messages)
    if (kind === 'group' && !groups.has(player)) {
      const made = await post(f, players[player]!, '/groups', { requestId: randomUUID(), characterIds: MEMBERS }, 201);
      groups.set(player, made.group.groupId);
    }

  const started = Date.now();
  const sent = await Promise.all(
    messages.map(async (message) => {
      await sleep(message.at);
      const player = players[message.player]!;
      const chat =
        message.kind === 'group' ? `/groups/${groups.get(message.player)}` : `/characters/${message.character}`;
      const body = { requestId: randomUUID(), text: message.refused ? TEXT + REFUSED : TEXT };
      const { messageId } = await post(f, player, chat + '/bubbles', body, 202);
      return { ...message, messageId: messageId as string, polls: watch(f, player, chat, started + 240_000) };
    }),
  );
  let book = await ledger(f);
  while (!settled(book) && Date.now() < started + 240_000) {
    await sleep(500);
    book = await ledger(f);
  }
  const idleMs = Date.now() - started;
  const polls = await Promise.all(sent.map((s) => s.polls));
  const pollsRefused = polls.reduce((sum, p) => sum + p.refused, 0);
  // The last reply's slot and money are released right after its publication (an UNKNOWN call's money never is).
  await sleep(2_000);
  book = await ledger(f);
  const connections = await f.business('/__test/connections');
  const spending = (await f.business('/__test/state')).spending as { provider: string; held_micros: number }[];
  const stats = await f.stats();

  const bubbles = new Map(book.bubbles.map((b) => [b.message_id, b]));
  const replies = new Map(book.replies.map((r) => [r.id, r]));
  const turns = new Map(book.turns.map((turn) => [turn.id, turn]));
  const results = sent.map((message) => {
    const bubble = bubbles.get(message.messageId)!;
    const reply = bubble.operation_id === null ? undefined : replies.get(bubble.operation_id);
    return {
      ...message,
      sentAt: bubble.created_at,
      turnId: bubble.operation_id,
      answered: reply?.status === 'published',
      waitMs: reply?.status === 'published' ? reply.published_at! - bubble.created_at : null,
    };
  });
  const chat = (kind: Kind, second: boolean) => {
    const own = results.filter((r) => r.kind === kind && r.second === second);
    return {
      messages: own.length,
      failureRate: own.length ? own.filter((r) => !r.answered).length / own.length : 0,
      unexpectedFailures: own.filter((r) => r.answered === r.refused).length,
      wait: spread(own.flatMap((r) => (r.waitMs === null ? [] : [r.waitMs]))),
    };
  };
  const allPrivate = results.filter((r) => r.kind === 'private');
  // Turn length: from the player's message to the last speaker's reply, for the turns that ran to their end.
  const turnMs: Record<number, number[]> = { 1: [], 2: [], 3: [] };
  for (const result of results) {
    if (result.kind !== 'group' || turns.get(result.turnId!)?.end_code !== 'done') continue;
    const ends = book.speakers
      .filter((s) => s.turn_id === result.turnId)
      .map((s) => replies.get(s.operation_id!)!.published_at!);
    turnMs[ends.length]!.push(Math.max(...ends) - result.sentAt);
  }
  // A player's replies, in the order they started: each must start after the one before it ended.
  let overlaps = 0,
    openTogether = 0;
  const endOf = (r: Ledger['replies'][number]) => r.published_at ?? r.ended_at ?? Infinity;
  for (const principal of new Set(book.replies.map((r) => r.principal))) {
    const own = book.replies.filter((r) => r.principal === principal);
    const ran = own.filter((r) => r.started_at !== null).sort((a, b) => a.started_at! - b.started_at!);
    for (let i = 1; i < ran.length; i++) if (ran[i]!.started_at! < endOf(ran[i - 1]!)) overlaps++;
    const made = own.sort((a, b) => a.created_at - b.created_at);
    for (let i = 1; i < made.length; i++) if (made[i]!.created_at < endOf(made[i - 1]!)) openTogether++;
  }
  const capacityUnavailable =
    book.noted.filter((row) => Object.values(row).includes('WEB_EXTERNAL_CAPACITY_UNAVAILABLE')).length +
    f.logs.join('').split('WEB_EXTERNAL_CAPACITY_UNAVAILABLE').length -
    1;
  const published = book.replies.filter((r) => r.status === 'published');
  const report = {
    messages: n,
    mixed,
    scale: SCALE,
    players: count,
    private: chat('private', false),
    privateSecond: chat('private', true),
    group: chat('group', false),
    groupSecond: chat('group', true),
    privateFailureRate: allPrivate.filter((r) => !r.answered).length / allPrivate.length,
    failedBy: tally(
      book.replies.filter((r) => r.status !== 'published').map((r) => `${r.end_code} ${r.end_stage} ${r.detail}`),
    ),
    turnMsBySpeakers: { 1: spread(turnMs[1]!), 2: spread(turnMs[2]!), 3: spread(turnMs[3]!) },
    turnEnds: tally(book.turns.map((turn) => turn.end_code ?? 'open')),
    replies: tally(book.replies.map((r) => r.status)),
    replyBubbles: tally(published.map((r) => r.bubbles)),
    voiceReplies: published.filter((r) => r.voiced === r.bubbles).length,
    textFallbacks: tally(published.flatMap((r) => (r.fallback_reason ? [r.fallback_reason] : []))),
    fish429Retries: book.replies.reduce((sum, r) => sum + (r.audio_rate_limit_retries ?? 0), 0),
    refusals: book.replies.filter((r) => r.detail?.startsWith('DEEPSEEK_REQUEST_REJECTED')).length,
    openTogether,
    overlaps,
    capacityUnavailable,
    pollsRefused,
    maxProviderCallsInFlight: stats.maxInFlight,
    idleMs,
    openCalls: tally(book.openCalls.map((c) => `${c.provider} ${c.phase} ${c.state} ${c.held_micros}`)),
    leftRunning: { voiceSegments: book.runningSegments, leasedReplies: book.replies.filter((r) => r.leased).length },
    thrownByServiceCalls: book.thrown,
  };
  console.log('MIXEDLOAD ' + JSON.stringify(report));
  const why = JSON.stringify(report);

  assert.deepEqual(
    polls.flatMap((p) => p.error ?? []),
    [],
    why,
  );
  // No stuck turns.
  assert.ok(settled(book), 'every bubble, reply and group turn reached an end: ' + why);
  assert.equal(results.filter((r) => r.turnId === null).length, 0, 'no bubble was refused a turn: ' + why);
  assert.equal(report.replies.unknown, undefined, why);
  // No slot is left taken when idle, and no money is held but that of UNKNOWN calls, which is never released.
  assert.deepEqual(
    book.capacity.filter((row) => row.reserved !== 0),
    [],
    why,
  );
  assert.deepEqual(report.leftRunning, { voiceSegments: 0, leasedReplies: 0 }, why);
  assert.ok(spending.length > 0, why);
  assert.deepEqual(
    book.openCalls.filter((call) => call.state !== 'unknown'),
    [],
    why,
  );
  // The ledger keeps one held total per provider: it must be exactly what the provider's UNKNOWN attempt rows hold.
  assert.deepEqual(
    spending.map(({ provider, held_micros }) => ({ provider, held_micros })),
    spending.map(({ provider }) => ({
      provider,
      held_micros: book.openCalls.reduce((sum, call) => sum + (call.provider === provider ? call.held_micros : 0), 0),
    })),
    why,
  );
  assert.equal(capacityUnavailable, 0, why);
  assert.ok(
    published.every((r) => r.started_at !== null),
    why,
  );
  assert.equal(overlaps, 0, 'never more than one active reply per player: ' + why);
  assert.equal(connections.hung, 0, why);
  // The limits were the production ones, and the burst really held what it claims to hold.
  const stored = Object.fromEntries(book.capacity.map((row) => [`${row.provider}.${row.stage}`, row.capacity]));
  assert.equal(stored['deepseek.text'], Number(LIMITS.MAX_TEXT_RUNNING), why);
  assert.equal(stored['fish.audio'], Number(LIMITS.MAX_AUDIO_RUNNING), why);
  assert.ok(openTogether > 0, 'some players had two replies open at once: ' + why);
  assert.equal(report.refusals, results.filter((r) => r.refused).length, why);
  assert.ok(report.fish429Retries > 0, why);
  assert.ok(report.replyBubbles['1']! > 0 && report.replyBubbles['2']! > 0, why);
  for (const kind of [report.private, report.privateSecond, report.group, report.groupSecond])
    assert.equal(kind.unexpectedFailures, 0, why);
  if (mixed) {
    assert.ok(turnMs[1]!.length && turnMs[2]!.length && turnMs[3]!.length, 'turns of 1, 2 and 3 speakers ran: ' + why);
    // A turn ends early only when its first reply did: no later speaker failed.
    assert.equal(report.turnEnds.failed ?? 0, results.filter((r) => r.kind === 'group' && !r.answered).length, why);
    assert.equal(report.turnEnds.done, book.turns.length - (report.turnEnds.failed ?? 0), why);
  }
  return report;
}

for (const n of SIZES)
  test(`LOAD: ${n} messages in 10 s, private and group chat mixed: nothing sticks, and private chat fares as without groups`, async (t) => {
    let mixed!: Awaited<ReturnType<typeof run>>;
    let alone!: Awaited<ReturnType<typeof run>>;
    await t.test('mixed', async (t) => {
      mixed = await run(t, n, true);
    });
    await t.test('private only', async (t) => {
      alone = await run(t, n, false);
    });
    const why = JSON.stringify({ mixed, alone });
    assert.ok(mixed.privateFailureRate <= alone.privateFailureRate + 0.02, 'failure rate: ' + why);
    // A player's first message waits behind nothing of their own, so it compares the load others put on private chat.
    assert.ok(mixed.private.wait.p50! <= alone.private.wait.p50! * 1.25 + 3_000, `waiting time, p50: ${why}`);
    const p95Limit = alone.private.wait.p95! * 1.25 + 3_000;
    // CHECK_TIMING_BUDGET=off (GitHub CI: a shared machine's tail latency is noisy) prints the p95 comparison without asserting; the Mac gate keeps it.
    if (process.env.CHECK_TIMING_BUDGET === 'off') {
      const mixedP95 = mixed.private.wait.p95!;
      const aloneP95 = alone.private.wait.p95!;
      const ratio = aloneP95 > 0 ? (mixedP95 / aloneP95).toFixed(2) : 'n/a';
      console.log(
        `timing budget OFF (CHECK_TIMING_BUDGET=off): waiting time p95 not asserted (mixed ${mixedP95} ms vs private-only ${aloneP95} ms, ${ratio}x, limit ${Math.round(p95Limit)} ms)`,
      );
    } else {
      assert.ok(mixed.private.wait.p95! <= p95Limit, `waiting time, p95: ${why}`);
    }
  });
