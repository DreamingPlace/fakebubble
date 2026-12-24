# Natural writer guard and layout pins

The pins are defined in [`writer-v8.ts`](../../apps/server/generation/writer-v8.ts). Each is the SHA-256 of the JSON-serialized
fingerprint returned by its corresponding function.

- `WRITER_NATURAL_GUARD_SHA256 = 611b577f0b5fb193161bfbd50ab991b11e5f03d6643f0deac4b5968f086cd32b`.
  `naturalGuardFingerprint()` covers the [lighter guard prompt](../../prompts/v8/natural-guard.md), the eleven allowed
  correction reasons, and the natural variant of the `submit_reply_check` tool definition. The tool in the fingerprint is
  built with relationship auditing and scene context enabled, and empty message and memory lists.
  An unsure answer about the past (记不清, 没印象) passes only when it carries no specific detail that `messages`, `memories`
  and `shortTermTurns` do not record: an invented event, object, place or result behind 好像, 印象里 or 似乎 is still
  `fabricated_shared_past`. In the same way a real-world score, result, date, name or event invented behind one of those words
  is still `fabricated_real_world`, also after saying 没看. For `fabricated_shared_past` and `fabricated_real_world` the
  replacement deletes every unrecorded or unverified detail, event and claim, and never keeps one inside an unsure wording
  (好像, 印象里, 似乎, 记不太清), which would still tell the player the invented thing. What is left of that sentence is a plain
  in-character 不记得 / 没印象 / 没看过 / 你说说看, so these two replacements are not held to the original meaning and length. A
  group chat request gets these rules too: its [group note](../../prompts/group/group-guard.md) is added after this prompt.
  A line that says or implies a live call or staying connected (别挂, 一直讲一秒别断, 开着麦) is `fabricated_real_world` too,
  since chat is only text and voice messages; its replacement says what messages can do instead of cutting the line down.
  Punctuation alone, such as a trailing 。, is never `incoherent_reply` and never a reason to rewrite.
  The guard for a request without `naturalWriter` ([`guard.md`](../../prompts/v8/guard.md)) still asks for an unsure answer
  about an unrecorded past.
- `WRITER_NATURAL_LAYOUT_SHA256 = 66c70cba40847475f2498eadecc5a4a3d36ae7ed95762069285c35c79727dc53`.
  `naturalLayoutFingerprint()` covers the layout identifier (`b1_4layer_v1`), the
  [draft layout note](../../prompts/v8/natural-layout.md), the [cast layout note](../../prompts/v8/natural-cast-layout.md), the
  natural draft's [own rules, addenda, examples head and quote authors](natural-writer.md), and the
  [cast-selection fingerprint](../../apps/server/cast/cast-select.ts): trigger splitting, selection budget, always-on count,
  player-message lookback, mention and trigger scores, minimum trigger length, and cast-view limit. It does not hash the cast
  content selected for an individual request.

Both [`workers/web-cloudflare/generation.ts`](../../workers/web-cloudflare/generation.ts) and
[`apps/server/generation/web-text-job.ts`](../../apps/server/generation/web-text-job.ts) check both pins for
`naturalWriter === true` before any provider call. Either mismatch refuses generation with `WEB_WRITER_PIN_MISMATCH`.
