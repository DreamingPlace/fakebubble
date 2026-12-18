# Cleanup P1: the ratchet, the PR template and CONTRIBUTING

From the code audit of `4abb26a`: the code grew 52% in 27 days, mostly as copies and overrides beside old code. This change adds
the tools that stop it from growing that way again. It changes no application behaviour and no existing test.

- `scripts/check-ratchet.ts` and `config/ratchet.json`, run by `pnpm check` (`pnpm check:ratchet`). Each metric states its scope and
  its exact pattern in the JSON. A count above its baseline fails unless a `raise` entry with a reason is in the same PR; a count
  below it fails too, so the baseline is lowered in the PR that earns the gain. Total size is not capped.
- `.github/pull_request_template.md`: scope, checks changed, proof of no behaviour change, docs updated.
- `CONTRIBUTING.md`: the working rules, the ratchet, and each non-negotiable next to the test that enforces it.
- `tests/web/unit/security/log-fields.test.ts`: structured log events carry codes and counts only; keys that name ids, emails, nicknames, IP
  hashes or message text fail, and a short reasoned allow-list covers keys that only look similar.

## Baseline (measured on `main`, re-seeded at 890face)

| metric | baseline | audit (`4abb26a`) | why it differs |
| --- | ---: | ---: | --- |
| css-selectors-defined-twice | 516, raised to 534 | not in the audit | the admin audit (#143) predates the change-in-place rule; folded in cleanup P14 |
| css-id-selectors | 686, raised to 791 | 686 | the admin audit (#143) predates the change-in-place rule; folded in cleanup P14 |
| css-important | 42 | 46 | −4 from #143 |
| runtime-step-engine-files | 0 | not in the audit | every runtime step guards its own exact names; a prefix match on `sqlite_master` counts here ([cleanup P8](cleanup-p8.md)) |
| paid-reserve-sites | 5, lowered from 9 | not in the audit | the four single-call ledgers (按反馈重录, admin speech, 整理, 生成) moved onto `apps/server/budget/web-paid-call.ts`, which is inside `apps/server/budget/` and so outside the metric |
| paid-spending-writes | 8, lowered from 20 | not in the audit | the same move: each ledger's hold, release and settle writes are now the executor's |
| worker-fixtures | 32 | 39 | [Shared fixture construction](cleanup-p18-fixtures.md) removed eight configuration entries and the raise to 40. The golden worker shares startup but keeps its own inspection routes. |
| browser-scripts | 52, raised to 54 | 54 | three stale browser checks deleted (Part 67), `check-web-csp-watch-62-browser.ts` added; the raise to 54 is `check-web-points-history-browser.ts` from #138 (no journey covers that page yet) and `check-web-admin-audit-browser.ts` from #143 (folded into the admin journey suite in cleanup P15) |
| part-tag-lines | 3793 | 3799 | +113 from Parts 62c, 66b and 67, then −119 from #140, #141, #142 and #143 (net −6) |
| named-exception-lines | 1112 | 1120 | +1 from a Part 66b comment, +2 from the rule text in `AGENTS.md` and `.cursor/rules/project-standard.mdc` (1123 at 01c7748), then −11 from #140, #141 and #143 (1112); counted case-insensitively in every file, Markdown included |
| skip-colon / skip-call / todo-colon | 4 / 0 / 0 | not in the audit | |
| check-web-all-skip-entries | 0 | not in the audit | Part 67 emptied the map (3 at `4abb26a`) |

Measured at `4abb26a` with the same script, the metrics the audit also counted come out as the audit's numbers: 3,799 Part lines,
1,120 named-exception lines, 54 browser scripts, 39 worker fixtures, 686 id selectors, 46 `!important`.
