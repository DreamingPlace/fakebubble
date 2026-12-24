# Group chat: the writer's notes and their pin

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
