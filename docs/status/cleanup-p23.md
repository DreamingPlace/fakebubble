# Opt-in Node test scheduling

The owner and lead approved **`WEB_TEST_JOBS=4 caffeinate -i pnpm check`** for the DSH release gate.
The two four-job runs averaged 20:13, saving 10:28 (34.1%) per full check over the original serial run.
Six jobs ran fastest once but saved only another 55 seconds (4.5% vs the first four-job run) for two more slots.

Follow the [DSH release sequence](../DEPLOYMENT.md#放行顺序) one command at a time. A failed four-job Node
check stops deployment; a passing serial run cannot replace it. Only after the check passes may DSH build
the player, then run the full browser suite with `--jobs 6 --rerun-alone`, WebKit and timing budgets enabled.
Unset `WEB_TEST_JOBS` still means serial Node tests. GitHub CI splits the Node tests into four shards ([below](#github-ci-shards)); the DSH gate does not.

## Fresh-checkout setup

On `bf6f2ea6`, running `node --test tests/web/unit/platform/web-local-config.test.ts` without a `runtime`
tree gave one pass and one failure: `assertLocalRoot` calls `realpathSync` on the missing parent. The serial
benchmark ran first in the same checkout, so the parallel measurements did not establish fresh-checkout safety.

The test now creates its own checkout's `runtime/web-v1/public/db` before validating the local root.
Both cases passed in an isolated source tree without `runtime` and again with the directory present.
No assertion changed.
The existing filesystem rule moved only this file from concurrent to exclusive. The measurements below
used 273 concurrent and 140 exclusive files; the inventory here reflects the fix.

## Inventory

The existing 412 files contain 18,959 direct `assert.*` call expressions and four skip options. With
`unit/platform/test-scheduling.test.ts` there are 413 files and 19,003 such calls. These are AST counts.
Runtime totals below come from the actual runs, not from declarations or the older profile.

| Root | Base | Concurrent | Exclusive | Now |
| --- | ---: | ---: | ---: | ---: |
| tests/web/unit | 168 | 94 | 75 | 169 |
| tests/web/integration | 151 | 105 | 46 | 151 |
| tests/web/e2e | 5 | 0 | 5 | 5 |
| tests/web/load | 5 | 0 | 5 | 5 |
| apps/player-web/tests/components | 83 | 73 | 10 | 83 |
| Total | 412 | 272 | 141 | 413 |

SHA-256 of sorted repository-relative paths, one LF per path, including the last:

- Base: `e4c878402e82da07b170ff3bd2ffa0b4cdf9dde2bbf98ab8da14748d244fadc2`
- Current: `b56fac9db48641734320ca902b655ce8a2aaa08388147525e9ed2b9a64e9586a`
- Concurrent: `5a3972536c607a808a2322fbe8d22acc081e074b2a6bd6c6c54c18aabb1e8047`
- Exclusive: `22c2b5162452eef211d7b73ebb0161dceb25e56af051a24e989f09f70ee9ecba`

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
- Of 79 Miniflare consumers, 56 are in the pool and 23 run alone (`web-cloudflare-http` by an explicit entry). The shared runtime creates a unique temporary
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

## Measurements (2026-12-14)

One arm64 Mac, 18 logical CPUs, 64 GiB RAM, one checkout path, same frozen dependencies, Node 24.22.3,
Corepack 0.36.0, pnpm 11.19.0. The scheduler's eight focused tests passed separately on Node 24.19.0 and
24.22.3. A separate interruption probe terminated a runner with a live child and grandchild: nonzero exit,
both descendants gone, no exclusive file started.

Run `caffeinate -i pnpm check` sequentially. Use original main `7b93b41e` for A and implementation `08472b5c`
for B–E. Unset `WEB_TEST_JOBS` for A and B; set it as listed for C–E. Times are seconds. Tests start at
the package test command; serial execution has no separate concurrent or exclusive phase.

| Run | Jobs | Full check | Tests | Pool | Exclusive | CPU | Max RSS (GiB) | Files | Passed / total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A original | unset | 1841.60 | 1830.47 | — | — | 41.1% | 2.444 | 412 | 2958 / 2962 |
| B scheduler | unset | 1839.02 | 1827.64 | — | — | 41.4% | 2.449 | 413 | 2966 / 2970 |
| C | 4 | 1212.04 | 1200.70 | 231.08 | 968.94 | 63.8% | 2.365 | 413 | 2966 / 2970 |
| D | 6 | 1157.21 | 1145.88 | 175.14 | 970.04 | 68.3% | 2.441 | 413 | 2966 / 2970 |
| E repeat | 4 | 1214.69 | 1203.36 | 231.06 | 971.62 | 63.6% | 2.448 | 413 | 2966 / 2970 |

- CPU is (user + system) / wall, where 100% equals one core. RSS is the maximum reported by macOS
  `/usr/bin/time -lp`, **not** a simultaneous sum of the process tree.
- A temporary Node preload recorded only repository test file start/exit events in all five measurements.
  Each discovered file started and ended once. Observed peaks: 1, 1, 4, 6, 4. No exclusive overlap, missing
  result, failure, cancellation, port conflict or timing failure. Four skips in each run. No retry was needed.
- Removing just the eight scheduler results leaves the same multiset of 2,962 runtime names and outcomes in
  every run, including all nine long-chat passes. SHA-256 of sorted original names (UTF-8, LF after each name):
  `927a52c06d3c6c76c0206289dd38cb9e1cca7317c678f3199a4cea5e17e4930f`.
- An initial ad hoc inventory probe matched both share-45 files by basename. Only the integration file binds
  HTTPS. Checking the listener calls instead confirmed the assignments; no test or scheduling change was needed.

## Why the full check still takes about 20 minutes

The exclusive phase alone took more than the 12–15 minute target. It accounted for 80% of C. Below are
non-overlapping groups in classification order for C, using process entry-to-exit seconds. The difference
from phase wall time includes runner startup, shutdown and scheduling. File names omit test suffixes.

| Resource | Seconds | Main contributors (seconds) |
| --- | ---: | --- |
| Load | 375.67 | do-cost-66 223.19, reply-load-54 90.59, idle-66b 29.71, alarm-stuck-66 26.10, local-c 6.08 |
| E2E | 40.98 | local-c 32.44, local-c-readonly 5.57, load-c 1.15, player-static-c 1.06, local-110-c 0.76 |
| Six in-process HTTPS listeners | 8.00 | Fixed port shared across files |
| Alarm and restart recovery | 171.30 | cloudflare-alarm 101.55, cloudflare-requeue-43 69.76 |
| Other timers, measured waits and deadlines | 311.27 | stats-22c-http 95.15, reply-pipeline-54 46.59, cloudflare-production 35.19, reply-failure-hypotheses-70 35.15, turns-36 27.72 |
| Remaining filesystem, process and runtime isolation | 51.58 | Includes private builds, direct SQLite and custom runtimes not counted above |
| Runner overhead and gaps | 10.14 | Phase wall time minus file times |

Increasing file concurrency does not accelerate this phase. The four-job gate preserves the resource
classification rules, test thresholds, fixture semantics and port policy.

## GitHub CI shards

`.github/workflows/check.yml` has three jobs: `static` (every stage of `pnpm check` except the tests, then the player
build), `test` (matrix shard 1–4, `WEB_TEST_JOBS=4`, `node scripts/run-web-tests.ts --shard i/4`) and `test-total`.
`pnpm check` itself is unchanged; a test fails if the workflow stops running one of its stages.

- Assignment: `assignShards` in `scripts/run-web-tests.ts` puts files longest first onto the lightest shard (lowest index
  on a tie), using `config/test-durations.json` (seconds per file). A file with no entry comes after them and weighs the
  median entry. Durations only steer balance; every file lands in exactly one shard whatever they say.
- Inside a shard the classification is the full run's: the plan is computed for all files, then restricted. Pool and
  exclusive rules, ports, thresholds and clocks are untouched, and nothing is retried.
- Each shard writes `work/web-tests/shard-i-of-N.json` (also when it fails): its assigned files, the inventory
  hash, the exit code, wall seconds and per-file counts (tests, passed, failed, skipped, cancelled, seconds) from Node's
  summary events. CI uploads it as an artifact.
- `test-total` runs `node scripts/run-web-tests.ts --reconcile work/web-tests --shards 4` and fails unless every shard
  succeeded and: each shard report exists once and passed; the union of assigned files equals `discover()` on that
  checkout (same sha256 of sorted paths, one LF per path); no file appears twice; every assigned file has its own
  nonempty summary; and nothing failed or was cancelled. Missing, duplicated and unexpected paths are printed. The summed
  counts are printed and not compared with a stored number.
- Refresh the durations from a full run: `WEB_TEST_JOBS=4 node scripts/run-web-tests.ts --shard 1/1`, then write each
  file's `seconds` from `work/web-tests/shard-1-of-1.json`, rounded to 0.1, sorted by path, into the durations file.

### Measurements (2026-12-15)

Claude Code cloud container: 4 vCPU, 15 GiB, Linux x86-64, Node 24.19.0, pnpm 11.19.0, `WEB_TEST_JOBS=4` where set.
Original main `5cc4508` for the serial run; this branch for the others. 414 files with the new test file.

| Run | Wall (s) | Passed / total |
| --- | ---: | ---: |
| Serial, original main (413 files) | 2894 | 2966 / 2970 |
| One process, all files, `--shard 1/1` | 1861 | 2979 / 2984, 1 failed (below) |
| Shard 1/4 (162 files) | 541 | 927 tests |
| Shard 2/4 (83 files) | 615 | 695 tests |
| Shard 3/4 (85 files) | 484 | 667 tests |
| Shard 4/4 (84 files) | 381 | 695 tests |

The shards ran one after another. Their reconciliation passed: inventory and union both 414 files, sha256
`77fe5992e028d9475d861b8acf99c149fea05d33907633ebf58509d267d23764`; totals 2984 tests, 2980 passed, 4 skipped, 0 failed,
0 cancelled. Greedy balance on raw seconds gives equal sums (712 each) but not equal wall times, because the exclusive
files run one at a time and the pool files run four at a time; the slowest shard sets the CI time. 

- Fresh-checkout dependency: `web-local-c` and `web-local-c-readonly` fail on a checkout without `runtime/`
  (`lstat '.../runtime'`, `web-v1.ts init`). In one serial run `web-load-c`, the first E2E file, creates it. In the
  first CI run the two shards that started those files without it failed (shards 1 and 3); the two whose pool had created
  it passed. Both files now create `runtime/web-v1/public/db` themselves before `init`, as `web-local-config.test.ts`
  does; no assertion changed.
- Test names: the 2,970 names of the serial run and the sharded run are the same multiset apart from the 14 names in
  `test-sharding.test.ts`. SHA-256 of the sorted original names (UTF-8, LF after each name):
  `d09c5224e776fc2b3a293c603fe0fedb2a329d83c402ed71fe95e324a9352697` in both. All 2,984 sharded names:
  `09a56638e56445a197e327a1f9fae5e5ba1eae641e7aaeae52c267d289edafbc`. Names were read from the spec reporter output.
- `web-cloudflare-http` failed with a workerd `ECONNRESET` in the pool twice (the local single-process run and one CI
  shard), and passed alone four times (13 of 13) and in three other shards. It now has an explicit entry in the
  scheduler (`alone` in `scripts/run-web-tests.ts`) and runs in the exclusive phase; the 272 and 141 files above were
  counted before that entry.
- In this container, `WEB_TEST_JOBS` above 1 failed on unmodified original main as well: after an exclusive file that
  starts a local server (`web-player-static-c`), a defunct `esbuild` process was still in the process group when
  `drain` checked 250 ms later, which fails the run by design. PID 1 here reaps orphans slowly. The file passes alone and
  the failure is the same with or without sharding. The runs above executed inside a PID namespace whose init reaps
  children at once (`unshare --pid --fork --mount-proc` with a small reaping init); no repository code or threshold
  changed. GitHub's runners reaped fast enough for the sharded CI runs to pass.

Claude Code cloud sessions may now run `pnpm test` with `WEB_TEST_JOBS=min(4, nproc)`. The runner ignores
groups containing only zombies (Linux `/proc/<pid>/stat` state Z, macOS `ps` status starting with Z).
A live member still blocks the next batch, and forced cleanup after 250 ms still fails the run.
