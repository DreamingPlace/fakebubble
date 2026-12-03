# Part 65 — Players suggest the world background

Branch `part-65` (pushed as `claude/part-65-world-background-ymln5p`). The design board was an artifact in the session, never pushed. No migration 132: `expected-migrations` is byte-identical to main (`node scripts/web-cloudflare-operator.ts expected-migrations`). No prompt text, policy or `castPromptHash` changed. The Impeccable skill is not installed: critique, audit (before and after fixes) and polish were done by hand on my own phone (412×915) and desktop (1440, 1280) screenshots.

## Storage
- Table `web_cocreation_worldbg_items` (STRICT), installed by the runtime step `installCocreationWorldbg` (`apps/server/cocreation/web-cocreation-worldbg-schema.ts`) at business-object start, checked against a sha256 of its statements in marker table `web_cocreation_worldbg_schema`. Indexes `web_cocreation_worldbg_day`, `web_cocreation_worldbg_inbox`; trigger `web_cocreation_worldbg_request` (a submitted body, principal, request id and day never change; admin marks are the only mutable columns). `UNIQUE(principal_id, request_id)` is the idempotency key.
- **STOP code `WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH`**: a table of the family exists without the marker, or the marker's digest differs.
- Guard: `name GLOB 'web_cocreation_worldbg_*'` (with the underscore); `tests/web/unit/web-runtime-step-names.test.ts` got one additive test for it (no existing test touched).
- The inbox kind CHECK (character/memo/pair) is untouched.

## Player
- Home top bar: a 世界背景 button opens the 世界背景 screen: the published world background (read-only), one prompt line 「哪里可以更好？写一句就行」, a box, a counter. Limit **1500 characters** (the owner's change from 300), 3 per account per day (UTC+8), `WORLDBG_DAILY_LIMIT` with a retry time; the same content checks, guest rules and Turnstile as co-creation answers; the per-IP daily cap is shared with notes. Guests can suggest. States: empty, typing, sent, full (the draft is kept; an uncertain send retries with the same request id).
- The co-creation sheet no longer shows the world background block (Part 39's read-only block removed). Part 39's relation-flow side pane still shows it (unchanged).
- Routes: `/api/web/local/cocreation/worldbg-state`, `/worldbg` (exact keys, auth, CSRF/Origin).

## Admin (files touched)
`apps/server/admin/web-account-admin-routes.ts`, `apps/player-web/src/services/account-admin-api.ts`, `apps/player-web/src/services/cocreation-admin-api.ts`, `apps/player-web/src/features/admin/account-admin-page.ts`, `apps/player-web/src/features/admin/cocreation-inbox.ts`, `apps/player-web/src/features/admin/cocreation-world-view.ts` (new), `apps/player-web/src/styles/main.css`; docs/ADMIN_COPY.md.
- 共创收件箱 gets a 世界背景 chip: list, filters, search, per-item marks. 采纳 gives +20 once (Parts 55/59 mechanism; guests and unlimited accounts are never paid; the marker is set either way). + 加入草稿 inserts into the cast draft's 世界背景 field (existing insert-at-caret, compare-and-swap on the draft revision); only 保存草稿 writes the draft, nothing is live until the owner publishes through 版本. Cast import, `cast-file.ts` and `web-cast-admin.ts` were not touched.
- Export (Part 57): rows of type 世界背景 with the anonymous code, redacted nicknames, no ids. A character filter leaves them out.
- Purge: a purged player's suggestions go with them.

## Tests
- `tests/web/integration/web-cocreation-worldbg-65.integration.test.ts` (12): submit, limits, checks, guest, adopt once (+20), add to draft only, export, runtime step and STOP code.
- `scripts/check-web-part-65-browser.ts` (`pnpm check:web:part-65`).
- **Named exception**: `scripts/check-web-cocreation-39-browser.ts` asserted the read-only world block on the co-creation sheet (three assertions). The owner removed that block, so they are replaced by one assertion that it is gone, commented in place. No ledger assertion touched.

## Update: the world background field limit is 3000 (owner decision; was 1000)
- Changed in one place, `packages/contracts/web-cast.ts` (`CAST_LIMITS.worldBackground` 1_000 → 3_000); everything follows the constant: cast validation (`cast-validation.ts`), the 关系与故事 field's `maxlength`, the cast file import/export (`docs/CAST_FILE.md` says 3000; the three-way merge logic is untouched), 加入草稿 (`WORLDBG_DRAFT_TOO_LONG` only past 3000). Suggestions stay at most 1500. The editor field has no counter, only the `maxlength`.
- viewMax (24,000) and the drop order are unchanged; the world background is never dropped, so a long one squeezes memes, heard stories, group stories, lived stories and relation texts out first, in that order. The 他看到的 panel (关系与故事) now says what the cap left out (「放不下，已舍去：…」), from the counts `compile-preview` already returned (they were not shown before); the line is absent while the view fits.
- Pins: no pinned prompt or policy hash and no protocol digest includes the cast limits (`castPromptHash` hashes the prompt texts only), so nothing moves and no deploy order applies.
- Tests: `web-cast-24a.test.ts` gets the largest allowed cast with a 3000-character background (fits viewMax, background intact, drop order); the 加入草稿 test checks 3001 is refused; a component test for the new line. No test asserted the old 1000 as a literal (they use the constant), so no exception was needed.
