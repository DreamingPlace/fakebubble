# Natural writer: where its draft differs from the v8 writer

A `naturalWriter` draft reads its own copies of some of the writer's words. A request without the field reads
[`writer.md`](../../prompts/v8/writer.md), the three addenda and [`guard.md`](../../prompts/v8/guard.md), and
`WRITER_V8_PROMPT_SHA256` covers them as before. Group requests are `naturalWriter` requests, so they get the natural words too;
their [own notes and pin](group-chat.md) are separate.

| the natural draft reads | in place of | what differs |
|---|---|---|
| [`natural-writer.md`](../../prompts/v8/natural-writer.md) | `writer.md` | A simple line from the player gets one or two bubbles; three is not the default. A catchphrase or filler word is an occasional habit: one used in the last few turns, or a fixed opening, rests for the next few. After a three-bubble reply the next is one or two, unless the player asked for more. A shared past that no record holds is not confirmed, however sure the player sounds (no 记得, no paying up on a bet, no apology, no telling how it went), and gets no invented detail, plain or inside 好像 / 印象里 / 似乎 / 记不太清, but a clean 不记得 / 没印象 / 你说说看, which may be playful. Chat is text and voice messages, never a live line: she does not say or imply a call or staying connected (别挂, 一直讲一秒都不要断, 开着麦). Asked seriously whether she is an AI, she says yes in her own words, with no sample sentence to copy. |
| [`natural-addendum-grok.md`](../../prompts/v8/natural-addendum-grok.md) | `writer-addendum-grok.md` | The line asking for something of her own in every reply is gone: she need not say what she is doing. No prop or action from her last two replies again. |
| [`natural-addendum-gemini.md`](../../prompts/v8/natural-addendum-gemini.md) | `writer-addendum-gemini.md` | The nudge to talk about her own life and news is gone (it kept Gemini at three bubbles). Light wit; no interrogating absolutes (编的, 翻聊天记录给我看证据, 不可能, 别装, 必须). |
| [`natural-addendum-deepseek.md`](../../prompts/v8/natural-addendum-deepseek.md) | `writer-addendum-deepseek.md` | The line on showing the mood in words and rhythm is kept. Added: she writes like someone the player knows, without counsellor or customer-service phrases (我不评价, 不评判, 说最堵的那句, 要是……可你要是……, 我不往心里去), 属于是-type meme filler or forced long sentences with dashes. |
| [`natural-card-head.md`](../../prompts/v8/natural-card-head.md) | `PROFILE_CARD_HEAD` | The 核心卡 is her usual way of talking, to come through naturally; not every line has to carry a catchphrase. |
| [`natural-examples-head.md`](../../prompts/v8/natural-examples-head.md) | `PROFILE_EXAMPLES_HEAD` | The picked examples lend rhythm and measure only; no sentence of theirs is said again, and no film or song title, object or plot beat is carried over. |
| `replyTo.author` in the user JSON | `replyTo.authorKind` alone | A quoted bubble names its author: 你 (the character) or 对方 (the player) in private; in a group, the member's name or 对方. |

A player's own Claude or GPT key still gets no addendum. `natural-writer.md` is a copy: a change to `writer.md` has to be carried
into it, and `web-natural-layout.test.ts` compares the two line by line.

## Pin

`naturalLayoutFingerprint()` in [`writer-v8.ts`](../../apps/server/generation/writer-v8.ts) now covers these words too (see
[natural-guard.md](natural-guard.md) for where it is checked):

- `WRITER_NATURAL_LAYOUT_SHA256`: `0d04e6c00a74f93c1fb542e2a1fc350d06e69a0b3000426baca80c6bf651017f` →
  `2947b788d12f6de19da4103eb65fb621180f7af42303610031439fa0d3b4296f` →
  `6784888e6ad6a1d0233644be7e53ef1151f839116f704e38cb24b29ace247cfc`.

The [natural guard's pin](natural-guard.md) covers its own words. The v8 prompt, the profile, meme and group pins, and the prompt
and protocol digests a request freezes, do not depend on either. A stored request is byte-for-byte what it was, so one frozen before a deploy is drafted with the words of the Worker that
runs it.

The draft temperature is not part of this pin. It is one value per model for both paths (`WRITER_V8_TEMPERATURE`; DeepSeek 1.2), except that
a group's DeepSeek draft takes 1.1 (`WRITER_V8_GROUP_TEMPERATURE`). Both are covered by the
[v8 prompt and protocol digests](part-58.md#pins-since-a-groups-deepseek-draft-temperature-is-11), so a change to either
moves those, and a request frozen under the old digests is refused.
