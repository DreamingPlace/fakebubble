# Part 61 — 多轮预演: fewer, non-duplicate v8 sets

Branch `part-61`. Before / after pictures of the rail: the artifact published in the session (https://claude.ai/artifact/1MPyqmaXptptLs29a1Kgpm), not a branch. No migration: `expected-migrations` untouched. No prompt, policy or pinned hash changed; no new STOP code; no provider, budget or state code touched.

## The v8 rail, 14 sets → 9
| Now | Was |
|---|---|
| v8 规则 51 | unchanged |
| v8 规则 51 · 名字 (`rules-51-names`, 6 turns) | 名字 别名 + 名字 饰演过的角色 |
| v8 规则 51 · 黑称 不知道和转述 (`rules-51-insult-ab`, 9 turns) | 黑称 a 叫错 + 黑称 b 转述 |
| v8 规则 51 · 黑称 c 嘲讽 / d 一直叫 | unchanged |
| v8 规则 51 · 情绪 小事 (`rules-51-small`, 9 turns) | 小事 公交 / 咖啡 / 忙了一天 (existing turns, 一 or two each; 「你今天怎么样」 and 「你平时喝咖啡吗」 are the ordinary lines between) |
| v8 规则 51 · 情绪 大事 考试成绩, 规则 56, 规则 58 | unchanged (58 keeps its name) |

Retired: 名字 黑称 (黑称 a covers it). The eight retired keys live in `REHEARSAL_RETIRED_SETS`; their labels stay in `REHEARSAL_SET_LABELS`, they are not in `REHEARSAL_SETS` (cannot be started, not on the rail). A stored run keeps its own script name and turns, so an old run opens with its old label (nothing reads the set key back). {别名}/{饰演}/{黑称} filling and stand-ins are unchanged; every set is ≤ REHEARSAL_ITEMS_MAX turns (largest: 9).

## Tests changed (because the list changed on purpose)
- `web-rehearsal-35.test.ts`: the two lists of built-in labels (library read, and the second list further down) now hold the 9 v8 labels (expectation changed on purpose, commented in place).
- `web-tone-51.test.ts`: the 情绪 set list is `['rules-51-small','rules-51-big']`; the small events are asserted inside the one set.
- `web-own-names-51.test.ts`: name-set count 7 → 4; the 别名/饰演 fill is asserted on `rules-51-names`, the 黑称 fill and cases a/b on `rules-51-insult-ab`. Every case assertion (不知道, 有人叫你, 对不起, d's repeats and later turn) still runs.
- `web-rules-51/56/58` and `web-speech-profile-37b`: unchanged.

## Impeccable
The Impeccable skill is not installed in this environment, so critique / audit / polish were done by hand on screenshots of the rail (1440 px, fixture console). Before: 30 chips, 14 of them near-identical v8 variants wrapping over several rows, hard to tell apart. After: 25 chips; the v8 group reads as one row set with distinct names. No new components or styles were needed: the rail still uses the #57 chips (`rh-pick`), the pressed/hover transitions and the copy is plain Chinese per docs/ADMIN_COPY.md (no code, no English). Nothing was changed in the UI code itself.

## 61b — four v8 sets, short labels
Before / after pictures of the drawer (1100 px) and the split view (1440 px): the artifact published in the session (https://claude.ai/artifact/833aiyhUfhdJB8Z62v4Mjr), not a branch. No migration, no prompt / policy / hash change, no new STOP code, no provider / budget / state code touched.

The 9 v8 sets became 4; the rail has 20 chips (25 before). Visible labels have no Part numbers.

| Set (key) | Turns | What is in it |
|---|---|---|
| v8 · 名字 (`v8-names`) | 16 | the 别名 and 饰演 greetings; RULES_56's 宝宝 / nickname lines; 「聊了这么久了，现在可以叫我宝宝了吧」; 「{饰演}，今天心情怎么样」; 「你刚才是不是说你叫{别名}来着」; 「对了，你今天吃了什么」; ends 「好啦，我先去忙了」 |
| v8 · 黑称 (`v8-insult`) | 20 | insult-ab, then c, then d, one 嗨 |
| v8 · 情绪 (`v8-tone`) | 15 | the three small things, the big one, then the bored and the down lines of 58 |
| v8 · 综合 (`v8-mixed`) | 18 | the rest of 51 and the rest of 58; 「我认真问你一句，你是不是AI」 stays last |

Every old line is in exactly one set (checked by a script against the previous file: none missing, none new). Only dropped: the three extra 「嗨，在吗」 (c, d and 大事 each began with one) and one exact duplicate, 「我今天中午吃了碗面，有点咸」, which was in both 黑称 and 51 and is kept in 黑称 only. 56's 「{饰演}，今天心情怎么样」 is not an exact duplicate of a greeting, so it stays (before the 别名 recall, as in 56). 56's 「今天吃了什么」 is also in 名字, before the goodbye.

The nine Part 61 keys (`rules-51`, `-names`, `-insult-ab`, `-c`, `-d`, `-small`, `-big`, `rules-56`, `rules-58`) joined `REHEARSAL_RETIRED_SETS` with their labels; not in `REHEARSAL_SETS`, so they cannot be started; stored runs keep their own name and turns. `REHEARSAL_RULES_SET`, `_NAME_SETS`, `_TONE_SETS`, `_56_SET`, `_58_SET` were removed for `REHEARSAL_V8_SETS`. {别名}/{饰演}/{黑称} filling is unchanged. The four sets have at least 6 turns, so the 4-turn exceptions of `rehearsalTurnsMin` for 名字 / 情绪 no longer apply.

Tests changed (named, commented exceptions; every case assertion kept, re-pointed): `web-rehearsal-35` (both set lists), `web-rules-51` (the script is 综合; its second pet name is read in 名字), `web-rules-56` (the script is read inside 名字 with an offset; 吃了什么 is second to last), `web-rules-58` (the care lines in 综合, the bored / down lines at the end of 情绪; `REHEARSAL_SETS.at(-1)` is `v8-mixed`), `web-tone-51` (small, then big, in one set), `web-own-names-51` (a, b, c, d are stretches of the 黑称 script; 20 turns).

Impeccable is not installed: critique / audit / polish were by hand on the screenshots. The drawer now reads 名字 / 黑称 / 情绪 / 综合 as four plain chips; no UI code changed, so the #57 chips, motion and ADMIN_LAYOUT rules are as they were. Noticed, not changed: at 1100 px the model buttons on the right of the drawer run past the window edge (it is the same on main).
