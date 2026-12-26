# AGENTS.md — EYFO / EYES 仓库工程约定

## 1. 权威来源

- 产品与架构规格：[docs/spec.md](docs/spec.md)
- 完整规划与分端验收标准（A01–A48）：[docs/plan/EYES-Electron-v1.2.md](docs/plan/EYES-Electron-v1.2.md)
- 分端验收台账：[docs/plan/EYES-Electron-v1.2.xlsx](docs/plan/EYES-Electron-v1.2.xlsx)
- 实施工单与依赖图：[docs/tickets.md](docs/tickets.md) 及 GitHub Issues（`SENN-AI/EYFO`）

## 2. 架构与安全硬约束

1. **单代码库双平台**：Mac 决定产品体验，Windows 从第一天参与兼容构建与校验；共享业务层不拼系统路径、不写两套业务分支，系统差异统一收口在 `desktop/platform/`。
2. **渲染进程隔离**：禁用 `nodeIntegration`，开启 `contextIsolation` 与 `sandbox`；本地服务通过 Electron `utilityProcess` 监听 `127.0.0.1` 随机端口，凭据只通过主进程 `webRequest` 短期注入，禁止放入 URL 或日志。
3. **人在回路与防静默覆写**：Agent 只能提交候选，严禁提供直接采纳、改锁、覆盖正式稿、重置工作区或执行任意脚本的工具。所有正式项目写入统一在本地服务层校验版本与锁。
4. **双层独立与真回执**：发现 CLI / 登录状态不得自动调用模型或扣费；“真实生图”须有生图工具事件与新图绑定，严禁拿文本回复或脚本绘图冒充生图。
5. **跨端项目干净性**：项目目录仅保存相对路径、内容指纹、稳定 ID、模板快照与受保护版本，严禁写入本机绝对路径、CLI 路径、账号凭据、私人案例库或可重放请求。
6. **上游基线与合规**：主基线为 `retake-tools/whiteboard` `9463a9dd369c5f026ad9963a84349a0a24dea8f0`（备选 `5ce8d980276569c945ebba3cd779565a806a84a9`），按需纯函数借鉴 `nexu-io/open-design` `ed27ee546ea8a3a99e8842dbf118c4ecce8073e1`；引入源码须保留 Apache-2.0 / NOTICE 及改动登记。

## 3. 编排与验收纪律

- **分工**：主控负责按依赖顺序调度、核查产物与合入、维护 GitHub Issue 状态；Codex Worker（`gpt-6.3-astra`，开发用 `high`，独立审查与疑难排错用 `xhigh`，严禁启用 fast 模式）负责按 Ticket 实施与验证。
- **阶段门禁**：M0 全部 Ticket 与适用验收项完成后必须暂停并向用户汇报，等待复估后再进入 M1。
- **证据分层**：严格区分构建自检、隔离夹具、实机交互、真实模型出图与联验，严禁跳过失败测试或删减断言。
- **浏览器验收**：涉及网页或界面测试、截图时仅使用 `ego-browser`（先执行 `ego-browser skill`）。
- **清理**：每个 Worker 回报前须清理本轮临时进程、端口与临时目录，只保留干净提交与必要证据。
