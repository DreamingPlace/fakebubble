# Natural writer guard and layout pins

The pins are defined in [`writer-v8.ts`](../../apps/server/generation/writer-v8.ts). Each is the SHA-256 of the JSON-serialized
fingerprint returned by its corresponding function.

- `WRITER_NATURAL_GUARD_SHA256 = 0c6c769f3538ad78348619251255f6e0d2a8b203b7f761feb40a46e2055e918f`.
  `naturalGuardFingerprint()` covers the [lighter guard prompt](../../prompts/v8/natural-guard.md), the eleven allowed
  correction reasons, and the natural variant of the `submit_reply_check` tool definition. The tool in the fingerprint is
  built with relationship auditing and scene context enabled, and empty message and memory lists.
- `WRITER_NATURAL_LAYOUT_SHA256 = ddf509e798cd95d659f85033903e0b716976e816042da59a31ee7ee8ff4bc00c`.
  `naturalLayoutFingerprint()` covers the layout identifier (`b1_4layer_v1`), the
  [draft layout note](../../prompts/v8/natural-layout.md), the [cast layout note](../../prompts/v8/natural-cast-layout.md), the
  natural draft's [own rules, addenda, examples head and quote authors](natural-writer.md), and the
  [cast-selection fingerprint](../../apps/server/cast/cast-select.ts): trigger splitting, selection budget, always-on count,
  player-message lookback, mention and trigger scores, minimum trigger length, and cast-view limit. It does not hash the cast
  content selected for an individual request.

Both [`workers/web-cloudflare/generation.ts`](../../workers/web-cloudflare/generation.ts) and
[`apps/server/generation/web-text-job.ts`](../../apps/server/generation/web-text-job.ts) check both pins for
`naturalWriter === true` before any provider call. Either mismatch refuses generation with `WEB_WRITER_PIN_MISMATCH`.
