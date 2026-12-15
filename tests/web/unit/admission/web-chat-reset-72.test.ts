import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { readTranscript } from '../../../../apps/server/review/web-chat-review.ts';
import { readChatResetsWeek } from '../../../../apps/server/admin/web-system-status.ts';
import { WebDispatchLedger } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { WebAdmission } from '../../../../apps/server/admission/web-admission.ts';
import { installReplyEnds } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { WebChatReset } from '../../../../apps/server/admission/web-chat-reset.ts';
import {
  chatResetsBetween,
  installChatReset,
  purgeChatResetsConversation,
  purgeChatResetsWorld,
  chatResetsResidue,
} from '../../../../apps/server/admission/web-chat-reset-schema.ts';
import {
  WEB_RESET_BEATS,
  WEB_RESET_COOLDOWN_MS,
  WEB_RESET_END_CODE,
  WEB_RESET_INPUT_TEXT,
} from '../../../../packages/contracts/web-chat-reset.ts';
import { webResetMarkerBy, webResetMarkerText } from '../../../../packages/contracts/web-chat-reset.ts';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { modelFixture, NOW } from '../../fixtures/model-choice.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';

/**
 * 重新开始: the chat keeps every message, the character loses what came before. After a reset the writer reads only the messages
 * from the reset on, none of her deleted memories, and a context line; what was queued ends once as RESET_BY_PLAYER; a second reset
 * inside two hours is refused; another character's chat is untouched; the opening line costs the player nothing.
 */
type Fixture = ReturnType<typeof modelFixture>;
let running: () => Parameters<Parameters<typeof modelFixture>[1]['fetch']>[2] = () => {
  throw new Error('no fixture');
};
/** The provider answers for the request the running reply was frozen with (later replies are frozen at their claim). */
const answer = (call: { tool: string }) => {
  const request = running();
  return Response.json(call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request));
};

function setup(t: test.TestContext) {
  const f = modelFixture(t, { chosen: null, fetch: answer });
  running = () =>
    JSON.parse(
      f.get<{ request_json: string }>('SELECT request_json FROM web_v7_requests ORDER BY rowid DESC LIMIT 1')!
        .request_json,
    );
  installReplyEnds(f.store);
  installChatReset(f.store);
  Object.assign(f.store, { webIpKeyFingerprint: () => 'f'.repeat(64) });
  let sequence = 0;
  const nextId = () => `reset-id-${++sequence}`;
  const admission = new WebAdmission(f.store as WebStore, f.clock, nextId);
  const service = new WebChatReset({ store: f.store as WebStore, clock: f.clock, nextId, admission });
  /** The same end as the player's own cancel (the route's `execution.cancel`). */
  /** The coordinator lease is short and the clock jumps hours; each step keeps the same lease alive, as the executor's renewals do. */
  const lease = () => {
    f.store.run('UPDATE web_scheduler_state SET coordinator_expires_at=? WHERE singleton=1', f.clock.now() + 60_000);
    return f.lease;
  };
  const runText = async () => f.runner.runText(f.queue.claimText(lease(), 'text-worker')!, f.signal());
  const finishReply = async (operationId: string) => {
    for (
      let claim = f.queue.claimAudio(lease(), 'audio-worker');
      claim;
      claim = f.queue.claimAudio(lease(), 'audio-worker')
    )
      await f.runner.runSpeech(claim, f.signal());
    return f.runner.publishAsync(lease(), operationId);
  };
  const capacity = new WebDispatchLedger(f.store as WebStore, f.clock);
  const cancel = (operationId: string, principalId: string) =>
    capacity.terminate(lease(), capacity.fence(operationId), principalId, 'cancelled', 'cancel');
  /** The fixture seeds its operations with its own order numbers; admission continues after the highest. */
  const syncOrder = () =>
    f.store.run(
      'UPDATE web_admission_counter SET last_seq=(SELECT coalesce(max(admission_seq),0) FROM web_operations)',
    );
  syncOrder();
  const reset = (requestId = 'reset-1') =>
    service.reset({ principalId: 'principal', characterId: 'character', requestId }, cancel);
  /** A player message through admission, queued like production leaves it. */
  const send = (requestId: string, text: string) =>
    admission.admit({ principalId: 'principal', ipHash: 'a'.repeat(64), requestId, text, characterId: 'character' });
  return { f, service, reset, send, admission, syncOrder, runText, finishReply };
}

/** The first reply is published, and her memories of this player exist (a topic, a fact that holds a name). */
async function earlierChat(s: ReturnType<typeof setup>) {
  const { f } = s;
  await s.runText();
  await s.finishReply('operation');
  f.store.run(
    `INSERT INTO memory_topics(world_id,conversation_id,character_id,topic_key,tier,player_mentions,last_seen,active_until)
    VALUES ('world','conversation','character','pets','long',2,?,?)`,
    NOW,
    NOW + 1_000_000,
  );
  f.store.run(
    `INSERT INTO memory_catalog(id,world_id,conversation_id,character_id,topic_key) VALUES ('m1','world','conversation','character','pets')`,
  );
  f.store.run(
    `INSERT INTO memory_context_versions(world_id,conversation_id,character_id,version) VALUES ('world','conversation','character',1)`,
  );
  f.store.run(
    `INSERT INTO memory_facts(world_id,conversation_id,character_id,id,fact_key,statement,importance,evidence_message_ids_json,created_at,updated_at)
    VALUES ('world','conversation','character','fact-1','nickname','叫我宝宝',5,'["input"]',?,?)`,
    NOW,
    NOW,
  );
}
const requestOf = (f: Fixture, operationId: string) =>
  JSON.parse(
    f.get<{ request_json: string }>('SELECT request_json FROM web_v7_requests WHERE operation_id=?', operationId)!
      .request_json,
  ) as TextGenerationRequest;
const count = (f: Fixture, table: string) =>
  f.get<{ n: number }>(`SELECT count(*) n FROM ${table} WHERE world_id='world' AND conversation_id='conversation'`)!.n;

test('after a reset the next request holds no earlier message and no deleted memory, and has the context line', async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  const before = f.all<{ id: string }>("SELECT id FROM messages WHERE conversation_id='conversation'").map((m) => m.id);
  assert.ok(before.length >= 2, 'the earlier chat has the input and her reply');
  f.advance(60_000);
  const done = reset();
  assert.equal(done.duplicate, false);
  assert.equal(done.availableAt, done.at + WEB_RESET_COOLDOWN_MS);

  // the chat keeps every message
  for (const id of before) assert.ok(f.get('SELECT 1 FROM messages WHERE id=?', id), `${id} is still stored`);
  // her memories are deleted, not hidden
  for (const table of ['memory_topics', 'memory_facts', 'memory_catalog', 'memory_context_versions'])
    assert.equal(count(f, table), 0, `${table} is deleted`);

  await s.runText();
  const request = requestOf(f, done.operationId);
  assert.deepEqual(
    request.messages.map((m) => m.text),
    [WEB_RESET_INPUT_TEXT],
    'only the reset input; nothing from before it',
  );
  assert.deepEqual(request.memories, []);
  assert.deepEqual(request.memoryCorrections, []);
  assert.equal(request.playerFacts, undefined, 'the name she was given is gone');
  assert.equal(request.opening, undefined, 'no welcome line: the reset is her first line now');
  assert.deepEqual(request.shortTermTurns, []);
  assert.equal(request.chatReset?.opening, true);
  assert.equal(request.chatReset?.at, done.at);
  assert.ok(WEB_RESET_BEATS.some((beat) => beat.by === request.chatReset?.by));
});

test('a message after the reset reads the opening line and itself, not the chat before', async (t) => {
  const s = setup(t);
  const { f, reset, send } = s;
  await earlierChat(s);
  f.advance(60_000);
  const done = reset();
  await s.runText();
  await s.finishReply(done.operationId);
  f.advance(1000);
  const next = send('after-1', '还记得我吗');
  await s.runText();
  const request = requestOf(f, next.operationId);
  assert.equal(request.messages.length, 3, 'the reset input, her opening line, the new message');
  assert.equal(request.messages[0]!.text, WEB_RESET_INPUT_TEXT);
  assert.equal(request.messages.at(-1)!.text, '还记得我吗');
  assert.ok(request.chatReset, 'the context line stays');
  assert.equal(request.chatReset?.opening, undefined, 'only the opening line is told to speak first');
});

test('a queued reply ends once as RESET_BY_PLAYER and the next message publishes', async (t) => {
  const s = setup(t);
  const { f, reset, send, syncOrder } = s;
  await earlierChat(s);
  f.addOperation('stuck', '在吗', 'deepseek');
  syncOrder();
  assert.equal(f.get<{ status: string }>("SELECT status FROM web_operations WHERE id='stuck'")!.status, 'queued');
  f.advance(60_000);
  const done = reset();
  const end = f.get<{ outcome: string; code: string; stage: string }>(
    "SELECT outcome,code,stage FROM web_reply_ends WHERE operation_id='stuck'",
  )!;
  assert.deepEqual({ ...end }, { outcome: 'cancelled', code: WEB_RESET_END_CODE, stage: 'queue' });
  assert.equal(
    f.get<{ n: number }>("SELECT count(*) n FROM web_reply_ends WHERE operation_id='stuck'")!.n,
    1,
    'ends once',
  );
  assert.equal(f.get<{ status: string }>("SELECT status FROM web_operations WHERE id='stuck'")!.status, 'cancelled');
  // the opening line and the next message are served normally
  await s.runText();
  await s.finishReply(done.operationId);
  assert.equal(
    f.get<{ status: string }>('SELECT status FROM web_operations WHERE id=?', done.operationId)!.status,
    'published',
  );
  const next = send('after-2', '你好');
  await s.runText();
  await s.finishReply(next.operationId);
  assert.equal(
    f.get<{ status: string }>('SELECT status FROM web_operations WHERE id=?', next.operationId)!.status,
    'published',
  );
});

test('a second reset inside two hours is refused with the time left; after it, it is accepted', async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  f.advance(60_000);
  const first = reset('r-a');
  await s.runText();
  await s.finishReply(first.operationId);
  f.advance(WEB_RESET_COOLDOWN_MS - 1000);
  assert.throws(
    () => reset('r-b'),
    (error: Error & { code?: string; retryAfterMs?: number }) => error.code === 'WEB_RESET_COOLDOWN',
  );
  assert.equal(count(f, 'web_chat_resets'), 1);
  // the same request again is the same reset, not a second one
  const again = reset('r-a');
  assert.equal(again.duplicate, true);
  assert.equal(again.operationId, first.operationId);
  f.advance(1001);
  const second = reset('r-c');
  assert.equal(second.duplicate, false);
  assert.equal(count(f, 'web_chat_resets'), 2);
});

test("another character's chat is untouched", async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  f.store.run("INSERT INTO character_templates VALUES ('other',1,'{}')");
  f.store.run("INSERT INTO world_characters VALUES ('world','other','new')");
  f.store.run(
    "INSERT INTO conversations(world_id,id,kind,private_character_id) VALUES ('world','conv-other','private','other')",
  );
  f.store.run("INSERT INTO participants VALUES ('world','conv-other','other')");
  f.store.run("INSERT INTO contacts VALUES ('world','conv-other','other','{}')");
  f.store.run(
    `INSERT INTO memory_topics(world_id,conversation_id,character_id,topic_key,tier,player_mentions,last_seen,active_until)
    VALUES ('world','conv-other','other','cats','long',1,?,?)`,
    NOW,
    NOW + 1_000_000,
  );
  f.store.run(
    `INSERT INTO memory_facts(world_id,conversation_id,character_id,id,fact_key,statement,importance,evidence_message_ids_json,created_at,updated_at)
    VALUES ('world','conv-other','other','fact-2','nickname','叫我小可爱',5,'[]',?,?)`,
    NOW,
    NOW,
  );
  f.advance(60_000);
  reset();
  assert.equal(f.get<{ n: number }>("SELECT count(*) n FROM memory_topics WHERE conversation_id='conv-other'")!.n, 1);
  assert.equal(f.get<{ n: number }>("SELECT count(*) n FROM memory_facts WHERE conversation_id='conv-other'")!.n, 1);
  assert.equal(f.get<{ n: number }>("SELECT count(*) n FROM web_chat_resets WHERE conversation_id='conv-other'")!.n, 0);
});

test('the opening line costs the player nothing: no points, no trial reply, no model row, not a chat message', async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  const reserved = () =>
    f.get<{ trial_reserved: number; trial_used: number }>('SELECT trial_reserved,trial_used FROM web_principals')!;
  const before = { ...reserved() };
  const points = () => f.get<{ n: number }>('SELECT count(*) n FROM web_points_events')!.n;
  const pointsBefore = points();
  f.advance(60_000);
  const done = reset();
  assert.deepEqual({ ...reserved() }, before, 'no trial reply is reserved for the opening line');
  assert.equal(points(), pointsBefore, 'no points event');
  assert.equal(f.get('SELECT 1 FROM web_free_operations WHERE operation_id=?', done.operationId), undefined);
  assert.equal(f.get('SELECT 1 FROM web_operation_models WHERE operation_id=?', done.operationId), undefined);
  const op = f.get<{ metering_type: string; status: string }>(
    'SELECT metering_type,status FROM web_operations WHERE id=?',
    done.operationId,
  )!;
  assert.deepEqual({ ...op }, { metering_type: 'entitled', status: 'queued' });
});

test('the beat is kept per conversation: listed in order, never in another chat, and purged with the conversation and the world', async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  f.advance(60_000);
  const done = reset();
  const listed = chatResetsBetween(f.store as WebStore, 'world', 'conversation', Number.MAX_SAFE_INTEGER);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.at, done.at);
  assert.equal(chatResetsBetween(f.store as WebStore, 'world', 'conv-else', Number.MAX_SAFE_INTEGER).length, 0);
  assert.equal(chatResetsResidue(f.store as WebStore, 'world'), 1);
  purgeChatResetsConversation(f.store as WebStore, 'world', 'conversation');
  assert.equal(chatResetsResidue(f.store as WebStore, 'world'), 0);
  // the world purge removes what is left
  f.advance(WEB_RESET_COOLDOWN_MS + 1);
  reset('r-again');
  assert.equal(chatResetsResidue(f.store as WebStore, 'world'), 1);
  purgeChatResetsWorld(f.store as WebStore, 'world');
  assert.equal(chatResetsResidue(f.store as WebStore, 'world'), 0);
});

test('the step refuses a table of its own name without the marker, and a marker with another digest', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: answer });
  f.store.run('CREATE TABLE web_chat_resets(x)');
  assert.throws(
    () => installChatReset(f.store),
    (error: Error & { code?: string }) => error.code === 'WEB_CHAT_RESET_SCHEMA_MISMATCH',
  );
  const g = modelFixture(t, { chosen: null, fetch: answer });
  installChatReset(g.store);
  g.store.run("UPDATE web_chat_reset_schema SET sha256='0'");
  assert.throws(
    () => installChatReset(g.store),
    (error: Error & { code?: string }) => error.code === 'WEB_CHAT_RESET_SCHEMA_MISMATCH',
  );
});

test('the review transcript marks the reset with its beat and does not show the hidden input', async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  await earlierChat(s);
  f.advance(60_000);
  const done = reset();
  await s.runText();
  await s.finishReply(done.operationId);
  const lines = readTranscript(f.store as WebStore, 'world', 'character', []);
  const marker = lines.filter((line) => line.speaker === 'reset');
  assert.equal(marker.length, 1);
  assert.equal(marker[0]!.text, webResetMarkerText(WEB_RESET_BEATS[done.beat]!.by));
  assert.ok(!lines.some((line) => line.text === WEB_RESET_INPUT_TEXT), 'the hidden input is not a line');
  const at = lines.findIndex((line) => line.speaker === 'reset');
  assert.ok(lines.slice(0, at).length > 0 && lines.slice(0, at).every((line) => line.speaker !== 'reset'));
  assert.ok(
    lines.slice(at + 1).some((line) => line.speaker === 'character'),
    'her opening line comes after it',
  );
  assert.equal(webResetMarkerBy(marker[0]!.text), WEB_RESET_BEATS[done.beat]!.by);
  assert.equal(webResetMarkerBy('（重新开始 · 别人）'), null);
});

/** Migration 128's two statistics tables, statement text taken from the file, so the CHECKs and primary key are the real ones. */
function statsTablesSql() {
  const sql = readFileSync(new URL('../../../../apps/server/web-migrations/128_stats.sql', import.meta.url), 'utf8');
  return ['web_stats_daily', 'web_daily_active']
    .map((name) => {
      const start = sql.indexOf(`CREATE TABLE ${name} `);
      const end = sql.indexOf(';', start);
      if (start < 0 || end < 0) throw new Error(`128_stats.sql has no CREATE TABLE ${name}`);
      return sql.slice(start, end + 1);
    })
    .join('\n');
}

test("系统状态 counts the resets per day and character, and the count outlives the player's data", async (t) => {
  const s = setup(t);
  const { f, reset } = s;
  // The reset writes its count into these tables. Triggers are not created: the count is a direct insert.
  (f.store as WebStore).db.exec(statsTablesSql());
  await earlierChat(s);
  f.advance(60_000);
  reset('r-1');
  f.advance(WEB_RESET_COOLDOWN_MS + 1);
  reset('r-2');
  const total = () => readChatResetsWeek(f.store as WebStore, f.clock.now())!.rows.reduce((sum, row) => sum + row.n, 0);
  const week = readChatResetsWeek(f.store as WebStore, f.clock.now())!;
  assert.equal(total(), 2);
  assert.ok(week.rows.every((row) => row.name.length > 0 && /^\d{4}-\d\d-\d\d$/.test(row.day)));
  purgeChatResetsWorld(f.store as WebStore, 'world');
  assert.equal(total(), 2, 'a purge never reads the count');
});
