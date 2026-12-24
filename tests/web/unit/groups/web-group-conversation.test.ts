import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { CAST, groupChatFixture } from '../../fixtures/group-chat.ts';

/**
 * What the shipped schema (131 and every runtime step) lets a group conversation be, without a migration and without changing a
 * table: the conversation row itself with its members, messages and memories, and a chain of operations in which one character
 * answers another character's published bubble.
 */
const [FIRST, SECOND] = CAST;
function world(t: TestContext) {
  const { store, clock, application, player: visitor } = groupChatFixture(t);
  const player = visitor('a@example.com');
  const scope = [player.world_id, 'group'] as const;
  const count = (table: string) =>
    store.get<{ n: number }>(`SELECT count(*) n FROM "${table}" WHERE world_id=? AND conversation_id=?`, ...scope)!.n;
  const group = () => {
    store.run("INSERT INTO conversations(world_id,id,kind,private_character_id) VALUES (?,?,'group',NULL)", ...scope);
    for (const id of [FIRST, SECOND]) {
      store.run('INSERT INTO participants VALUES (?,?,?)', ...scope, id);
      store.run("INSERT INTO contacts VALUES (?,?,?,'{}')", ...scope, id);
    }
  };
  const message = (id: string, authorKind: 'player' | 'character', authorId: string) =>
    store.run(
      `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery)
      VALUES (?,?,?,?,?,'合成',?,'text')`,
      id,
      ...scope,
      authorKind,
      authorId,
      clock.now(),
    );
  /** One reply of `character` to the message `input`, with every row the pipeline writes about it. */
  const reply = (id: string, character: string, input: string, bubbles: string[]) => {
    const inputRow = store.get<{ seq: number; body: string }>('SELECT seq,body FROM messages WHERE id=?', input)!;
    store.run(
      `INSERT INTO web_operations(id,principal_id,request_id,payload_hash,world_id,conversation_id,character_id,input_message_id,
        ip_window_id,status,quota_state,created_at,deadline_at,metering_type)
      VALUES (?,?,?,'payload',?,?,?,?,NULL,'queued','reserved',?,?,'entitled')`,
      id,
      player.principalId,
      `request-${id}`,
      ...scope,
      character,
      input,
      clock.now(),
      clock.now() + 100_000,
    );
    store.run(
      `INSERT INTO web_input_snapshots(operation_id,capability,format_version,principal_id,player_id,world_id,conversation_id,
        character_id,input_message_id,input_seq,input_body,input_digest,template_version,template_json,template_digest,
        access_revision,frozen_at,snapshot_digest)
      VALUES (?,'input-snapshot-only',1,?,?,?,?,?,?,?,?,'d',1,'{}','d',1,?,'d')`,
      id,
      player.principalId,
      player.player_id,
      ...scope,
      character,
      input,
      inputRow.seq,
      inputRow.body,
      clock.now(),
    );
    store.run(
      "INSERT INTO web_v7_requests VALUES (?,?,?,?,?,?,?,'{}','r','p','p',0,'0:0',0,0,'v',?)",
      id,
      player.principalId,
      player.player_id,
      ...scope,
      character,
      input,
      clock.now(),
    );
    store.run(
      "UPDATE web_operations SET status='published',quota_state='used',stage_version=stage_version+1 WHERE id=?",
      id,
    );
    store.run(
      `INSERT INTO jobs(id,world_id,conversation_id,character_id,kind,epoch,status,created_at,lease_until,covered_ids_json,requested_delivery)
      VALUES (?,?,?,?,'reply',1,'published',?,?,?,'text')`,
      id,
      ...scope,
      character,
      clock.now(),
      clock.now(),
      JSON.stringify([input]),
    );
    store.run(
      "INSERT INTO web_publications VALUES (?,?,?,?,?,?,?,?,'r','c',?,'{}')",
      id,
      player.principalId,
      player.player_id,
      ...scope,
      character,
      input,
      id,
      clock.now(),
    );
    for (const [ordinal, bubble] of bubbles.entries()) {
      message(bubble, 'character', character);
      store.run("INSERT INTO web_publication_items VALUES (?,?,?,NULL,'text_fallback')", id, ordinal, bubble);
      store.run("INSERT INTO dialogue_bubbles VALUES (?,?,?,?,?,'neutral')", ...scope, id, ordinal, bubble);
    }
  };
  return { store, clock, application, player, scope, count, group, message, reply };
}

test('a group conversation, its members and one memory per member fit the shipped tables; no other rule reads the kind', (t) => {
  const { store, clock, application, player, scope, count, group, message } = world(t);
  assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')!.user_version, 131);
  // Every object of the built schema whose text knows the two kinds of a conversation: its own table and the one-private-chat
  // index. No trigger does, and no table this code writes for a chat does.
  assert.deepEqual(
    store
      .all<{ type: string; name: string; sql: string }>(
        "SELECT type,name,sql FROM sqlite_master WHERE sql LIKE '%''private''%' OR sql LIKE '%private_character_id%' ORDER BY name",
      )
      .map((row) => `${row.type} ${row.name}`),
    ['table conversations', 'index one_private_conversation'],
  );
  assert.deepEqual(
    store
      .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='trigger' AND sql LIKE '%conversations%'")
      .map((row) => row.name),
    [],
  );
  // The private chat with a member stays the only private one, and the group sits beside it.
  application.admission.admit({
    principalId: player.principalId,
    requestId: 'private',
    characterId: FIRST,
    text: '你好',
    ipHash: 'a'.repeat(64),
  });
  group();
  message('hello', 'player', player.player_id);
  for (const id of [FIRST, SECOND]) {
    store.run(
      `INSERT INTO memory_topics(world_id,conversation_id,character_id,topic_key,tier,player_mentions,last_seen,active_until)
      VALUES (?,?,?,'猫','long',1,?,?)`,
      ...scope,
      id,
      clock.now(),
      clock.now(),
    );
    store.run(
      'INSERT INTO memory_catalog(id,world_id,conversation_id,character_id,topic_key) VALUES (?,?,?,?,?)',
      `m-${id}`,
      ...scope,
      id,
      '猫',
    );
  }
  assert.deepEqual(
    ['participants', 'contacts', 'messages', 'memory_topics'].map((table) => count(table)),
    [2, 2, 1, 2],
  );
  assert.equal(store.get('PRAGMA foreign_key_check'), undefined);
  assert.throws(
    () =>
      store.run(
        "INSERT INTO conversations(world_id,id,kind,private_character_id) VALUES (?,'other','group',?)",
        player.world_id,
        FIRST,
      ),
    /CHECK constraint failed/,
    'a group names no private character',
  );
  // None of the retired app's group tables was needed.
  for (const table of [
    'group_conversations',
    'group_creation_receipts',
    'group_job_reads',
    'group_message_knowledge',
    'group_message_routes',
  ])
    assert.equal(store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n, 0, table);
});

test("the second speaker's operation and snapshot answer the first speaker's last bubble, with no message the player did not send", (t) => {
  const { store, scope, player, group, message, reply } = world(t);
  group();
  message('hello', 'player', player.player_id);
  reply('one', FIRST, 'hello', ['one-0', 'one-1']);
  reply('two', SECOND, 'one-1', ['two-0']);
  reply('three', FIRST, 'two-0', ['three-0']);
  assert.deepEqual(
    store
      .all<{ character_id: string; author_kind: string; input: string }>(
        `SELECT o.character_id,m.author_kind,s.input_message_id input FROM web_operations o
        JOIN web_input_snapshots s ON s.operation_id=o.id AND s.input_message_id=o.input_message_id
        JOIN messages m ON m.id=s.input_message_id WHERE o.world_id=? AND o.conversation_id=? ORDER BY m.seq`,
        ...scope,
      )
      .map((row) => [row.character_id, row.author_kind, row.input]),
    [
      [FIRST, 'player', 'hello'],
      [SECOND, 'character', 'one-1'],
      [FIRST, 'character', 'two-0'],
    ],
  );
  assert.deepEqual(
    store
      .all<{ id: string }>(
        "SELECT id FROM messages WHERE world_id=? AND conversation_id=? AND author_kind='player'",
        ...scope,
      )
      .map((row) => row.id),
    ['hello'],
  );
  assert.equal(store.get('PRAGMA foreign_key_check'), undefined);
  // The UNIQUE rule keeps its meaning: one bubble is answered once, whoever wrote it.
  assert.throws(() => reply('again', SECOND, 'one-1', []), /UNIQUE constraint failed: web_operations.input_message_id/);
});

test("one member's content leaves the chain through the gate a conversation deletion opens, and the other speaker keeps its bubbles", (t) => {
  const { store, scope, player, count, group, message, reply } = world(t);
  group();
  message('hello', 'player', player.player_id);
  reply('one', FIRST, 'hello', ['one-0']);
  reply('two', SECOND, 'one-0', ['two-0']);
  const cascade = () => {
    for (const table of ['web_publication_items', 'web_publications', 'web_v7_requests', 'web_input_snapshots'])
      store.run(`DELETE FROM ${table} WHERE operation_id='one'`);
    store.run("DELETE FROM dialogue_bubbles WHERE job_id='one'");
    store.run("DELETE FROM jobs WHERE id='one'");
    // The answer to a removed bubble lets go of it: its frozen input and request go, its publication stays.
    for (const table of ['web_v7_requests', 'web_input_snapshots'])
      store.run(`DELETE FROM ${table} WHERE operation_id='two'`);
    store.run("UPDATE web_operations SET input_message_id=NULL WHERE id IN ('one','two')");
    store.run("DELETE FROM messages WHERE id='one-0'");
  };
  assert.throws(() => store.transaction(cascade), /IMMUTABLE/, 'closed outside a deletion');
  store.transaction(() => {
    store.run('INSERT INTO web_conversation_purge_gate VALUES (?,?)', ...scope);
    cascade();
    store.run('DELETE FROM web_conversation_purge_gate');
  });
  assert.equal(store.get('PRAGMA foreign_key_check'), undefined);
  assert.equal(count('messages'), 2);
  assert.equal(count('web_publications'), 1);
});
