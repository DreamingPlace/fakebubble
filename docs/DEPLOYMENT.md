# 发布门槛

仓库 CI 验证代码并构建网页。打包命令只生成文件；清单里的 `deployable: false` 是打包器写入的固定标记，既不说明线上未部署，也不是上线许可。示例配置的 `PUBLIC_ENABLED`、`EXTERNAL_CALLS` 为关闭状态；不要据此推断线上值。

## 放行顺序

以下是操作员必须执行的发布流程，不是 CI 自动执行的步骤。任一步失败就停，不把后续步骤当作补验。

1. 刷新 `origin/main`。确认本次发布的所有 PR 已合并，且每个合并提交都是 `origin/main` 的祖先。以该 main 提交建立干净检出，用 Node 24.19+（24.x）和 Corepack 安装锁定依赖。
2. 运行 `node scripts/web-cloudflare-operator.ts expected-migrations`。将 inline、R2 两个完整的有序清单与已批准的基线逐项精确比对，包括版本和 SHA-256；不能只比较步数或最后版本。两套清单各 56 步，最后都是 131。**未经 owner 同意不得迁移**；不匹配就停，不用启动 business 来试探能否升级。
3. DSH 在有 WebKit 的 Mac 上依次运行完整检查、玩家构建和全部浏览器检查。三条命令不得并行，前一条通过才执行下一条：

   ```sh
   WEB_TEST_JOBS=4 caffeinate -i pnpm check &&
   caffeinate -i pnpm web:player:build &&
   caffeinate -i pnpm check:web:all -- --jobs 6 --rerun-alone
   ```

   **4 路 Node 测试失败即停止发布。** 不得用串行重跑通过的结果替代。下方的单独重跑规则仅适用于浏览器检查。

4. 在 staging 部署全部四个 Worker。对玩家入口、管理入口和公开 API 做 smoke 检查，并观察两分钟的 Worker 日志；出现异常或检查未通过，不进生产。
5. 记录部署前的生产 business 版本。按 **budget → generation → business → smoke → edge** 发布；`generation` 与 `business` 共享固定提示词与协议摘要（`workers/web-cloudflare/generation.ts`、`docs/status/part-58.md`），若在 `generation` 与 `business` 切换之间回读因网络错误失败，先完成这一对切换（发布 `business`），随后停止，不继续发布 `edge`。business 的 smoke 失败时同样不得继续发布 edge。edge 完成后再次 smoke，并持续观察日志、错误和启动情况。

紧急情况下，只允许将 **business 回滚一次**到本次部署前记录的版本，且**绝不回滚到 Deploy AV 之前的版本**（AV 已安装 `web_groups_schema`、`web_group_events_schema`、`web_group_settings_schema`、`web_group_turns_schema`，见 `apps/server/groups/web-groups-schema.ts`、`web-group-settings.ts`、`web-group-turns-schema.ts`，更旧版本不认识这些表，会因外键拒绝删群/删角/注销并误显示群聊回复）。**回滚前必须先把 `GROUP_CHAT` 设为 `off`** 并等进行中的群聊回复结束（从 AW 回滚到 AV 时同样如此，因 AV 不认识 `web_group_replies_schema`、`apps/server/groups/web-group-replies-schema.ts`，未结算的群聊扣点会按私聊规则结算）。回滚不是撤销迁移；若仍异常，停止操作并交由 owner 决定，不循环回滚或试跑迁移。

## 生产并发变量

只设在 business Worker。「线上变量」是 2026-12-22 由 owner 只读核对的值；「目标值」由 owner 选定，尚未部署，`business.json.example` 使用目标值。

| 变量 | 线上变量 | 目标值 | 未设置时的代码默认值 |
|---|---|---|---|
| `MAX_TEXT_RUNNING` | 30 | 60 | 20 |
| `MAX_AUDIO_RUNNING` | 13 | 14 | 4 |
| `MAX_WAITING_OPERATIONS` | 89 | 400 | 104 |
| `AUDIO_FALLBACK_WAIT_MS` | 未核对 | 15000 | 8000 |

**重新部署会更新已存的限额。** 每个供应商的并发限额另存在数据库 `web_external_budgets.capacity`。部署新变量后，调度器第一次取得协调租约时就把已有的限额行改成当前变量，不需要手工改库；在途调用多于新限额的行等它们结束后再改。核对方法见下文「并发限额对齐」。

未结束的回复上限是前三项之和；达到后新消息返回 `QUEUE_FULL`。排队超过 60 秒的回复会失败（等同一玩家正在进行的回复不算：60 秒从这条回复能开始时算起，仍受 5 分钟总时限），所以等待名额不是越大越好。`MAX_TEXT_RUNNING` 的代码上限是 64，超出则拒绝启动。`MAX_AUDIO_RUNNING` 应低于 Fish 账户的并发上限（owner 确认为 15）。

改仓库不会改生产：生产值来自私有部署配置。部署配置若漏掉某个变量，不会报错，而是退回代码默认值（`config/web-concurrency.ts`）。改动时同步更新本表和示例。

## Node 测试：DSH 使用 4 路并发

`WEB_TEST_JOBS` 只影响 `pnpm test`，即 `pnpm check` 的最后一步。未设置或设为 `1` 时串行；在 Mac 或 Linux 上设为 `2` 至 `6` 时，先并行运行符合条件的文件，再逐个运行独占文件。两阶段不重叠，不分配新端口，不自动重跑。测试失败、取消或结果不完整均为失败。不要同时启动另一套检查、构建或本地服务。

owner 和 lead 已批准 DSH 在第 3 步显式设置 `WEB_TEST_JOBS=4`。测试范围和独占资源分类规则不变。实测两次 4 路完整检查均约 20 分钟，比原串行节省约 10 分半；Node 6 路只再节省约 55 秒。见[分组与实测结果](status/cleanup-p23.md)。

GitHub CI 把 Node 测试分成 4 片（`node scripts/run-web-tests.ts --shard i/4`），每片 `WEB_TEST_JOBS=4`、`CHECK_TIMING_BUDGET=off`（`web-mixed-chat.load` 打印私聊 p95 等待时间对比而不作断言，其余断言照常，DSH 在 Mac 上继续断言）；`test-total` 核对四片合起来恰好运行了每个测试文件一次，每个文件都有非空的结果且没有失败。Claude Code 云会话可将 `WEB_TEST_JOBS` 设为 `nproc` 与 4 中的较小值，再运行 `pnpm test`。

## 浏览器检查：并行与单独重跑

`pnpm check:web:all` 默认一次只跑一个检查，按名字顺序（`--jobs 1`）。`pnpm check:web:all --jobs N` 同时跑 N 个（最多 16）：每个位置用自己的本地端口（`WEB_CHECK_PORT`，18491–18506；不设时为 18491），上次 `work/check-web-all/results.json` 里最耗时的先开始，失败一出现就打印；每个检查限时为其 `SERIAL_SECONDS` 的 3 倍（未列出的默认 10 分钟），超时会被终止（退出码 124）并打印末尾日志，随后按同一规则进入 `--rerun-alone`；`first-screen-48` 在有 `DISPLAY` 时会打开一个有界面的浏览器窗口。结果表与 `results.json` 的格式和串行时相同。

带时间预算的检查（`scripts/check-web-all.ts` 的 `TIMING_BUDGET`，现在只有 `first-screen-48`）在预算开启时独占运行：`--jobs` 大于 1 时，它们先逐个单独跑完，其他检查才开始，表的备注写 `ran alone`，所以预算量的是页面而不是机器负载。加 `--no-timing-budget` 时没有预算可量，它们和其他检查一起跑。

**单独重跑规则（`--rerun-alone`）。** 全部检查跑完后，每个失败的检查在没有其他检查运行时单独再跑，最多两次。只有两次都通过，才算通过并在表里标为 load-sensitive（只在负载下失败）；任何一次失败，它仍是红的。表的备注列写明哪些检查被重跑、原因和每次单独运行的退出码；`results.json` 的对应行带 `alone`（每次单独运行的退出码与秒数）和 `loadSensitive`。被标为 load-sensitive 的检查要记下来查原因，不当作没发生。

**DSH 发布门槛。** 第 3 步的浏览器检查使用 `--jobs 6 --rerun-alone`，不筛选检查项。保留 WebKit 和时间预算，不加 `--no-webkit`、`--no-timing-budget`。浏览器并发数与 `WEB_TEST_JOBS` 无关。

**GitHub CI。** 每个 PR 运行 `.github/workflows/browser.yml` 的两个并行任务：`browser` 使用无界面 Chromium 运行 `--jobs 4 --rerun-alone --no-webkit --no-timing-budget`（仅需 WebKit 的检查在该任务里显示为 skipped，只用一部分 WebKit 的检查在该任务里只跑 Chromium 部分）；旁边的 `browser-webkit` 任务在 Linux 上同时安装 Chromium 和 WebKit，运行 `--jobs 4 --rerun-alone --webkit-only --no-timing-budget`，覆盖 `scripts/check-web-all.ts` 的 `WEBKIT` 表里全部 `all` 和 `part` 检查（目前 9 项），使 CI 整体不再跳过任何浏览器检查。`--no-timing-budget` 让检查带 `CHECK_TIMING_BUDGET=off` 运行：`first-screen-48` 只跳过三条时间预算（首次绘制 ≤ 1 秒、首张卡片 ≤ 1.5 秒、bootstrap 启动 < 1 秒），其余照常检查，日志和表的备注里写明预算已关。被跳过的检查不计入 ok。Linux WebKit 与 macOS WebKit 存在差异且 CI 关闭了时间预算，CI 通过不能代替第 3 步。

## 本地工具与生产的区别

- `pnpm web:preview`：仅本机静态网页；`pnpm check:web:local-http` 和 `pnpm check:web:restart` 验证本地服务与恢复。
- `pnpm web:cloudflare:package <新的输出目录>`：先构建玩家资源，再生成包，不上传 Worker。
- `expected-migrations` 离线工作；私有运维的 `inspect` 则读取运行中对象的迁移摘要。对象启动时可能执行缺少的步骤，所以后者不能替代部署前的离线比对。

## 发布后核对：结算、完整性与清理

**运行时建表，不增加迁移编号。** business 的这一步只检查自己命名的八个对象：待结算队列 `web_cost66b_pending`、两条触发器、外键检查记录 `web_cost66b_fk_checks`、三个清理索引和版本标记 `web_cost66b_schema`。非 BYOK 调用的成功或失败已知时，触发器在同一条写入语句内将它列入队列，供预算账本确认结算；已预留但确定未发出的调用（`not_dispatched`）在释放时也经 `queuePendingSettlement`（`apps/server/budget/web-cost66b-schema.ts`、`apps/server/budget/web-unsent-calls.ts`）入队，回复结束后按 0 结算。三个索引分别按世界查回复、按世界或回复查本地事件。缺少标记但对象已存在，或标记摘要、DDL 不符，都会报 `WEB_COST66B_SCHEMA_MISMATCH`；应停查，不改表绕过。该步骤只增加对象，不需要为回滚删表。

**版本与完整性。** 打包时写入的 `WEB_BUILD_COMMIT` 优先；没有它时，可用 Wrangler 的 `"version_metadata": { "binding": "CF_VERSION" }` 提供版本。两者都没有时记为 `unversioned`：预算授权每次启动重新核对，不复用上次的摘要检查。SQLite 仍强制外键；完整扫描按代码版本记录一次（包括 `unversioned`），同一版本复用结果。发现违规后，该版本仍以 `WEB_CLOUD_FOREIGN_KEYS_INVALID` 拒绝启动。主管理员在系统状态可手动运行「完整性检查」（`system/integrity-check`，按请求号幂等）；页面显示最近检查的时间、类型、违规行数和表名，审计记录行数。

**回复与占款。** 如果常规结束被账本拒绝（例如计数已为零、额度或名额已归还），当前协调者将回复一次性标为失败，归还仍占用的名额，不把计数减成负数。`web_reply_end_forced` 只记录拒绝码与偏差标签。已发出但结果不明的调用保留占款，不重试。恢复过程也检查已结束回复遗留的 `sent` 调用，将其转为 UNKNOWN，原因为 `WEB_REPLY_ENDED_UNCONFIRMED`；运维应核对未确认账目，而不是重新发起调用。已预留但确定未发出的调用（`state='not_sent'`）释放为 `known / not_dispatched` 并立即退回本地占款（`apps/server/budget/web-unsent-calls.ts`、`apps/server/budget/web-dispatch-ledger.ts`；`forceEnd` 偏差标签新增 `provider_hold`）：重新排队时复用同一共用预留，回复结束时经 `returnUnsent` 按 0 结算（`apps/server/generation/web-provider-executor.ts`）；启动恢复在预留后 10 分钟内不重复读缺失条目，满 10 分钟后一次确认（`apps/server/cloudflare/web-budget-client.ts`）；旧版遗留的已结束 `not_sent` 行由 `healEndedUnsentCalls` 修复，且 `readSpendRecent`（`apps/server/admin/web-stats-admin.ts`）排除 `outcome='not_dispatched'`。

**访客清理。** 积分、自带密钥、免费回复、连发气泡、评价或已删除对话不应挡住清理。按[清理计划](../apps/server/admission/web-retention-plan.ts)删除对应数据（含密钥）或仅保留计划允许的记录；测试会拦住未登记的玩家关联表。计数漂移或其他世界的外键问题不单独阻断该访客的清理。新版本会让旧版本记下的失败重新进入清理，不必等旧的退避时间；是否成功以实际结果为准。

数据库清理失败立即标记「无法清除」；媒体擦除失败按 1、5、30 分钟重试，第四次失败才标记。标记后闹钟不再反复尝试；新代码版本各重试一次。主管理员修复原因后可在系统状态点「重试清除」（`system/retention-retry`，空请求体）。总览将无法清除计入警告，系统状态给出数量与明细；启用所有者邮件告警时，数量不增加不会重复发信。

**并发限额对齐。** 各供应商的并发限额存在 `web_external_budgets.capacity`。业务对象的调度器每次取得协调租约时，以及持有租约期间的每一轮，都把已有的全部限额行（含自带密钥的 `byok`）改成当前变量：文本行取 `MAX_TEXT_RUNNING`，语音行取 `MAX_AUDIO_RUNNING`。在途调用多于新限额的行先保持不变，下一轮再试。只有行真的改变时才写一行日志，例如 `{"event":"web_external_capacity_aligned","rows":{"deepseek.text.draft":"20->30"}}`（旧值->新值，只有代码和数字）；部署后没有这行，说明限额本来就等于变量、仍在等在途调用结束，或还没有调度过（要有回复或闹钟触发）。

**闹钟与告警。** 进行中的调用完成时唤醒调度器；名额全满时不为排队阶段每秒轮询，名额释放或协调租约需续期时再处理。若日志出现 `web_alarm_no_progress`，检查对应的任务来源。启用告警后，每小时检查会报告「后台任务没有进展」，同一来源每个 UTC 日最多一封。语音被拒的回复会改发文字，语音供应商停摆时不会抬高失败率，所以另有一封「多数回复没有语音」：最近一小时进入语音阶段并已结束的回复（私聊和群聊都算）至少 3 条，且超过一半只发了文字或失败时发出，附最常见的失败代码。玩家取消的回复，自带密钥、因点数不足而本来就不带语音的回复，以及只有表情、没有可念文字的回复不计入。

**回复为什么结束。** business 的运行时步骤 `web_reply_ends_schema`（没有迁移编号；停止码 `WEB_REPLY_ENDS_SCHEMA_MISMATCH`，只认 `web_reply_ends`、`web_reply_hours` 和标记表三个确切名字）为每条以失败或取消结束的回复记下固定代码、阶段、供应商名、排队与运行毫秒和预算守卫是否拒绝，不含任何玩家、世界、对话编号或内容；回复的 `failure_code` 列不写这些代码。`web_reply_hours` 按 UTC 小时计数，也记 `web_budget_breaker_open` 与 `web_alarm_no_progress`。每小时的“失败回复率”告警邮件末尾列出这一小时最常见的 5 个结束原因和 5 个阶段，没有记录的算“未记录”；比率本身不变，玩家自己取消的回复不计入。系统状态（所有者或 `system.read`）显示最近 7 天的结束次数与服务事件（`system/reply-ends`），并有只读的“失败回复诊断”（`system/failed-replies`；这两块只在屏幕上时才读取）：直接读已存的行，把最近 30 天失败和结果未知的回复按对话归为 C1、C2…，所以步骤安装前就失败的回复也能解释，结束时间等推算值会标明，不含任何 id 和内容。代码与路径清单见 `docs/status/part-70.md`。

**群聊开关。** business 变量 `GROUP_CHAT` 取 `off`（默认，未设置也算）、`testers` 或 `all`；其他值会以 `WEB_PUBLIC_CONFIG_INVALID_GROUP_CHAT` 拒绝启动。群聊需要玩家选模型：`PLAYER_MODEL_CHOICE_ENABLED` 不是 `true` 时一律按 `off` 处理（business 照常启动）。`testers` 指登录邮箱与某个后台管理员绑定邮箱相同的已注册玩家，没有另外的名单；`all` 指全部已注册玩家，所以两者都要求 `SIGNUP_BONUS_ENABLED` 打开。对开关没有放行的人，`/api/web/provider/groups` 的回应与不存在的路径完全相同。目前有群的新建、改名、加人、移出、删除、列表和对话：每人最多 6 个群，每群 2–8 个角色，未起名的群叫「新建群聊」。群没有只读状态：能聊的角色少于 2 个时仍可改名、改成员和删除，只有新的一轮对话会以 `GROUP_CHAT_NEEDS_MEMBERS` 拒绝（每次读取时计算，角色重新上线或加入新角色即恢复）；有角色正在回复时不能删除群（`CONVERSATION_DELETE_BUSY`，与私聊相同）。玩家在群里发的几条消息合成一轮，由一个或几个角色依次用文字和语音回复（规则见 `docs/status/group-chat.md`），整轮只扣一次点：同一轮按私聊的价格（文字加语音）乘以价格倍数，向上取整；自带密钥的玩家只付语音部分乘以倍数；有每日回复上限的受邀玩家，一轮群聊算 2 条；后面的角色不再扣点，但每次模型调用照常预留和结算预算；群里的回复固定走“自然度新版”，不看那个开关，另有自己的提示词摘要 `WRITER_GROUP_SHA256`（见 `docs/status/group-chat.md`）。玩家页有管理界面（「私聊／群聊」切换、群卡片、新建、重命名、成员、删除）和群聊页（@ 成员、引用、点赞点踩、语音依次播放、移出成员的记录行）：点群卡片或「开始群聊」打开群聊页，成员页从菜单进。玩家页从 `GET /account` 的 `features.groupChat` 知道群聊是否对这个人开放：开关没有放行时没有这个字段，回应与没有群聊时逐字节相同，页面也不请求群列表；有这个字段才显示切换，并为已登录的玩家读群列表。`all` 时访客看到切换和新建卡片，点卡片打开登录。群聊设置（价格倍数、每轮最多几个角色、各人数的概率）在后台「系统 → 模型与价格」的「群聊」卡片里（接口 `system/group-settings-read` / `-save`），管理员可读、仅主管理员可改；开关为 `off` 时没有这张卡片，这两个接口也与不存在的路径相同（开关打开时 `models/read` 的回应多一个 `groupChat` 字段，页面据此读设置）。最多几个角色和各人数的概率决定每一轮由几个角色发言；价格倍数决定这一轮扣几点，在这一轮开始时记下，之后改倍数不影响它。关掉开关只是隐藏，不删除已有的群和聊天记录；还在等的那一轮会被拒绝，已经开始的回复照常完成，还没开始的发言者不再开始。

**广播图片的表。** 运行时步骤 `web_broadcast_image_schema`（停止码 `WEB_BROADCAST_IMAGE_SCHEMA_MISMATCH`，没有迁移编号）建 `web_broadcast_images`、`web_broadcast_image_messages`、索引 `web_broadcast_image_messages_image`、`web_broadcast_image_messages_scope` 和触发器 `web_broadcast_images_fixed`，只认这些确切名字，不符时应停查，不改表绕过。图片存在 MEDIA 桶的 `private/v1/broadcast-media/` 下，表里只有说明、尺寸和摘要。该步骤只增加对象，回滚不需要删表；但旧版本不认识 `web_broadcast_image_messages`：收到过图片的玩家注销或过期清理、以及相关角色或对话的删除会被旧版本拒绝（数据保留，不会漏删），旧版本也不会删除没人引用的图片，并会把已定时的带图广播只发文字。换回新版本后再继续。

**群聊的扣点记录。** 运行时步骤 `web_group_replies_schema`（`apps/server/groups/web-group-replies-schema.ts`，停止码 `WEB_GROUP_REPLIES_SCHEMA_MISMATCH`，没有迁移编号）建 `web_group_replies`、索引 `web_group_replies_turn` 和触发器 `web_group_replies_fixed`，无论开关为何都在启动时安装，只认这些确切名字。表里只有回复操作编号、所属一轮的编号和当时的价格倍数（十分位整数）。它是账目记录，与其他账目一样在账号删除后保留空壳。该步骤只增加对象，回滚不需要删表；但旧版本不认识它：回滚时还没结算的群聊扣点按私聊规则结算，没有回复仍全额退，语音和备用模型的退款按私聊价格算，会少于应退的数。回滚前先把 `GROUP_CHAT` 设为 `off`。

**群聊的部署顺序。** 先 `generation`，后 `business`；两边都是新版本之后才打开 `GROUP_CHAT`。旧的 `generation` 不认识群请求，会把它当私聊来写。

**群聊的表。** business 的运行时步骤 `web_groups_schema`（没有迁移编号）建 `web_groups`、`web_group_members` 和两个索引 `web_groups_world`、`web_group_members_character`，无论开关为何都在启动时安装。只认这五个确切名字；缺少标记但对象已存在，或标记摘要、DDL 不符，都会报 `WEB_GROUPS_SCHEMA_MISMATCH`，应停查，不改表绕过。旧版的 `group_*` 表与此无关。该步骤只增加对象，回滚不需要删表；但旧版本不认识 `web_groups`：已有群的玩家注销或过期清理、以及其角色或对话的删除会被旧版本拒绝（数据保留，不会漏删），换回新版本后再继续。群里的对话不加新表：只认识 `web_groups` 但不认识群对话的版本，删除群或角色时不会清掉群里说过的话。所以回滚到那种版本前先把 `GROUP_CHAT` 设为 `off`（玩家就删不了群），期间也不要删除角色。

**群聊的事件与设置。** 另有三个只增加对象的运行时步骤，同样无论开关为何都在启动时安装。`web_group_events_schema`（停止码 `WEB_GROUP_EVENTS_SCHEMA_MISMATCH`）建 `web_group_events`：玩家每移出一个角色记一行（群、角色编号、时间，不含文字）。`web_group_renames_schema`（停止码 `WEB_GROUP_RENAMES_SCHEMA_MISMATCH`）建 `web_group_renames`：玩家每改一次群名记一行（群、旧名、新名、时间）。`web_group_settings_schema`（停止码 `WEB_GROUP_SETTINGS_SCHEMA_MISMATCH`）建 `web_group_settings`：最多一行，没有行时用默认值（倍数 2、最多 3 个、45/40/15）。三者都只认自己的表和标记表的确切名字，不符时应停查，不改表绕过。回滚到只有 `web_groups_schema` 的版本时，移出过角色的群无法删除，其玩家的注销或过期清理也会因外键被拒绝（数据保留，不会漏删），换回新版本后再继续。回滚到没有 `web_group_renames_schema` 的版本时，改过名的群同样如此。

**群聊的发言顺序表。** 运行时步骤 `web_group_turns_schema`（停止码 `WEB_GROUP_TURNS_SCHEMA_MISMATCH`，没有迁移编号）建 `web_group_turns`、`web_group_turn_speakers`、索引 `web_group_turns_active`、`web_group_turns_world`、`web_group_turn_speakers_world` 和触发器 `web_group_turn_speakers_fixed`，无论开关为何都在启动时安装，只认这些确切名字。表里只有编号、抽取种子、固定代码和时间。该步骤只增加对象，回滚不需要删表；但旧版本不认识这两张表：在群里发过言的玩家注销或过期清理、以及其角色或对话的删除会被旧版本拒绝（数据保留，不会漏删），正在进行的一轮不会再往下走，群聊历史还会把后面的角色所回应的那一句当作玩家的话多显示一次。所以回滚前先把 `GROUP_CHAT` 设为 `off` 并等进行中的回复结束，换回新版本后再继续。

**AI 整理入卡与整理台的表（#307）。** 两个只增加对象的运行时步骤，没有迁移编号，只认各自表、触发器和标记表的确切名字，不符时应停查，不改表绕过：`web_card_tidy_schema`（`apps/server/cocreation/web-card-tidy-schema.ts`，停止码 `WEB_CARD_TIDY_SCHEMA_MISMATCH`）建 `web_card_tidy_calls` 与三条触发器；`web_card_desk_schema`（`apps/server/cocreation/web-card-desk-schema.ts`，停止码 `WEB_CARD_DESK_SCHEMA_MISMATCH`）建 `web_card_desks`、`web_card_desk_notes`、`web_card_desk_items` 与一条触发器。回滚不需要删表；细节见 `docs/status/card-tidy.md`。

**运行时步骤与当前固定摘要。** `apps/server/generation/web-runtime-steps.ts` 的 `WEB_RUNTIME_STEPS` 现注册 49 项（48 个运行时步骤引擎加 `installMissingPrices`，见 `tests/web/unit/migrations/web-runtime-steps.test.ts`），对应 `tests/web/integration/migrations/web-runtime-step-digests.integration.test.ts` 固定的 49 张业务标记表与 49 个 `WEB_*_SCHEMA_MISMATCH` 停止码；另加 budget 对象的 1 个步骤 `cf_web_budget_totals_schema`（停止码 `WEB_CLOUD_BUDGET_TOTALS_MISMATCH`，`apps/server/cloudflare/web-budget-totals.ts`），共 50 个运行时步骤停止码（表计数见 `docs/DATA_BOUNDARY.md`）。当前固定的提示词与协议摘要（变动时须先 `generation` 后 `business`）：`WRITER_GROUP_SHA256` `8682843d60b5a81a697b561d3793a48934bbb7e284367601a3c1d42fdb0ac33d`（`apps/server/generation/writer-v8.ts`、`docs/status/group-chat.md`）、`WRITER_NATURAL_LAYOUT_SHA256` `6784888e6ad6a1d0233644be7e53ef1151f839116f704e38cb24b29ace247cfc`（`writer-v8.ts`、`docs/status/natural-guard.md`、`docs/status/natural-writer.md`）、`WRITER_NATURAL_GUARD_SHA256` `478cff210b5482bcce3a0f4ead636a24becf1115b40e9ad78dc70468a94e0acd`（`writer-v8.ts`、`docs/status/natural-guard.md`）、`writerPins().protocolDigest` `0ac971113108e354784a6f33419db353f35e3406b10b1065f1ae9e862e98e255`（`writer-v8.ts`、`docs/status/part-58.md`）；近期动态说明摘要（#305，`tests/web/unit/generation/web-recent-news.test.ts`、`docs/status/recent-news.md`）：`WRITER_RECENT_NEWS_NOTE` `68a897dc3f83be2c81ac7cd1bb210628a4379055fc77d30f73f5ef7bbd706bff`、`GUARD_RECENT_NEWS_NOTE` `3939f8f39106ccca01ffcceeb7abe89d510a568d298c14f84c1c8818eee73ae3`；AI 整理入卡提示词摘要（#307，`apps/server/cocreation/web-card-tidy-prompt.ts`、`docs/status/card-tidy.md`）：`CARD_TIDY_PROMPT_SHA256`（`prompts/v7/tidy-card-task.md`）`e0043563860ffd3a7e68391a3d90a0589055cc85acf33e374c397de06c4eee07`。

**Workers Logs。** `business`、`generation`、`budget` 的 `deploy/*.json.example` 带 `observability`（`enabled`、`head_sampling_rate: 1`、`logs.persist: true`、`invocation_logs: false`）；`invocation_logs: false` 关闭每次调用的自动日志，目的是不让请求 URL 与请求体进入日志（Cloudflare 一侧的实际行为未在本仓库验证），日志里应只有代码自己写的事件（固定码与计数）。edge 不变。示例只是模板：真正的配置由部署者生成，本仓库不部署、不改 Cloudflare 设置。
