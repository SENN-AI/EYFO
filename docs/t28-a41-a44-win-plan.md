# T28 / T29 · Windows 11 x64 往返与 A22 操作单

适用 Issue #18、#19。以 [A22、A41–A45](plan/EYES-Electron-v1.2.md) 为签收依据。先按 [T27 准备步骤](t27-win11-plan.md) 取同一候选 SHA 的 A36 完整包、exe 和 ASAR 指纹，在接入任何 CLI 之前做本单。T27 的资源管理器启动、A39、A05–A07 及 A40 仍单列。本单全程断网，无模型调用或费用授权。

**当前只完成 Mac 离线回归，Windows 实机待验。** 在基线 `f728c41` 上，桌面提供原生 A22 探针，尚无便携项目打开入口，[Forge 白名单](../forge.config.cjs) 也没有收录中文字体。下方的改字和导出在 Windows 便携 Node 进程内调用同版 T10/T11/T28 引擎。只有 A22 启动 EYES.exe。应用包字体、桌面交互、真实跨机最后一跳和 A45 必须分别留证。

## 1　Mac 生成测试包

在干净的候选提交根目录使用 Node 24。首次按锁文件安装依赖。选择本地、较短、尚不存在的输出目录。

```sh
git rev-parse HEAD
npm ci --no-audit --no-fund
node scripts/verify-win11-a22-a41-a44.mjs seed-mac "$HOME/T28 种子"
```

- 本机单独保留提交 SHA、`seed-manifest.json`、`seed.json` 和 `seed.md`。清单只含摘要、版本、槽数与尺寸。海报为 1280 × 720，含受锁透明产品和带 C2PA caBX / JUMBF 结构的 PNG 底图。这是离线容器夹具，不含真实签名或模型生成证明。
- 整个种子目录带有 `海报 接力`、`A22`、`fonts`、许可、报告和**生成后的同名 .mjs**。生成程序打包同版引擎和 JS 依赖，内置本轮清单 SHA-256。Windows 只需这个目录、便携 Node 24 x64 和完整应用包。不要只拷脚本源码，也不要把其他批次的文件混入目录。
- 用保留原字节的方式传输。若用 ZIP，Mac 在种子目录内执行 `/usr/bin/zip -X -r "$HOME/T28.zip" . -x '*/.DS_Store' '.DS_Store' '*/._*' '._*'`。解压后核对中文目录。避免 Finder 旁文件、硬链接和目录联接。所有交接都用副本，断开原路径后再验，保留失败现场。

## 2　Windows 一条命令采集

在 Windows 11 x64 本地桌面使用独立测试账户。退出其他 EYES，断开网卡与 VPN，保持单屏、缩放和电源模式不变。确认没有全局 Node、Codex、agy 等 CLI。系统 PowerShell 须可用，TEMP 和交接目录均用本地 NTFS 短路径，T28 完整文件名上限 240 个 UTF-16 码元。目录过长时换短目录重新解压。

在包外目录放好 `tools\node.exe`、`EYES-win32-x64\`、`T28 种子\`，用 PowerShell 打开此目录。用 `Get-FileHash` 核对随包 .mjs 与 **Mac 留存**的 `verifierSha256`，核对 EYES.exe 和 resources\app.asar 与 A36 同版记录。只执行核验过的原件。把下方占位符替换为 40 位小写候选 SHA，输出目录须尚不存在。

```powershell
.\tools\node.exe ".\T28 种子\verify-win11-a22-a41-a44.mjs" verify-win ".\EYES-win32-x64" "<候选SHA>" ".\T28 种子" ".\Win 记录"
```

1. 等待五次独立启动与退出。期间不要操作窗口。脚本为每次启动复制独立用户目录，沿用 [Mac A22](../scripts/benchmark-a22-mac.mjs) 的 100 节点、30 张 2048 × 1152 唯一图片及 384 宽缩略图。前四次 cold，第五次 measure。系统磁盘缓存不清空。另在台账记机器配置、显示器、电源及系统缓存状态。
2. A44 在临时目录独立保存六槽项目。PowerShell 子进程用 FileShare.Read 持有清单，要求真实写入到达替换点并被系统拒绝。占用中重读旧稿，释放句柄后用同一操作重试，再重复提交，依次新增 1、0 版。核验完整目录并恢复到新目录。A22 或 A44 单项失败会保留待验码，并继续采集其他项。
3. 出现提示后，认可把测试海报标题从「自在听见世界」改为「轻松听见世界」时输入 `1` 并回车。其他输入停止改字。只对测试副本追加一版并导出 PNG。Windows 随后新建六槽信息图，实际切换偏好 2∶1 → 1∶1 → 2∶1，检查每条连线和恢复后一致性。原始种子不写入。
4. 检查 `$LASTEXITCODE` 和 `Win 记录\verify-win.json`、`verify-win.md`。确认有 `projects`、`networkOrProcessEvents = 0` 和 `offlinePrePost = true`，再传回完整的 `Win 记录\return`。两个脱敏报告另存，放在 return 外层。保留 Windows 本机原始 return 用于最后一跳。不要回传用户目录、原始日志或临时工作区。

## 3　Mac 对账与信息图最后一跳

用相同候选提交，在仓库根目录对 Windows 副本运行。第二个参数必须来自 Mac 留存原件。

```sh
node scripts/verify-win11-a22-a41-a44.mjs verify-mac-return "$HOME/Win 记录/return" "$HOME/T28 种子/seed-manifest.json"
```

- 严格执行 [T28 整目录校验](t28-a42-a44-engine.md)。拒绝额外文件、链接、私密字段、未结任务、损坏或缺失的素材。海报从两版清单还原首版并逐字节对账，核对选稿、锁、模板、图层、产品与底图指纹。再以本地字体重排，复核改字内容和 PNG。信息图逐项比对六槽设计、三份净化 SVG 和预览。
- 成功后在 return 同级新建 `T28-Mac-*`，内含 `mac.json`、`mac.md` 和 `to-win`。对照 Windows 报告核对 `seedSha256`、两份 `head`、原图、导出和字体摘要。Mac 只在新副本中把中心文字「需求分析」改为「需求汇总」，保存第二版并重新导出 SVG。保留原 return 不变。
- 只把 `to-win` 完整传回原 Windows 工作目录。在该机用同一批次的种子与应用执行下方命令，再核对 `close-win.json` 的 `finalHop.original`、`finalHop.macRevision` 与 Mac 报告。缺此步骤，信息图仍待 Windows 重开。

```powershell
.\tools\node.exe ".\T28 种子\verify-win11-a22-a41-a44.mjs" close-win ".\EYES-win32-x64" "<候选SHA>" ".\T28 种子" ".\Win 重开" ".\Win 记录\return" ".\to-win"
```

## 4　读单与签收边界

| 记录 | 判断方式 |
| --- | --- |
| 退出码 | 0 表示该命令的检查完成。1 表示入口、参数、输入或写单失败。2 表示 Windows 报告有待验或超标，按 pending 逐项处理。换新输出目录重试，禁止覆盖证据。 |
| A22 | 从启动到探针首次选中节点后的 EYES_READY，5 次中位数 ≤ 4000 ms。三组各 100 次从输入到对应帧，升序取第 95 个。工单 kitBudget 要求各 ≤ 120 ms、峰值 ≤ 2 GB（2,000,000,000 字节）。规划 planTiming 要求各 ≤ 100 ms。两项分列，101–120 ms 仍不能签规划。 |
| 资源 | peakKiB 为 Electron 每 25 ms 采样的全应用工作集之和的峰值，bytes 为应用目录文件总字节。streaming 是离线检查素材期间的 10 次拖动，生成中响应和网络另验。缺 EYES_RESULT、无标准输出、异常退出、样本不足或落盘版本数不符都不能填零通过。 |
| A41 / A42 | 只接受固定非敏感测试数据。断网与 CLI 环境在首尾检查，项目操作期间观察 Node 的客户端套接字、HTTP、Undici 和子进程事件，出现事件即拒绝。这一观察不覆盖整机流量或桌面其他进程，应用实测仍要核台账与无自动调用。 |
| A43 | 套件字体按文件和 coverage 摘要验证。另检应用目录及 ASAR 内同名字体。缺少时记录 A43-app-font，不用套件字体抵消。文字框、锚点、换行须一致，允许墨迹框各字段差 3 像素，预览按 32 像素分块核对。完整签收还要实测两端 DOM、长中文、4 / 6 槽、缺字阻断和人工替换后的重测。 |
| A44 / A45 | Windows 必须有 windows-share 阻断恢复实测。另在 Windows 补只读目录、写入中断、桌面重试与另存。核同一候选的真实包指纹、两端 A23、模型与其他证据。命令行提交号仅为登记，任何脚本通过都不自动签收或发布。 |

开发回归用 `npm run eyes:t28:kit:test`。Mac 使用真实文件系统只读阻断、打包后的 JS 和本机 sharp 模拟接力，未启动 Windows、Electron 或在线模型。A22 统计边界用离线数列验证。不得将本地结果填入 Windows 实机栏。
