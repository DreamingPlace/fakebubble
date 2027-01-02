# 当前状态

Burbur 处于网页公测阶段；2026-11-22 已有公开玩家入口。玩家页与管理台使用同一套四 Worker 服务。仓库里的静态预览只供本地查看，不连接生产服务。

文字生成同时保留 accepted-v7 和 writer v8（当前固定摘要见[部署门槛](DEPLOYMENT.md)与[分项记录](status/)）。迁移清单止于 131；后续运行时安装步骤可以建表，不一定增加迁移编号（现注册 48 个业务运行时步骤引擎加 `installMissingPrices`，共 49 张业务标记表与 49 个 `WEB_*_SCHEMA_MISMATCH` 停止码，另加 budget 对象的 1 个步骤，见 `apps/server/generation/web-runtime-steps.ts` 与[数据边界](DATA_BOUNDARY.md)）。

[本地验证](../README.md#run-locally)与[部署门槛](DEPLOYMENT.md)是两件事：离线回归不能证明公网、真实供应商或真机验收通过。过去的验收结果见[分项记录](status/)。
