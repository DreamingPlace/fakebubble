import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { ShortTermTurn } from '../../../../packages/contracts/index.ts';
import { WEB_RESET_COOLDOWN_MS, WEB_RESET_INPUT_TEXT } from '../../../../packages/contracts/web-chat-reset.ts';
import { DIALOGUE } from '../../../../packages/domain/dialogue.ts';
import { WebChatReset } from '../../../../apps/server/admission/web-chat-reset.ts';
import { installChatReset } from '../../../../apps/server/admission/web-chat-reset-schema.ts';
import { installWebBroadcast } from '../../../../apps/server/broadcast/web-broadcast-schema.ts';
import { WebProviderOffline } from '../../../../apps/server/generation/web-provider-offline.ts';
import { promptMessages } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import { freezeWebV7Request, readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { installWriterSetting, writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { WRITER_BATCH_NOTE, writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { installWebTurns, TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { WebTurns } from '../../../../apps/server/turns/web-turns.ts';
import { textRequest } from '../../../text-fixtures.ts';
import { characterId, DAY, tiersFixture } from '../../fixtures/invite-tiers.ts';
import { grantUnlimited } from '../../fixtures/model-settings.ts';
import { FREEZE_NOW, schema128, seedFreezeScenario } from '../../fixtures/cast-freeze.ts';

/**
 * Part 36: the writer's request for a turn carries ALL of the batch's bubbles in order, with each quote (who wrote the quoted
 * message and what it said, read from the same conversation only). A single message without a quote is byte-identical to before.
 */
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function batchScenario(options: { writer?: 'v8'; quoteOtherConversation?: boolean } = {}) {
  const store = schema128();
  seedFreezeScenario(store, 'character');
  installWriterSetting(store);
  if (options.writer) writeWriter(store, FREEZE_NOW, 'owner', options.writer);
  installWebTurns(store);
  const message = (id: string, kind: 'player' | 'character', body: string, at: number, conversation = 'conversation') =>
    store.run(
      `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,proactive)
      VALUES (?,'world',?,?,?,?,?,'text',0)`,
      id,
      conversation,
      kind,
      kind === 'player' ? 'player' : 'character',
      body,
      at,
    );
  message('her-old', 'character', '先把鞋脱了，坐下来，慢慢说。', FREEZE_NOW - 50_000);
  message('b1', 'player', '在吗', FREEZE_NOW - 3_000);
  message('b2', 'player', '好～', FREEZE_NOW - 2_000);
  message('b3', 'player', '对了，刚才那个', FREEZE_NOW - 1_000);
  const bubble = (id: string, quote: string | null) =>
    store.run(
      `INSERT INTO web_turn_bubbles(message_id,principal_id,world_id,conversation_id,character_id,request_id,request_hash,quote_message_id,
        ip_hash,created_at,state,operation_id) VALUES (?,'principal','world','conversation','character',?,'h',?,?,?,'turn','operation')`,
      id,
      `req-${id}`,
      quote,
      'a'.repeat(64),
      FREEZE_NOW - 1_000,
    );
  bubble('b1', null);
  bubble('b2', 'her-old');
  bubble('b3', 'b1');
  // the turn's input message is its last bubble
  store.run("UPDATE web_operations SET input_message_id='b3' WHERE id='operation'");
  return store;
}

const freeze = (store: ReturnType<typeof batchScenario>) => {
  freezeInputSnapshot(store as unknown as WebStore, 'operation', FREEZE_NOW);
  freezeWebV7Request(store as unknown as WebStore, 'operation', FREEZE_NOW);
  return readWebV7Request(store as unknown as WebStore, 'operation').request;
};

test('旧 (v7): the request names every bubble of the batch in order, with its quotes; the prompt carries both', (t) => {
  const store = batchScenario();
  t.after(() => store.close());
  const request = freeze(store);
  assert.deepEqual(request.requiredMessageIds, ['b1', 'b2', 'b3']);
  assert.deepEqual(
    request.messages.map((m) => m.id),
    ['b1', 'b2', 'b3'],
    'in the order they were sent',
  );
  assert.equal(request.messages[0]!.replyTo, undefined);
  assert.deepEqual(request.messages[1]!.replyTo, {
    id: 'her-old',
    authorKind: 'character',
    authorId: 'character',
    text: '先把鞋脱了，坐下来，慢慢说。',
    delivery: 'text',
  });
  assert.equal(request.messages[2]!.replyTo!.id, 'b1', 'a bubble can quote one of its own batch');
  const prompt = promptMessages(request)
    .map((m) => m.content)
    .join('\n');
  assert.ok(prompt.includes('requiredMessageIds') && prompt.includes('"replyTo"'), 'the form v7 already understands');
});

test('新 (v8): the batch words are in the writer prompt for a batch or a quote, and only then', (t) => {
  const store = batchScenario({ writer: 'v8' });
  t.after(() => store.close());
  const request = freeze(store);
  assert.equal(request.writer, 'v8');
  const [system] = writerDraftMessages(request);
  assert.ok(system!.content.endsWith(WRITER_BATCH_NOTE), 'appended last, after every stable block');
  // one bubble, no quote: exactly the prompt it always was
  const single = {
    ...request,
    requiredMessageIds: ['b3'],
    messages: request.messages.slice(2).map(({ replyTo: _r, ...m }) => m),
  };
  assert.ok(!writerDraftMessages(single as typeof request)[0]!.content.includes(WRITER_BATCH_NOTE));
  // one bubble WITH a quote gets it
  const quoted = { ...request, requiredMessageIds: ['b3'], messages: request.messages.slice(2) };
  assert.ok(writerDraftMessages(quoted as typeof request)[0]!.content.includes(WRITER_BATCH_NOTE));
});

test('the batch words are pinned: a change is a deliberate change of this hash (docs/status/part-36.md)', () => {
  assert.equal(sha(WRITER_BATCH_NOTE), '72df760e9d483e9faf382259778d5d2f48114a3307701703d93fe9a0d49203fd');
});

test('a bubble of ANOTHER conversation is never a quote in the request', (t) => {
  const store = batchScenario();
  t.after(() => store.close());
  // a second conversation of the same world holds a message; a bubble row (bypassing the service) points at it
  store.run("INSERT INTO character_templates VALUES ('character2',1,'{}')");
  store.run("INSERT INTO world_characters VALUES ('world','character2','friend')");
  store.run(
    "INSERT INTO conversations(world_id,id,kind,private_character_id) VALUES ('world','other','private','character2')",
  );
  store.run(
    "INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,proactive) VALUES ('elsewhere','world','other','player','player','别处的话',?,'text',0)",
    FREEZE_NOW - 9_000,
  );
  store.run('DROP TRIGGER web_turn_bubbles_fixed');
  store.run("UPDATE web_turn_bubbles SET quote_message_id='elsewhere' WHERE message_id='b2'");
  const request = freeze(store);
  assert.equal(request.messages[1]!.replyTo, undefined, 'read only inside the conversation of the turn');
});

test('a single message turn has no replyTo and the one id: the request is what it was before Part 36', (t) => {
  const store = schema128();
  t.after(() => store.close());
  seedFreezeScenario(store, 'character');
  const request = freeze(store as ReturnType<typeof batchScenario>);
  assert.deepEqual(request.requiredMessageIds, ['input']);
  assert.ok(!request.messages.some((m) => 'replyTo' in m));
});

// Complete stored JSON on the original Node SQLite queries, with deterministic IDs and clock.
// One two-input, two-reply turn and the current pair make 2 * jobs + 4 IDs before broadcasts.
for (const { jobs, broadcast, digest } of [
  { jobs: 94, broadcast: false, digest: '7279001f257d9fcffafaa23664a7ec4d1abde59c5239ca05a6f8191e167950c5' },
  { jobs: 47, broadcast: true, digest: '0ef4a7c1f0a5cc013bc753af865c6dc863bde37b2b880839786cd2891e592e88' },
  { jobs: 248, broadcast: true, digest: '26e6b68f80cf640bf07735b2a5b83dd42f757130597ace7989f4d3d3f6024b0d' },
  { jobs: 500, broadcast: true, digest: '6bafa2b2dcf0f07bb12dceef055ae57f9f57fd5a93c414b472131b8e5c913c53' },
]) {
  test(`long chat freezes the exact history, turns and evidence with ${jobs} prior jobs`, (t) => {
    const f = tiersFixture(t, { stats: true });
    const store = f.store as WebStore;
    const clock = { now: f.clock };
    let seq = 0;
    const nextId = () => `bubble-${++seq}`;
    installWebTurns(store);
    installWebBroadcast(store);
    installChatReset(store);
    store.run(
      'UPDATE character_templates SET config_json=? WHERE id=?',
      JSON.stringify({ ...textRequest().character, id: characterId }),
      characterId,
    );
    new WebProviderOffline(store, clock).configureVoice({
      characterId,
      voiceVersion: 'fixture-voice:v1',
      voiceRevision: 1,
      profileId: 'fixture',
      referenceId: 'reference',
      model: 's2.1-pro',
      approved: true,
    });
    const a = f.player('a', { signedUp: true });
    grantUnlimited(store, a.principalId, 'long-chat', f.clock());
    const b = f.player('b', { signedUp: true });
    const turns = new WebTurns(store, clock, f.admission, nextId);
    const actor = { principalId: a.principalId, world_id: a.worldId, player_id: a.playerId };
    const batch = (name: string) => {
      const bubbles = ['一', '二'].map((text, index) =>
        turns.addBubble(actor, {
          requestId: `${name}-${index}`,
          characterId,
          text,
          ipHash: 'a'.repeat(64),
        }),
      );
      f.advance(TURN_QUIET_MS);
      assert.equal(turns.pass(), 1);
      return {
        operationId: turns.view(actor, characterId).operationId!,
        conversationId: bubbles[0]!.conversationId,
        inputs: bubbles.map((m) => m.messageId),
      };
    };
    const history: string[] = [];
    const expected: ShortTermTurn[] = [];
    // Seed only the publication rows read by the freezer; the HTTP tests run the publisher itself.
    const publish = (who: typeof a, name: string, multi = false) => {
      const sent = multi ? batch(name) : f.admit(who.principalId, name);
      const { operationId: id, conversationId } = sent;
      const inputs = 'inputs' in sent ? sent.inputs : [sent.inputMessageId];
      const at = f.clock();
      const scope = [who.worldId, conversationId, characterId];
      f.finish(id, 'published');
      store.run(
        `INSERT INTO jobs(id,world_id,conversation_id,character_id,kind,epoch,status,created_at,lease_until,covered_ids_json,requested_delivery)
        VALUES (?,?,?,?,'reply',1,'published',?,?,?,'voice')`,
        id,
        ...scope,
        at,
        at,
        JSON.stringify(inputs),
      );
      store.run(
        'INSERT INTO web_publications VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        id,
        who.principalId,
        who.playerId,
        ...scope,
        inputs.at(-1)!,
        id,
        'r',
        'c',
        at,
        '{}',
      );
      const messages = (multi ? ['第一句', '第二句'] : ['回复']).map((text, ordinal) => {
        const messageId = `${name}-reply-${ordinal}`;
        const media = multi ? null : `media-${id}`;
        store.run(
          `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,voice_fallback,media_id)
          VALUES (?,?,?,'character',?,?,?,?,?,?)`,
          messageId,
          ...scope,
          text,
          at,
          multi ? 'text' : 'voice',
          Number(multi),
          media,
        );
        store.run(
          'INSERT INTO web_publication_items VALUES (?,?,?,?,?)',
          id,
          ordinal,
          messageId,
          media,
          multi ? 'text_fallback' : 'narrative',
        );
        store.run(
          "INSERT INTO dialogue_bubbles VALUES (?,?,?,?,?,'neutral')",
          who.worldId,
          conversationId,
          id,
          ordinal,
          messageId,
        );
        return { id: messageId, text, expression: 'neutral' as const };
      });
      if (who === a) {
        history.push(...inputs, ...messages.map((m) => m.id));
        expected.push({ id, at, messages });
      }
      f.advance(1000);
      return conversationId;
    };
    const conversationId = publish(a, 'first');
    for (let i = 1; i < jobs - 1; i++) {
      if (i % 90 === 0) f.advance(DAY);
      publish(a, `turn-${i}`);
    }
    const scope = [a.worldId, conversationId, characterId];
    if (broadcast) {
      store.run(
        `INSERT INTO web_broadcasts(id,member_id,state,send_at,bubbles_json,character_ids_json,created_at,started_at,finished_at)
        SELECT 'news',id,'sent',?,'["广播"]',?,?,?,? FROM web_admin_members WHERE role='owner'`,
        f.clock(),
        JSON.stringify([characterId]),
        f.clock(),
        f.clock(),
        f.clock(),
      );
      store.run(
        `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery)
        VALUES ('notice',?,?,'character',?,'广播',?,'text')`,
        ...scope,
        f.clock(),
      );
      store.run(
        "INSERT INTO web_broadcast_messages VALUES ('notice','news',?,?,?,?,0,'text')",
        characterId,
        a.principalId,
        a.worldId,
        conversationId,
      );
      history.push('notice');
    }
    publish(a, 'batch', true);
    publish(b, 'other');
    const failed = f.admit(a.principalId, 'failed');
    f.finish(failed.operationId, 'failed');
    // The first turn is outside the window but still trusted. An unpublished source must not be recalled.
    for (const [key, evidence] of [
      ['trusted', [history[0]!, history[1]!]],
      ['untrusted', [failed.inputMessageId]],
    ] as const) {
      store.run(
        `INSERT INTO memory_topics(world_id,conversation_id,character_id,topic_key,tier,player_mentions,last_seen,active_until)
        VALUES (?,?,?,?,'long',1,?,?)`,
        ...scope,
        key,
        f.clock(),
        f.clock(),
      );
      store.run(
        'INSERT INTO memory_catalog(id,world_id,conversation_id,character_id,topic_key) VALUES (?,?,?,?,?)',
        key,
        ...scope,
        key,
      );
      store.run(
        "INSERT INTO memory_episodes VALUES (?,?,?,?,?,'摘要','conversation',?,?)",
        ...scope,
        key,
        expected[0]!.id,
        JSON.stringify(evidence),
        f.clock(),
      );
    }
    const read = (id: string) => {
      freezeInputSnapshot(store, id, f.clock());
      freezeWebV7Request(store, id, f.clock());
      return readWebV7Request(store, id);
    };
    const current = batch('current');
    const { request, row } = read(current.operationId);
    assert.deepEqual(request.requiredMessageIds, current.inputs);
    assert.deepEqual(
      request.messages.map((m) => m.id),
      [...history, ...current.inputs].slice(-24),
    );
    assert.deepEqual(request.shortTermTurns, expected.slice(-8));
    assert.deepEqual(
      request.memories?.map((m) => m.key),
      ['trusted'],
    );
    const episode = request.memories![0]!.episodes[0]!;
    assert.deepEqual(episode.messageIds, history.slice(0, 2));
    assert.deepEqual(
      episode.excerpts.map((e) => e.id),
      episode.messageIds,
    );
    assert.equal(sha(row.request_json), digest);
    f.finish(current.operationId, 'failed');
    // The fifth most recent turn is exactly at the exclusive cutoff.
    f.setNow(expected.at(-5)!.at + DIALOGUE.shortMemoryMs);
    const unpublished = f.admit(a.principalId, 'unpublished');
    const later = f.admit(a.principalId, 'later');
    const follow = read(later.operationId).request;
    assert.deepEqual(follow.shortTermTurns, expected.slice(-4));
    assert.deepEqual(
      follow.messages.map((m) => m.id),
      [...history, later.inputMessageId].slice(-24),
    );
    f.finish(unpublished.operationId, 'cancelled');
    f.finish(later.operationId, 'failed');
    const reset = new WebChatReset({ store, clock, nextId, admission: f.admission });
    for (const requestId of ['restart', 'again']) {
      if (requestId === 'again') {
        publish(a, 'between-resets');
        f.advance(WEB_RESET_COOLDOWN_MS);
      }
      const done = reset.reset({ principalId: a.principalId, characterId, requestId }, () => assert.fail());
      const opening = read(done.operationId).request;
      assert.equal(opening.chatReset?.at, done.at);
      assert.deepEqual(
        opening.messages.map((m) => m.text),
        [WEB_RESET_INPUT_TEXT],
      );
      assert.deepEqual(opening.shortTermTurns, []);
      assert.deepEqual(opening.memories, []);
      f.finish(done.operationId, 'failed');
    }
  });
}
