# Contributing

## Setup and checks

Requires Node 24.19+ (24.x) and pnpm 11.19.0. The Node range is enforced: `engineStrict: true` in
`pnpm-workspace.yaml` makes `pnpm install` fail on any Node version outside `engines` in `package.json` (for example Node 22,
on which many tests fail). Switch to Node 24.19+ instead of working around it.

```sh
pnpm install --frozen-lockfile
pnpm format        # apply the Biome formatter
pnpm check:static  # format:check, lint, prompts, memes, dead exports, ratchet and typecheck
pnpm test -- tests/web/unit/platform/test-sharding.test.ts   # only the named test files
pnpm check         # check:static's stages, then all tests
pnpm web:player:build
pnpm check:web:local-http
pnpm check:web:restart
```

Before a PR is reported, run the fast gates in [AGENTS.md §8](AGENTS.md#8-before-reporting); CI runs the full suite on every PR.

The test stage of `pnpm check` and `pnpm test` is serial by default (also `WEB_TEST_JOBS=1`). On the measured Mac,
use `WEB_TEST_JOBS=4 caffeinate -i pnpm check` for a faster local check (about 20 minutes instead of 31). The same
setting works with `pnpm test`. File concurrency requires POSIX process groups; only a single digit from 1 to 6
is accepted. Run one command at a time, with no other suite, build or local server running.

For the [DSH release gate](docs/DEPLOYMENT.md#放行顺序), run the full check with four Node jobs, then build
the player, then run all browser checks with `--jobs 6 --rerun-alone`, WebKit and timing budgets enabled.
Wait for each command to pass before starting the next. A failed four-job check stops the release; a serial
pass cannot replace it. Isolated reruns apply only to browser checks.

GitHub CI runs the Node tests as 4 shards (`node scripts/run-web-tests.ts --shard i/4`), each with `WEB_TEST_JOBS=4`;
`test-total` fails unless the shards ran every test file exactly once, each with a nonempty summary and no failure.
Claude Code cloud sessions may run `WEB_TEST_JOBS="$(nproc | awk '{print ($1 < 4 ? $1 : 4)}')" pnpm test`
(see the [scheduling notes](docs/status/cleanup-p23.md#github-ci-shards)).

Put `*.test.ts` at any depth in `tests/web/{unit,integration,e2e,load}` or `apps/player-web/tests/components`.
`scripts/run-web-tests.ts` prints both assignments and the reasons for exclusive execution in parallel mode.
Keep load and timing probes in the load root. When introducing a resource, including through a helper or Worker
entry, review its classification and add a regression case. See the [scheduling inventory](docs/status/cleanup-p23.md).

Browser checks: `pnpm web:player:build` first, then `pnpm check:web:all` runs every `scripts/check-web-*-browser.ts` (found by file
name, one at a time; a stale one is deleted, not skipped: `pnpm check:dead-exports` fails on a script nothing runs) and prints a table of name / exit code /
seconds, also written to `work/check-web-all/results.json`; `pnpm check:web:all -- part-44 share-45` runs only the matching ones.
Extend an existing browser check before adding one (the ratchet counts them); a new one is a file in `scripts/` with no
`package.json` line, and a raise in the ratchet. Status notes go in their own file under `docs/status/`, named for the topic, instead of
being appended to `docs/STATUS.md`, so parallel PRs do not conflict on it.

The full suite must pass in CI before a change is ready. Tests use offline fixtures only: no real provider calls, no emails, no
deploys.

## Branches and commits

- Branch from `main`, using a short descriptive name such as `part-1-baseline` or `fix/queue-retry-copy`.
- Keep commits small with clear messages. Formatting-only changes go in their own commit and are added to
  `.git-blame-ignore-revs`.

## Working rules

1. **Change in place.** A fix or a feature edits the code that already does the job. No second copy beside it, no override on top of it
   (a later CSS rule for the same selector, a new fixture next to the old one, a new wrapper around an old function).
2. **One way to do each thing.** Before adding a helper, a table, a route, a fixture or a style, look for the one that exists and use or
   extend it. If two ways exist, the PR that touches them removes one.
3. **Say what the code does, not which Part wrote it.** No "Part N" tags in new code, tests, scripts or file names, and no comment that
   excuses a line as an exception to a rule. Explain the behaviour. History is in git.
4. **A changed expectation is changed in the diff.** When behaviour changes on purpose, edit the test's assertion in the same commit,
   so the diff shows what moved. Never skip a test, delete one, loosen it or excuse it in a comment to make it pass.
5. **No silent weakening of checks.** A weaker assertion, a skip, a wider allow-list, a higher ratchet baseline or a looser threshold
   needs the owner's OK, written in the PR under "Checks changed".
6. **Nothing dead on arrival.** No unused export, no script nothing runs, no CSS class nothing uses, no flag nothing reads
   (`pnpm check:dead-exports` fails on the first two). A stale script or test is deleted, not skipped.

## The ratchet

`pnpm check` runs `scripts/check-ratchet.ts`, which counts specific bad patterns and holds each count at a baseline in
`config/ratchet.json`. Every metric states its scope and its exact pattern there, so the file is the definition. It stops those
patterns from growing; it does not cap the size of the code, and a feature may add as much code as it needs.

The metrics: CSS selectors defined by more than one rule, selectors with an id, `!important`; files that carry their own copy of the
runtime-step engine; paid-call sites outside the budget's own files (`budget.reserve(`, `UPDATE web_provider_spending`; the ledgers that
make one provider call per request go through `apps/server/budget/web-paid-call.ts`);
`tests/web/fixtures/cloudflare-*-worker.ts` files; raw fixture writes to `web_guest_retention` outside the store
(metric `fixture-raw-retention-writes`: use `store.run`, `endTrial` or `shiftTrial` instead); `scripts/check-web-*browser.ts` files; lines tagged `Part <number>` in non-Markdown
files; lines that excuse a line as an exception to a rule (metric `named-exception-lines`); test skips (`skip:`, `.skip(`, `todo:`, the SKIP map of
`scripts/check-web-all.ts`).

The check prints a table (metric, baseline, now) and fails in two cases:

- **A count went up.** Remove the new ones. If the increase is really needed, add an entry to `raise` in `config/ratchet.json` in the
  same PR: `{ "metric": "<id>", "to": <the new count>, "reason": "<why it cannot be avoided>" }`. The entry shows in the diff, and
  raising a baseline is a weakened check, so it needs the owner's OK (rule 5).
- **A count went down.** Good, and it must be kept: lower the baseline to the new count in the same PR (and delete the metric's
  `raise` entry if it has one). Without that, a later PR could give the gain back unnoticed.

## Non-negotiables

Every one of these is enforced by a test. Do not edit, skip or delete the test to make a change pass, and do not relax the rule.

| Rule | Enforced by |
| --- | --- |
| The business object is the only writer of state. | `tests/web/unit/platform/store-boundary.test.ts` (modules outside the store never import the raw store) |
| Budget is reserved before every provider call. A player's own key (BYOK text) is the documented exception: it runs on the caller's own meter and never on the shared budget. | `tests/web/unit/budget/web-paid-call-transitions.test.ts` (the four single-call ledgers), `tests/web/unit/budget/web-provider-budget.test.ts`, `tests/web/unit/budget/web-budget-guard-66.test.ts`; BYOK: `tests/web/unit/byok/web-byok-text-64.test.ts`; paid-call sites: the ratchet |
| A call whose result is UNKNOWN is never retried and its reservation is never released. | `tests/web/unit/budget/web-paid-call-transitions.test.ts`, `tests/web/unit/budget/web-provider-budget.test.ts`, `tests/web/unit/byok/web-byok-text-64.test.ts`, `tests/web/integration/cloudflare/web-cloudflare-retention.integration.test.ts` (retention does not release unknown spend) |
| Every private read is scoped by identity, world and conversation. | `tests/web/unit/platform/store-boundary.test.ts`, `tests/web/unit/generation/web-input-snapshot.test.ts`, `tests/web/unit/audio/web-private-audio.test.ts` |
| No ids, emails, nicknames, IP hashes or message content in logs or admin views. | logs: `tests/web/unit/security/log-fields.test.ts`; admin views: `tests/web/integration/admin/web-system-admin-22b.integration.test.ts` |
| Deletion and retention are never bypassed. | `tests/web/integration/cloudflare/web-cloudflare-retention.integration.test.ts`, `tests/web/integration/retention/web-retention-guest-24h.integration.test.ts`, `tests/web/integration/conversation/web-conversation-deletion-31.integration.test.ts` |
| CSRF and Origin checks on every write. | `tests/web/unit/admin/web-admin-csrf-rotation.test.ts`, `tests/web/integration/admin/web-system-admin-22b-http.integration.test.ts` |
| A request is immutable once sent, and dispatch is idempotent. | `tests/web/unit/budget/web-provider-budget.test.ts` (repeated or mutated requests cannot send again), `tests/web/unit/budget/web-dispatch-ledger.test.ts` |
| The pinned prompt and policy hashes change only on purpose. | `tests/web/unit/generation/web-text-policy.test.ts`, `tests/web/unit/generation/web-prompt-snapshots.test.ts`, `tests/web/unit/generation/web-prompts-generated.test.ts` |
| No migration without the owner. | `tests/web/integration/cloudflare/web-cloudflare-production.integration.test.ts` (`expected-migrations` equals the steps the business object computes), `tests/web/unit/migrations/web-local-migration.test.ts` |

A pinned hash that has to change (an intended prompt change) changes in the diff, with the owner's OK, and says so under "Checks changed".

## Pull requests

The PR template asks for the scope (what the PR touches and must not touch; `git diff --stat` shows only the former), the checks
changed (none, or the list with the owner's OK), the proof of no behaviour change (the commands, before and after) and the docs
updated. There is no net-lines budget. Before a deploy, follow the gate in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Security

Never commit secrets, keys, real character materials or runtime data. See [SECURITY.md](SECURITY.md) for the security
policy and how to report a vulnerability.
