# Group chat

## Who speaks, and in what order

A turn's speakers are drawn once, when the turn closes, by
[`web-group-director.ts`](../../apps/server/groups/web-group-director.ts): rules only, no model call.

- How many: drawn from the group settings (the weight of each count, up to the maximum), never more than the members who can
  answer now.
- In what order, by score: @mentioned (several keep the order they were written), then quoted, then named or on topic (the words of
  the cast's stories, inside jokes and groups the member is part of, and of the member's own
  [公开资料](public-facts.md#who-answers-in-a-group)), the cast's star rating toward the speaker before (a missing
  rating adds and takes nothing; 0 stars counts as 0), a penalty for whoever spoke last in the group, a small boost for members
  with none of its last six lines, and a little chance from a seed stored with the turn. The penalty is a bonus of the same size when
  the turn is a follow-up: a short question (at most 20 characters; it ends with ? or ？, or holds 谁, 哪, 啥, 什么, 怎么, 为什么 or
  吗) with no @mention, quote or character's name, sent right after the replies of a turn. When several members replied, the bonus
  goes to the one the question asks: the only one with a word of the question in a line (谁不戴啊 after 我不戴), else the only one the
  player had @mentioned, else whoever spoke last; if that is not the last speaker, the last one keeps the penalty. A reply that arrives
  after the question is not counted. When the question touches the 公开资料 of members who can answer, only those of them who replied
  count, and it is no follow-up when none did.

The list is saved with the first speaker's operation (`web_group_turns`, `web_group_turn_speakers`) and never drawn again.

## The chain

[`web-group-chain.ts`](../../apps/server/groups/web-group-chain.ts) admits speaker k+1 only after speaker k has published, with
speaker k's last published bubble as its input message. Each reads the player's bubbles and every earlier reply of the turn. The
turn's first reply is the one that is charged; later speakers take its model or key and voice decision, and its price multiplier.
Every provider call still reserves and settles the shared budget.

A later speaker's input is a character's line, so it is never read as the player's words: it is not in the player's side of the
history, it is no evidence for player memory or facts, and the reply gets no semantic recall (the query embedding reads player
input only).

The turn ends early when:

- a speaker's reply is not published (failed, cancelled or unknown; an unknown call is never made again);
- the guard's record of the first speaker's reply says the player is in real distress (`distress`, judged on the player's
  bubbles, whatever the reply did), or the guard rewrote that reply for `distress`, `hidden_setting`, `other_conversation` or
  `denied_ai`. An answer without the record ends the turn only for a rewrite;
- the player sends a new bubble to the group: speakers not admitted yet are skipped, and so is one admitted whose text call was
  never sent (its operation ends `cancelled` with `GROUP_SPEAKER_SKIPPED`; nothing of it stays reserved). A call already sent is
  never dropped: that reply still arrives, marked `autoplay: false` in the history;
- the group can no longer take a turn, or the next speaker is refused for good (a full queue is tried again).

While a turn runs, the player's other batches stay waiting and a direct send or chat reset is refused with `WEB_USER_QUEUE_FULL`.

## What a turn costs

A turn is charged once, on its first reply, however many members answer: the private price of the same turn (text, and voice when
it has it) times the price multiplier, rounded up to a whole point. The multiplier is frozen when the turn is admitted
(`web_group_replies`), so a later change never reprices it. A player on their own key pays the multiplier on the voice part only:
the text is theirs. An invited player on a daily reply cap has one group turn counted as 2 replies, and the count stays when the
group is deleted.

The first reply is settled only once the turn is over (also before the group or a character is deleted):

- no reply was published: the whole charge is refunded. A first speaker who fails ends the turn;
- no reply of the turn has voice: the voice part is refunded;
- every published reply was written by a cheaper backup model: the difference from the dearest of them is refunded;
- a later speaker who fails ends the turn, and the charge stands.

The page shows group prices wherever a group's screens show one: the header while the group side is open, 切换回复模型 in the ⋯
menu, and 当前大脑. `GET /api/web/provider/groups` answers `priceMultiplier` beside the groups for this; the page multiplies the
private prices of `GET /account` by it with the same rounding, and counts turns (轮) where a private chat counts bubbles (条). It is
display only: the charge is worked out on the server at admission. A turn the balance cannot pay for is refused with
`POINTS_INSUFFICIENT`, or `TRIAL_EXHAUSTED` when it cannot pay for a private reply either. A player on points or with an invitation
reads 点数不够了 for both, in a group and in a private chat, and the header offers 获得点数 while the balance does not pay for one more
turn (in a private chat, one more reply). The lines about free messages and the invite code are for guests and for players who are
not on points.

A group's 当前大脑 and its 切换回复模型 entry (which names only the chosen model) mark Gemini 3.8 Flash with 群聊推荐. It is a label:
nothing is switched, and a private chat never shows it.

## The owner's settings

Group chat needs player model choice: while `PLAYER_MODEL_CHOICE_ENABLED` is not `true`, the business Worker treats
`GROUP_CHAT` as off.

系统 → 模型与价格 has one 群聊 card while GROUP_CHAT is on: the price multiplier (0.1 to 10, in tenths), the most speakers of one
turn (1 to 8; a turn never has more than the group's members who can chat) and the weight of each count (whole percents summing
to 100). Every administrator reads it; only the owner saves. Without a saved row: ×2, 3 speakers, 45 / 40 / 15.

## What 系统状态 counts

系统状态 → 回复结束 ends with a 群聊 table for today (UTC) and the last 24 hours
([`web-failed-replies.ts`](../../apps/server/admin/web-failed-replies.ts)): the turns begun in the window, how many replies each ended
with, turns cut after the first speaker, replies failed, skipped or unknown, and the points charged for groups and for private
replies. Counts only. Points are as charged at admission; a later refund is not taken off, as in 消耗表. The two reads start from the
replies admitted in the window, by index, so their cost follows the day's replies and not the history. When a group is deleted, its
turns, replies and points still count, but no longer as cut: how they ended is deleted with the group.

## What 测试对话 shows

A group is one transcript among the private ones, read by [`web-chat-review.ts`](../../apps/server/review/web-chat-review.ts) under
the same rules: the same permission, the player's nicknames replaced, the same audit row, and with the player's purge the same anonymous
copy for 180 days.

- Its label is 群聊, the player's review code (the one their private chats carry) and a mark that tells the player's groups apart. The mark is made from the second
  of the group's first message, never from an id. The name the player gave the group is not shown.
- Every reply is labelled with the character who wrote it, a failed one too. The members the player removed are system lines, where the
  player's page shows them. The lines of a character being deleted are left out.
- All times are on one clock, the first member's.
- The 角色 filter and a character's CSV include the groups that character has spoken in. The table export (导出) holds private chats only.
- The owner's deletion removes what was said and the system lines; the group stays the player's, empty. A group the player deletes is
  gone here too: only a purge makes a copy.
- In `web_review_archive` a group's lines carry the speaker's `character_id`, the player's lines an empty one, and a system line is a
  player line that names a character.

## The writer's notes and their pin

A group reply is a `naturalWriter` request with a `conversation` of kind `group`. It uses every prompt and pin of a private
natural reply (see [natural-guard.md](natural-guard.md)); a group adds two notes, one guard record and a limit, pinned
together in
[`writer-v8.ts`](../../apps/server/generation/writer-v8.ts):

- `WRITER_GROUP_SHA256 = 8682843d60b5a81a697b561d3793a48934bbb7e284367601a3c1d42fdb0ac33d`.
  `groupChatFingerprint()` covers the [writer's note](../../prompts/group/group-writer.md), the
  [guard's note](../../prompts/group/group-guard.md), the `distress` key the guard's tool gains and the number of bubbles one
  member may answer with (2). The hash is the SHA-256 of the JSON-serialized fingerprint.

The writer's note is a key of the user message, beside the batch note, so a character's system message is the same in her private
chat and in a group. The guard's note follows the lighter guard's prompt. A private request carries neither, and no other pin
covers them.

Both [`workers/web-cloudflare/generation.ts`](../../workers/web-cloudflare/generation.ts) and
[`apps/server/generation/web-text-job.ts`](../../apps/server/generation/web-text-job.ts) check the pin for a group request before any
provider call. A mismatch refuses generation with `WEB_WRITER_PIN_MISMATCH`.

Adjacent bubbles of a group reply that say the same thing (the same letters and digits, leaving out punctuation and the closing
sound; emoji-only lines must be equal) are merged into the first before the limit of 2 is applied.
In a voice reply, a line of emoji alone then joins the line before it (or the first line with words), also before the limit.

A turn of nothing but emoji is answered like any other. It names nobody and asks nothing, so mentions, quotes, ratings, who spoke last
and the seed decide who speaks.

A group's DeepSeek draft is sampled at 1.1 (`WRITER_V8_GROUP_TEMPERATURE`), a private one at 1.2; the other models have one value for both.
The group pin does not cover this: the [v8 prompt and protocol digests](part-58.md#pins-since-a-groups-deepseek-draft-temperature-is-11) do.

What a group request holds, and what it leaves out:

- `writer: 'v8'`, `writerProfile: true` and `naturalWriter: true`, whatever 回复写法 and 自然度新版 say. `writerMemes` follows
  回复写法 (新+档案+梗 only).
- `conversation`: the group's name and its members by id and name, the answering member included when the player removed her after
  she was picked (her answer is finished). In the prompt every character line carries its `author` by name,
  and a player's bubble carries `mentions`.
- The cast items this reply selects, as in private, except that every member counts as mentioned: what the answering member shares
  with the others (a story, an inside joke, a group) is a candidate when the player names nobody (「你们俩」). The size limit and
  the order of picking are the private chat's ([`cast-select.ts`](../../apps/server/cast/cast-select.ts)).
- The recent messages of the group conversation, every member's replies included; the memories, short-term turns and recent purposes of
  the member who answers, from this group conversation only.
- `groupEvents`: the members the player removed and the names the player gave the group during the stretch of those messages (at
  most 24 together, the newest), in the order they happened, read from `web_group_events` and `web_group_renames` when the request
  is frozen; absent when there are none. In the prompt, the writer's and the guard's, each is a line of `messages` in its place in
  time: `authorKind: 'system'`, `actor: 'player'` and 「你把…踢出了群聊」 (with the character's published name, the words the player's page
  shows) or 「你把群名改成了…」 (the page does not show renames). It has no id, so no memory can cite it. The two notes say nothing about
  such lines. Adding a member is not told: it is not stored.
- No closeness, no scene and no welcome line: those belong to the private chat.
