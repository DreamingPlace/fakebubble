# Admin console audit — fixes

Branch `admin-audit`, one PR against main. Scope: the admin console only (`?mode=provider-admin`). The audit report (round 1, round 2 and the
fix plan, with before/after screenshots) is an artifact in the session; this note is what changed and why, phase by phase.

Not touched, by instruction: Part 60's busy/disabled logic in `account-admin-page.ts` and the admin transport (`invite-admin-api.ts`); the cast
import and draft history (`cast-import-panel.ts`, `cast-draft-history.ts`; the redesign thread converts migration 132 into a runtime step); the
BYOK admin block (Part 63); Part 44's 多轮预演 scroll (sticky 玩家 column, 208 px model columns, pinned scrollbar, Part 62's visible scrollbar).
No server change except read-only routes (`stats/spend-recent`, `cocreation/handled`), no migration: `expected-migrations` is byte-identical.

## Phase 0 — rules and checks first

- New check `pnpm check:web:all -- admin-audit` (`scripts/check-web-admin-audit-browser.ts`, rules in `scripts/admin-audit-rules.ts`): every page, every
  workbench tab of a never-published character and of one with versions, at rest and with every fold open, at 1280×800 and 1440×900:
  - `primary` at most one solid primary per screen (and per open inline panel or fold) — ADMIN_LAYOUT §1;
  - `placeholder` an example or nothing: no sentence, not the label again — ADMIN_COPY rule 6;
  - `hscroll` no sideways page scroll, nothing cut off at the window's edge — ADMIN_LAYOUT §14;
  - `switches` a switch comes before the text boxes it affects — §13b;
  - `boxes` sentence boxes grow to 10 lines and then scroll; one-line fields only for names, codes, numbers, dates, search, hex — §13 (rule T);
  - `dialogs` no drawer or dialog open except those two — §15; and section S: no admin source imports a drawer or confirm dialog;
  - `nesting` boxes never three deep — §12;
  - T: a growing box typed into shows 6 lines for 6 and 10 for 30, then scrolls inside itself; the page does not jump.
- On main before the fixes it reported 310 problems (sideways scroll on 网络梗 at 1280; four solid saves on 说话档案; 40+ placeholders that
  repeat their label or are sentences; boxes without the 10-line cap; switches after their fields; four drawer / dialog sources).
- Docs: ADMIN_LAYOUT §1 (one primary, one save), §12 (nesting), new §13 (text boxes grow), §13b (switch first), §14 (no sideways scroll), §15 (no
  drawers or dialogs; the only exceptions: 24m's leave dialog and 关系与故事's 版本 popover), §16 (list states), §17 (motion); ADMIN_COPY rule 6
  (placeholders).
- Running browser checks side by side: the console fixture listens on the port WEB_CHECK_PORT names (18491 by default), so two checks run
  at once only on different ports; `pnpm check:web:all --jobs N` gives each slot its own (docs/DEPLOYMENT.md).

## Phase 1 — shared parts

- `ui/grow-box.ts`: every growing box stops at 10 lines (`GROW_MAX_LINES`) and then scrolls inside itself (rule T). One change fixes every box
  that already used it; CSS carries the same cap for a box not fitted yet.
- `ui/list-state.ts` (new, §16): skeleton → 「还在读取…」 + 重试 after 8 s → error sentence + 重试; the empty sentence only after a successful
  read. Used by 共创收件箱 (G2: it said 「还没有玩家的想法。」 while reading) and 消耗表 (G3: a failed read said 「这段时间还没有供应商调用记录。」;
  now 「没读到消耗数据。」 with 重试, the numbers already shown stay, greyed).
- `ui/inline-panel.ts` (new, §15): an in-page panel under its opener (height/opacity motion, Escape, focus back, `aria-expanded`).
- 导出 (`export/export-dialog.ts`) is an inline row under the page's title row on every page that has it (格式 · 表格 · 范围 · the page's
  filters, then 导出 · 取消). `scripts/check-web-export-57-browser.ts`: three lines, each with a comment saying why, look for a region
  named 导出 instead of a dialog, and wait for it to hide instead of being removed; every file assertion is unchanged.
- `ui/tooltip.ts`: a tip never runs past the window's right edge (A2), whatever card it is in.
- Section headings in the workbench (`h4.wb-sec`, `h3.sp-title`) are 15 px / 600 dark; field labels stay 13 px grey (R5).
- `ui/chart-math.ts` `integerAxis`: count charts (总览's replies and people) have whole-number gridlines, at least 0–4 (O1); money axes unchanged.
- The admin audit CSS block sits just before the player-only blocks (`/* Part 15:` and the Part 25a skin), which must name no admin selector.

## Phase 2 — shell and frame

- G1: the navigation list is the flexible part of the nav column and ends above the 主管理员 footer; it never scrolls under it. Row height
  follows the window's height (28 px at 800 high, 34 at 900, 38 from 1000 up; a `clamp`, because the console has no media query but the
  narrow notice), so all 14 items fit at 1280×800 and 1440×900 without scrolling.
- W11: the rail's 显示未上线 is an eye icon on the 64 px rail (the words did not fit); its name is the aria-label and the tip, and the
  expanded rail still reads 「显示未上线」.
- R7: the workbench tabs are two groups with a divider: 编辑 (身份与展示 · 欢迎内容 · 性格 · 经历 · 说话方式 · 说话档案 · 声音 · 其余设定)
  and 检查与上线 (预演 · 资料改动 · 发布 · 版本历史). Each character's last tab is remembered while the console is open (a reload starts at
  身份与展示, so a fresh page is always the same). `tests/components/character-workbench/console-24b3.test.ts`: the two tab-list assertions carry the new order
  (with a comment saying why); no other assertion changed.

## Phase 3 — 说话档案 is the one place for how a character speaks (owner decision D1)

- 说话方式 and 说话档案 edited the same settings (`speechStyle`, `dialogueStyle`, `dialogueExamples`). A saved character now has no 说话方式 tab:
  its fields stay in the form, hidden and unchanged, so the form still reads the whole template; a field error that points at 说话方式 opens
  说话档案. A new character (nothing saved yet) keeps 说话方式, since 说话档案 needs a saved version.
- 说话档案, top to bottom: 网络梗 and its 默认档位 on one row (单条设置 in a fold) → 核心卡 (four growing boxes with x / 300) → 说话样本, one
  fold per situation with x/6 and a grey 「已满」 → 一天的安排 in a fold.
- Each sample is edited in place: 玩家说 and 「{name}回」 (one or two lines). 移到 and 删除 sit behind the sample's 「⋯」; 「＋ 样本」 adds one
  (hidden when the situation is full).
- One save. There are no section saves (保存网络梗档位, 保存核心卡, 保存一天的安排 are gone). Every change is an unsaved edit of the page: the tab
  gets its dot, the save bar says 「n 处未保存」, and the workbench's sticky 保存草稿 saves the form and 说话档案 in the same draft revision.
  - Deviation: 删除 and 移到 used to save the draft at once. Now they are edits like any other, saved with 保存草稿, and the message
    says so (「…保存草稿后生效」) with 撤销.
  - The checks that ran on the section save still run before the save (`apply` in `speech-panel.ts`): lengths (300 per card field, 120 per
    sample line, one or two reply lines), a full situation, and the independence check against every other character (same line: refused;
    close line: the first 保存草稿 shows the warning, the second saves). Until they pass, 保存草稿 opens 说话档案 and saves nothing.
  - Only this panel's settings keys are copied onto the form's template, and only when they changed; a sample left alone is written back
    exactly as stored (an old situation such as 「随便聊聊」 stays).
  - The panel is no longer read-only while the form has unsaved edits (they are saved together); it is read-only without the right to edit.
- 导出 shows and hides a row, so it carries the disclosure chevron like every other disclosure (Part 24b-7b's collapsible check).
- Tests and checks changed, each with a comment saying why; what they assert about the saved draft is the same:
  - `tests/components/character-workbench/speech-profile-37b.test.ts`: the panel tests read `apply`'s result instead of a save; one new test (edit in place,
    「JOJO回」, a half-written sample refused); the full-situation refusal and 撤销 are asserted.
  - `check-web-profile-37b`: 移到 / 删除 behind 「⋯」, one 保存草稿; the draft is checked for the move, the removal and the card text, and a
    too-long card does not change the draft revision.
  - `check-web-memes-37c1`, `check-web-cocreation-47`: open the fold, save with 保存草稿.
  - `check-web-console-24b6`: the bar's order (phase 2's groups and this merge) and its per-tab check by name; section 8 checks the sample
    labels in 说话档案.
  - `check-web-admin-24b7b`: 青野's long 说话风格 items are lines of 说话习惯; the row-control checks keep their four other lists (the Alt+↓
    one is the 其余设定 block right after); a box at its 10-line cap scrolling inside itself is not "cut" (rule T).
  - `scripts/admin-audit-rules.ts`: a box under its cap needs no scrollbar; only one whose text no longer fits must scroll.

## Phase 4 — the other workbench tabs

- 身份与展示: 成长中 is the first row (it decides what the rest of the page asks for). Short fields are one-line boxes as wide as their
  limit (`data-one-line="name"`); 保存代码 sits beside the code field. 主色's placeholder is a real value (`#3D62F5`); the format is in its
  label's hover. 色板's add button and its colour chips share one row.
- 欢迎内容: one header row (欢迎词 · 出现概率) instead of a placeholder in every box; rows are hairline-separated, not cards.
- 经历: no placeholder in the text boxes (a title box keeps a real example, 「如 高中那三年」). 「＋ 经历」 is a short row as wide as the cards.
- 其余设定 (R10): 兴趣 has its own box; an empty 个人资料 shows only 「＋ 添加一项」 (no blank pair of boxes, and the new row takes focus);
  an empty 边界与隐藏设定 item is a 「＋ name」 adder, shown as a box once used. Keys edited on another tab (说话档案's five, 网络梗 levels)
  are passed through untouched, not offered again under 其他（JSON）.
- 资料改动 (W5): the readable diff is grouped by tab (身份与展示 · 欢迎内容 · 性格 · 经历 · 说话档案 · 声音 · 其余设定). A 「有改动：」 row
  jumps to each changed group; changed groups are open, unchanged ones folded with 「没有改动」. Inner keys read as words (情境, 玩家, 回复,
  标题, 内容, 早上 …), never key names.
- 发布 (W4): with no previews the empty picker is replaced by 「去预演」. 声音 is one sentence (「n 条声音里还有 m 条没批准」, a status without a full stop so ADMIN_COPY's sentence rule reads it as a value) with
  「去声音批准（m）」; the per-voice rows are under 「逐条查看」. The 「我已看过…」 tick sits beside the publish button it unlocks. 下线 / 上线 of
  a published character moved into the danger area, above 放弃草稿 and 删除角色.
- 版本历史 (W10): inside the workbench it is a plain section, not a fold that has to be opened first.
- Tests and checks changed, each with a comment saying why:
  - `tests/components/admin-ui/fields-24b7b.test.ts` (R10): empty 个人资料 has no rows and an adder; the four empty 边界 items are adders.
  - `check-web-admin-24b7b` (R10): the key no editor owns is now `pets` (兴趣 has a box); empty 个人资料 shows its adder.
  - `scripts/check-web-admin-audit-browser.ts`: opening every fold no longer clicks a fold's summary twice (its `aria-expanded` changes on
    toggle, after the second loop had already read it, so the fold shut again); `scripts/admin-audit-rules.ts` skips what sits in a shut
    `<details>` (it has a size but nobody sees it).

## Phase 5 — 预演

- Both halves have a title (单次预演 · 多轮预演). They are side by side at every width the console supports: under 1280 px 多轮预演 used
  to be a wide drawer; there is no drawer any more (the console has no breakpoints besides the under-1024 notice, so they stay two
  columns).
- 多轮预演 setup, top to bottom:
  - 测试集 and 题目, two menus instead of 21 rail buttons. A set's group is the text of its label before 「 · 」 (`v8 · 名字` → v8,
    `档案 · 调侃` → 说话档案, no 「 · 」 → 基础), so a new group (a future v9) needs no code: version groups come first, newest first,
    then 基础, 说话档案, 网络梗, any other group, 梗与故事 (its items as chips under the row) and 我的脚本（n） (with 「＋ 新脚本」).
    The last 测试集, 题目 and columns are remembered in this browser (`fb.admin.rehearsal`); without them the first 题目 of the newest
    version group is chosen.
  - 看脚本 is a fold on the same row (编辑脚本 for an own script, 写脚本 for a new one, open at once). The script box grows (rule T).
  - The columns are one grid: models are rows, the four writers (旧 · 新 · 新+档案 · 新+档案+梗) are columns. A header ticks that writer
    for every usable model; a model's name ticks its row; a model without a key is a dimmed row with the reason on hover. Each cell is
    still the same toggle (`.rh-toggle[data-model]`, `aria-pressed`), so what is sent is unchanged.
  - 带关系与故事 and 评估说话方式 are two checkboxes on one row, then the one paid button (运行 · n 次调用 · $). It stays outlined: the
    page header's 预演后发布 is the screen's one solid primary (§1), so 运行 is not made solid (a docs conflict, resolved for §1).
- 运行记录 is a section with its header: the count and 导出 (its row opens under the header); 整理预演 is the tab's one bar (below).
  The runs are a compact table (测试集 · 列 · 状态 · 花费 · 时间); five show, 「更多（n）」 shows the rest (all are in the page, so a
  count or 整理预演 sees every one). No text is cut with an ellipsis: long cells wrap.
- One 整理预演 for the tab, on its own row above the halves (`.pw-tools`). It puts its checkboxes on the single previews and on the
  多轮预演 runs alike; a delete sends each to its own existing route (the 多轮预演 keys carry a prefix inside the page only).
- 单次预演's send button says 发送 (发送 1 条 · 2 次付费调用); 预演 is the tab's name. 运行 n 条 and 运行评测集 are unchanged. 运行备注 and
  评测集名称 are one-line names; the 评测集 inputs grow (rule T) and their placeholder is an example (「今天好累啊 || 先接住情绪」).
- 审核对比 compares the review models, not the character, so it moved to 模型与价格, as a fold under 审核模型 (`reviewCompareSection`).
  Who may read or start it is unchanged (reading needs the 预演 grant; starting needs 预演 on every character).
- Part 44's result table (sticky 玩家 column, 208 px model columns, the pinned scrollbar) is not touched.
- `isProfileSet` (contracts) is deleted: the rail was its only user.
- Tests and checks changed, each with a comment saying why:
  - `scripts/rehearsal-picker-ui.ts` (new): picks a script through the two menus by the name the rail button showed.
  - `check-web-rehearsal-35`, `-part-40`, `-part-44`, `-memes-37c1`, `-profile-37b`, `-style-37a3`, `-writer-37a`: the helper instead of
    `.rh-rail .rh-pick`; the 网络梗 / 说话档案 script counts are the 题目 of that 测试集; 带关系与故事 and 评估说话方式 are read as
    checkboxes; writer-37a reads a pressed cell's box; rehearsal-35 at 1100 px finds both halves (no drawer).
  - `check-web-owner-31`: the one 整理预演 bar is `.pw-tools > .pw-manage`.
  - `check-web-review-26b`, `console-24b6c-checks`, `check-web-admin-24b7b`: 审核对比 is opened on 模型与价格; 24b7b also toggles 看脚本
    by keyboard.
  - `console-24b6c-checks`, `tests/components/admin-preview/preview-workbench.test.ts`: 「发送 1 条 · 2 次付费调用」.

## Phase 6 — 关系与故事

- Title row (C1): the status (线上 / 草稿 # / 可以发布 / n 处未保存), 版本 and the one solid 发布. 保存草稿 moved to a sticky bar at the
  foot of the page (`.cs-savebar`), as on 角色工作台: it says 「n 处未保存」 or 「草稿已保存」. 显示未上线 moved into the head of the
  关系 card, beside 怎么看: it filters that grid.
- 版本 stays a popover (an exception the owner chose). While the pair panel (or 他看到的) shows, the popover ends where that column starts,
  so it covers the grid and never the panel being edited (`placeVersions`, measured when it opens).
- Pair panel: the stars, 0 (a value: 反感) and 清除 (was 「未设置」, the state it leads to; the rating still reads 未设置). 相处 is a
  growing box (rule T) under a visible 「相处」 label instead of a placeholder. 关系注解 grows too; its explanation is the tip of 「写什么」
  beside the heading and its placeholder is an example (C2).
- The pair panel stays beside the grid down to about 860 px of content, so at 1280 too (it was under the grid below 1040 px of content):
  the panel is 340–380 px and the cells share the rest. Column names are 11 px or more and wrap under themselves instead of being cut.
- 组合 (C3): a row is one line (组合 · 成员 · 故事). 背景, a paragraph, is in the row's detail where it is edited (round 1 proposed it
  under the row; with 背景 up to a paragraph per group that made the table as tall as before).
- 世界 already grows with the 10-line cap from phase 1 and scrolls inside past that.
- Not touched: the cast import panel and 草稿记录 (cast-import-panel.ts, cast-draft-history.ts).
- Tests and checks changed, each with a comment saying why: `tests/components/cast/cast-24b2.test.ts` clicks 清除 (was 未设置);
  `check-web-console-24b6` (Part 24b-6 pinned a 400 px panel and 34 px cells, with the panel under the grid below that) allows a
  340 px panel and 28 px cells at 1280, where the owner's R14 keeps the panel beside the grid; 400 / 34 still hold at the wider sizes.

## Phase 7 — 共创收件箱 (Rule I) and the 已处理 route (owner decision D2)

- Filters: status · ★ 只看星标 · search on one row; 全部角色, each character and 显示未上线 (last) flow on the next. 全选 moved into the
  bulk bar, which shows once a card is ticked.
- Waiting items stay cards. A closed card says what it is (角色设定 / 留言条 / 关系) and 「已处理 x/y」 when part of it is handled; the
  open card's header repeats 「已处理 x / y」.
- Each answer shows 采纳 · 不采纳 · 标为已处理 and 「⋯」 (R16). 复制, 改写后加入草稿 (was 加入草稿) and 加入说话档案 are in the row 「⋯」
  opens. 采纳 on one answer is an outlined accent button: the card's one solid primary is 采纳全部. What 采纳 gives is its tip:
  「采纳后玩家得到积分 +N · 存进角色草稿，在角色工作台里发布」; the chip on the draft reads 「积分 +N」 (was 采用 +N).
- A handled answer folds away (opacity and a short lift, none under reduced motion) into 「已处理 n 条」 at the foot of its group, where
  it shows what was done and its undo (取消采用 / 撤销标记) and nothing else.
- 已处理 (D2) is a table of single items, newest handled first: 处理时间 · 怎么处理 · 角色 · 玩家代码 · 第一行. A row opens in place with
  the whole answer and its undo (取消采用 / 撤销标记 / 恢复为新, and 不采纳 ⇄ 标为已处理), and 加入说话档案 for an answer that is not
  adopted (the same notes, rights and shared box as in the inbox). World-background suggestions that were
  adopted or marked are rows too (角色 reads 世界背景). The character, 未上线 and search filters apply to it; 更多 loads the next page.
- Server: one read-only route, `POST /admin/cocreation/handled` (`cocreation.read`), approved by the owner. It returns single items:
  marks, adopted answers without a mark, the open answers of a card marked 整条已处理, and adopted or marked world-background items, each
  with a pseudonymous player code and the first line (the inbox's own data, as before). Cursor `{at, id, item}`, strictly parsed.
  No write, no migration, no new STOP code.
- 加入说话档案 opens in the page (§15), not in a drawer: under the answer (inbox), under the result table outside Part 44's scroll area
  (预演 ⭐), or under the line (测试对话 ⭐). Its two text boxes grow to 10 lines (rule T).
- The draft box on the right is the shared growing box now (10 lines, then it scrolls inside; it was capped at 360 px by a size of its
  own); its highlight mirror follows its height. No resize handle.
- 「⋯」 follows the console's one disclosure pattern (Part 24b-7b): the chevron, then ⋯, and aria-expanded.
- Not done from the plan: the handled time on each answer in the detail. The 已处理 table shows it; the card shows what was done.
- Tests and checks changed, each with a comment saying why:
  - `cocreation-inbox.test.ts`: an adopted answer has no 加入草稿 / 加入关系与故事 at all (it was disabled); the tests accept absent or
    disabled. `speech-profile-37b.test.ts`: ⭐ also passes where the box opens (anchor, opener); compared apart.
  - New: `cocreation-admin-api.test.ts` (handled() parsing), `web-cocreation.test.ts` and `web-cocreation-worldbg-65` (the route:
    order, cursor, read-only, permissions, the pseudonym, world background).
  - `check-web-cocreation-47`, `check-web-profile-37b`, `check-web-console-24b6`, `console-24b6b-checks`: open 「⋯」 before 加入草稿 /
    加入说话档案, and the 已处理 fold before 取消采用. `check-web-profile-37b`: the box's title is in `.sp-adopt-head` (was the drawer head).
  - `check-web-adopt-55`: ticks a card before 全选; counts 已处理 as table rows. `check-web-admin-59`: reads the 已处理 order from the
    table rows (one per item, keyed `<note>:<item>`), notes in the order their first item appears.

## Phase 8 — 网络梗

- No sideways scroll at 1280 (R1, M1): the page was 1,357 px wide in a 1,280 window. The filters are one row that wraps (the search
  takes what is left; each menu's first choice names it: 全部分类 · 全部来源 · 全部年份 · 全部标签 · 全部状态, and the labels stay for
  screen readers). The meaning column takes the rest of the table's width and wraps; the table would scroll inside its own card, never
  the page.
- No drawers (§15): 添加词条 opens above the list, 编辑 opens under its row (a row of the table spanning every column), 上传导入 is a
  section under the page title while importing. One open at a time; its nodes leave the page when it closes. 释义 and the pasted rows
  grow to 10 lines (rule T).
- `ui/drawer.ts` is deleted: nothing uses it any more. Its own test (admin-ui.test.ts) went with it, replaced by a test of the inline
  panel that took its place (top of the host, under a table row with a full-width cell, one at a time, nothing left behind). The test
  fake DOM gained `after` and `prepend`.
- Checks changed, with a comment saying why: `check-web-memes-37c1b` looks for the inline panel (`.mm-inline`) where it looked for the drawer and for
  the 导出 region where it waited for a dialog. The import section keeps the drawer's 关闭 in its head (添加 and 编辑 have 取消).
- Also fixed here: on 预演 the writer checkboxes' hidden labels (「新+档案+梗」, for screen readers) spilled past the 32 px toggle and
  failed the button-text audit (24b7f) since Phase 5; their glyphs are now zero-size, still read out.

## Phase 9 — 总览 and 消耗表: ranges and charts

- Ranges (owner decision D3) on both pages: 1小时 · 12小时 · 24小时 · 48小时 · 7天 · 30天 · 90天.
  - 12 / 24 / 48 小时 read the hourly counters (kept 48 hours).
  - 1小时 is twelve 5-minute buckets, read live from the replies themselves (`readLastHour`, web_operations by admission time).
  - 消耗表's hours read the settled provider calls (`readSpendRecent`, web_provider_attempts by settle time, the time the spend
    counters use) through a new read-only route `stats/spend-recent` (stats.read).
  - Caveat the owner accepted: these short windows read live rows, so a player deleted inside the window drops out of them. The
    daily counters behind 7 / 30 / 90 天 never change. The module comment of web-stats-admin.ts names both reads as the exceptions.
  - No migration, no write. `stats/spend-recent` and Phase 7's `cocreation/handled` are now in the read-only POST allowlist
    (web-admin-read.ts), so they count against the read budget. The client transport (invite-admin-api.ts) was not touched.
- 总览:
  - 饼图 is gone (a share of a summed whole misled for people). `ui/pie-chart.ts` is deleted (nothing else used it).
  - 回复 × 全部 draws 成功 only. 失败 is a rate: a 「失败率」 chip in the legend (counts on its hover) and a line on each bucket's hover.
  - 「其他」 starts hidden in 按角色 / 按模型; its chip turns it on. Switching the metric or the split hides it again.
  - 本月花费 is dollars with ¥ under it, as on 消耗表. `OverviewStats.monthListCostMicros` was added to the read-only overview read; it
    is optional, so an older server still shows the ¥ tile.
  - 活跃 and 按模型 are off on every hour range, with their reasons.
  - The 统计表 lists today and yesterday on the hours (48 小时: the day before too).
- 消耗表:
  - 账本扣 / 账本扣的 → 「实际扣费」.
  - Providers are named as the rest of the console names them (DeepSeek, Fish).
  - A day before the per-type counters ran is drawn as 未归类 from what the ledger charged that day, instead of a gap. A day
    before the ledger itself was recorded is drawn from its list price, and its hover says so (「这天没有扣费记录，按列表价」).
  - On the hours the chart is 「每小时花费」 / 「每 5 分钟花费」. 按模型 shows calls and 实际扣费 of the window, 按天明细 steps aside, and
    the alert line and the price markers (both daily) are not drawn. The month tiles stay.
- Tests:
  - New: web-stats-audit-d3 (server: 1h buckets and distinct players, 12 / 48 hours, spend-recent adds up to the ledger,
    gating, the read-only allowlist) and admin-audit-charts (client).
  - Changed expectations:
    - web-stats-24b7e (the pinned range list);
    - admin-24b7d / console-24b6 / stats-views-22c (24H → 24小时, no 饼图, provider names, 实际扣费);
    - checks 24b7d (the combinations loop: 1小时 and 24小时, no pie), 24b7f (section E: no pie for any metric) and 24b6 (the
      character colours are read from the 按角色 legend, which gained a `.ovx-chip-name` span, instead of the pie).

## Phase 10 — 系统状态, 管理员与权限, copy

- 系统状态: this phase rearranged the page (issues counted in the header, 结果未知的调用 first, short 安全 labels, the version as a
  footer). The owner judged it less clear than before, and round 3 below returns to the earlier layout; what is kept is listed there.
- 管理员与权限:
  - The list comes first. The add form is folded under 「新管理员」 below the list and opens in place, with the open-below motion.
  - Opening the form closes the open person, and opening a person closes the form. So there is one solid button at a time:
    签发凭据 or 保存权限. While the form is open, a reload after issuing does not reopen a person.
  - Columns: 身份 (was 角色), 权限 「n 项」.
  - The open person: 「保存权限」 (solid) on its own row; 签发新登录凭据 and the revoke buttons on the next row; the danger
    zone last.
  - One preset name: 「权限预设」 (the open person's 快速设置 row is renamed). It is drawn like the add form's: a label and
    the preset buttons, no grey band.
  - Part 60's busy and disabled logic in account-admin-page.ts is unchanged. The page only passes the two new hosts.
- Copy and boxes (the last admin-audit items):
  - Export filters: placeholders are examples, not sentences (`deepseek-v4-pro`, `deepseek`, `a1b2 c3d4`). The sentence 「对话编号的
    最后 4 位，用空格隔开」 moved to the field's hover. 模型 and 供应商 are named one-line kinds (`data-one-line="name"`), 玩家
    is `code`.
  - 新管理员备注 and 批次名称 are names (`data-one-line="name"`). The placeholder 「例：共创写手 · 小雨」 is now 「共创写手 · 小雨」.
  - 积分发放's 备注 and 广播's bubbles are growing boxes (rule T). A bubble still takes a typed line break, as before.
  - 邀请与额度: 测试 sits right after 批次名称 (it marks the batch). The open batch's codes table lost its second frame, so
    boxes are no longer three deep.
  - `ui/confirm-dialog.ts` is deleted. No admin page used it; account-admin-page.ts only had a stale import. Its component test
    in admin-ui.test went with it: it tested only the deleted component.
- Tests and checks changed, each with a comment saying why:
  - account-admin-page.test (two tests find the save button by 「保存权限」);
  - (console-24b1.test and voice-29 were changed here for the 系统状态 layout; round 3 returned both to their earlier form, see there);
  - part-60, admin-59 and console-24b6c-checks (they open 新管理员 first; 24b6c also checks the form starts folded).

## Round 3 — the owner's review: lines, rows and cards line up

The owner's review of the phase 10 shots found the forms still uneven (boxes of every width, 兑换截止 on its own line, 生成邀请码 on a
row of its own), 系统状态 less clear than before, and 网络梗's rows of every height with a table that did not fill its card. Every
page was then looked at, at rest and with everything opened, at 1280 and 1440, and a check now measures the same things (§18 of
ADMIN_LAYOUT.md).

- Forms are one grid (§18): six equal columns, the name on top of each box, every box 40 px and exactly as wide as its columns (the
  `data-w` cap is off inside the grid), the button on the boxes' line, helpers and counters under their box, units inside it.
  - 积分发放: 发给谁 (3 columns) · 对象 (2) · 点数 (1); 备注 (5) · 发放. 共创积分: 每条留言 · 每天最多算几条 · 被采用 · 保存, units in the boxes.
  - 邀请与额度: 批次名称 (2) · 测试 · 数量 · 额度类型 (2); 每天 +点 · 上限 · 有效天数 · 兑换截止 (2, its quick picks under it) · 生成邀请码.
  - 网络梗 添加词条 / 编辑: 词 · 分类 · 年份 (or 来源) in one row, 释义 the full width under them, the buttons at the form's right edge.
  - 关系与故事 组合故事: 标题 (4) · 开始 · 结束 (结束 ran past the card before).
  - 导出 (every page): three equal columns, each name on top of its box, the dates spanning two, the buttons on their own row at the right.
- Lines (§18): a toolbar's filter names sit beside their boxes (测试对话, 玩家反馈), so the bar is one 40 px row; 共创收件箱's status
  chips are as tall as the search box; 版本 is as tall as 发布; 名片's name chips and 新管理员's presets are 40 px; the danger zone's
  hold button sits on its name box's line; 欢迎内容's handle, number, share and × sit on the words' first line.
- 系统状态 is back to its layout before phase 10 (运行版本 · 结果未知的调用 · 安全 first, then 价格, 未确认的调用, 预算, 清理与开关,
  技术指标). Kept from phase 10: plain names for providers and stages (「DeepSeek / deepseek-flash / 草稿」, the raw key on hover);
  the header also names an unreadable budget and counts cleanup failures as the card does. New:
  - 未确认的调用: one 「核对」 button per call opens the amount and 已按账单核对 in a row under it (the confirm opens there too), so
    the table fits its card at 1280. Only the owner sees it, as before; the settle call, its request id and its checks are unchanged.
  - 预算 (when it cannot be read): the sentence on one line, then 重试 and 复制代码 in a fixed row under it.
  - 技术指标: short column names (文字排队, 文字阶段, …), durations in seconds with one decimal (3.1/12.8), minimum column widths
    and 12 px between columns. Each cell's hover tip says what its paired numbers are; there is no legend line (a line of
    explanation fails the copy audit's `sentences` rule). The 「暂时读不到预算服务。」 line is a status (`role="status"`): it is a
    state of the page, like an error line.
- 网络梗: every row of the word list is 76 px. 释义 is cut at its second line, whose end fades (the console has no ellipsis, 24b-3);
  the whole meaning is on hover and in 编辑. Tags: the first two and 「+n」 (all on hover; the rest are in a screen-reader-only span, so
  screen readers read all). The filter bar and
  the table end on the page header's right edge (the search box takes what the filters leave). A sortable header reads like the others.
- 模型与价格 审核对比: the paid start and 导出摘要 on one line, no box around the start, no gaps for empty parts; the fold has no indent.
- 玩家反馈: a breakdown with no rows is left out (it showed as a header with nothing under it).
- The check: `pnpm check:web:all -- admin-audit` gained `rows`, `tablerows` and `fill` (scripts/admin-audit-rules.ts). Exempt: Part 44's
  多轮预演 table (it scrolls inside its card by design) and the draft history tables (草稿记录, owned by the redesign thread, left
  as they are). A sticky bar (保存草稿) is not on the line of what scrolls under it; a grown text box is on its first line; a card in
  two panes side by side is measured per pane.
- Tests and checks changed: console-24b1.test (the header names an unreadable budget). `check-web-cocreation-39` reads the
  character chips from the 「谁」 row (`.cc-who-row`): since phase 7 the 状态 row sits above it, so the first chip row is not the
  characters.
  The 24b-3 rule (no ellipsis, no line clamp) is kept: 网络梗's two-line cut uses a mask, not `line-clamp`.

## Phase 11 — shipping

- origin/main merged (Parts 62b, 65c, 66). One conflict, in `config/dead-exports-allowlist.json`, where both sides added entries;
  both were kept.
- origin/main merged again before the PR (Parts 62c, 66b, 67, the agent standard). Two fixes came out of it:
  - `admin-ui.test.ts` conflicted: main's Part 67 deleted `ui/split-pane.ts` with its test, and this branch had deleted the drawer
    test. Both removals were kept, and the 网络梗 inline-panel test stays.
  - Main's dead-code check now needs a `part` on each allow-list entry. The 说话档案 entry (D1) got part 68. Main's new entry for
    `ui/confirm-dialog.ts` was stale, because this branch deleted that file, so it was removed. Part 67's other admin entries
    (`AdoptBox`, `ISSUE_LABEL`, `removeCharacter`, `conicGradient`) were left in place at the time. The later
    [owner review](cleanup-p4-checker.md#owner-review-test-only-exports) removed `conicGradient` and its dedicated assertion.
- origin/main merged once more (BYOK 63b, reply-end recording, cleanups). Two code conflicts, resolved by carrying main's behaviour into
  this branch's layout:
  - 预演: main's per-provider model choice for Claude / GPT (a `select` in each model's group) sits in the model's row header of the
    phase 5 table. The column keys carry the chosen model, as on main, and the column-header ticks use each model's choice.
  - 系统状态: main's 回复结束 section and 失败回复诊断 panel come after 未确认的调用, above the budget and cleanup cards of the
    round 3 layout.
- Deviations from the plan, each described in its phase above:
  - R6 / D1: 删除 and 移到 of a 说话档案 sample are unsaved edits saved by 保存草稿, not instant saves with 撤销.
  - 预演's 运行 stays outlined: 预演后发布 is the screen's one solid primary.
  - 组合's 背景 is in the row's detail, not under the row.
  - 共创收件箱 shows the handled time in the 已处理 table, not on each answer.
  - The 1小时 and recent 消耗表 windows read live rows. A player deleted inside the window drops out (accepted by the owner).
- `check:web:all` skips admin-24b7c, as it did before this branch: it pins a console layout that 24b-6 replaced.
- The read-only POST allowlist (`cloudflare/web-admin-read.ts`) gained `stats/spend-recent` and `cocreation/handled`. The client's
  transport (`invite-admin-api.ts`) was not touched.
- AGENTS.md arrived on main during this branch. Following the reviewer's answers:
  - Comments: every Part tag, phase or round label, finding id and old exception-excuse wording in code, CSS, comments, test names
    and test strings was rewritten as a plain comment saying why. Four test names changed with it (console-24b1, fields-24b7b,
    web-cocreation-worldbg-65, web-cocreation); their assertions did not.
  - The admin audit CSS block stays at the end of `main.css` for now; the CSS cleanup folds it into the earlier rules. It has no
    `!important`. Its rules use the console's class weight (`.account-admin-page.admin-shell`, pages by `[data-panel]`). 99 of its
    307 rules keep their id weight (`:is(.admin-shell, #ad-layout)` or a page or form id), because an earlier console rule outweighs
    the class weight on the same property of the same element. Most of those earlier rules carry id weight; 11 win by more classes or
    pseudo-classes, or are another of the 99. The PR lists each of the 99 with the rules it must beat, and every block selector that
    also has an earlier rule.
  - How this was checked: computed styles of every admin element on all 14 pages and all 11 workbench tabs, folded and open, at
    1280, before and after the change. No style differs. Two "before" runs differ in nothing, and the only difference between
    "before" and "after" is the scroll position of one state (发布, opened), which also varies between two "after" runs.
  - Two rules above the block, main's `.ot-detail` and the 审核对比 `::details-content` rule next to main's `wb-sole` rule, keep
    the form of the rules around them.
- After the merge, a fix to 共创收件箱 (DSH found it with `check-web-profile-37b`):
  - Picking another card moved the open pane under it at once, but the pane went on showing the previous card's note, with its
    buttons, until the new note was read. A click there acted on the previous note. The check opened the previous note's 「⋯」 in
    that moment, so where the read took longer, the new note's 加入说话档案 stayed folded. Now the pane shows the shared loading
    state (§16) while the picked card is read, and the failed state with 重试 if the read fails.
  - 已处理 rows had lost 加入说话档案 (before the 已处理 table, a processed card offered it). An opened row offers it again for an
    answer that is not adopted.
