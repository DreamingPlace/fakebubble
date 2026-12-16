import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ShortTermTurn } from '../../../packages/contracts/index.ts';
import { installChatReset } from '../../../apps/server/admission/web-chat-reset-schema.ts';
import { installWebBroadcast } from '../../../apps/server/broadcast/web-broadcast-schema.ts';
import { WebProviderOffline } from '../../../apps/server/generation/web-provider-offline.ts';
import { freezeInputSnapshot } from '../../../apps/server/generation/web-input-snapshot.ts';
import { freezeWebV7Request, readWebV7Request } from '../../../apps/server/generation/web-v7-request.ts';
import type { WebStore } from '../../../apps/server/platform/store.ts';
import { installWebTurns, TURN_QUIET_MS } from '../../../apps/server/turns/web-turn-schema.ts';
import { WebTurns } from '../../../apps/server/turns/web-turns.ts';
import { textRequest } from '../../text-fixtures.ts';
import { characterId, DAY, tiersFixture } from './invite-tiers.ts';
import { grantUnlimited } from './model-settings.ts';

/**
 * One chat of a signed-up player with `jobs` published turns (one single-message turn first, one two-bubble turn last when
 * there is more than one), optionally a broadcast message before the last turn, a second player's turn, a failed input, and two
 * memory topics (one whose evidence is published, one whose evidence is not). Returned with the pieces a test needs to go on:
 * publish more turns, freeze a reply, reset the chat.
 */
export function longChat(t: TestContext, { jobs, broadcast }: { jobs: number; broadcast: boolean }) {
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
  if (jobs > 1) publish(a, 'batch', true);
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
  return { f, store, clock, nextId, a, batch, publish, history, expected, read };
}
