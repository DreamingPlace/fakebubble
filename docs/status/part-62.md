# Part 62 — two browser checks that fail on a real Mac

Branch `part-62`. Before / after pictures: https://claude.ai/artifact/SzC2mAxDHXXsqpTopwmpAX (session artifact). No migration: `expected-migrations` untouched. No prompt, policy or pinned hash changed; no new STOP code; no provider, budget or state code touched. Before / after pictures are artifacts of the session, not files on a branch.

## 1. share-45 — the nickname on a card never clips, with any font (P1, player-visible)

**What was wrong.** The fit worked out ONE size from a ratio (text width at the size it has now, scaled to the card's room) and never looked again. That holds only while a font's widths are proportional to its size. Apple's faces (PingFang SC, SF with its optical sizes) are wider than the Linux faces and not proportional, so the name ended up wider than its box (`{"size":0.0873,"inside":true,"clipped":true}` on the Mac). There was also no answer for a name that is too long even at the smallest size: it just ran out of the card.

**The fit now (`card-name.ts`, `fitCardName`).**
1. It runs after `document.fonts.ready` and on `loadingdone` (as before) and measures the real layout width of the name with the computed font (`offsetWidth`, one line).
2. Ratio fit (`fitNameSize`, unchanged) for the first size; written to `--name-size`.
3. **Verify on the real layout**: while the name is still wider than the room, scale down again (at most 4 passes, aiming 4% inside the room).
4. **Minimum size `NAME_SIZE_MIN = 0.065`** of the card's width (about 16 px on a 250 px card; unchanged).
5. If it still does not fit at the minimum, **it wraps to a second line**: `data-wrap="2"` on `.face-name` (`white-space: normal; overflow-wrap: anywhere; text-wrap: balance`) and `--name-lines` (1 or 2) moves what is placed below the name (`--face-name-half`, so the voice bar). No ellipsis, no clipping, no new text on the card.
The room is now `min(face content width, name box width)`. Home card and shared card use the same function.

**The check can see it (`check-web-share-45-browser.ts`).** After the existing long-name case, each profile (android, ios, desktop; every theme) runs the long names again with a deliberately WIDE face forced on the card through the CSSOM (`DejaVu Sans` 800 for Latin, `WenQuanYi Zen Hei` for 中文, `letter-spacing: 0.04em`, wider than PingFang): the longest nickname (20 × 瓜, 20 × W, a 20-character mixed name) and the longest character name (12 × 瓜, 12 × M). It asserts every line of the name is inside the card, not clipped, at most two lines, the voice bar clear below it, and the size at least 0.06. (The old single case is untouched; the padding overhang of the text box, by design 0.12em, is not counted as a clip in the new cases.) Before the fix the 20-character cases failed on all three profiles (size 0.065, one line, running out of the card); after it they wrap to two lines.
Note: the container's WebKit is the Playwright Linux build, not Safari; the proof of the fix on Apple fonts is DSH's Mac run.

## 2. part-44 — the pinned scrollbar is always there (P2, admin)

**Admin CSS touched** (`apps/player-web/src/styles/main.css`, all under `.account-admin-page.admin-shell`, 多轮预演 only):
- `.rh-hbar` (the pinned bar): `scrollbar-color: auto; scrollbar-width: auto` (explicitly; `.account-admin-page` sets `scrollbar-color`, which INHERITS, and any non-auto value turns `::-webkit-scrollbar` off in Chromium and in Safari), then
  `.rh-hbar::-webkit-scrollbar { height: 12px }`, `-track` (`var(--ad-hairline)`, radius 6), `-thumb` (`var(--ad-muted)`, 2px `--ad-hairline` border, radius 6, background-color transition `calc(160ms * var(--ad-motion)) var(--ad-ease)`), `-thumb:hover` (`var(--ad-primary)`).
- `@supports (-moz-orient: inline)` (Firefox only): `.rh-hbar { scrollbar-width: auto; scrollbar-color: var(--ad-muted) var(--ad-hairline) }`. NOT `-moz-appearance: none`: Safari knows `-moz-appearance`, so that query could switch the styling off on the Mac.
- `.rh-scroll` (the scroll box): its own bar stays hidden (`scrollbar-width: none` + `::-webkit-scrollbar { display: none }`, as in Part 44: the pinned bar stands in for it). Not made visible: two bars would be wrong. A comment says why.
Layout unchanged: sticky 玩家 column, 208 px model columns, pinned scrollbar.

**Admin code touched (found by the new WebKit run):**
- `rehearsal-view.ts` `scrollBox`: the box/bar scroll sync used a flag cleared a frame later; a late echo of the box's write pulled a DRAGGED bar back (a drag stopped half-way; seen 1 to 4 times in a run once the bar was a real one). It now drops an event only if it reports the position this code just wrote (`echo`). The fill measurement runs on the next frame.
- `preview-workbench.ts` `fitSplit`: its `ResizeObserver` on `document.body` wrote a number that changes the body's height inside its own delivery; WebKit reports "ResizeObserver loop completed with undelivered notifications". It now measures on the next frame and writes only when the number changes.

**The check measures real thickness (`check-web-part-44-browser.ts`).** The existing one is unchanged (classic Chromium). New, after it: the same pinned bar is measured (`offsetHeight - clientHeight`, 6 to 20 px, 「对话」 and 「统计」) in Chromium with overlay scrollbars on (`--enable-features=OverlayScrollbar`, as on a Mac) and in WebKit, whose Linux build is overlay by default (a plain `overflow-x: scroll` bar reads 0 px there, like the Mac). With the first version of the CSS (before `scrollbar-color: auto`) the WebKit run read `{"thickness":0}` for both views, so the check does fail when the bar is an overlay one.

## 3. flakes (P3): admin-59 and rehearsal-35

**rehearsal-35 (cause clear, fixed).** `TimeoutError` waiting for the `.seg-button` 「梗与故事」. The script waited for "more `.rh-run` chips than before AND a 完成 badge in `.rh-runhead`", then clicked the tab. The first `.rh-runhead .admin-badge` can still be the PREVIOUS run's (the three-model run was 完成 long ago), and Part 60 paints the panel before the new run's detail arrives; 梗与故事 is a tab only of a run whose detail has the table, so until that detail is shown the button does not exist and the click waits out its timeout. Fix: the same `waitForFunction` gets one more condition (the 梗与故事 tab exists). Nothing loosened, no assertion touched; commented as a named, narrow exception in the script.

**admin-59 (cause not clear, nothing changed).** Not reproduced: 8 runs of the 共创收件箱 section, then 6 more with six busy loops on the 4 cores, all passed. `.cc-row-open` shows after `load()` (`characters.list`, `homeOrder`, then `api.list`); `.cc-empty` 「还没有玩家的想法。」 is on screen until then, so a miss means that load failed or was cancelled (a failed load raises the connection line and does not retry without a click). It is the same family as rehearsal-35 (panel before data), but here the script already waits on the data's own signal (the rows), so no better signal exists to switch to; the `open()` helper's scroll-height wait (Part 60's exception) does not apply to this page and only burns its 15 s. If it comes back, the connection line text and the inbox list response at the moment of the failure would settle it.

## Impeccable
Not installed here; critique, audit and polish were done by hand on screenshots (WebKit overlay and Chromium, 1440 px, and the three share-card profiles). Critique before: names clipped at the card edge, the voice bar close under a clipped name; the 预演 bar invisible until the trackpad moves. Audit: tokens only (`--ad-*`), motion token on the thumb transition, no English, no new text. Polish after: the wrapped name is balanced (two even lines), the voice bar keeps its gap; the thumb has a hover state.
