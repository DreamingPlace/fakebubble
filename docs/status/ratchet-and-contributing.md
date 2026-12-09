# Cleanup P1: the ratchet, the PR template and CONTRIBUTING

From the code audit of `4abb26a`: the code grew 52% in 27 days, mostly as copies and overrides beside old code. This change adds
the tools that stop it from growing that way again. It changes no application behaviour and no existing test.

- `scripts/check-ratchet.ts` and `config/ratchet.json`, run by `pnpm check` (`pnpm check:ratchet`). Each metric states its scope and
  its exact pattern in the JSON. A count above its baseline fails unless a `raise` entry with a reason is in the same PR; a count
  below it fails too, so the baseline is lowered in the PR that earns the gain. Total size is not capped.
- `.github/pull_request_template.md`: scope, checks changed, proof of no behaviour change, docs updated.
- `CONTRIBUTING.md`: the working rules, the ratchet, and each non-negotiable next to the test that enforces it.
- `tests/web/unit/log-fields.test.ts`: structured log events carry codes and counts only; keys that name ids, emails, nicknames, IP
  hashes or message text fail, and a short reasoned allow-list covers keys that only look similar.

## Baseline (measured on `main`, re-seeded at 01c7748)

| metric | baseline | audit (`4abb26a`) | why it differs |
| --- | ---: | ---: | --- |
| css-selectors-defined-twice | 516 | not in the audit | |
| css-id-selectors | 686 | 686 | |
| css-important | 46 | 46 | |
| runtime-step-engine-files | 25 | not in the audit | |
| paid-reserve-sites | 9 | not in the audit | |
| paid-spending-writes | 20 | not in the audit | |
| worker-fixtures | 39 | 39 | |
| browser-scripts | 52 | 54 | three stale browser checks deleted (Part 67), `check-web-csp-watch-62-browser.ts` added |
| part-tag-lines | 3912 | 3799 | +113 lines from the Parts merged since (62c, 66b, 67) |
| named-exception-lines | 1123 | 1120 | +1 from a Part 66b comment, +2 from the rule text in `AGENTS.md` and `.cursor/rules/project-standard.mdc` (merged after the first measurement, 1121); counted case-insensitively in every file, Markdown included |
| skip-colon / skip-call / todo-colon | 4 / 0 / 0 | not in the audit | |
| check-web-all-skip-entries | 0 | not in the audit | Part 67 emptied the map (3 at `4abb26a`) |

Measured at `4abb26a` with the same script, the metrics the audit also counted come out as the audit's numbers: 3,799 Part lines,
1,120 named-exception lines, 54 browser scripts, 39 worker fixtures, 686 id selectors, 46 `!important`.
