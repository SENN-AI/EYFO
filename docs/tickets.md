# EYES (EYFO) M0 + M1 实施工单与依赖图

- 父规格 Issue：[#1 [Spec] EYES (EYFO) Electron 双平台本地视觉艺术与设计工作台（M0 + M1）](https://github.com/SENN-AI/EYFO/issues/1)
- 规格文档：[docs/spec.md](./spec.md)
- 执行门禁：**M0（T01–T05、T24–T26）全部完成并验收后必须暂停，向用户汇报实测结果与 M1 工时复估，获准后再启动 M1。**

## M0：Mac 真出图 + Windows 同步构建与离线自检（优先执行）

| 顺序 | Issue | 任务 | Blocked by | 状态 |
| --- | --- | --- | --- | --- |
| 01 | [#2](https://github.com/SENN-AI/EYFO/issues/2) | [M0][T01] 冻结上游基线与 Mac 可复现冷构建 | None | done (`216f0d5`) |
| 02 | [#3](https://github.com/SENN-AI/EYFO/issues/3) | [M0][T24] 建立双平台 GitHub Actions 必检与跨平台测试入口 | #2 | done (`6b7a9db`) |
| 03 | [#4](https://github.com/SENN-AI/EYFO/issues/4) | [M0][T02] 构建 Electron 桌面核心、本地权威服务与 Mac 独立 .app | #2 | done (`bc7774e`) |
| 04 | [#5](https://github.com/SENN-AI/EYFO/issues/5) | [M0][T03] 联调 Mac 原生画布交互与 100 节点性能预验 | #4 | done (`dfdbd7a`) |
| 05 | [#6](https://github.com/SENN-AI/EYFO/issues/6) | [M0][T04] 拆分双层 Agent 能力发现、本机真生图后端绑定与进程回收 | #4 | done (`63a9d18`) |
| 06 | [#7](https://github.com/SENN-AI/EYFO/issues/7) | [M0][T05] 打通 Mac 独立应用首次跨层真实出图、回看、采纳与基础故障防护 | #5, #6 | done (`c0cf5db`) |
| 07 | [#8](https://github.com/SENN-AI/EYFO/issues/8) | [M0][T25] 构建 Windows x64 生产应用目录与离线打包自检 | #4, #3 | done (`ee78ad1`) |
| 08 | [#9](https://github.com/SENN-AI/EYFO/issues/9) | [M0][T26] 适配 Windows 本机可信 CLI 入口、安全传参与进程树回收 | #6, #8 | done (`069e6d3`) |

## M1：Mac 内测 + Windows 真机实测 + 跨端往返首版（M0 复估获准后启动）

| 顺序 | Issue | 任务 | Blocked by | 状态 |
| --- | --- | --- | --- | --- |
| 09 | [#10](https://github.com/SENN-AI/EYFO/issues/10) | [M1][T06] 打造极简工作台单入口与双端原生操作语义 | #7 | done (`b79137c`) |
| 10 | [#11](https://github.com/SENN-AI/EYFO/issues/11) | [M1][T07] 实现双层独立版本冻结、单层切换与跨层续接 | #10 | done (`f9325ad`) |
| 11 | [#12](https://github.com/SENN-AI/EYFO/issues/12) | [M1][T08] 补齐统一写入权限校验、外发收费核权、并发锁与异常恢复 | #11 | in-progress (core `24511d4` reviewed; wiring next) |
| 12 | [#13](https://github.com/SENN-AI/EYFO/issues/13) | [M1][T09] 实现参考图结构拆解、通用模板保存与中文隔离的显式偏好 | #12 | done (`815277b`) |
| 13 | [#14](https://github.com/SENN-AI/EYFO/issues/14) | [M1][T10] 交付分层可改字产品海报路径与统一 design.json 合成导出 | #13 | ready-for-agent |
| 14 | [#15](https://github.com/SENN-AI/EYFO/issues/15) | [M1][T11] 复用母模板交付 4/6 槽动态重排纯 SVG 信息图与偏好开关对照 | #14 | ready-for-agent |
| 15 | [#16](https://github.com/SENN-AI/EYFO/issues/16) | [M1][T12] 完成 Mac M1 内测版全量回归、异常恢复、性能终验与单端签收 | #14, #15 | ready-for-agent |
| 16 | [#17](https://github.com/SENN-AI/EYFO/issues/17) | [M1][T27] 完成 Windows 11 真机交互、HiDPI 缩放与本机独立真生图验收 | #12, #9 | ready-for-agent |
| 17 | [#18](https://github.com/SENN-AI/EYFO/issues/18) | [M1][T28] 实现跨平台项目双向接力、路径安全、字体一致与文件占用恢复 | #15, #8 | in-progress (engine `6ac8ef9` reviewed; round-trip next) |
| 18 | [#19](https://github.com/SENN-AI/EYFO/issues/19) | [M1][T29] 完成同一候选提交双端全量回归、支持矩阵与 M1 双端首版签收 | #16, #17, #18 | ready-for-agent |
