# AGENTS.md: working standard for DreamingPlace/fakebubble

Every agent thread in this repository (Codex, Cursor, or any other) follows this file. If a task prompt conflicts with it, stop and ask in your report; don't pick one silently.

## 1. The project in one paragraph

Fakebubble (players know it as 泡泡 / Burbur) is a live AI character voice-chat web app: 15 fictional idol characters; players are mostly Chinese-speaking young women. Public beta in production since 2026-11-22. Stack: TypeScript; four Cloudflare Workers (edge, business, budget, generation) with Durable Objects (WebBusinessObject is the only writer of state; WebBudgetObject is the money ledger), R2, Turnstile, Email. Text models: DeepSeek, Gemini, xAI Grok (plus player-owned keys, BYOK). Voice: Fish Audio. Player site and an admin console (`?mode=provider-admin`, desktop only).

## 2. Who does what

- The owner decides product questions and approves anything listed as "owner only" below.
- The lead reviewer (Claude) writes the task prompts, reviews every PR once and owns the sequencing.
- Claude Code sessions build most Parts. Codex and Cursor threads take the tasks assigned to them, one task per thread unless the prompt says to continue a thread.
- DSH is the deploy agent. Only DSH deploys.

You never deploy, never run `wrangler deploy` or any config write, never change Cloudflare settings, never touch production data, and never handle secrets or API keys.

## 3. Scope

Every task gives you "may change only" and "must not touch". Stay inside it. If the work needs a file outside the scope, stop and say so in your report. Check before reporting: `git diff --stat origin/main...HEAD` must show only files in scope.

## 4. Working rules

1. **Change in place.** If behaviour changes, edit the code that has it and delete what it replaces in the same PR. Never add an override beside existing code: no later CSS rule to beat an earlier one, no wrapper, no second ledger, engine, fixture, registry or browser script for the same job.
2. **One way to do each thing.** Paid provider calls go through the shared paid-call path; new tables go through the runtime-step mechanism; browser checks go inside an existing journey script; worker test fixtures come from the shared factory once it exists. Don't hand-build another copy.
3. **No history tags in code.** No "Part" + number tags and no "named exception" comments in code, CSS, comments, test names or test strings. Write why the code is the way it is, not when it changed. History belongs in git and the PR.
4. **Never weaken a check.** No skip, no looser assertion, no moving a check to Mac-only, no faked schema, no deleting a test to save lines. If an existing expectation must change because behaviour changed on purpose, change it in the diff and list it under "Checks changed" in the report. A test may be deleted only together with the dead code it alone tests, and each one is listed. Owner-approved exception (#278, #279, #310): a timing assertion (a browser timing budget in `scripts/check-web-first-screen-48-browser.ts` or a load test's timing comparison in `tests/web/load/web-mixed-chat.load.test.ts`) may be off on CI under `CHECK_TIMING_BUDGET=off`, as long as the Mac gate (`docs/DEPLOYMENT.md` step 3) still asserts it before every deploy.
5. **The ratchet.** `pnpm check` runs `check:ratchet` (once it exists). If a ratchet number goes up, stop and ask; never add a `raise` entry yourself.
6. **Prove "dead" with the compiler.** Before deleting code as unused, remove it and run the typecheck, and confirm it is unreachable from the production entry points: `workers/web-cloudflare/{edge,business,budget,generation}.ts` and `apps/player-web/src/app/main.ts`. Never rely on grep alone. Never rewrite live code to make a deletion compile.
7. **Docs stay true.** If you change a fact stated in README or docs/, update that doc in the same PR.
8. **Never invent.** Every fact you write (in code comments, docs or the report) is checked in the code. If you can't verify it, say "unverified".
9. **When unsure, stop and ask** in the report, rather than guessing.

## 5. Non-negotiables (no task prompt can override these)

- The business object is the only writer of state; every write path goes through it.
- Budget is reserved before every provider call. The only exception: text calls on a player's own key (BYOK), as documented in the BYOK code.
- An UNKNOWN provider call (it may or may not have run) is never retried, and its reservation is never released. Its slot is freed.
- Every private read is scoped by identity, world and conversation.
- Logs, errors, exports and admin views never contain ids, emails, nicknames, IP hashes, message content or key material. The only exceptions are the pseudonymous review transcripts, anonymous co-creation codes and, in 广播 history only, the 广播 text (written by admins, sent to every player), shown to admins who can open 广播. Log events carry codes and counts only.
- Deletion and retention are never bypassed. A new table holding per-player, per-world, account or conversation data must be added to the retention plan (`apps/server/admission/web-retention-plan.ts`); its guard test fails otherwise.
- CSRF and Origin checks stay on every route. Requests are immutable and dispatch is idempotent.
- Pinned prompt and policy hashes change only when the task says so, and the change is documented.
- **No migration without the owner.** expected-migrations stays byte-identical: 56 inline + 56 R2 steps, last 131, sha256 `a6f581dd6b9bf482d72c035dd6d693b5a4330aae195123aef16106e0e370990a`. Never edit or reorder migration SQL. New tables come from runtime steps with a named STOP code and guards on exact table names (never a prefix pattern that could match another step's tables). Never change existing runtime-step DDL, marker names or digest inputs unless the task says so.
- Never touch `app/` (the native shell), anything named `bubble-beta-*`, `workers/cloudflare/` (legacy; leave it unless a task names it), or the apex Worker.

## 6. Product rules that affect code

- Player pages carry no explanatory text (a one-line co-creation step prompt is the only exception).
- Admin text follows `docs/ADMIN_COPY.md`; admin layout follows `docs/ADMIN_LAYOUT.md`; the admin is desktop only; use the shared admin components in `apps/player-web/src/features/admin/ui/`; motion on every transition, with reduced motion respected.
- Player-visible changes need a design board before building. Screenshots and boards go in your thread or the PR description, never committed to the repo or pushed to a review branch.

## 7. Environment

- Node 24 (24.19 or later), pnpm through corepack, `pnpm install --frozen-lockfile`.
- Browser checks are found by name: `pnpm check:web:all` runs all of them, `pnpm check:web:all -- name1 name2` runs some. Never add a package.json script line for a browser check.
- Some checks need WebKit: `npx playwright install webkit && npx playwright install-deps webkit`. If WebKit can't be installed, say which checks didn't run; never count them as passed.
- Never run two test suites at once (ports clash and cause false failures).
- Known flakes: a workerd ECONNRESET in `web-cloudflare-http` (rerun that file), and `admin-59` (rerun alone once); `share-45` and `part-46` were fixed in #259/#272 (`part-46` folded into `player-31b` in #262). `scripts/check-web-all.ts` kills a check after 3 × its `SERIAL_SECONDS` (or 10 minutes when unlisted, exit 124), counts it failed, and sends it through `--rerun-alone` (up to two lone runs, passing only if both pass; #310). Say in the report when you reran something.

## 8. Before reporting

Run the fast gates locally. CI runs the full suite on every PR, so don't run `pnpm check` or all of `pnpm check:web:all` locally.

1. `pnpm check:static` (format, lint, prompts, memes, dead-exports, ratchet, typecheck).
2. `pnpm test -- <files>`: the test files covering what you changed, plus their direct dependants if obvious. Give full paths, e.g. `pnpm test -- tests/web/unit/platform/test-sharding.test.ts`.
3. `pnpm check:web:all -- <names>`: the browser checks the task names, and those whose pages you changed. Build the player first.
4. `pnpm web:player:build` if you touched player code.
5. `node scripts/web-cloudflare-operator.ts expected-migrations`: must match main byte for byte.
6. Money, schema and prompt PRs also need their own proof in the PR: a ledger snapshot before and after (money), the runtime-step goldens (schema), the prompt snapshots and pinned hashes (prompts), and red-before/green-after tests for any behaviour change.
7. Merge origin/main right before you report. If the only conflicts are in docs, keep both sides. If code conflicts, resolve them only if the resolution is obvious and inside your scope; otherwise stop and report the conflict.
8. Re-run your local gates after your LAST commit and after merging origin/main.
9. The full suite runs in CI (`check`, `browser`, and `browser-webkit`). Wait for it, report its result on your PR's last commit, and fix it if it goes red. `browser-webkit` runs the WebKit checks (`--webkit-only`) on Linux WebKit so no browser check is skipped across CI; timing budgets and macOS WebKit remain on the Mac gate.

## 9. Git and the PR

- Work on the branch the task names. Never push to main, never force-push a branch you didn't create. Push only to DreamingPlace/fakebubble with the DreamingPlace account; never push from another account or a fork.
- Open the PR against main, **not a draft**, and give its number. A pushed branch without a PR doesn't count as done.
- The PR description has these sections: Scope (touches / must not touch); Checks changed (none, or the list); Proof (commands and before/after output); Docs updated.

## 10. Report format

Reply in this order, briefly:
1. PR number and branch.
2. What changed, in plain words.
3. Scope check: the `git diff --stat` summary.
4. Checks changed: "none", or each changed expectation and why.
5. Proof: the commands the task asked for, with before/after output.
6. Results: each check, pass or fail, and which ones ran after the last commit. Name anything that didn't run, and why.
7. Found but not changed (outside scope, or needs a decision), and anything unverified.
