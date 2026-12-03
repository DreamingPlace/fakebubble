# Part 24b-8 — the cast-file import is a three-way merge; draft history; 草稿记录

Branch `claude/intelligent-lamport-750nbs`. Rules, routes and words: `docs/CAST_FILE.md` §8, `docs/ADMIN_COPY.md` (Part 24b-8), `docs/DEPLOYMENT.md`, `docs/DATA_BOUNDARY.md`.

- **Migration 132** `132_cast_history.sql`, sha256 `57a611097e6e32d15f8a8a3c15c5c56bc52f14ec079616f30d58c27445badf8a`; 57 steps inline and R2, 1–131 untouched (131 = `a6f581dd…990a`). One table, `web_cast_draft_revisions`, immutable, newest 200 always kept (trigger), older than 300 pruned on write.
- **File schema 3** with `base {revision, digest}`; schema 1 and 2 still import. `validate` accepts and reports `base`.
- **Merge** (`apps/server/cast/cast-import-merge.ts`, pure): per item base→draft vs base→file; conflicts at field / rating / address-list level; sets never conflict; deletes against changes conflict; a removed character still used by draft-only content is its own conflict. No base in history (schema 1/2, hand-written, pruned, digest differs) → 整份替换 with the list of what goes.
- **Routes** (all behind session + CSRF + Origin + permission before the body): `cast/merge-preview` (cast.edit, dry run), `cast/import-file` (+ optional `resolutions`), `cast/history` (cast.read), `cast/restore` (cast.edit). Audit: counts, mode, digest prefix only.
- **UI**: inline panel (选择文件 → 预览 → 处理冲突 → 合并到草稿; 整份替换 with its warning and a second question), 草稿记录 fold with inline 恢复到这一稿. While the panel is open 发布 steps back to secondary (one solid button).
- **Tests added**: 27 merge unit, 5 file/validate unit, 19 integration, 9 component, 1 browser walk (`check-web-cast-merge-24b8`, 1280 and 1440). Named exceptions: ledger step/position counts in ~20 migration tests; file schema 2→3 in the 24i tests; the 24b5 component tests moved to the new panel.
- Impeccable: critique before and audit after by separate reviewer agents reading the skill's references (static detector only; no browser launcher); polish applied from the audit.
