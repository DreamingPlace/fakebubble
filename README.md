# fakebubble

[![check](https://github.com/DreamingPlace/fakebubble/actions/workflows/check.yml/badge.svg)](https://github.com/DreamingPlace/fakebubble/actions/workflows/check.yml)

Burbur is a public beta for text and voice conversations with characters. The public player was serving traffic by **2026-11-22**. This repository contains the player, admin console and four Cloudflare Workers: edge, business, budget and generation.

Text generation supports accepted-v7 and writer v8. The owner can select `v7`, `v8`, `v8p` or `v8m`; the v8 prompts live in [prompts/v8](prompts/v8/). A group chat's reply is always written by v8 and adds the two notes in [prompts/group](prompts/group/) ([group chat](docs/status/group-chat.md)). A setting's default is not evidence of the writer selected in production.

## Run locally

Use Node **24.19+ within 24.x** and Corepack's pinned pnpm **11.19.0**:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm web:player:build
pnpm web:preview
```

Open <http://127.0.0.1:18530/>. This command serves static assets, without accounts, provider calls or generated audio. It does not deploy. For the release procedure, see [Deployment](docs/DEPLOYMENT.md).

## 中文

Burbur 是可与角色文字、语音对话的网页公测服务；截至 **2026-11-22**，玩家入口已对外提供服务。上面的命令只在本机预览网页，不代表线上配置。文字生成保留 accepted-v7，也支持 writer v8；主管理员可选 `v7`、`v8`、`v8p` 或 `v8m`。

Cloudflare 的两套迁移清单都包含基础步骤 001–024 和网页步骤 100–131：inline、R2 各 56 步，并非一个实例执行 112 步。运行时安装步骤还会建表，因此不能按迁移数推算表数。部署模板关闭公网和外部调用；这些是示例值，不是生产状态。

- [Current status · 当前状态](docs/STATUS.md)
- [Architecture · 架构与权限](docs/ARCHITECTURE.md)
- [Deployment · 部署门槛](docs/DEPLOYMENT.md)
- [Data boundary · 数据归属](docs/DATA_BOUNDARY.md)
- [Cast file format · 阵容文件](docs/CAST_FILE.md)
- [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)
