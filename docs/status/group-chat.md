# Group chat

## Who speaks, and in what order

A turn's speakers are drawn once, when the turn closes, by
[`web-group-director.ts`](../../apps/server/groups/web-group-director.ts): rules only, no model call.

- How many: drawn from the group settings (the weight of each count, up to the maximum), never more than the members who can
  answer now.
- In what order, by score: @mentioned (several keep the order they were written), then quoted, then named or on topic (the words of
  the cast's stories, inside jokes and groups the member is part of), the cast's star rating toward the speaker before (a missing
  rating adds and takes nothing; 0 stars counts as 0), a penalty for whoever spoke last in the group, a small boost for members
  with none of its last six lines, and a little chance from a seed stored with the turn.

The list is saved with the first speaker's operation (`web_group_turns`, `web_group_turn_speakers`) and never drawn again.

## The chain

[`web-group-chain.ts`](../../apps/server/groups/web-group-chain.ts) admits speaker k+1 only after speaker k has published, with
speaker k's last published bubble as its input message. Each reads the player's bubbles and every earlier reply of the turn. The
turn's first reply is the one that is charged; later speakers charge no points and count against no allowance or daily cap, and take
the first reply's model or key and voice decision. Every provider call still reserves and settles the shared budget.

A later speaker's input is a character's line, so it is never read as the player's words: it is not in the player's side of the
history, it is no evidence for player memory or facts, and the reply gets no semantic recall (the query embedding reads player
input only).

The turn ends early when:

- a speaker's reply is not published (failed, cancelled or unknown; an unknown call is never made again);
- the guard rewrote the first speaker's reply for `distress`, `hidden_setting`, `other_conversation` or `denied_ai`;
- the player sends a new bubble to the group: speakers not admitted yet are skipped, and the reply being written still arrives,
  marked `autoplay: false` in the history;
- the group can no longer take a turn, or the next speaker is refused for good (a full queue is tried again).

While a turn runs, the player's other batches stay waiting and a direct send or chat reset is refused with `WEB_USER_QUEUE_FULL`.

## The writer's notes and their pin

A group reply is a `naturalWriter` request with a `conversation` of kind `group`. It uses every prompt and pin of a private
natural reply (see [natural-guard.md](natural-guard.md)); a group adds two notes and a limit, pinned together in
[`writer-v8.ts`](../../apps/server/generation/writer-v8.ts):

- `WRITER_GROUP_SHA256 = 02c2e133012f62a59721a2ba0939d841a0bc9bc3b197736d86a2770222dbbe09`.
  `groupChatFingerprint()` covers the [writer's note](../../prompts/group/group-writer.md), the
  [guard's note](../../prompts/group/group-guard.md) and the number of bubbles one member may answer with (2). The hash is the
  SHA-256 of the JSON-serialized fingerprint.

The writer's note is a key of the user message, beside the batch note, so a character's system message is the same in her private
chat and in a group. The guard's note follows the lighter guard's prompt. A private request carries neither, and no other pin
covers them.

Both [`workers/web-cloudflare/generation.ts`](../../workers/web-cloudflare/generation.ts) and
[`apps/server/generation/web-text-job.ts`](../../apps/server/generation/web-text-job.ts) check the pin for a group request before any
provider call. A mismatch refuses generation with `WEB_WRITER_PIN_MISMATCH`.

What a group request holds, and what it leaves out:

- `writer: 'v8'`, `writerProfile: true` and `naturalWriter: true`, whatever 回复写法 and 自然度新版 say. `writerMemes` follows
  回复写法 (新+档案+梗 only).
- `conversation`: the group's name and its members by id and name, the answering member included when the player removed her after
  she was picked (her answer is finished). In the prompt every character line carries its `author` by name,
  and a player's bubble carries `mentions`.
- The recent messages of the group conversation, every member's replies included; the memories, short-term turns and recent purposes of
  the member who answers, from this group conversation only.
- No closeness, no scene and no welcome line: those belong to the private chat.
