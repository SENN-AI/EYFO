# T24 · Windows A01 与双端 A35

2026-12-26，分支 `SENN-AI/t24-dual-ci`。Windows A01 通过。A35 已实测两端故障拦截和同提交复原，主分支保护待启用。未调用付费模型，未使用私人项目、签名凭据或真实服务入口。

## A01 · 核心命令

基线 `488cb73d561fe28af71954f530b8b09609c0e58b`，见 [T01 原版及 Mac 基线](a01-mac.md)。代码提交 `16c60a4ceb0a910172c7d07fc285c5728e4c4ef2`，[Run 51949126853](https://github.com/SENN-AI/EYFO/actions/runs/51949126853)。

| 环境 | 系统与架构 | Node / npm | sharp / libvips |
| --- | --- | --- | --- |
| 本机 | macOS 26.6.2 (25G83) arm64 | 24.18.0 / 11.21.3 | 0.34.5 / 8.17.3 |
| [macos-15 · 160616827683](https://github.com/SENN-AI/EYFO/actions/runs/51949126853/job/160616827683) | macOS 15.8.3 (24H241) ARM64 | 24.18.0 / 11.16.0 | 0.34.5 / 8.17.3 |
| [windows-2025 · 160616827289](https://github.com/SENN-AI/EYFO/actions/runs/51949126853/job/160616827289) | Windows Server 2025 Datacenter 10.0.26100 X64 | 24.18.0 / 11.16.0 | 0.34.5 / 8.17.3 |

两端各 23 步全部成功，零跳过。逐份核对完整日志，14 条命令、109 次 npm 脚本调用（含嵌套，103 项去重）顺序一致。11 组测试静态展开为 128 次测试或夹具文件调用，按路径去重 119 个。表内为退出码。CI 以各命令步骤成功判定退出 0。mcp:test 沿用 `RETAKE_WORKSPACE_DIR=.retake-test`。

| 命令 | 本机 | macos-15 | windows-2025 |
| --- | ---: | ---: | ---: |
| `npm ci` | 0 | 0 | 0 |
| `npm run typecheck` | 0 | 0 | 0 |
| `npm run build` | 0 | 0 | 0 |
| `npm run host-kit:test` | 0 | 0 | 0 |
| `npm run workspace-shell-v0:test` | 0 | 0 | 0 |
| `npm run execution-output-selection-v0:test` | 0 | 0 | 0 |
| `npm run codex-app-server:test` | 0 | 0 | 0 |
| `npm run artifact-v0:test` | 0 | 0 | 0 |
| `npm run generation-task-workbench-v0:test` | 0 | 0 | 0 |
| `npm run board-mutation-serialization:test` | 0 | 0 | 0 |
| `npm run snapshot-safety:test` | 0 | 0 | 0 |
| `npm run mcp:test` | 0 | 0 | 0 |
| `npm run plugin:package:test` | 0 | 0 | 0 |
| `npm run declarative-package-v0:test` | 0 | 0 | 0 |

两端各自执行 npm ci。setup-node v7 的 npm 缓存按 OS、架构及 package-lock.json 哈希区分。核对原生包锁项和实际加载的二进制，Mac 为 @img/sharp-darwin-arm64 0.34.5、@img/sharp-libvips-darwin-arm64 1.2.4，Windows 为 @img/sharp-win32-x64 0.34.5。包内运行时与 ASAR 验收由 T25 接入。

## A35 · 隔离分支

在 `test/a35-fault-t24` 的工作流中按运行次数和系统注入非零退出码，位置在版本核对后、安装前。开发分支没有注入代码。两端使用同一个矩阵，`fail-fast: false`。完整通过的作业均复核了上表 14 条命令及 109 次 npm 脚本调用。

| Run / 轮次 | macos-15 ARM64 | windows-2025 X64 | 门禁结果 |
| --- | --- | --- | --- |
| [51948055053](https://github.com/SENN-AI/EYFO/actions/runs/51948055053) | [160613411491](https://github.com/SENN-AI/EYFO/actions/runs/51948055053/job/160613411491) 全过 0 | [160613411112](https://github.com/SENN-AI/EYFO/actions/runs/51948055053/job/160613411112) 注入 35 | GH006 点名 Windows 失败 |
| [51949146885 / 1](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/attempts/1) | [160616893190](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160616893190) 无 runner，平台取消 | [160616892933](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160616892933) 注入 35 | GH006 拒绝，未计作另一端完整通过 |
| [51949146885 / 2](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/attempts/2) | [160622154743](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160622154743) 注入 36 | [160622154996](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160622154996) 全过 0 | GH006 点名 Mac 失败 |
| [51949146885 / 3](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/attempts/3) | [160623500033](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160623500033) 无 runner，平台取消 | [160623499748](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160623499748) 全过 0 | 已关闭注入，待补 Mac |
| [51949146885 / 4](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/attempts/4) | [160629029225](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160629029225) 全过 0 | [160629030580](https://github.com/SENN-AI/EYFO/actions/runs/51949146885/job/160629030580) 沿用第 3 轮成功结果 | 仅重跑 Mac，同 SHA 双绿 |

首轮独立验证提交为 `9ffbde8e911c867cbf67372a753f9adc998d611e`。随后合入路径及权限修复，Run 51949146885 各轮均为 `c2efbf31c78f90303d17851f78c3213e943e8145`，与代码提交仅差三行临时工作流。第 1 和第 3 轮 GitHub 均在约 15 分钟后报告托管 runner 多次未接单及 macOS 容量不足。Windows 失败后 Mac 继续完成的证据取自 Run 51948055053。

隔离目标 `test/a35-gate-t24` 启用 GitHub Actions 两项检查 `EYES / macos-15 (arm64)`、`EYES / windows-2025 (x64)`，管理员同样受限。向该目标尝试快进时两种故障均被远端拒绝，git push 退出 1。已撤销临时保护并清理两条临时分支。main 未受保护，未更改其规则。建议工作流合入且并行分支更新后，再为 main 启用相同的两项检查。

## 复现与边界

- 77 条脚本共 79 处环境前缀。将启动器调用和私有临时目录选项逆向还原后，package.json 与基线逐项相同。本地验证 node、tsx 及 .cmd 别名的中文、空格、引号、特殊字符、空参数与退出码 37。私有临时目录在退出 41 时也被回收。actionlint 1.7.12 检查两份工作流退出 0。
- [首次运行](https://github.com/SENN-AI/EYFO/actions/runs/51946513273) 曾被计费限制阻止，两端均执行 0 步。公开后 [Windows 复跑](https://github.com/SENN-AI/EYFO/actions/runs/51946621425/job/160611845660) 在 package-sdk-cutover-r0:test 退出 1。package-archive 0.1.7 将 POSIX 根目录传入 esbuild。Windows 启动器按内容摘要限定目标 worker，仅在内存中转换工作目录和输出路径。未改锁文件或上游压缩包。未加载该适配的其他入口仍需另验。
- [文件模式差异](https://github.com/SENN-AI/EYFO/actions/runs/51947945342/job/160613080174) 与 [权限读取模块失败](https://github.com/SENN-AI/EYFO/actions/runs/51948362919/job/160614393129) 均退出 1。三处权限检查共用一个辅助函数，POSIX 保留 0600 精确比较，Windows 直接用 .NET 读取文件 ACL，核对可读写、所有者和含继承项的授权范围，仅允许当前用户、SYSTEM 及本机管理员。
- [共享检出目录中的模拟凭据](https://github.com/SENN-AI/EYFO/actions/runs/51948674570/job/160615377615) 未通过私有 ACL 检查，退出 1。改为独立用户临时目录后按同一 ACL 条件复验，不改写文件权限。Windows 上仅设 chmod 0600 无法保证任意父目录下的文件私有。成品须另验用户数据目录和文件的 ACL。
