# 发布门槛

仓库 CI 验证代码并构建网页。打包命令只生成文件；清单里的 `deployable: false` 是打包器写入的固定标记，既不说明线上未部署，也不是上线许可。示例配置的 `PUBLIC_ENABLED`、`EXTERNAL_CALLS` 为关闭状态；不要据此推断线上值。

## 放行顺序

以下是操作员必须执行的发布流程，不是 CI 自动执行的步骤。任一步失败就停，不把后续步骤当作补验。

1. 刷新 `origin/main`。确认本次发布的所有 PR 已合并，且每个合并提交都是 `origin/main` 的祖先。以该 main 提交建立干净检出，用 Node 24.19+（24.x）和 Corepack 安装锁定依赖。
2. 运行 `node scripts/web-cloudflare-operator.ts expected-migrations`。将 inline、R2 两个完整的有序清单与已批准的基线逐项精确比对，包括版本和 SHA-256；不能只比较步数或最后版本。两套清单各 56 步，最后都是 131。**未经 owner 同意不得迁移**；不匹配就停，不用启动 business 来试探能否升级。
3. 先运行完整的 `pnpm check`。通过后才运行 `pnpm web:player:build`；然后在有 WebKit 的 Mac 上运行不带筛选条件的 `pnpm check:web:all`。
4. 在 staging 部署全部四个 Worker。对玩家入口、管理入口和公开 API 做 smoke 检查，并观察两分钟的 Worker 日志；出现异常或检查未通过，不进生产。
5. 记录部署前的生产 business 版本。按 **budget → generation → business → smoke → edge** 发布；business 的 smoke 失败时不得继续发布 edge。edge 完成后再次 smoke，并持续观察日志、错误和启动情况。

紧急情况下，只允许将 **business 回滚一次**到本次部署前记录的版本。回滚不是撤销迁移；若仍异常，停止操作并交由 owner 决定，不循环回滚或试跑迁移。

## 本地工具与生产的区别

- `pnpm web:preview`：仅本机静态网页；`pnpm check:web:local-http` 和 `pnpm check:web:restart` 验证本地服务与恢复。
- `pnpm web:cloudflare:package <新的输出目录>`：先构建玩家资源，再生成包，不上传 Worker。
- `expected-migrations` 离线工作；私有运维的 `inspect` 则读取运行中对象的迁移摘要。对象启动时可能执行缺少的步骤，所以后者不能替代部署前的离线比对。
