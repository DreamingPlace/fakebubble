# Admin console audit — fixes

Branch `admin-audit`, one PR against main. Scope: the admin console only (`?mode=provider-admin`). The audit report (round 1, round 2 and the
fix plan, with before/after screenshots) is an artifact in the session; this note is what changed and why, phase by phase.

Not touched, by instruction: Part 60's busy/disabled logic in `account-admin-page.ts` and the admin transport (`invite-admin-api.ts`); the cast
import and draft history (`cast-import-panel.ts`, `cast-draft-history.ts`; the redesign thread converts migration 132 into a runtime step); the
BYOK admin block (Part 63); Part 44's 多轮预演 scroll (sticky 玩家 column, 208 px model columns, pinned scrollbar, Part 62's visible scrollbar).
No server change except read-only routes (`stats/chart-recent`, `cocreation/handled`), no migration: `expected-migrations` is byte-identical.

## Phase 0 — rules and checks first

- New check `pnpm check:web:admin-audit` (`scripts/check-web-admin-audit-browser.ts`, rules in `scripts/admin-audit-rules.ts`): every page, every
  workbench tab of a never-published character and of one with versions, at rest and with every fold open, at 1280×800 and 1440×900:
  - `primary` at most one solid primary per screen (and per open inline panel or fold) — ADMIN_LAYOUT §1;
  - `placeholder` an example or nothing: no sentence, not the label again — ADMIN_COPY rule 6;
  - `hscroll` no sideways page scroll, nothing cut off at the window's edge — ADMIN_LAYOUT §14;
  - `switches` a switch comes before the text boxes it affects — §13b;
  - `boxes` sentence boxes grow to 10 lines and then scroll; one-line fields only for names, codes, numbers, dates, search, hex — §13 (rule T);
  - `dialogs` no drawer or dialog open except the named ones — §15; and section S: no admin source imports a drawer or confirm dialog;
  - `nesting` boxes never three deep — §12;
  - T: a growing box typed into shows 6 lines for 6 and 10 for 30, then scrolls inside itself; the page does not jump.
- On main before the fixes it reported 310 problems (sideways scroll on 网络梗 at 1280; four solid saves on 说话档案; 40+ placeholders that
  repeat their label or are sentences; boxes without the 10-line cap; switches after their fields; four drawer / dialog sources).
- Docs: ADMIN_LAYOUT §1 (one primary, one save), §12 (nesting), new §13 (text boxes grow), §13b (switch first), §14 (no sideways scroll), §15 (no
  drawers or dialogs; named exceptions: 24m's leave dialog and 关系与故事's 版本 popover), §16 (list states), §17 (motion); ADMIN_COPY rule 6
  (placeholders).
- Running browser checks side by side: the console fixture listens on a fixed port (18491), so two browser checks cannot run at once on one
  machine; they run one after the other (`pnpm check:web:all`).

## Phase 1 — shared parts

- `ui/grow-box.ts`: every growing box stops at 10 lines (`GROW_MAX_LINES`) and then scrolls inside itself (rule T). One change fixes every box
  that already used it; CSS carries the same cap for a box not fitted yet.
- `ui/list-state.ts` (new, §16): skeleton → 「还在读取…」 + 重试 after 8 s → error sentence + 重试; the empty sentence only after a successful
  read. Used by 共创收件箱 (G2: it said 「还没有玩家的想法。」 while reading) and 消耗表 (G3: a failed read said 「这段时间还没有供应商调用记录。」;
  now 「没读到消耗数据。」 with 重试, the numbers already shown stay, greyed).
- `ui/inline-panel.ts` (new, §15): an in-page panel under its opener (height/opacity motion, Escape, focus back, `aria-expanded`).
- 导出 (`export/export-dialog.ts`) is an inline row under the page's title row on every page that has it (格式 · 表格 · 范围 · the page's
  filters, then 导出 · 取消). `scripts/check-web-export-57-browser.ts`: three commented lines (`admin-audit:`) look for a region named 导出 instead
  of a dialog, and wait for it to hide instead of being removed; every file assertion is unchanged.
- `ui/tooltip.ts`: a tip never runs past the window's right edge (A2), whatever card it is in.
- Section headings in the workbench (`h4.wb-sec`, `h3.sp-title`) are 15 px / 600 dark; field labels stay 13 px grey (R5).
- `ui/chart-math.ts` `integerAxis`: count charts (总览's replies and people) have whole-number gridlines, at least 0–4 (O1); money axes unchanged.
- The admin audit CSS block sits just before the player-only blocks (`/* Part 15:` and the Part 25a skin), which must name no admin selector.
