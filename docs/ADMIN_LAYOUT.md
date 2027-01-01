# Admin console layout system (Part 24b-7c)

One layout system for every admin page. Layout and styling only; scoped to `.account-admin-page.admin-shell`. The 声音 tab
(`.vc-materials`, Part 30) is never touched: every generic rule excludes it with `:not(.vc-materials *)`. Tokens live at the top of
`apps/player-web/src/styles/admin/layout.css`, imported by `styles/main.css`. Run `pnpm check:web:all -- admin-audit` for the layout audit.

**Target rules.** A paragraph marked "**Target, redesign phase N**" is an agreed rule of the admin redesign that the code does not follow
yet; the text around it says what the code does today. The PR that builds it rewrites the paragraph as plain fact and removes the mark. These phases
are not the phases of `docs/status/admin-audit.md`.

## 1. Buttons
- Two heights: **compact** `--ad-h-compact` (32) for row actions, chips, tabs, segmented controls, table cells; **standard**
  `--ad-h-standard` (40, the height of a field) for everything else.
- Buttons of one group share one height and either their natural width or one common width. Never one button several times wider
  or taller than its neighbour.
- One solid primary per screen. Icon-only buttons are squares of their height (32). "Screen" is what is in view at rest; an inline panel
  that opens in the flow (§15) or an open fold may hold its own one primary for what it does. A page that saves many sections at once
  has ONE save (a sticky 保存草稿), never a save per section (admin audit: `pnpm check:web:all -- admin-audit`, rule `primary`, counts the solid
  buttons by their colour, so a page that paints its own solid button is counted too).
- **Where the two editors' 保存草稿 and 发布 are today.** 保存草稿 is in a bar that sticks to the foot of the page (`.wb-savebar` in `character-workbench.ts`,
  `.cs-savebar` in `cast/cast-view.ts`). 关系与故事 has its solid 发布 (`.cs-publish`) in the title row; 角色工作台 has the solid 预演后发布 there,
  which leads to 预演, and its solid 确认发布此版本 is on the 发布 tab (`.wb-publish-row`).
- **Target, redesign phase 2 (PR 2.5).** 保存草稿 and 发布 both sit in the page header, visibly apart. 保存草稿 is a light outline; 发布 sits
  alone at the right and is the screen's only solid primary button.
- Own-geometry exemptions: the rail (`.admin-pick*`, `.ad-icon-tool`), the navigation, whole-card hit areas (`.cc-row-open`, `.cn-add-card`),
  the 关系 matrix cells and headings (`.cs-cell`, `.cs-head`) and swatch buttons (`[class*="swatch"]`).

## 2. Fields are as wide as what they hold
`ui/field-width.ts` sets `data-w` from the field's real limit (`maxlength`, see the 24b-7b field table):
`xs` ≤ 8 characters or a number (`--ad-w-xs` 104), `s` ≤ 16 (176), `m` ≤ 40 (352), `l` the 920 px form column, `full` paragraphs
and tables, `fit` a select (the width of its longest option). A short note is an `m` field. A screen may state its own `data-w`.

## 3. An action sits beside its field
Field and button on one row, same height, one baseline (预演: 运行备注, send button and its reason in one row under the input).

## 3b. Inline add bars and filter bars (round 2)
A bar that fits one row at 1440 stays one row (it may wrap cleanly at 1280). Numbers are `xs` (`--ad-w-xs` 104, room for 5 digits and the
spin buttons); a note in a bar is an `m` box; the action follows the last field it belongs to at one field gap (8 px) and is never alone
on a row or at the far edge. Covered: 邀请与额度's new-batch form, 积分发放 (send bar, 共创积分), 管理员与权限's note + presets, the page
header bars (总览, 消耗表, 模型与价格, 系统状态) and 共创收件箱's status/star/search line; while notes are ticked the bulk bar stands in its place, at the same
height (40) and on one line down to the narrowest window (1024). The 共创 role-chip list is data-driven (one chip per
role) and wraps by design: a named exemption. The audit also checks that a placeholder fits its box.

## 4. Vertical rhythm (tokens)
`--ad-sp-1` 4 label → field · `--ad-sp-2` 8 related checkboxes, buttons of a group · `--ad-sp-3` 12 inside a row of controls ·
`--ad-sp-4` 16 field → field · `--ad-sp-5` 24 section → section, the largest gap anywhere. No section heading without content: an
empty section shows a one-line empty state or does not render (an empty confirmation slot takes no row).

## 5. One grid
Labels, fields and buttons share the left edge of the 920 px form column; row actions share one right edge; tables align numbers
right and text left.

## 6. Long sentences next to controls
They become a short label (`data-short`, shown by CSS) with the full sentence as the label's text and hover tip
(发布: 已核对差异与预演).

## 6b. A hover tip is always whole
A bubble (`ui/tooltip.ts`) is never past the window's edges, with or without a card. An anchor in a card or a box that cuts what leaves it is
inside `.ad-tip-bounds`, and its bubble stays in there (统计表, 网络梗's 词库, 共创收件箱's open note). Check: `pnpm check:web:all -- export-57`.

## 7. The rail (Part 24b-7f, round 3)
One column of avatars, **64 px at rest**; it grows to 212 over the page on hover or focus (the page does not move) and everything else opens with it.
- **A group heading is ONE row:** collapse chevron, label (「当前阵容」) and count, 32 px high (`--ad-h-compact`). At rest the label has no room
  (chevron and count share the row); it opens with the rail (200 ms, `--ad-t-slide`).
- **新建 / 导入 / 首页顺序 are three icon buttons** at the foot of the rail: 32 px squares in ONE row when the rail is expanded (at rest only
  新建 is shown; the other two open with the rail), each with an `aria-label` and the console's hover / focus tip (`ui/icon-tool.ts`).
- **15 avatars without scrolling at 1440×900:** the pitch is 42 (`--ad-rail-pitch`: a 36 px avatar, never below 32), the heading is one pitch,
  and the scroller is a whole number of pitches in what the rail's own height (the window less its top 104 and its 48 px foot, which keeps it
  still when the page scrolls) leaves after its chrome (58): 16 at 900 high. At 1280×800 it holds 14 and scrolls inside itself; avatars snap
  to its top edge and the open character is kept in view.
- Avatars never move when the rail grows; the name and the state word come with the rail.

## 8. The top spacing of a workbench tab
Every tab's first content starts the card body's 24 px under the tab bar. A section that holds nothing visible takes no row, the first node
of a tab (`.wb-first`) has no step above it, and a fold that opens a tab has a compact (32) heading row. Check: `check:web:admin-24b7f`.

## 9. Type size
`--ad-fs-body` (13 px) is the size of body text: the rows of a list and the lines of a conversation (测试对话) are one size.

## Specificity
The system's rules are written last and carry the weight of an id (`:is(.admin-shell, #ad-layout)`), so they win over the
page-by-page rules above them without `!important`. A later correction of a page that still has an id-weighted rule uses the page's
id (`#admin-characters …`).

## 10. Tables that do not fit (round 3)
`ui/open-table.ts` is the one table module; a table with parts of its own (邀请与额度, the small ones of 系统状态) is hand-built on `.admin-table`.
Its grid layout has a detail under the row; its table layout (网络梗, 测试对话, 玩家眼中的关系, 失败的回复, 运行对比) is a `<table>` whose columns
are as wide as what they hold.
A table never makes the page wider and its text never overlaps. Each column fits its content (a fixed track where the values are short and
mono, `ui/open-table.ts` `width`); text wraps or is cut with the full value on hover; numbers are right-aligned and so is their header, text
is left. A table that still does not fit scrolls INSIDE its own card (`overflow-x: auto`, like Part 44's `.rh-scroll`): 系统状态's 技术指标
(eleven columns), 未确认的调用 and 清理失败明细. Check: `check:web:admin-24b7f` (section F).

### The 预演 tab: two halves, stacked
单次预演 sits above 多轮预演, each as wide as the page (the run list and the result tables need the width; side by side they overlapped). Neither
half scrolls on its own: the page does. Two things follow. A table's pinned sideways bar (`.rh-hbar`) sticks above the save bar, by the save
bar's height (65 px), and a table scrolled up under the sticky tab bar is not "covered", it is scrolled.
Checks: `check-web-part-40-browser.ts` (the halves are one column, one width, 多轮预演 below, neither scrolls on its own) and
`check-web-part-44-browser.ts` (the pinned bar is on screen and draggable in Chromium and WebKit).

## 11. Button text (round 3)
A button is as wide as its label (`white-space: nowrap`, `min-width: min-content`) at one of the two heights; buttons of a group may share the
widest label's width. The audit (`scripts/admin-button-audit-24b7g.ts`, run by `check:web:admin-24b7f` on every page, open state and workbench tab
at 1280 and 1440) fails on a clipped or wrapped label. Named exemptions: the whole-card hit areas of §1, the rail, the 声音 tab, and what is inside
Part 44's `.rh-scroll`.

## 12. Collapsible sections (round 3)
One pattern for every native `<details>` with a disclosure header: a compact header row (chevron, then its text); the body starts under the
header's TEXT (`--ad-fold-indent`, 30 px), 8 px below it, behind a hairline that runs down from the chevron, so header and body are one
unit; a section inside a section steps in once more per level. Opening and closing animate height and opacity with `--ad-t-open` (nothing under
reduced motion) and the body stops clipping once open. Table rows that open below (`.ot-detail`) start under the row's text; danger zones and
the 预演 settings line step in one level.
- **Nesting (admin audit).** Boxes are never stacked three deep: inside the page card a bordered box holds at most one more level of bordered
  boxes. A fold's body is set off by its hairline and indent, not by another frame. Check: `pnpm check:web:all -- admin-audit`, rule `nesting` (Part 44's
  sticky `.rh-player` cells are not boxes).

## 13. Text boxes grow (admin audit, rule T)
A box that holds a sentence or a paragraph is a growing `<textarea>` (`ui/grow-box.ts`): it starts at its kind's rows (`one` 1, `para` 4), grows
downward as the text gets longer, **stops at 10 visible lines** and then scrolls inside itself with a visible scrollbar; the page does not jump.
A row of controls may be one row high, but its text box still grows. A permanently one-line field is only for a name, a code, an id, a number,
a date, a search or a hex value (a `maxlength` ≤ 40, or `data-one-line="name|code|id|hex"`, or a danger zone's 「输入 … 确认」 box). Check:
`pnpm check:web:all -- admin-audit`, rule `boxes` (every visible text field) and section T (a box typed into: 6 lines show 6, 30 lines show 10 and scroll).

## 13b. A switch comes first (admin audit)
A switch or a mode that changes what a section's fields mean, or what its table shows, is on the section's first row, above the fields it
affects (成长中 beside the name; 带关系与故事 · 评估说话方式 on 预演's settings row, above 运行; 显示未上线 on the 关系 card's header). A toggle
is a checkbox switch or a segmented control, never a plain-looking button. Check: rule `switches` (no switch has two or more text boxes above it
in its section; row-selection checkboxes and filter chips are not switches).

## 14. No sideways page scroll (admin audit)
At 1280 and 1440 no page scrolls sideways and nothing is cut off at the window's edge: a filter bar wraps, and a table that does not fit scrolls
inside its own card (§10). Check: rule `hscroll` on every page, tab and open state.

## 15. No modals, no drawers (admin audit)
What used to open in a drawer or a centred dialog opens IN the page, under the control that opened it (`ui/inline-panel.ts`): its height and
opacity animate with `--ad-t-open` (nothing under reduced motion), Escape and 取消 close it, and focus returns to the opener. 导出 is an inline row
under its page's header (格式 · 表格 · range, 导出, 取消); 网络梗's 添加词条 is an add row above the table and 编辑 edits in the row; 上传导入 is an
inline section; 加入说话档案 opens under the answer. A confirmation is inline (`ui/inline-confirm.ts`).
- **Modals: one exception.** 24m's **leave-with-unsaved** dialog (`ui/leave-dialog.ts`: leaving the page has no place in the page to ask) stays a
  centred `alertdialog`.
- **Drawers: none today.** **Target, redesign phase 4 (PR 4.6):** one exception, a non-blocking right drawer of about 460 px in 关系与故事 (the
  page beside it stays usable).
- 关系与故事's **版本** menu (`.cs-versions-pop`, Part 59) is neither: a small popover anchored to its button; it never covers the pair panel, and it closes when the pointer presses or the focus moves
  outside it, so no hover tip of the page opens over it.

Check: rule `dialogs` (none open on any page or open state) and section S (no admin source imports a drawer or a confirm dialog, or draws
`role: 'dialog'`).

## 16. Lists load, fail and are empty in one way (admin audit)
Every list that reads from the server shows, in this order: a skeleton while it reads; after 8 s 「还在读取…」 with 重试; on failure the error's
sentence with 复制代码 and 重试; the empty state ONLY after a successful read that returned nothing (`ui/list-state.ts`). A list never says 「暂无」
while it is still reading or after a failed read. The state stands where the rows would be; the title row, filters and forms stay. A refresh
that fails keeps the rows it had. A failed read shows no toast; a lost connection also has its own line, which names the page. A page or a list
that hides its content until it is read uses `ui/list-read.ts` (one list state, its content and its reads; the newest read wins).
`pnpm check:web:all -- part-60` opens every such page with its reads stalled, failed and answered.

## 17. Motion
Everything that appears, disappears or moves animates (a fold, an inline panel, a handled item leaving its card, a row added or removed, a tab's
content): 120–200 ms, opacity and height or a short slide, with the console's tokens (`--ad-t-open`, `--ad-t-slide`). Under
`prefers-reduced-motion: reduce` nothing moves: the change is immediate.

## 18. Lines, rows and cards line up (admin audit, round 3)
- **A form is one grid.** A form's fields sit on a six-column grid (`repeat(6, minmax(0, 1fr))`, 16 px gaps): the label on top, every box
  40 px high and exactly as wide as the columns it spans (no `data-w` cap inside the grid), the button in the same row as the last field
  (26 px down, on the boxes' line), helpers and counters under their box, units inside the box. 积分发放, 共创积分, 邀请与额度 and
  网络梗's 添加词条 / 编辑 use it.
- **Controls on one line share it.** Their middles are within 2 px; the fields and text buttons on it are one height (an icon, a star row
  or a drag handle is only centred on the line). A toolbar's filter names sit beside their boxes, so the title, the filters and 导出 are one
  40 px row.
- **A table's rows are one height.** A cell that could grow (a meaning, tags) is cut to its line count instead: two lines with the end
  of the second fading (no ellipsis, §24b-3), one line of tags with 「+n」; the whole text is on hover and in the editor.
- **A table fills its card.** Its edges are the card's inner edges or its padding; a card that folds a whole table has no fold indent;
  a panel that opens in a table stays inside it; the filter bar above a table ends on the table's right edge.
- `pnpm check:web:all -- admin-audit` measures these (`rows`, `tablerows`, `fill` in `scripts/admin-audit-rules.ts`) at 1280 and 1440, folded and open.
