# EYFO / EYES

EYES（仓库名 `SENN-AI/EYFO`）是面向创作者的本地视觉艺术与设计工作台，基于 **Electron + React + TypeScript** 构建，采用 **Mac 优先、Windows 同步兼容** 的单代码库双端路线。

## 核心设计

- **极简画布入口**：拖图 → 说需求 → 选稿 → 改字 → 导出，默认单画布单输入框。
- **双层 Agent 解耦**：理解层负责看图、拆解、写提示词与回看；执行层负责调用已实测可用的生图/渲染后端；两层版本独立冻结、自由切换。
- **人在回路**：Agent 只提交候选，正式稿、锁定图层与个人长期偏好仅由用户决定。
- **跨端项目契约**：项目文件夹可整体在 macOS（Apple Silicon）与 Windows 11（x64）之间双向接力编辑，不携带本机 CLI 路径、凭据或私人库。

## 文档索引

- [规格说明 Spec](docs/spec.md)
- [规划方案 v1.2 Markdown](docs/plan/EYES-Electron-v1.2.md)
- [规划方案 v1.2 PDF](docs/plan/EYES-Electron-v1.2.pdf)
- [开发任务与分端验收工作簿 Excel](docs/plan/EYES-Electron-v1.2.xlsx)
- [实施工单索引](docs/tickets.md)

## T01 冷构建

使用 `.nvmrc` 指定的 Node 24.18.0，在干净目录依次运行 `npm ci`、`npm run typecheck`、`npm run build`。保留可选依赖，Mac 和 Windows 分别安装。上游版本、改动和原生依赖见[基线清单](docs/upstream-baseline.json)。

`desktop:package:mac` 和 `desktop:package:win` 分别指定 darwin-arm64 与 win32-x64。当前主进程就绪即退出，尚无桌面窗口或生产服务。上游插件与 MCP 文件保留供基线测试，未接入 EYES 桌面入口。
