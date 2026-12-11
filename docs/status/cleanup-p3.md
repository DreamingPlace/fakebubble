# Cleanup P3: browser checks in parallel, and in GitHub CI

Branch `cleanup-p3`. No production Worker, migration, pinned hash or check assertion changed, except the one switch below.

## What changed

- **Port.** `apps/server/platform/web-local-config.ts`: the local server's port is `WEB_CHECK_PORT` (18491–18506), 18491 when unset;
  anything else refuses to start (`WEB_CHECK_PORT_INVALID`). `store.ts` accepts the same range for the `public` role. It was the only
  thing two browser checks shared (data roots, scheduler lock, logs and the player bundle were already per check).
- **Runner** (`scripts/check-web-all.ts`): `--jobs N` (default 1, the serial run as before), `--rerun-alone`, `--no-webkit`,
  `--no-timing-budget`. How each works, and the re-run rule: docs/DEPLOYMENT.md, 浏览器检查：并行与单独重跑.
- **CI** (`.github/workflows/browser.yml`): every PR runs `pnpm check:web:all --jobs 4 --rerun-alone --no-webkit --no-timing-budget`
  in headless Chromium and keeps `work/check-web-all/` as an artifact. Six checks that launch WebKit are listed as skipped (WebKit only
  on the Mac gate); the three with only a WebKit part run their Chromium part, and their note says so.
- **first-screen-48**: `CHECK_TIMING_BUDGET=off` skips only its two timing assertions (first paint ≤ 1 s, first card ≤ 1.5 s) and
  prints that it did. The default keeps them; the Mac gate runs without it.
- **console-24b3 deleted**: it exited 0 unless `RUN_SUPERSEDED_24B3` was set, so it checked nothing; the console-24b6 checks replaced
  it. No helper was used by it alone (the dead-export check stays clean).

## Measured (this container: 4 cores, 15 GB, Linux, Chromium and WebKit 26.6)

| run | wall clock | result |
| --- | --- | --- |
| serial, main's runner | 4054 s (67.6 min) | 53/54 ok; profile-37b failed |
| `--jobs 4 --rerun-alone` | 1043 s (17.4 min) | 53/53 ok, nothing re-run |
| `--jobs 6 --rerun-alone` | 728 s (12.1 min) | 53/53 ok, nothing re-run |
| GitHub CI, `--jobs 4` (Chromium only) | about 16 min for the checks, 17 min the job | 47 ok, 6 skipped (WebKit) |

The floor is admin-24b7d (about 650 s on its own). profile-37b fails about half the time even when run alone, on main and on this
branch alike (a click on 加入说话档案 waits for a button that is not visible); it is not load-related.
