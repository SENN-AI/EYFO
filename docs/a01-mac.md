# T01 · A01 Mac 冷构建记录

2026-12-26，分支 `SENN-AI/t01-baseline`。两次各 24 条命令全部通过。只验 Mac 构建与隔离测试，Windows A01 由 T24 补验。

| 核对项 | 实测值 |
| --- | --- |
| Retake Whiteboard 原版 | `9463a9dd369c5f026ad9963a84349a0a24dea8f0` |
| EYES 代码提交 | `8a3627aef433c6a120bf39aed75dd5c328e3e034` |
| EYES 实测 Git 树 | `f7532cb1e9393a4bbd7053941a7960793c9c2cec` |
| 系统 | macOS 26.6.2 (25G83)，darwin-arm64 |
| 开发环境 | Node 24.18.0（沿用 .nvmrc），npm 11.21.3 |
| 桌面运行时 | Electron 45.8.2 arm64，内置 Node 24.24.0，Forge CLI 8.1.2 |
| 原生处理 | sharp 0.34.5，libvips 8.17.3 |

## 复现与计数

原版用指定 SHA 的独立检出，EYES 用暂存区完整导出的新目录，核对提交树与实测文件一致。每次均从无 node_modules 和构建产物的目录开始。使用独立 HOME、TMPDIR，复用本轮 npm 下载缓存，关闭 npm 审计和资助提示。仅在运行 `mcp:test` 时按上游工作流设置环境变量 `RETAKE_WORKSPACE_DIR=.retake-test`。未使用模型账号或付费调用。

[上游工作流](../.github/workflows/runtime-checks.yml) 的 canonical 包含 mcp 和插件打包，compatibility 另列 declarative-package。这里按 .nvmrc 执行两组命令的并集，未复跑 Ubuntu 的 Node 22 和 26 矩阵。表中前 14 条覆盖工单与工作流，后 10 条补齐其余测试入口。

| 命令 | 原版退出码 | EYES 退出码 | 每轮通过的测试或夹具文件调用数 |
| --- | ---: | ---: | ---: |
| `npm ci` | 0 | 0 | — |
| `npm run typecheck` | 0 | 0 | — |
| `npm run build` | 0 | 0 | — |
| `npm run host-kit:test` | 0 | 0 | 16 |
| `npm run workspace-shell-v0:test` | 0 | 0 | 1 |
| `npm run execution-output-selection-v0:test` | 0 | 0 | 1 |
| `npm run codex-app-server:test` | 0 | 0 | 4 |
| `npm run artifact-v0:test` | 0 | 0 | 1 |
| `npm run generation-task-workbench-v0:test` | 0 | 0 | 1 |
| `npm run board-mutation-serialization:test` | 0 | 0 | 1 |
| `npm run snapshot-safety:test` | 0 | 0 | 1 |
| `npm run mcp:test` | 0 | 0 | 100 |
| `npm run plugin:package:test` | 0 | 0 | 1 |
| `npm run declarative-package-v0:test` | 0 | 0 | 1 |
| `npm run host-kit:package:test` | 0 | 0 | 1 |
| `npm run host-kit:performance:test` | 0 | 0 | 1 |
| `npm run production:test` | 0 | 0 | 1 |
| `npm run project-materials-v0:test` | 0 | 0 | 1 |
| `npm run workspace-create-ui-v0:test` | 0 | 0 | 1 |
| `npm run image-inspector-ui-v0:test` | 0 | 0 | 1 |
| `npm run canvas-live-projection:test` | 0 | 0 | 1 |
| `npm run workflow-agent-gate-workbench-v0:test` | 0 | 0 | 1 |
| `npm run plugin-foundation-pf7-background:test` | 0 | 0 | 1 |
| `npm run domain-video-runtime-v0:test` | 0 | 0 | 1 |

每轮 21/21 个顶层测试命令通过。按 npm 运行日志核对，嵌套调用覆盖原版全部 98/98 个以 `:test` 结尾的脚本。按原脚本递归展开，统计 node 或 tsx 直接运行的测试与夹具文件，每轮 138 次，按路径去重为 128 个。构建及类型检查不计入文件数。上游使用独立断言脚本，未输出统一断言总数。未运行需要真实服务的 live 入口。

## 额外验证与交接

- 原版 146 个脚本内容保持一致。原锁文件 347 个依赖条目的版本、来源及完整性摘要无漂移。[基线清单](upstream-baseline.json) 所列三个原生可选包的版本、系统、架构、完整性字段和 sharp 依赖关系已核对。
- Forge 实际读取配置成功。独立检查主入口语法和平台类型均通过。使用锁定的 @electron/asar 和真实 sharp 依赖创建隔离 ASAR，确认 sharp JS、arm64 .node 和 libvips 动态库解出。校验 Electron 下载包哈希后，以内置 Node 从该 ASAR 载入 sharp，将上游 PNG 缩至 8×8 并合成像素、编码为 PNG。未制作或启动 EYES.app。
- T02 需落实生产服务和资源白名单，显式设置可写数据目录，在成品中重新验证原生依赖和退出回收。上游插件和 MCP 配置只供兼容验证，桌面入口未启用。
- T24 需移植含 Unix 环境变量前缀的调用链。原版 77 条脚本含 `RETAKE_WORKSPACE_DIR=`，含嵌套入口。两端分别安装可选依赖，Windows 锁项仅做静态核对。
- 原版和 EYES 均出现 npm 安装脚本提示、Vite 动静态导入及大分块警告。上游 `skills/retake-whiteboard-codex/agents/openai.yaml` 末尾空行触发 `git diff --check` 提示，保留原文件。EYES 自有改动通过空白检查。
