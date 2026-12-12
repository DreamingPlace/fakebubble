# 重新开始 — a reset button per character

A player whose conversation is stuck can start one character's chat over. The chat keeps every earlier message, unchanged; a narration line
marks the cut; the character no longer knows what came before, but knows the story (they knew each other, the chat was deleted, the player
was added again). No migration (`expected-migrations` unchanged: inline 56 + R2 56, last step 131). No pinned prompt or policy hash changed.
The budget and paid-call code is untouched. Nothing was deployed.

## What the player sees

- ⋯ menu of the chat header, last entry **重新开始** (danger ink, a hairline above). One confirm step: 「和{name}重新开始？」 with 取消
  (focused) and 重新开始. No explanatory text anywhere.
- The entry is hidden while the player has no conversation with the character, and disabled while the cooldown lasts, showing the clock time
  it opens again (for example 「23:40」).
- Cooldown: 2 hours per character per player (`WEB_RESET_COOLDOWN_MS`, `packages/contracts/web-chat-reset.ts`). A second reset inside it is
  refused with `WEB_RESET_COOLDOWN` (429, retry-after). Other refusals: `WEB_RESET_NOT_STARTED` (409, no conversation yet), `WEB_RESET_UNAVAILABLE` (503)
  (the step is not installed).
- After the confirm: the narration line appears below the earlier messages, then the character's first line (text and voice like any reply).
  The three story beats (经纪人 / 妈妈 / 爸爸, same sentence, the person swapped) live in one list, `WEB_RESET_BEATS`.
- Admin: 系统状态 shows 重新开始 per character per UTC day (counts only); a reply a reset ended is 玩家取消 with `RESET_BY_PLAYER`; 对话回看 and
  the 对话消息 export show a marker line `（重新开始 · 经纪人）` and not the hidden input. See `docs/ADMIN_COPY.md`.

## What a reset does

Route `POST /api/web/provider/characters/:id/reset`, body exactly `{requestId}`, idempotent per request id, CSRF and Origin as every route.
In one transaction of the business object (the only writer):

1. checks the content gate, the character, the conversation and the cooldown;
2. ends everything open in that conversation once, with `RESET_BY_PLAYER` recorded in `web_reply_ends` (outcome `cancelled`), through the
   normal cancel path. An UNKNOWN call keeps its reservation (never released, never retried); its slot is freed and nothing waits on it.
   Pending bubbles of the turn are marked refused with the same code;
3. **deletes** this player's memory of this character, by world and conversation: `memory_facts` (where the negotiated names such as 宝宝 and
   how she calls the player live), `memory_embeddings`, `memory_episode_sources`, `memory_mentions`, `memory_episodes`, `memory_corrections`,
   `memory_catalog`, `memory_context_versions`, `memory_topics`; and the relationship and scene logs that refer to the earlier messages:
   `relationship_corrections`, `relationship_reviews`, `relationship_events`, `relationship_job_contexts`, `scene_events`,
   `scene_job_contexts`, `scene_end_requests`, `scene_states`. (The writer's trust checks need the logs to match the history window, so
   they go with it.)
4. **keeps**: every message, reply and audio; all money (points, reservations, provider attempts, `web_embed_attempts`); the trust and
   familiarity totals (`relationship_states`); the player's own name card (account-level, shared across characters) and the chosen
   association; every other character's data;
5. inserts a hidden player message (`（把你重新加回了好友）`, no outbox row) and the marker row in `web_chat_resets` with its seq, then admits
   the opening line on that message as an ordinary reply (`anchor`) with `ownerPays`: no points, no trial reply, no model record, not counted
   as the player's activity.

## What the writer is given

The request builder reads only the messages from the reset's seq on, so the next request has no earlier message and no deleted memory. The
`opening` welcome key is not sent after a reset. The fact goes in as one request key, `chatReset: {at, by, opening?}`, rendered by code into
the context JSON as the line below. It is a context key, like `ownNames`; the pinned writer prompt files are not changed.

> {time}：这周{by}查了你的手机，你只好先把对方的好友删了，刚刚对方又把你加了回来。你们之前的聊天记录都没了，你对对方的记忆也都清空了；但你们是认识的。对方问起“还记得吗”这类事，要按这件事回答（聊天被删了，又加回来了），不要说不认识对方，也不要生硬地否认。

For the opening line only: 这一轮你先开口，说第一句，接着这件事。

## Data

`web_chat_resets` comes from the runtime step `web_chat_reset_schema` (STOP code `WEB_CHAT_RESET_SCHEMA_MISMATCH`, guard on its own two table
names, the index and the marker table, never a prefix), registered after the conversation-deletion step. It is in the retention plan
(`purged`, `purgeChatResetsWorld`), removed by conversation and character deletion, and checked by the lifecycle audit. The per-day count is
`web_stats_daily` metric `chat_reset` (character, day, counts); no purge reads it.

## Not changed / limits

- An archived review transcript (`web_review_archive`, migration 122) allows three speakers only, so the marker is archived as a player line
  with its exact text and read back as the marker.
- Not run here: nothing deployed; production behaviour of the writer with the context line is unverified (offline fixtures only).
