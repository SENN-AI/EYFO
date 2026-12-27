# Mac 离线项目接力

按仓库 T28 操作单在 Mac 创建交接包，核验返回的海报和信息图，保留原件并在新副本上得到第二版信息图。这是交接人员使用的命令行流程。工作台内没有对应的便携项目打开按钮。

## Sub-features

- `handoff-seed` 创建可核对指纹的种子目录。
- `handoff-protect` 对非空目录拒绝重复写入，原件保持不变。
- `handoff-return` 核验回传，保留原件，同时输出下一次交接用的副本。

## How to get to it (user POV)

在仓库根目录使用 `docs/t28-a41-a44-win-plan.md` 第 1、3 节的 Mac 命令。助手仅操作自己创建的临时项目，不传输文件。Windows 接收、断网实机编辑和最后重开另验。

## Driving it with verify.mjs

Preconditions:

按[索引](README.md)准备。`"$V" kit` 一次跑完全部步骤，`$RUN` 表示助手独占的临时目录，以下为实际业务命令，观察器由助手附加。运行时不用提供任何用户项目或路径。

- **核对入口**。`node scripts/verify-win11-a22-a41-a44.mjs --help` 应返回 0，包含建包和核验回传两条命令。核对 `doctor.json` 和 `before.json`，目标目录均不存在。
- **创建种子**。`node scripts/verify-win11-a22-a41-a44.mjs seed-mac "$RUN/seed"` 应返回 0。对照 `seed.json`、`seed-manifest.json`、`seed.md` 与 `seed-after.json`。海报一版，信息图六槽，A22 有 100 个节点和 30 份不同素材，随包脚本与清单摘要相符。
- **重复建包**。对同一目录再执行上条命令，应返回 1 和 `unexpected-change`，目录内全部文件哈希不变。不得清空后重试来消除这个错误。
- **准备回传前提**。助手沿用仓库离线测试，用刚打包并已核对哈希的引擎加载本机 sharp，在自己的副本上执行 `collectProjects`，确认测试用改字，输出海报第二版、信息图第一版和三份 SVG。`return-before.json` 明示 Mac 夹具来源，保留全目录哈希。该步骤代替了 Windows 操作单中的源机与人工改字，不计作 Windows 通过。
- **核验并另存**。`node scripts/verify-win11-a22-a41-a44.mjs verify-mac-return "$RUN/return" "$RUN/seed/seed-manifest.json"` 应返回 0。仅新增一个 `T28-Mac-*`，含 `mac.json`、`mac.md` 和 `to-win`。`after.json` 中原始两目录保持不变，信息图版本为 2，首版保留，新清单与 `macRevision` 相同，开启与恢复的 SVG 相同、与关闭版本不同。
- **证据**。核对 `actions.json` 中五个退出码依次为 0、0、1、0、0。项目操作内 `networkOrProcessEvents` 为 0，另核对各阶段 `*-observation.json`。`windowsReopenPending` 必须为 true。清理后验证回执和摘要仍在。

## Gotchas

- 本页只验 Mac 命令和同机准备的回传文件。Windows 打包程序、跨机传输、字体跨机一致性、文件占用、原生交互和 A45 均未覆盖。
- 如果字体、sharp、README 素材或回传目录缺失，记对应阶段失败。不要借用他人交接包或运行外来脚本。
- 系统 Fontconfig 可能提示缺省配置缺失。保留该提示，仍需通过随包字体指纹和图像校验。
- 只有本地合成、素材和确认过的测试像素。文件存在本身无法证明模型生图。
