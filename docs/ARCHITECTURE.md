# 网页架构

| Worker | 职责与边界 |
|---|---|
| edge | 浏览器入口；提供静态资源，将业务请求转给 business Durable Object。 |
| business | 业务状态的唯一写入方：在 SQLite Durable Object 中处理玩家与管理操作，通过 MEDIA 绑定访问私有 R2 媒体。按配置验证 Turnstile 挑战、通过 Email 绑定发送验证邮件。 |
| budget | 独立的 SQLite Durable Object，持有资金账本；通过服务绑定预占、结算。它不是玩家数据库。 |
| generation | 通过服务绑定执行文字、语音和向量请求，返回结果，不直接写业务数据库。 |

文字路由支持 DeepSeek、Gemini、xAI Grok；Fish 生成语音，Workers AI 提供嵌入向量。Claude 和 GPT 有自带密钥（BYOK）适配器，但玩家 BYOK 开关关闭，不能把适配器的存在当作已对玩家开放。writer v8 与 accepted-v7 并存，回复写法与供应商是不同的选择。

## 数据访问

`UserStore` 要求调用方传入世界上下文，但不会改写 SQL 或自动过滤行。发布器 `conversation/web-vertical-publisher.ts` 同时持有 `WebRuntimeStore` 和 `UserStore`：发布事务需要运行时存储，记忆、关系与场景更新则传入带作用域的 store。边界测试只允许该发布器在 `memory/` 和 `conversation/` 中导入运行时存储。见[数据边界](DATA_BOUNDARY.md)。

## 管理权限

权限编辑器按角色工作台、预演与发布、声音成品、玩家邀请、共创收件箱、关系与故事、模型与价格、测试对话分组。不要把兼容旧授权的四个 `category.*` 当成完整权限列表：契约另有系统读取、积分发放、统计读取和广播发送等细项。角色删除仍由主管理员执行，不靠旧授权放行。
