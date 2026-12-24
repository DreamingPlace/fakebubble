# Natural writer: where its draft differs from the v8 writer

A `naturalWriter` draft reads its own copies of some of the writer's words. A request without the field reads
[`writer.md`](../../prompts/v8/writer.md), the three addenda and [`guard.md`](../../prompts/v8/guard.md), and
`WRITER_V8_PROMPT_SHA256` covers them as before. Group requests are `naturalWriter` requests, so they get the natural words too;
their [own notes and pin](group-chat.md) are separate.

| the natural draft reads | in place of | what differs |
|---|---|---|
| [`natural-writer.md`](../../prompts/v8/natural-writer.md) | `writer.md` | A simple line from the player gets one or two bubbles; three is not the default. A shared past that no record holds gets no invented detail, plain or inside 好像 / 印象里 / 似乎 / 记不太清, but a clean 不记得 / 没印象 / 你说说看, which may be playful. |
| [`natural-addendum-grok.md`](../../prompts/v8/natural-addendum-grok.md) | `writer-addendum-grok.md` | The line asking for something of her own in every reply is gone: she need not say what she is doing. No prop or action from her last two replies again. |
| [`natural-addendum-gemini.md`](../../prompts/v8/natural-addendum-gemini.md) | `writer-addendum-gemini.md` | The nudge to talk about her own life and news is gone (it kept Gemini at three bubbles). Light wit; no interrogating absolutes (编的, 翻聊天记录给我看证据, 不可能, 别装, 必须); never an invented call (别挂断, 通着话). |
| [`natural-examples-head.md`](../../prompts/v8/natural-examples-head.md) | `PROFILE_EXAMPLES_HEAD` | The picked examples lend rhythm and measure only; no film title, object or plot beat is carried over. |
| `replyTo.author` in the user JSON | `replyTo.authorKind` alone | A quoted bubble names its author: 你 (the character) or 对方 (the player) in private; in a group, the member's name or 对方. |

DeepSeek writes with the pinned `writer-addendum-deepseek.md` on both paths, and a player's own Claude or GPT key still gets no
addendum. `natural-writer.md` is a copy: a change to `writer.md` has to be carried into it, and `web-natural-layout.test.ts`
compares the two line by line.

## Pin

`naturalLayoutFingerprint()` in [`writer-v8.ts`](../../apps/server/generation/writer-v8.ts) now covers these words too (see
[natural-guard.md](natural-guard.md) for where it is checked):

- `WRITER_NATURAL_LAYOUT_SHA256`: `155e8ee0a4c8c9572953e9f7f6cd68f5acd6f9938c31e33ab68bacdbbc0f53c3` →
  `7b7d4d0395c0e1221741de9f76498617b591d4bd865dbc97481f4257c39aa8ba`.

No other pin moves: the v8 prompt, the profile, meme, natural guard and group pins, and the prompt and protocol digests a request
freezes. A stored request is byte-for-byte what it was, so one frozen before a deploy is drafted with the words of the Worker that
runs it.
