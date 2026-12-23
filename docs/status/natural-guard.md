# Natural writer guard and layout pins

The pins are defined in [`writer-v8.ts`](../../apps/server/generation/writer-v8.ts). Each is the SHA-256 of the JSON-serialized
fingerprint returned by its corresponding function.

- `WRITER_NATURAL_GUARD_SHA256 = ddbd5b1124950441da0d90fb94eeb65a49bb400a7d2efb9913e19269ab47b711`.
  `naturalGuardFingerprint()` covers the [lighter guard prompt](../../prompts/v8/natural-guard.md), the eleven allowed
  correction reasons, and the natural variant of the `submit_reply_check` tool definition. The tool in the fingerprint is
  built with relationship auditing and scene context enabled, and empty message and memory lists.
  For `fabricated_shared_past` the replacement deletes every specific detail or event that `messages`, `memories` and
  `shortTermTurns` do not record. It never keeps one inside an unsure wording (好像, 印象里, 似乎, 记不太清), which would still tell
  the player the invented event. What is left of that sentence is a plain in-character 不记得 / 没印象 / 你说说看, so it is the one
  replacement not held to the original meaning and length. The guard for a request without `naturalWriter`
  ([`guard.md`](../../prompts/v8/guard.md)) still asks for an unsure answer.
- `WRITER_NATURAL_LAYOUT_SHA256 = 155e8ee0a4c8c9572953e9f7f6cd68f5acd6f9938c31e33ab68bacdbbc0f53c3`.
  `naturalLayoutFingerprint()` covers the layout identifier (`b1_4layer_v1`), the
  [draft layout note](../../prompts/v8/natural-layout.md), the [cast layout note](../../prompts/v8/natural-cast-layout.md), and the
  [cast-selection fingerprint](../../apps/server/cast/cast-select.ts): trigger splitting, selection budget, always-on count,
  player-message lookback, mention and trigger scores, minimum trigger length, and cast-view limit. It does not hash the cast
  content selected for an individual request.

Both [`workers/web-cloudflare/generation.ts`](../../workers/web-cloudflare/generation.ts) and
[`apps/server/generation/web-text-job.ts`](../../apps/server/generation/web-text-job.ts) check both pins for
`naturalWriter === true` before any provider call. Either mismatch refuses generation with `WEB_WRITER_PIN_MISMATCH`.
