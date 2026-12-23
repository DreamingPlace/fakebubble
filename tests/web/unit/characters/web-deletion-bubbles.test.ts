import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCharacterDeletionScope } from '../../../../apps/server/characters/web-character-deletion-audit.ts';
import { deleteLiveConversation } from '../../../../apps/server/characters/web-conversation-deletion.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { CAST, groupChatFixture } from '../../fixtures/group-chat.ts';

/**
 * Only the last bubble of a turn is the input of its operation. The deletion's audit (shared by the deletion of a conversation and of
 * a character) must know the others, and those that never became a turn, as the chat's own: it refused every such chat.
 */
test('a private chat with a turn of two bubbles and one still waiting can be deleted; an unknown message still stops it', (t) => {
  const { store, clock, application, player: visitor, advance } = groupChatFixture(t);
  const player = visitor('a@example.com'),
    [characterId] = CAST;
  const say = (requestId: string) =>
    application.turns.addBubble(player, { requestId, characterId, text: requestId, ipHash: 'a'.repeat(64) });
  const { conversationId } = say('one');
  say('two');
  advance(TURN_QUIET_MS);
  assert.equal(application.turns.pass(), 1);
  store.run(
    "UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1,failure_code='X'",
  );
  say('waiting');
  const chat = { principalId: player.principalId, worldId: player.world_id, conversationId, characterId };
  const scope = {
    deletion_id: '',
    principal_id: chat.principalId,
    world_id: chat.worldId,
    conversation_id: conversationId,
    character_id: characterId,
    db_cleared_at: null,
    audio_cleared_at: null,
  };
  auditCharacterDeletionScope(store, scope);

  store.run(
    `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery)
    VALUES ('stray',?,?,'player',?,'?',1,'text')`,
    chat.worldId,
    conversationId,
    player.player_id,
  );
  assert.throws(() => deleteLiveConversation(store, clock, chat), { code: 'CHARACTER_DELETION_UNHANDLED_CONTENT' });
  store.run("DELETE FROM messages WHERE id='stray'");
  assert.equal(deleteLiveConversation(store, clock, chat), 3);
  assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM web_turn_bubbles')!.n, 0);
});
