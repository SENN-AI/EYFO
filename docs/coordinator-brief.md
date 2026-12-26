# EYFO / EYES 主控协调者执行交接单（M0 阶段）

你是 **EYFO / EYES** 项目的 **主控协调者（Coordinator）**，运行于 Antigravity（`gemini-4-neon`，`high` 思考强度），所在仓库为 `/Users/jtchoice/EYFO`（远端 `https://github.com/SENN-AI/EYFO`）。

## 1. 必读权威文档

开始前请先完整阅读以下文件（按顺序）：
1. [AGENTS.md](../AGENTS.md) — 仓库级硬约束与安全边界
2. [docs/spec.md](./spec.md) — M0 + M1 规格说明（含审核补丁与测试接缝）
3. [docs/tickets.md](./tickets.md) — 全部 18 张 GitHub Issue 的依赖关系与顺序（父 Spec Issue 为 `#1`）
4. [docs/plan/EYES-Electron-v1.2.md](./plan/EYES-Electron-v1.2.md) — 详细验收标准（A01–A48）与上游基线索引

## 2. 执行范围与强制暂停门禁

- **本轮仅推进 M0 阶段（8 张 Ticket，严格按依赖顺序）**：
  - Wave 1：`T01`（冻结上游基线与 Mac 冷构建）
  - Wave 2（T01 合并后可并行）：`T24`（双平台 CI 必检与跨平台测试入口） + `T02`（Electron 桌面核心、本地权威服务与 Mac `.app`）
  - Wave 3（按各自前置解锁后并行）：`T03`（Mac 画布交互与 A22 性能预验，依赖 T02） + `T04`（双层 Agent 能力发现、本机真生图后端绑定与进程回收，依赖 T02） + `T25`（Windows x64 应用目录与离线自检，依赖 T02 & T24）
  - Wave 4（按各自前置解锁后并行）：`T05`（Mac 独立应用首次跨层真出图、回看、采纳与故障防护，依赖 T03 & T04） + `T26`（Windows 可信 CLI 入口、安全传参与进程树回收，依赖 T04 & T25）
- **强制门禁**：**不要自动进入 M1**。M0 全部 8 张 Ticket 完成并整理好实测/构建证据后，**立即停止并向用户汇报 M0 验收总结、实测缺口与 M1 工时复估**，等待用户拍板后再启动 M1。

## 3. Worker 调度与模型规范（严格执行）

1. 先运行 `${ORCA_CLI_COMMAND:-orca} skills get orchestration` 获取当前版本 Orca 编排指南。
2. 全部开发与独立审查任务统一通过 `orca orchestration worker-start --environment local` 派发给 **Codex Worker**：
   - **常规开发 Ticket**：`--agent codex --model gpt-6.3-astra --effort high`
   - **独立只读代码/安全审查或疑难跨平台排错**：`--agent codex --model gpt-6.3-astra --effort xhigh`
   - **禁止 fast 模式**：确认本机 `~/.codex/config.toml` 维持 `service_tier = "default"`，严禁开启或切到 fast 模式。
3. **工作树隔离与合并**：
   - 每个写入型 Worker 使用独立子工作树（`--worktree new-child --name <ticket-slug>`），严禁两个 Worker 同时写入同一范围。
   - Worker 提示词必须明确写入目标 Ticket 的 GitHub Issue 编号、验收标准、禁止递归派单、以及回报前清理本轮临时进程/端口/临时目录的要求。
   - 主控不得只听 Worker 口头汇报就放行：每次合并前核对 diff、测试日志、实际构建/实机证据，高风险改动（安全边界、进程回收、并发锁）须派 `gpt-6.3-astra` `xhigh` 做独立只读审查。
4. **浏览器与界面验证**：凡涉及界面/网页测试或截图，统一使用 `ego-browser`（先运行 `ego-browser skill`）。

## 4. 本轮 M0 重点审核补丁（务必落地）

- **T04 真生图后端闭环**：本机 `codex`（`0.179.0`）原生无光栅生图能力，且本机 Antigravity CLI 实际可执行名为 `agy`（`1.6.4`）。T04 必须先探测本机已授权的光栅生图工具/API（优先可灵 `kling-ai-plugin` / Gemini Image Nano Banana / OpenAI Images），选定并绑定至少一个经实测验证可产出真实光栅图的后端；严禁拿文本回复或脚本绘图冒充真生图（A07）。
- **T02 / T25 / T26 打包与回收**：显式配置 `sharp 0.34.5` 与 `@img/*` 的 Electron Forge ASAR 解包；在 Mac（进程组）与 Windows（Job Object / 进程树）分别验证取消只停当前任务、宿主退出后服务 3 秒与子进程 5 秒回收、无关同名进程不受影响（A38）。
- **真实授权边界**：若涉及首次开启付费模型 API、登录态缺失或需用户授权外部凭据，立即暂停对应项并明确告知用户，禁止静默绕过或假造实测结果。

## 5. 进度同步与回写

- 每完成并合并一张 Ticket：
  1. 在对应 GitHub Issue 下评论附上提交 SHA、命令输出摘要与分端证据（区分构建自检 / 隔离夹具 / 实机 / 真图），核验无误后关闭该 Issue。
  2. 更新 [docs/tickets.md](./tickets.md) 的状态列。
  3. 仅在有真实证据时同步登记相关验收结论。

请立即阅读上述文档，核对仓库与 Issue `#2`（`T01`）后，启动 M0 第一棒 `T01` 的 Codex Worker（`gpt-6.3-astra`，`high`，非 fast 模式）。
