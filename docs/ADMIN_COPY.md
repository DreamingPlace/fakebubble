# Admin console copy (Part 24b-7d)

The words the admin console uses. One word for one thing; plain Chinese everywhere an admin reads. Wording, display formats and the
date control only: nothing sent to the server and nothing stored changes. A rule marked "**Target, redesign phase N**" is agreed but not built
yet (see the top of `docs/ADMIN_LAYOUT.md`).

## Rules
1. **No raw code in visible text.** An error is the sentence from `features/admin/error-sentences.ts` (≤ 60 characters). The code is
   on hover (「代码：…」) and behind a small **复制代码** action (`ui/error-line.ts`), so it can still be passed to a developer. A code
   with no sentence shows 「失败，没有更多信息。」; add a sentence instead (the 24m test requires one for every workbench code).
2. **Plain headings and columns.** No English heading, column or label except the allowlist: model and provider names (DeepSeek, Fish…),
   24H, UTC, CSV, JSON, Fish ID, file names. Values meant for a developer (a cleanup `阶段` / `语句组` value, a model id) stay as they are.
3. **Dates** are YYYY-MM-DD in one field (`ui/date-field.ts`) with 「UTC」 beside it where the value is a UTC date. No native date input.
4. **Money** in the console's format (`$0.07`, `$0.000 071` for a fraction of a cent); never 「µ$」. **Prices** per million tokens
   (`$1.32 / 百万令牌`), per million bytes (`$15 / 百万字节`) or per call; the exact stored value, in its stored unit, is on hover.
   **Counts** have thousands separators.
5. **No explanatory text on an admin page (standing rule, Part 24b-7f).** A page shows labels, buttons, values, errors, empty states and
   the reason a control is off. It does not show a sentence that explains what a control or a section is for. The only exception is text
   beside an **irreversible operation**: delete, publish, permanent deletion, 撤销整批, 下线, 关闭账号, the danger zones and their
   confirms. Any other explanation is either
   - **genuinely useful** → the hover tip of the control it explains (`ui/hover-value.ts`, the #57 tooltip of `ui/tooltip.ts`: mouse and
     keyboard focus show the same bubble; a heading or label takes the tip with `hoverValue`, a toolbar title with `titleTip`), or
   - **not useful** → removed.
   The console is desktop only, so an explanation can rely on hover: it goes in a hover tip (the `?` tips) rather than inline text. Today
   the tip opens from the control or label itself; no separate `?` mark is drawn. (模型与价格 and the Access notice still open on a narrow
   window today: `data-mobile-ok` in `account-admin-page.ts`.)
   Labels, button text, error messages, empty states and the confirms of irreversible actions are never reworded by this rule.
   **The check:** the `sentences` rule of the copy audit (`scripts/admin-copy-audit-24b7d.ts`, run by `check:web:admin-24b7d` on every page,
   open row and workbench tab, and by `check:web:admin-24b7f`) fails on any visible sentence (a 。；，！？ in 8+ Chinese characters) or
   hint / note element outside its allowlist. The allowlist is a list of *contexts*, each named in the audit with its reason: a label,
   button, link, heading, table value or badge; an error, a status, an empty state or the reason a control is off (mark yours with
   `data-empty` / `data-reason` or `role="status"` / `role="alert"`); data an administrator or a player wrote; and the irreversible-action
   contexts (`.dz-*` danger zones, inline confirms and dialogs, 发布's row, and `data-irreversible` for a line or a panel beside one).
   A new sentence on a page fails the audit until it is a tip, is removed, or sits in one of those contexts.
6. **A placeholder is an example or nothing (admin audit).** It never repeats the field's label (a field with no visible label gets one: a
   placeholder that is the label disappears as soon as the admin types), it is never a sentence (no 。，；！？, at most 16 characters) and it
   never carries an instruction (that is the field's hover tip, rule 5). Good: 「如 身高」, 「#RRGGBB」, 「搜索」. Check: `pnpm check:web:all -- admin-audit`,
   rule `placeholder`.
7. **Times.**
   - **On screen: America/Los_Angeles**, summer time included, written YYYY-MM-DD HH:mm. The zone is named once, in the console header
     (`.admin-topbar`): **时间：洛杉矶（PST）**, or PDT in summer; no time carries it. One formatter writes them all, whatever the machine's own
     zone: `dateText`, `timeText`, `dateTimeText` and `dateTimeSecondsText` in `features/admin/system-format.ts`. The hours of the 总览 and
     消耗表 charts are times too.
   - **What is counted per UTC day keeps the label UTC** (budgets, costs, 今天（UTC）, 本月) and is not recomputed into Los Angeles days.
   - **对话回看** has both kinds. Its lines and 开始 / 最近 times are in the character's own zone (`characterLocalTime` in
     `apps/server/review/web-chat-review.ts`), as is the simulated time of 预演. Its 消失 date and 关闭日期 are Los Angeles dates and,
     beside those, say so: （洛杉矶时间）. The server sends these two as days (`reviewDay`), never as instants: the instants would join a
     玩家编号 to its anonymous transcripts.
   - **A time is typed in Los Angeles time too** (广播's send time, 兑换截止: to the end of that day) and sent as a UTC instant, through
     `typedTime` in `system-format.ts`. A time the clocks skip in spring is refused: 「2027-03-14 02:30 不存在：这天开始夏令时，02:00 直接跳到
     03:00。请换一个时间。」 One that occurs twice in autumn is never guessed: 「2027-11-07 01:30 会出现两次：这天结束夏令时。请选 PDT（第一次）还是
     PST（第二次）。」, with the two choices beside the field. The question before a scheduled broadcast repeats the time with its zone
     (`2026-12-28 09:05 PST`), as the day may lie in the other half of the year.
   - **Exported times** are America/Los_Angeles too, with the seconds and the offset in each one: `2026-12-24 21:30:05 -08:00` (`-07:00` in
     summer time). The column heading names no zone. 开始 / 结束 in 导出 select Los Angeles days. One module does both:
     `apps/server/export/web-export-time.ts`. Outside it: the one-conversation CSV of 对话回看, whose times are the page's own (the
     character's zone), and the simulated time in a 预演 file.

## The words
| One thing | Use | Not |
|---|---|---|
| What an admin edits before it goes live | **草稿** | 修订, 服务器草稿 (say 草稿; 「本页修改」 is what is not saved yet) |
| What players see | **正式版本** (short form `正式 v3`) | 现行版本, 线上版本 |
| Putting a draft live | **发布** | 上线 (上线 only means turning an offline character back on) |
| Test run of a draft with the real models | **预演** | 试跑; **试听** is for audio only |
| Going back to an older version | **恢复** | 回滚, 撤回 |
| Taking a character off and putting it back | **下线** / **上线** | 停用 |
| The thing a player talks to | **角色** | 人物 (人物 only in the deletion wording that names a character's data) |
| A player's public id | **玩家编号** | 玩家号, 用户 |
| Who runs the console | **管理员** (the owner is **主管理员**) | 用户, 账号 (账号 is a player's or admin's login) |
| The note under a welcome line (what was happening when it was sent; never spoken) | **情境** (hover tip only) | 备注, 旁白 |
| Voice audio the character plays | **成品** (the slot) · **素材版本** (a set of 成品) | 成品位置, 声音素材 |
| A provider call whose result is not known | **结果未知的调用** / **结果未确认** | UNKNOWN |
| Model-run counts per kind of player | **按玩家类型** | 按用户 |
| Voice id at the voice service | **音色编号** (field 「Fish 音色 ID」) | referenceId |
| The Fish voice model (site-wide on 模型与价格, and per character in 角色工作台 → 声音) | **语音模型** · 跟随站点 · S3 Pro · Drama 3 | 声音模型, 语音引擎 |
| Model usage unit | **令牌** | token |
| Login proof (player or admin) | **凭据** | 令牌 |

## Changes made in 24b-7d
| Where | Was | Now |
|---|---|---|
| 系统状态 section | UNKNOWN | 结果未知的调用 (hover says what it means) |
| 系统状态 cleanup table | 阶段 phase · 语句组 sub · 表 table · 错误类 errorName · 信息形状 messageShape | 阶段 · 语句组 · 数据表 · 错误类型 · 信息形状 |
| 系统状态 prices | `1.32 µ$ / 令牌`, 列头「微美元 / 单位」 | `$1.32 / 百万令牌`, column 「价格」, exact stored value on hover |
| 总览 warning | N 个 UNKNOWN 调用 | N 次结果未确认的调用 |
| 消耗表 | 按用户 | 按玩家类型 |
| 消耗表, 1–48 小时 · 按模型, a call on a player's own key | $0.00 | 不适用 (hover: 用玩家自己的 Key 调用，不从站点扣费) |
| 声音 / 预演 | 先填音色 referenceId | 先填音色编号 |
| 预演 failed row, 对比 | `…（CODE）` | the sentence; code on hover + 复制代码 |
| 测试对话 failed reply | 回复失败 · CODE | 这条回复没有成功：sentence; code on hover + 复制代码 |
| 预演 detail | `状态：…：CODE · <预演 id>` | the sentence; no id in the text |
| 兑换截止, 设定生日 | native date input | the one date field (YYYY-MM-DD, calendar popover, 7 / 30 / 90 天 / 不限 on 兑换截止) |
| 积分发放, 邀请与额度, 总览 | plain counts | counts with thousands separators |

## Part 39
| Where | Words |
|---|---|
| 共创收件箱, a relation note | 加入：<组合名> · 新建组合 · 整理 · 采纳 · 不采纳 · 不计入 / 计入 (a story goes into the 草稿; nothing reaches players until 发布) |
| second view of the inbox | 玩家眼中的关系 (columns 谁对谁 · 评分数 · 平均 · 分布（0–5 星） · 现在的设定) |

## Part 37a-3
| Where | Words |
|---|---|
| 多轮预演 setup, the toggle beside 带关系与故事 | 评估说话方式 (hover: what the judge reads; each column costs one more judge call, already in the total) |
| 多轮预演 counts, three new rows (only in a run that asked for them) | 说了自己的事 (note: 自己的生活或看法) · 主动起话题 (起了话题或转了话题) · 情绪起伏 (情绪露在用词里). Shown as `n / replies`; 等待 while the judge is out, 未确认 when its result is not known, 未得出 when its answer did not hold |
| 多轮预演 counts, 以问句结尾 | note 「目标：约三条里不超过一条」; a column above 1 in 3 reads 偏多 |

## Part 42 — 广播
| Where | Words |
|---|---|
| 玩家 → 广播 | 角色 · 文字 · 语音（可选） · 时间 · 发送 / 定时发送 · 保存修改 · 广播记录 |
| status in the list | 已定时 · 发送中 x% · 已发送 · 已取消 (counts of 玩家, never a player); under the names, the text that was written, one line per bubble. The export has no text |
| voice | 生成 (the cost is on the button, a second click pays) · 上传 WAV · 试听 · 清除 |
| the one irreversible step | 发送 asks in place: 「将由 N 个角色，向 M 位注册玩家各发送一条消息 … 发出后不能撤回。」 Everything else explains itself on hover only. |

The send time is typed, asked back and listed in Los Angeles time (rule 7). A scheduled broadcast can be 修改 or 取消 until it starts.
With a voice the player gets one voice bubble (its words behind 转文字); without, one text bubble per line.

## Part 44
| Where | Words |
|---|---|
| 共创收件箱 → 题目 | 全选 · 已选 N 条 · 上线 · 下线 (online status only; the wording text is never touched). Bulk 上线 / 下线 can be undone, so there is no explanation line: hover tips only. A wording that did not switch is named: 「N 条没有上线：「…」」 / 「N 条没有下线：「…」」. |
| 共创收件箱 → 题目, the owner only | **批量导入** opens in the page: 角色 (内容里写的角色, or one character) · 文件 · 导入后 (未启用 / 已启用) · 粘贴 JSON 或文字 (the two forms are its hover tip) · 预览 · 导入 N 条. The preview has 可以导入 / 不能导入 per character and lists each refused wording with one reason: 找不到这个角色 · 不是选中的角色 · 没有这个主题 (also 他会怎么回 and the old 他的口头禅: they have no 题目) · 超过 80 个字或有特殊字符 · 没有 {name} · 写了名字或他 / 她 · 已经有这一条 · 这个主题已满 60 条. In a character: **全部下线**, and the danger zone **清空题目** (type the name, then 按住 1.5 秒清空题目; note 「删除后不能恢复。已写的纸条不受影响。」). |
| 多轮预演 result tables | 对话 and 统计 scroll sideways inside the result panel; the 玩家 column (the row labels in 统计) stays on the left. No new words. |

## Part 37b — 说话档案
| Where | Words |
|---|---|
| 角色工作台, a section after 资料改动 | **说话档案** · 核心卡 (说话习惯 · 幽默方式 · 绝不会说的话 · 回复长短) · 说话样本 grouped by 日常闲聊 · 调侃 · 抱怨 · 安慰 · 吵架 · 分享日常 · 内部梗 · 认真 (count `x/6`) and **未分类** (an old sample whose situation is not one of the eight: it is never rewritten until the owner moves it) · 保存核心卡 · 删除 · 移到… |
| the adopt box (共创收件箱 → 「+ 加入说话档案」, ⭐ in 多轮预演, ⭐ in 测试对话) | 加入说话档案 · 去向: 说话样本 / 核心卡 · 栏目 · 情境（x/6） · 玩家说 · 保存到草稿 (hover: 只存进草稿，发布后玩家才看得到) |
| refusals | 这一栏最多 300 字，请先精简现有内容。 · 这个情境已有 6 条样本，请先删掉一条。 · 这句话和别的角色太像了，不能保存。 (names the other character and the line) · a close line: 「和别的角色有点接近」, the button becomes 仍然保存 |
| 多轮预演 | third column 「新+档案」 beside 旧 and 新 (model·新+档案); rail group 「说话档案 · 八个情境」 (the eight built-in scripts, four turns each: 日常 · 调侃 · 抱怨 · 安慰 · 吵架 · 分享日常 · 内部梗 · 认真); ⭐ on a character line |

Everything here goes into the 草稿; **正式版本** changes only with 发布. There are no explanation lines (hover tips only: nothing in this Part is irreversible, because the 草稿 and 版本历史 are the review and the rollback). The word 「现行」 is not used.

### Part 37b follow-up — 回复写法
系统 → 模型与价格 → 回复写法: three options **旧写法 · 新写法 · 新+档案** (the pill says 当前：新+档案); owner only, one confirmation as before. Nothing else changes.

## Part 47
| Where | Words |
|---|---|
| 共创收件箱, a 「一天」 answer | group 「一天的安排」; each part is labelled 「{名字}的一天都会干什么？ · 早上 / 中午 / 下午 / 晚上 / 深夜 / 一整天的故事」 |
| 共创收件箱 → 加入草稿 on a part | target 「{名字} · 一天的安排 · 早上」; one box with that part of the 草稿 (the note goes on its own line); 保存草稿; nothing reaches players until 发布 |
| 角色工作台 → 说话档案 | new block 一天的安排: 早上 · 中午 · 下午 · 晚上 · 深夜 · 一整天的故事, counters x / 300 (x / 800), button 保存一天的安排 |
| errors | 「这一栏太长了，请先精简（早上到深夜每栏最多 300 字，一整天的故事最多 800 字）。」 (`PROFILE_DAILY_TOO_LONG`) · 「一天的安排现有的结构无法自动改写。…」 (`PROFILE_DAILY_SHAPE_UNSUPPORTED`) · 「一天的安排只能写早上、中午、下午、晚上、深夜和一整天的故事，每一栏不能超过字数上限。」 (`INVALID_DAILY_LIFE`) |
| 共创收件箱 → 改写后加入草稿, the field of a free note | 人设 · 性格底色, 说话风格 · 口头禅, **幽默方式**, **绝不会说的话**, 对话方式, 对话示例, **公开资料**, 兴趣话题, 雷点 · 边界, 性格层次, 身边的人. 对话示例 and 公开资料: the note is an entry of its own. 边界 with named parts: one box per part, labelled with the part's name |
| the same box, over a limit (said as it happens, and 保存草稿 refuses) | 核心卡 fields and 对话示例: the 说话档案 refusals · 「公开资料每条只写一行，最多 30 字，请先精简。」 (`ADOPT_FACT_INVALID`) · 「公开资料最多 5 条，请先删掉一条。」 (`ADOPT_FACTS_FULL`) · 「边界的每一项最多 2000 字，请先精简。」 (`ADOPT_PART_TOO_LONG`) |
| the same box for a 「他的近况」 note | target 「{名字} · **近期动态**」, first in the field select; one box for the NEW item, dated today on the character's calendar; the stored items stay as they are. Nothing stays of it (不留) until a line is written in the 角色工作台. 「近期动态每条只写一行，最多 50 字，请先精简。」 (`ADOPT_NEWS_INVALID`) · 「近期动态最多 8 条，请先在角色工作台删掉一条。」 (`ADOPT_NEWS_FULL`) |
| the same box, too close to another character | every field is compared, not only the 说话档案 ones: 「这句话和别的角色太像了，不能保存。」 · 「和别的角色有点接近：… 再点一次保存草稿才会存。」 |
| 共创收件箱 → 世界背景 | chips 全部角色 · 世界背景 n; filters 全部 · 新 · 已处理 · 已归档 · 只看星标; search 「搜索玩家写的内容或备注」; a card: 世界背景 · 玩家#xxxx · time · state. Buttons: 复制 · 采纳 · 采用 +N · + 加入草稿 · 不采纳 · 标为已处理 · 撤销标记 · 取消采用; the draft box 「世界背景 · 草稿」 with 撤回 · 保存草稿 (nothing reaches players until 发布). No explanation lines. |
| 关系与故事 → 他看到的 | when the view is over the cap: 「放不下，已舍去：梗 n · 听说的故事 n · 组合故事 n · 亲历的故事 n · 称呼与相处 n」 (only the parts that were left out; nothing when the view fits) |

## Part 37c-1 — 网络梗
| Where | Words |
|---|---|
| 角色 → **网络梗** (new page, after 共创收件箱; the owner or cast.read sees it, cast.edit switches) | 搜索 · 年份 · 标签 · 状态 (全部 · 已开启 · 已关闭) · columns 词 · 释义 · 年份 · 标签 · 开关 · status line `共 1,806 条 · 已开启 N 条` · 开启所选 / 关闭所选 for the ticked rows · 上一页 / 下一页 · `第 x / y 页 · 符合 n 条（每页 50 条）`. An entry's switch reads 已开启 / 已关闭. No explanation line: the search box has a hover tip (词、释义和标签都会被搜到). |
| 角色工作台 → 说话档案 → **网络梗** | 默认档位 (**会用** · **只懂** · **不碰**) · 单条设置 (词 + 档位, 添加 · 删除) · 保存网络梗档位 (hover: 只存进草稿，发布后玩家才看得到). The three levels: 会用 = 听得懂，也可能自己用 · 只懂 = 听得懂，自己不用 · 不碰 = 听得懂，自己不用，也不跟着玩 (hover only). A character nobody set up is 只懂. |
| 多轮预演 | fourth column 「新+档案+梗」 beside 旧 · 新 · 新+档案; rail group 「网络梗 · 四个场景」 (日常 · 职场 · 出游 · 情绪); two rows in 统计, only in a run that has the column: **命中的梗** (按回复累计) · **给出释义** (每条回复最多 3 条), 「—」 for the other columns |
| 系统 → 模型与价格 → 回复写法 | four options **旧写法 · 新写法 · 新+档案 · 新+档案+梗** (the pill says 当前：新+档案+梗); owner only |
| refusals | 词库里没有这个词，请核对后再添加（要和词库里的原词一样）。 · 单条设置最多 200 条。 · 词库里没有这一条，请刷新后再试。 |

Player pages: one line on the terms page (the license notice and its link); nothing else.

### Part 37c-1 follow-up — 默认关闭
网络梗: 状态 gains **默认关闭** (the common words that ship switched off); each such row has a 默认关闭 badge (hover: 常用词，默认不会触发；可以手动开启); the status line adds `默认关闭 N 条`. No explanation line.

## Part 55 — 采纳
| Where | Words |
|---|---|
| 共创收件箱, every answer | **采纳** (writes into the character's 草稿 at once; nothing reaches players until 发布). 采纳全部（N） on a card with several answers; **采纳所选** in the bulk bar. |
| 共创收件箱 → 投稿, while notes are ticked (in the place of the filter line) | **已选 N 条** · **全选 / 取消全选** · 归档所选 · 已处理 · 采纳所选 · the one solid button **AI 整理入卡 · 1 次付费调用**, then **确认付费 · 1 次**. Off, with the reason on hover: 只能选同一个角色的投稿 · 留言条、关系与故事不能整理入卡 · 一次最多 20 条 · 选中的都已经采用了 · 这个角色正在整理 |
| 共创收件箱 → **整理台 N** (N = characters with one open) | a chip per character with its number of notes · **N 处矛盾没核对** · 放弃 · 保存 · **写进角色草稿** (hover: 写进草稿，发布后玩家才看得到) · columns 栏目 · 现在 · 整理后 · marks **新增** and **矛盾** · an empty 现在: 还没有 · 和现在写的矛盾，核对后才能保存 + **已核对** · **撤回 / 放回** · a list **没有用上 N**, each with its reason · nothing open: 没有待整理的内容。 Words that are not marked were changed: 「这里只能改标出来的字，别的内容请到角色工作台改。」 |
| 整理台, what it says afterwards | 保存: 「已保存，用到的投稿标为已采用。角色草稿还没有改。」 · 写进角色草稿: 「已写进<名字>的草稿 N，还没有发布」 with the link **去角色工作台发布 →** · 放弃 asks in place: 「放弃后，整理出来的内容和改过的字都会丢掉；保存时标为已采用的投稿会取消采用，已经发的积分不收回。」 · a failed run: its sentence, 复制代码 and **重试 · 1 次付费调用**; a run whose end is unknown has no 重试 |
| status line after an adoption | 已采纳 N 条，写进草稿，玩家的积分已发。尚未发布：请到角色工作台或关系与故事里整理后发布。 |
| what could not be adopted | A box 「有 N 条没有采纳」 with one line per item: 「玩家#xxxx · 角色 · 第 N 条：sentence」 (the anonymous code only). Sentences: 这一栏最多 300 字，请先精简现有内容。 · 这个情境已有 6 条样本，请先删掉一条。 · 「<栏目>」在草稿和正式版本里都改过，请先在角色工作台里核对。 · 留言条没有采纳；看完用「标为已处理」收起。 |
| a save against a draft that moved on | merged without a word when no field was changed on both sides; otherwise 「<栏目>」在别处也改过，不能自动合并。请重新载入，核对这一栏后再保存。 (关系与故事: 「<组合/故事/世界背景…>」在别处也改过，不能自动合并。你写的内容都还在下面。) |
| the list | opens on **新**; an adopted, processed or archived card leaves it (and is found under 已处理 / 已归档 / 全部). |

## Part 57 — 导出
| Where | Words |
|---|---|
| every page that shows data, top right of the title row | one button **导出** (hover: 把这一页的数据导出为 CSV 或 Excel 文件。) |
| the dialog | 内容 (only when the page has more than one table: e.g. 对话消息 · 失败的回复 · 调用记录 · 分享链接) · 格式 (**Excel（.xlsx）** · **CSV**) · 表格 (CSV only) · 范围 (开始日期 至 结束日期, Los Angeles days, empty = 不限; or 7 天 · 30 天 · 90 天 on 总览 and 消耗表) · the page's own filters (回复写法 · 模型 · 状态 · 玩家 · 供应商) · 取消 · 导出 (while saving: 导出中 2 / 3) |
| after | 已导出 N 行。 / 已导出 N 行，分成 M 个文件。 |
| refusal | 这次导出的行数太多，请缩小日期范围，或加上筛选。 (`EXPORT_TOO_LARGE`) |
| tables | 每条消息 · 按对话汇总 · 失败的回复 · 模型调用 · 外部调用 · 向量调用 · 结果未知的调用 · 每日统计 · 每小时 · 消耗明细 · 按玩家类型 · 批次 · 邀请码 · 额度 · 预演轮次 · 对话 · 评分. A CSV file name carries an ASCII word for its table (`messages`, `summary`, `hourly` …). No explanation line: hover tips only. |

## Part 59 — never lose an edit, per-item handling, offline characters
| Where | Words |
|---|---|
| the connection line (floats over the page, top right) | **保存没完成，修改都还在，验证或重新登录后会自动再存一次** (a save was interrupted) · 连接中断，修改都还在，验证或重新登录后会自动继续 (a read was) · button **验证 / 重新登录** (opens the console in a popup; the page stays where it is) · Part 60: a page whose load timed out or lost the connection is named: **「共创收件箱」没能加载：连接超时或中断，修改都还在** (the page's name only, never an id) with the button **重试** · a first sign-in request that timed out: 连接超时，请再试一次。 |
| a kept buffer, at the top of its editor | 这个浏览器里留着 YYYY-MM-DD HH:mm 没保存的修改（N 处）· **恢复未保存的修改** · 放弃这些修改 |
| 共创收件箱, a card in 新 that is partly handled | chip **已处理 x/n** (n = its answers, plus the players' reason of a two-person note) |
| 共创收件箱, one answer | 复制 · 采纳 · **不采纳** · **标为已处理** · after: 已采用 / 不采纳 / 已复制 / 已处理 + 撤销标记 |
| 共创收件箱, the whole card | **整条标为已处理** (was 标为已处理): it moves to 已处理 at once, whatever its count. 已处理 is sorted by when it was processed, newest first. |
| a two-person relation note | 理由 (the players' words, read only) · 关系注解 (the box, the owner may edit) · **采纳为关系注解** · 不采纳 · 标为已处理 · 撤销标记; badge 已采纳为关系注解. 采纳 (the story) and the reason never change each other. |
| 关系与故事, a pair | 关系注解 (a box under the two directions; it goes into both characters' 名片) |
| 角色工作台 rail, the red dot and its count (new notes about that character) | a link, hover **N 条新投稿 · 去共创收件箱处理**: it opens 共创收件箱 → 投稿 on that character, 新. Opening the character leaves it; it goes when that character has none left in 新. |
| offline characters | **显示未上线** (角色工作台 rail: 未上线 on the narrow rail; 共创收件箱 filter chip, where a picked character's own notes show either way; 关系与故事 title row). Off by default. |
| 关系与故事, versions | one button **版本** in the title row; it opens a panel over the page (draft number, version list with 恢复此版本, 从旧资料导入, 导出文件). Nothing about versions sits above the content. |
## Part 37c-1b — 网络梗: 词库 and 待审
| Where | Words |
|---|---|
| the head line | 共 N 条 · 已开启 N 条 · 待审 N 条 (the 待审 count is amber when above 0) |
| the two views | **词库** · **待审** |
| 状态 filter | 全部 · 已开启 · 已关闭 · 默认关闭（N） · 已删除（N） |
| the title row | 上传导入 · **添加词条** (the one solid button) · 导出 |
| a row | 词 (badges 默认关闭, 已改) · 释义 · 年份 · 标签 · 分类 · 来源 (自带 / 手动 / 上传 / 梗雷达 / 玩家聊天) · 开关 · 编辑 · 删除 (in 已删除: 恢复) |
| the one explaining sentence | 永久删除: 「X」是你自己添加的，删除后无法找回。 / 所选 N 条里有 M 条是你自己添加的，删除后无法找回；其余的会进入「已删除」，可以恢复。 Everything else is a hover tip. |
| the preview of an upload | 共 N 行 · 可放入待审 N 行 · 不能导入 N 行 · 没有变化 N 行 · 已在待审 N 行; each row: 新词 · 已有，通过后更新 · **曾删除** · 没有变化 · 已在待审 · 不能导入 + the reason (词是空的 · 释义是空的 · 词超过 40 个字 · 词不到 2 个字 · 释义超过 200 个字 · 分类不在可选的五个里 · 这个词在文件里出现了不止一次) |
| 待审 | 建议 / 新 / 现有 side by side; **通过** (hover: 加入词库并开启) · **不要** (hover: 丢掉它；以后自动来源不会再推荐这个词) · 通过所选 · 不要所选 |
| toasts | 已添加 · 已保存 · 已恢复原文 · 已删除 · 已恢复 · 已放入待审 N 条 · 已通过 · 已通过 N 条 · 已不要 |

## Changes made in 24b-7f (explanations out of the page)
| Page | Sentence | Now |
|---|---|---|
| 测试对话 | 只显示匿名编号（角色名-四位编号；群聊是群聊-四位编号-群号）。不显示邮箱、昵称或账号；… 仍以匿名编号保留 180 天。 | tip of the page title (`toolbar` `titleTip`) |
| 模型与价格 · 审核模型 | 只影响此后发送的消息。 | tip of the heading 审核模型 (the switch's confirm says it too); only the reason a reader cannot switch stays |
| 模型与价格 · 语音模型 | 只影响此后的语音；已生成的语音不变。 | tip of the heading 语音模型 (the switch's confirm says it too); only the reason a reader cannot switch (只读：仅主管理员可切换语音模型。) stays |
| 积分发放 · 按规则批量补点 | 普通注册玩家补到 100 点；每日补充的玩家加 7 天的量，不超过上限。只补不扣，不限量的玩家不变。 | tip of the heading 按规则批量补点 (its danger zone keeps its note and confirm: the field says 输入「补点」; until it is typed the button and its hover tip both say 输入「补点」后才能按, then 按住 1.5 秒批量补点) |
| 积分发放 · 共创积分 | 玩家写共创留言得到的点数（and the older tip 写给制作组的留言不算） | one tip on the heading 共创积分 |
| 角色工作台 · 身份与展示 · 头像 | PNG、JPEG 或 WebP，不超过 2 MB。浏览器先居中裁成正方形，再缩到 512 px 上传。 / 资料里的头像文件：… | tip of the 上传头像 button |
| 系统状态 · 清理与开关 | 网络类失败会自动重试几次；仍失败或数据本身无法清除的列为“无法清除”，不再自动重试。把这张表交给开发，修复后点“重试清除”。（Part 66b） | tip of the heading while a cleanup fails |
| 我的账号 | 你已可以管理。绑定邮箱仅用于以后方便登录，也可以稍后再做。 | 你已可以管理。 + tip of the email field (the reason the mail service is not ready stays) |
| 关系与故事 | 别的角色只知道这些 · 自称、别人可以怎么叫他…… · 谁怎么叫谁，按顺序 | tips of the card title and of each list's label |

Left as they are (named): the sentences beside irreversible operations (the danger zones, 立即删除 of a closed account's chat, the cast
import's confirm step, 发布's reasons and consent line); empty states, errors, statuses and the reason a control is off; **labels that
carry a short explanation of their own** (e.g. 关系与故事's 「名字 · 第一个是对外的」, 「谁知道 · 自动算，点一下改，橙框是手动」): they are
labels, and this part does not reword labels.

## Part 24b-8 — 导入文件 (合并) and 草稿记录
| Where | Words |
|---|---|
| 关系与故事 → 导入文件 (inline panel) | steps 选择文件 · 预览 · 处理冲突 · 合并到草稿 (整份替换 has three: 选择文件 · 预览 · 整份替换) · 选择文件 / 重新选择 / 再导入一份 · 关闭 · badges 合并 / 整份替换 (+ 来自草稿 #N · 旧格式文件 · 没有来源草稿 · 草稿 #N 已不在记录里 · 草稿 #N 对不上) · 现在的草稿 #N · 新建角色草稿 N |
| the summary | 合并的结果 / 替换的结果 · 种类 · 新增 · 改动 · 移除 (a row opens its names below: 新增 N …, 改动 N …, 移除 N …) |
| conflicts | 冲突 · `N 处，还有 M 处没选` / `N 处，都选好了` · 全部用草稿 · 全部用文件 (only what is still open) · a row: `角色 · 瓜瓜 · 一句话`, its state 待选 / 草稿 / 文件 · opened: 草稿 and 文件 side by side, 用草稿 / 用文件; the value both sides started from is on hover (`导出时：…`). The words 三方合并 and base are never shown |
| the one solid button | 合并到草稿 (整份替换: 整份替换草稿, then an inline 取消 / 确认替换). Off, with the reason as its hover tip: 还有 N 处冲突没有选 · 合并后的草稿还有问题，先解决上面的问题 · 先解决上面的问题 · 没有改动 · 先保存草稿，或放弃没保存的修改 |
| 整份替换 (irreversible-ish: the explanation is allowed here, `data-irreversible`) | 会被移除 N · 会被覆盖 N (names, never ids) and one reason sentence per case (旧格式文件 / 没有来源草稿 / 草稿 #N 已不在记录里 / 草稿 #N 对不上), then 「将移除 N 项、覆盖 M 项。要回到现在这一稿，可以在草稿记录里恢复。」 |
| problems | `N 个问题：合并后的草稿过不了，请改文件或换一边` · `N 个问题，必须先改文件` · `N 个问题不影响导入，但发布前要处理` · `N 条提醒`, grouped by the character they are about (the existing located-error style) |
| after | 已合并 / 已替换 / 没有改动 · 草稿 #N |
| 关系与故事 → 草稿记录 (a fold) | columns 草稿 · 时间 · 保存者 · 改动; the line of a row: `改了 N 处：角色 2 · 评分 1 …`, `导入文件 · …`, `恢复到 #N · …`, `起点（这之前的改动没有记录）`; 当前 · 恢复到这一稿 (asks in the row: 「把草稿 #N 的内容保存为草稿 #M（不发布）」, 取消 / 确认恢复); an opened row: 新增 / 改动 / 移除 + `角色 · 瓜瓜` and each changed field before → after; while it is read a skeleton, after a failed read only 草稿记录没有读取成功。 with 重试 |
| errors | CAST_CONFLICTS_UNRESOLVED · CAST_RESOLUTION_UNKNOWN · CAST_REVISION_NOT_FOUND have sentences in `error-sentences.ts` |

Nothing here publishes; the 草稿 and its history are the review and the way back.

## 重新开始
| Where | Words |
|---|---|
| 系统状态 → 回复结束 below it | a section **重新开始（最近 7 天）**, tip: 玩家每天对每个角色点了几次重新开始。只含次数，不含玩家信息和内容。 · table 日期（UTC） · 角色 · 次数 · empty: 最近 7 天没有记录。 |
| 系统状态 → 回复结束 | a reply a reset ended shows the code `RESET_BY_PLAYER` with the sentence 玩家点了重新开始，这条回复被结束。 (kind 玩家取消) |
| 对话回看 (and the 对话消息 export) | the reset is a marker line: speaker **重新开始**, text `（重新开始 · 经纪人）` (or 妈妈 / 爸爸), at the time of the reset. The hidden input of her opening line is not a line. An archived transcript keeps the marker as a player line with that exact text (the archive has three speakers only) and reads it back as the marker. |


## 未确认的调用: calls made in the console
| Where | Words |
|---|---|
| 系统状态 → 未确认的调用, the 阶段 cell | a call made in the console names where it was made before its stage: **单次预演 · 文字初稿**, **审核对比 · 文字审核**, **多轮预演 · 评判** (stage **评判** is the 多轮预演 judge). A player's reply shows the stage alone (文字初稿 · 文字审核 · 语音). No new column: the same short code, 核对, 账单金额 and 已按账单核对 as a player's call; 错误码 is the cause noted when the call went unknown (`CONSOLE_LEASE_EXPIRED` when its lease ran out mid-call), else NOT_RECORDED |
| a console call on the owner's own key (Claude / GPT) | not listed: it holds no budget and has no bill to check |
| the 阶段 cell, a call of the paid-call executors | **配音 / 试听 · 语音** (欢迎词 / 结尾 生成, 单次预演 试听, 多轮预演 配音), **改写这句 · 文字** (按反馈重录), **共创整理 · 文字** (共创收件箱 整理), **AI 整理入卡 · 文字** (共创 notes sorted into one character's profile), **题目生成 · 文字** (共创收件箱 → 题目, 生成 / 全部生成). 错误码 is the cause the call itself kept when it went unknown. The same 核对 and 已按账单核对; no running slot is involved |
| a co-creation call (共创整理, AI 整理入卡, 题目生成) | the 模型 cell shows **—**: the row carries only where, provider, stage, time, the held amount and the code; never a player, a submission or what was written |
| 欢迎词 / 结尾 生成, 试听, 配音, 按反馈重录, 整理, AI 整理入卡 and 生成, the same request again after the owner settled its call | 「这次调用已由管理员按账单核对，没有结果，也不会重发。」 (`PAID_CALL_RECONCILED`), whatever the cause the call went unknown with. The slot of a 欢迎词 / 结尾 call or a 按反馈重录 says the same on hover. It never says that nothing was charged: the settled amount is in the action's own answer |
| 已按账单核对, a console call (runner or executor) the shared budget has no entry for | up to 10 minutes after the call, whatever the amount: 「这次调用刚刚发生，请 10 分钟后再核对。」 (`UNKNOWN_CALL_TOO_RECENT`; its reserve may still arrive). After that, any amount but 0: 「这次调用没有到达供应商，只能按 0 核对。」 (`UNKNOWN_CALL_NOT_SENT`; nothing was reserved there, so the provider was never called). 0 settles it |
| 已按账单核对, a player's call the shared budget has no entry for | settled as usual, from 0 to the held amount: the budget lost its record, and the provider may have been called |
| 已按账单核对, when the budget cannot be read | nothing is settled (`BUDGET_UNAVAILABLE`) |
| 按反馈重录, a slot whose text call ended unconfirmed (hover on 结果未确认; money stays held until the owner checks the bill) | 「DeepSeek 服务出错，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_UNAVAILABLE`) · 「DeepSeek 鉴权失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_AUTH_FAILED`) · 「DeepSeek 余额不足，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_BALANCE_REQUIRED`) · 「DeepSeek 限流，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_RATE_LIMITED`) · 「DeepSeek 服务过载，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_OVERLOADED`) · 「DeepSeek 拒绝了请求，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_REQUEST_REJECTED`) · 「DeepSeek 返回异常状态，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_UNEXPECTED_STATUS`) · 「DeepSeek 不支持当前地区，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_REGION_UNSUPPORTED`) · 「未配置 DeepSeek 密钥，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`DEEPSEEK_KEY_MISSING`) · 「DeepSeek 密钥无效，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`INVALID_DEEPSEEK_KEY`) · 「无法连接供应商，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`PROVIDER_CONNECT_FAILED`) · 「供应商返回的文字结果无效，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`INVALID_TEXT_RESPONSE`) · 「供应商返回的文字结果过大，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`TEXT_RESPONSE_TOO_LARGE`) · 「文字调用被取消，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`TEXT_REQUEST_ABORTED`) · 「调用已被取消，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_PROVIDER_ABORTED`) · 「此环境未开启外部调用，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_PROVIDER_LIVE_OPT_IN_REQUIRED`) · 「生成会话已关闭，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`GENERATION_SESSION_CLOSED`) · 「生成服务版本不支持此操作，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_GENERATION_ROUTE_MISSING`) · 「生成服务回调失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_GENERATION_CALLBACK_FAILED`) · 「生成服务调用失败，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`GENERATION_SERVICE_FAILED`) · 「供应商返回的内容与请求不一致，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_PROVIDER_WIRE_MISMATCH`) · 「供应商返回的用量异常，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`WEB_PROVIDER_USAGE_MISMATCH`) · 「服务重启时调用中断，结果未确认，不会重发；预留的金额保留，直到主管理员按账单核对。」 (`SPEECH_RESTARTED`) |
| 按反馈重录, a slot whose text call was released before reserving (hover on 未生成; nothing was sent or charged) | 「共用预算已用完，没有发起调用，不会扣费。」 (`WEB_SHARED_BUDGET_EXHAUSTED`) · 「预算服务正在退避，没有发起调用，不会扣费。」 (`WEB_BUDGET_BACKOFF`) · 「暂时联系不上预算服务，没有发起调用，不会扣费。」 (`WEB_BUDGET_UNAVAILABLE`) |

## 自然度新版 (实验)
| Where | Words |
|---|---|
| 系统 → 模型与价格, its own card below 回复写法 | one switch for the whole natural path, the lighter guard and the new prompt layout together (not only the review): heading **自然度新版 (实验) · 轻审核 + 新提示词布局** (hover: 切换整条自然路径：更轻的审核，加上新的提示词布局。只影响此后发送的消息。; an administrator who cannot switch it reads the first sentence only) · pill **关闭** / **已生效** / **未生效** · two options **关闭 · 开启** · the rule next to it, a reason and not an explanation: 仅「新+档案」「新+档案+梗」时生效 (`data-reason`). The pill says 已生效 only when the switch is on and 回复写法 is one of those two |
| the confirmation (in place, once, in both directions) | 自然度新版 (实验)：关闭 → 开启。只影响此后发送的消息，已在生成的回复不变。 · 确认开启 / 确认关闭 · toast 已开启自然度新版 / 已关闭自然度新版 |
| an administrator who is not the owner | the card is shown read-only: both options are disabled and the rule line starts 只读：只有主管理员可以切换 · |
| 多轮预演, the options row | a third option **自然度新版** (hover: 只对「新+档案」「新+档案+梗」列生效；这一次运行的这些列都用新版。): one option per run, off by default, disabled unless a 新+档案 or 新+档案+梗 column is ticked; a run that used it shows 自然度新版 beside its title. It does not read the live switch |
| the action log (stored row, no new words) | action `natural-writer-set`, target `off>on` / `on>off`; no player data |
| errors | 「这个站点的自然度新版设置表与程序不一致，请联系主管理员。」 (`WEB_NATURAL_WRITER_SCHEMA_MISMATCH`) · 「自然度新版只对「新+档案」「新+档案+梗」列生效，请先选这两种列。」 (`REHEARSAL_NATURAL_NEEDS_PROFILE`) |

When it is on, requests for 新+档案 and 新+档案+梗 carry one extra field (`naturalWriter`), and a 新+档案 request also carries only the cast items this reply selects (as 新+档案+梗 always did). The draft keeps its two messages but lays them out for a stable prefix: the system message is the site-wide rules first (with the notes `prompts/v8/natural-layout.md` and `natural-cast-layout.md` and the cast's world), then her own settings from the least to the most often edited (seed note, the cast's name cards and relations, a roster card only for a teammate the cast does not hold, her names, the author canon, the persona, the 核心卡); the user JSON is the context and history, then what this turn decides (the selected cast items, picked examples, memes, batch note, the words that go with today's birthdays and calendar days, recent purposes, `todayContext`, the clock; so a birthday never changes the system message). Its rules, its Gemini and Grok addenda and the heads over the 核心卡 and the picked examples are the natural path's own files, and a quoted bubble names its author (`docs/status/natural-writer.md`). Its own pin is `WRITER_NATURAL_LAYOUT_SHA256`. The second pass is checked by the lighter guard (`prompts/v8/natural-guard.md`, eleven reasons, its own pin `WRITER_NATURAL_GUARD_SHA256`). With the switch off, requests, prompts, writer pins and the protocol digest are byte-identical to before.

## 多轮预演 的 温度列
| Where | Words |
|---|---|
| 多轮预演 setup, one row under the column boxes | **温度列** (a list of the 新 columns that can take one: DeepSeek, Gemini and Grok on 新, 新+档案 or 新+档案+梗, as set up here) · **温度** (hover: 只改这一列初稿的温度，审核和线上回复不变), a number with the placeholder 如 1.1 · **加一列** |
| beside 加一列, the reason it is off (`data-reason`) | the range the chosen model takes (`0.5–1.5` DeepSeek, `0.5–1` Gemini and Grok) while the value is empty or outside it · 已经加过 · 最多 32 列 |
| the added columns | a chip per column, **DeepSeek·新·温度 1.1 ×** (a click removes it; its spoken name is 删除 …). The same name heads that column's results, in the tables and in the exports |
| errors | 「温度超出这个模型可填的范围，请改一下温度列。」 (`REHEARSAL_TEMPERATURE_INVALID`) |

A column without a temperature is sent as before, with no new field. A column with one freezes it in its column key and in each of its requests (`draftTemperature`); only the plain draft is sampled at it, the second pass takes none. Its policy hash names the value, so a generation Worker that does not know the field refuses and sends nothing. Replies to players never carry it. 旧 and the Claude and GPT drafts send no temperature, so they have no such column.

## 单次预演 的模型 · 多轮预演 的 配音
| Where | Words |
|---|---|
| 单次预演, the settings row (opened by the summary line), a fourth control after 关系与故事 | label **模型**. The options are the ones 多轮预演 offers for its plain writer (DeepSeek first, the default; Gemini; Grok; Claude and GPT with the model their test key gives, as 「Claude · name」). A model that is not set up here is listed with 「（未配置）」 and cannot be picked. The summary line adds 「模型 Gemini」 only when it is not the default. The control is off when the box holds several lines or an 评测集 is sent: those run the default |
| 单次预演, what the model does and does not do | Every 单次预演 is written in the style players get when it starts: the live 回复写法, plus 自然度新版 where that has a path. The default sends no model. A chosen model is a test: its result cannot be published as proof (the publish gate takes only DeepSeek evidence). Publish also needs the 预演 to be in the style that is live at that moment: changing 回复写法, or switching 自然度新版 on 新+档案 / 新+档案+梗, asks for a new 预演; 网络梗 does not, so 新+档案 and 新+档案+梗 prove each other and switching entries of the 网络梗 library changes nothing. The 发布 list offers only the 预演 the gate can take (the preview read carries `publishProof` for it); when the draft has finished 预演 but none of them can be taken, the reason beside 确认发布此版本 reads 「只有默认模型（DeepSeek）、且写法与线上一致的预演能作为发布证明。」 (with no finished 预演 at all it is still 「尚无匹配当前草稿的成功预演，不能发布。」) |
| 多轮预演, under every finished reply (对话 tab) | the paid button **配音 · 约 $0.000 330** (the cost on the button, the shared paid-button: the first click turns it amber **确认付费 · $0.000 330** with 取消, the second voices that one reply) · while it runs the reply says **配音中…** and every other 配音 is off (hover: 正在配音) · afterwards **播放** (free, replaces the paid button) with **已配音 · 0.9 秒**, and 停止 while it plays |
| 配音, a button that is off (hover, not a line) | 正在读取 · 正在配音 · 你没有预演权限 · 这条回复还没有结果 · 气泡含不能朗读的符号，或太长 · 这条回复暂时读不到价格，刷新后再试 (this reply alone could not be priced; the others keep their prices) · 「读不到这次配音的价格，刷新后再试。」 (`SPEECH_ESTIMATE_FAILED`: the run's price read itself failed, every 配音 of the run says it; it is never 这条回复还没有结果) |
| 配音, a reason that is the same for every reply (one line above the table) | 先填音色编号 · Fish 价格未生效，先到「系统」续期价格 · 线上版本没有可用的音色记录，先新建草稿再配音 (a run on the live version, no open draft, and no record of the revision it was published from) |
| 配音, a call that did not finish (under that reply, with the code on hover and 复制代码) | 「这次调用的结果未确认，不会重发；预留的金额保留，直到管理员按账单核对。」 (`SPEECH_PROVIDER_FAILED`, the cause such a call keeps; a 欢迎词 / 结尾 slot and a 按反馈重录 say the same on hover) · 「这次朗读的结果未确认，不会重发，预算保持预留。」 (`SPEECH_CALL_UNKNOWN`: the button stays, a new click is a new call with its own cost) · 「这条回复已经配过音，可直接播放，不会再收费。」 (`SPEECH_ALREADY_SPOKEN`) · 「这条回复还没有结果，暂不能配音。」 (`SPEECH_REPLY_NOT_READY`) · 「播放失败，可再点播放。」 (`AUDIO_PLAY_FAILED`) |
| errors | 「这个站点的预演模型表与程序不一致，请联系主管理员。」 (`WEB_PREVIEW_DRAFT_MODEL_SCHEMA_MISMATCH`) · `INVALID_PREVIEW_MODEL` · `PREVIEW_MODEL_UNAVAILABLE` (sentences in `error-sentences.ts`) |

A run on the live version has no draft revision of its own: her voice is the open draft's, else the revision her live version was published from (the publication's own record). One 配音 click voices the reply's bubbles in order as one line, in the character's own voice and on her effective voice model (her own choice, else the site switch: S3 Pro or Drama 3). The line is spoken neutral and without a sound cue, because a run keeps only the bubbles' text. The voiced audio is removed with the run (整理预演) and with the character's deletion; the ledger keeps the bill.

## 群聊 (系统 → 模型与价格)
Source: `apps/player-web/src/features/admin/models-view.ts`, `apps/player-web/src/features/admin/error-sentences.ts`.

| Where | Words |
|---|---|
| its own card below 语音模型, only while GROUP_CHAT is on | heading **群聊** (hover, owner: 只影响此后发送的消息。) · pill **当前：×2 · 最多 3 人** · button **保存群聊设置** (the quiet style: the page's one solid button stays 保存) |
| the three fields | **价格倍数** (hover: 一轮按这一轮的私聊价格乘以倍数收一次；自带密钥的玩家只收语音部分。) · **最多发言人数** (hover: 一轮最多几个角色回复；不超过群里能聊天的人数。) · **各人数权重（%）** (hover: 一轮由几个角色回复的概率，合计 100%。) with one field per count, **1 人 … N 人**, and **合计 100%** (**合计 —%** when a weight box is empty; warn colour when it is not 100) |
| a value that cannot be saved (under the fields, the button off) | 价格倍数需要是 0.1–10，最多一位小数。 · 最多发言人数需要是 1–8 的整数。 · 各人数权重需要是整数百分比，合计 100。 |
| the confirmation (in place) | title 确认保存群聊设置 · 将保存以下 N 项修改，只影响此后发送的消息： then one line each, e.g. 价格倍数：×2 → ×2.5 · 最多发言人数：3 → 4 · 各人数权重：45 / 40 / 15 → 50 / 35 / 15 · 确认保存 · toast 已保存群聊设置 |
| an administrator who is not the owner | the fields are disabled, no button, and the reason 只读：仅主管理员可修改群聊设置。 (`data-reason`) |
| a failed read (owner only) | pill 没能读取, the error sentence and 重试 |
| errors | 「群聊设置不符合要求：价格倍数 0.1–10，最多 8 人，各人数权重合计 100。」 (`GROUP_SETTINGS_INVALID`) · a reply skipped because the player spoke again: 「群聊里玩家又发了新消息，还没发出调用的这条回复跳过了。」 (`GROUP_SPEAKER_SKIPPED`) |

## 群聊 (运营 → 测试对话)
Source: `apps/player-web/src/features/admin/conversations-view.ts`, `apps/server/review/web-chat-review.ts`.

| Where | Words |
|---|---|
| a group's row and title | **群聊-四位编号-群号**, e.g. 群聊-K7M2-CF5T9QX |
| who speaks | the character's name (a private chat says 角色) |
| a system line | **系统** · 玩家把 X 踢出了群聊 |

## 群聊 (系统状态 → 回复结束)
| Where | Words |
|---|---|
| the last table of the section, shown whether GROUP_CHAT is on or off (off: the rows are 0) | caption **群聊（今天和最近 24 小时）** · columns 项目 · 今天（UTC） · 最近 24 小时 |
| **群聊轮数** | hover: 玩家在群里发一次话算一轮，按开始时间计。 |
| **1 条回复的轮** · **2 条回复的轮** · **3 条及以上的轮** | hover (the first): 已结束的轮里发布出来的回复数；还在进行或一条都没发布的轮不计入。 |
| **首位后中断：安全** | hover: 第一位的回复因安全原因被改写，后面的人不再接话。 |
| **首位后中断：玩家又发言** | hover: 第一位回复后玩家又发了消息，后面的人不再接话。 A turn whose picked speakers had all answered was not cut |
| **群聊回复失败** · **群聊回复跳过** · **群聊回复结果未知** | hover: 不含结果未知的回复。 · 已排队、还没发出调用，玩家又发了消息。 (`GROUP_SPEAKER_SKIPPED`) · 供应商可能执行过，不会重试。 (`PROVIDER_UNCONFIRMED`) |
| **群聊扣点** · **私聊扣点** | hover (both): 发起时扣的点数，之后退回的不减，和消耗表的「用掉的点数」算法一样。 |

## 公开资料 and 近期动态 (角色工作台 → 身份与展示)
| Where | Words |
|---|---|
| under 设定生日, a list of up to 5 one-line rows, empty by default | label **公开资料** (hover: 大家都知道的事实，最多 5 条，每条 30 字；不写口头禅和说话方式) · button **＋ 添加一条** (off at 5) |
| under 公开资料, a list of up to 8 rows in three columns; empty by default | label **近期动态** (hover: 最近发生的事，最多 8 条，每条 50 字；当天和之后 8 天内角色会知道；8 天后这条去掉，写了留下的话就写进所选的栏目（要替换的原文只出现一次就换掉，否则另加一行，个人资料写成「宠物：养了一只猫」这样）) · columns **日期** (YYYY-MM-DD, with the calendar) · **发生了什么** (50) · **8 天后写进永久设定** (50, or 30 for 公开资料; empty reads 不留) · under a line that stays, the field it goes to (基础人设 · 说话习惯 · 幽默方式 · 绝不会说的话 · 回复长短 · 个人资料 · 公开资料, which is chosen at first) and, when it takes the place of old words, **替换「…」** (shown only; 整理台 writes it) · button **＋ 添加一条** (off at 8) · a row without its date or words cannot be saved |
| 近期动态 in 资料改动, 草稿记录 and 版本历史, after the date and the line | （过期后不留） · （过期后公开资料：「旧」换成「新」） · （过期后公开资料：另加「新」） · （过期后公开资料：找不到唯一的原文「旧」，另加「新」）; the field is named as in the picker, and a line added to 个人资料 is shown with its entry: 另加「宠物：新」, or 另加「其他：新」 when it names none |
| a lasting line the server refuses | 「近期动态留下的话放不进栏目。上限（字）：人设 20000，核心卡 300，个人资料每项 2000，公开资料 5×30。」 (`RECENT_NEWS_FIELD_FULL`) · 「近期动态过期后留下的话和别的角色太像了，不能保存。请换一种说法。」 (`RECENT_NEWS_TOO_CLOSE`) |
| 草稿记录 and 版本历史 | **公开资料** and **近期动态**, the lines one under another (— when there are none) |
| a list the server refuses | the sentence of `INVALID_TEMPLATE` |

## 玩家反馈 (运营)
| Where | Words |
|---|---|
| the page (navigation, title, 导出) | **玩家反馈** (was 语音反馈: a 踩 can be about the words as well as the voice). Title hover: 玩家对角色回复点的赞和踩。踩可以是对语音，也可以是对内容。 |
| the figures, over 7 天 · 30 天 · 90 天 | 赞 · 踩 · 踩 · 语音 · 踩 · 内容; tables 按角色 · 按回复写法 · 按模型 |
| the 踩 table | 时间 · 对话 · 踩的是 (语音 / 内容) · 回复 · 语音 (播放 / 播放中) · 已听 (标为已听 / 已听); an open row: 玩家 · 角色 · 读到 · 目的 · 回复写法 · 模型; empty: 没有符合条件的踩。 |
| the switch above it | 全部 · **未听 N** (hover: 还没听过的全部算在内，不受时间范围影响。): every item not yet 已听, in both views, however old |
