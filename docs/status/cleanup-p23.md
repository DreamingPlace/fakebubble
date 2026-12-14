# Test file scheduling: implementation checkpoint

Base `7b93b41e`. Static inventory only. No acceptance run, speedup or deployment recommendation.

## Inventory

The existing 412 files contain 18,959 direct `assert.*` call expressions and four skip options. With
`unit/platform/test-scheduling.test.ts` there are 413 files and 19,003 such calls. These are AST counts,
not runtime test counts. The supplied 2,962 tests and four runtime skips still need a fresh baseline.
The older profile in `/tmp/check-profile-20261212/spec.log` reported 2,938 tests; do not use it as the baseline.

| Root | Base | Concurrent | Exclusive | Now |
| --- | ---: | ---: | ---: | ---: |
| tests/web/unit | 168 | 95 | 74 | 169 |
| tests/web/integration | 151 | 105 | 46 | 151 |
| tests/web/e2e | 5 | 0 | 5 | 5 |
| tests/web/load | 5 | 0 | 5 | 5 |
| apps/player-web/tests/components | 83 | 73 | 10 | 83 |
| Total | 412 | 273 | 140 | 413 |

SHA-256 of sorted repository-relative paths, one LF per path, including the last:

- Base: `e4c878402e82da07b170ff3bd2ffa0b4cdf9dde2bbf98ab8da14748d244fadc2`
- Current: `b56fac9db48641734320ca902b655ce8a2aaa08388147525e9ed2b9a64e9586a`
- Concurrent: `d5f56228502324632ed7a648a6c7a8b1622eb73ab8de1bee7ce83831ce974015`
- Exclusive: `a0089b0748207dee51147493ff979bbacbd6b4d31a96f4088ec1de0eca718287`

To print both complete inventories without executing tests, use the scheduler's discovery and classification functions
from the repository root. The numbers above are observations, not limits or inputs to the scheduler.

```sh
node --input-type=module <<'JS'
import { discover, schedule } from './scripts/run-web-tests.ts';
const cwd = process.cwd();
const { phases, reasons } = await schedule(cwd, discover(cwd, []), 4);
for (const phase of phases)
  for (const file of phase.files) console.log(phase.name, file, reasons.get(file) ?? '');
JS
```

## Assignment and ownership

- One recursive walk supplies sorted paths, including untracked tests. At the package entry point the Git index
  also guards against missing tracked tests. Empty roots, symlinks, duplicates, gaps and contradictory assignments
  are errors. Serial mode keeps one sorted run with process isolation and Node's spec reporter.
- Parallel mode scans TypeScript imports, re-exports, literal dynamic imports and fixture entry paths. It follows
  helper dependencies, caching module facts rather than an incomplete traversal of a cycle. A new feature directory,
  computed import or unreviewed external module runs exclusively. Moved files are classified again. Review new
  construction patterns: static analysis cannot infer arbitrary runtime paths or all effects behind an existing API.
- The five E2E files and all five load files run exclusively. Load includes `web-do-cost-66`, `web-reply-load-54`,
  `web-alarm-stuck-66`, `web-idle-66b` and `web-local-c`. The last and the E2E files start the local server as a
  child. E2E `web-player-static-c` also replaces and restores `apps/player-web/dist`.
- The six in-process HTTPS cases are data-lifecycle-http, opening-26a-flow, welcome-choice-24k2, share-45,
  player-accounts-local and provider-server. All twelve shared-port cases stay on the existing 18491–18506 policy.
  Even the three port-zero listeners (favicon, local-static-csp and player-build) run alone. An Origin in test
  data alone is not a listener. Child processes, worker threads, direct SQLite imports in tests, writable filesystem
  access (including prompt snapshot updates) and private player builds are conservatively isolated.
- Of 79 Miniflare consumers, 57 are in the pool and 22 run alone. The shared runtime creates a unique temporary
  directory, keeps its DO and R2 data across restart, awaits disposal and checks outbound attempts in teardown.
  The shared topology also uses this lifecycle. Direct Miniflare construction, alarm/lease and requeue recovery
  probes, KDF responsiveness, embedding waits, turn quiet windows, provider deadlines and elapsed-time measurements
  run alone. Ordinary polling for completion is not a speed measurement. Monitor polling deadlines, SSE and
  workerd restarts (especially cloudflare-http) under contention.
- The pool is a single Node test run. Each exclusive file gets its own runner after the preceding process group
  drains, so a surviving workerd cannot overlap the next group. POSIX signals stop scheduling and terminate only
  the active group, with escalation for stuck descendants. A forced cleanup fails the run. No worker-ID locks,
  injected ports, automatic retries, adjusted clocks or changed thresholds.
- Node's [test summary events](https://nodejs.org/download/release/v24.19.0/docs/api/test.html#event-testsummary)
  travel separately from assertion output. Each file must produce one nonempty summary. Counts are reconciled
  with one cumulative summary per runner. A nonzero exit, cancellation, missing result or interrupted run fails.

## Pending measurements

After explicit authorization, use one otherwise idle Mac, one checkout path and one frozen installation. Run
the focused scheduler regressions first. Run these full checks **sequentially**, with the variable unset for the first:

```sh
caffeinate -i pnpm check
WEB_TEST_JOBS=4 caffeinate -i pnpm check
WEB_TEST_JOBS=6 caffeinate -i pnpm check
```

Record end-to-end time, test time, phase times (no separate exclusive phase in serial), peak memory and CPU where
measurable. Compare the exact file sets, sorted runtime test-name multisets including duplicates, direct assertions,
passes, failures, cancellations and skips. Separate the new scheduler cases from the original inventory. Investigate
any failure before recommending a mode. Require repeated clean full checks; prefer four if six is unstable or adds
little. The 12–15 minute target is not a pass criterion. The exclusive workload and per-file startup cost may limit gains.

The player build, full Mac browser gate and byte-for-byte comparison of expected migrations with main are still
required. No CI or deployment default changes with this experiment.
