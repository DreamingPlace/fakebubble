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
- `web-rehearsal-35.test.ts`: the two lists of built-in labels (library read, and the second list further down) now hold the 9 v8 labels. NAMED EXCEPTION comment.
- `web-tone-51.test.ts`: the 情绪 set list is `['rules-51-small','rules-51-big']`; the small events are asserted inside the one set.
- `web-own-names-51.test.ts`: name-set count 7 → 4; the 别名/饰演 fill is asserted on `rules-51-names`, the 黑称 fill and cases a/b on `rules-51-insult-ab`. Every case assertion (不知道, 有人叫你, 对不起, d's repeats and later turn) still runs.
- `web-rules-51/56/58` and `web-speech-profile-37b`: unchanged.

## Impeccable
The Impeccable skill is not installed in this environment, so critique / audit / polish were done by hand on screenshots of the rail (1440 px, fixture console). Before: 30 chips, 14 of them near-identical v8 variants wrapping over several rows, hard to tell apart. After: 25 chips; the v8 group reads as one row set with distinct names. No new components or styles were needed: the rail still uses the #57 chips (`rh-pick`), the pressed/hover transitions and the copy is plain Chinese per docs/ADMIN_COPY.md (no code, no English). Nothing was changed in the UI code itself.
