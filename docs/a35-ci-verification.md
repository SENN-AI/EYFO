# T24 · A01 Windows 与 A35 双端必检

2026-12-26，分支 `SENN-AI/t24-dual-ci`，代码提交 `6ee856b992db82d01cb960dc095c99eeea5cf5af`。Mac 本地冷构建通过。GitHub 未启动 runner，Windows A01 与 A35 均待验。

## GitHub Actions

[EYES CI · Run 51946513273](https://github.com/SENN-AI/EYFO/actions/runs/51946513273) 对上述同一 SHA 创建了两项检查。

| 目标 OS / arch | Job | 结论 | 实际 runner / 步骤数 / 命令退出码 |
| --- | --- | --- | --- |
| macos-15 / arm64 | [160608596811](https://github.com/SENN-AI/EYFO/actions/runs/51946513273/job/160608596811) | failure | 未分配 / 0 / 无 |
| windows-2025 / x64 | [160608596547](https://github.com/SENN-AI/EYFO/actions/runs/51946513273/job/160608596547) | failure | 未分配 / 0 / 无 |

两端检查注释均为付款失败或消费上限不足。Mac 另有容量排队提示。两端无实测系统、架构、Node、npm 或 sharp 数据。未执行单端注入和复原。恢复额度后，在隔离分支分别令两端之一提前失败，核对另一端完整日志，再核对复原提交双绿。未创建故障分支。

主分支查询显示未保护，必检列表为空，规则接口返回 HTTP 403，提示私有仓库需升级套餐。需另行配置上述两项必检并验证合入受阻。工作流失败本身不能证明合入被拦截。

## 本地 Mac 与两端共用命令

macOS 26.6.2 (25G83)，darwin-arm64，Node 24.18.0，npm 11.21.3。沿用 [T01 基线](a01-mac.md)，从空依赖目录安装，使用隔离 HOME 和临时目录。下表退出码仅对应本地 Mac。

| 命令 | 退出码 |
| --- | ---: |
| `npm ci` | 0 |
| `npm run typecheck` | 0 |
| `npm run build` | 0 |
| `npm run host-kit:test` | 0 |
| `npm run workspace-shell-v0:test` | 0 |
| `npm run execution-output-selection-v0:test` | 0 |
| `npm run codex-app-server:test` | 0 |
| `npm run artifact-v0:test` | 0 |
| `npm run generation-task-workbench-v0:test` | 0 |
| `npm run board-mutation-serialization:test` | 0 |
| `npm run snapshot-safety:test` | 0 |
| `npm run mcp:test` | 0 |
| `npm run plugin:package:test` | 0 |
| `npm run declarative-package-v0:test` | 0 |

- mcp:test 沿用 `RETAKE_WORKSPACE_DIR=.retake-test`。11 组核心命令按脚本静态展开为 128 次测试或夹具调用，去重 119 个文件。未修改断言，无跳过。未调用付费模型。
- 对照基线 `488cb73d561fe28af71954f530b8b09609c0e58b`，77 条脚本共 79 处前缀，逆向替换后 package.json 数据完全一致。Mac 上 node、tsx 及其 .cmd 别名均原样转发中文、空格、引号、特殊字符、空参数，子进程退出码 37 原样返回。
- actionlint 1.7.12 检查两个工作流退出 0。Mac 执行工作流的 sharp 校验退出 0，已加载 sharp 0.34.5、libvips 8.17.3，平台依赖版本分别为 0.34.5 和 1.2.4。Windows 仅静态核对 @img/sharp-win32-x64 0.34.5 锁项。T25 接入包内自检。
