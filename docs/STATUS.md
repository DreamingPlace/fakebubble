# 验收状态 / Status

> Notes of Part 50 and later live in their own files: [`docs/status/`](status/) (`part-XX.md`, one per Part). Everything this file held
> before Part 67 (the notes of the Parts before 50), `PART_22X_REMOVALS.md` and `DEAD_CODE_INVENTORY.md` are archived verbatim in
> [`docs/archive/status-removals-dead-code-before-part-67.md`](archive/status-removals-dead-code-before-part-67.md). The dead-code
> check is described in the header of `scripts/check-dead-exports.ts`.

**本次为网页源码公开预览，不是整版验收通过或新版本上线。**

已纳入：玩家与管理员网页、动态角色目录与资料预览发布、邮箱账号、分类权限、邀请、持久化任务、私有音频、预算预占及安全默认值。

待完成或受限：

- 新手机布局、键盘定位、头像点击、滑动方向及回复节奏需真实手机复验。
- Safari 键盘上方的表单导航工具条属于系统浏览器 UI，网页没有可靠的 CSS 删除接口。
- 管理员邮箱绑定显示有既有真机反馈，但不替代本公开源码导出版本的完整端到端验收。
- 不包含真实人物资料、声音和运行数据库，不能仅克隆源码就运行现有生产服务。
- 初始材料导入仍有三个固定角色的兼容约束；后续目录变更走管理员版本发布流程。
- 大陆可用性、产品化备份恢复和运行监控不在本版完成范围。

验证命令见 README。离线测试通过不能证明真实供应商、邮件送达、公网配置或真机体验全部通过。
