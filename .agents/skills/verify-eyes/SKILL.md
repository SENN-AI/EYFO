---
name: verify-eyes
description: "在 EYFO 仓库验证 EYES 的 macOS Electron 启动与本地服务、工作台文字和项目搜索交互、离线项目接力 CLI。适用于回归、排障和交付取证。界面只用 ego-browser。"
---

# 验证 EYES

从仓库根目录操作。先读[功能索引](features/README.md)，选一个完整功能。优先启动 Electron。桌面自检、隔离工作台交互、接力命令行分别给结论。任一失败均保留，其他已获准的独立项可继续。

## Launch

适用 Apple Silicon Mac、Node 24（仓库 .nvmrc 指定 24.18.0）、同一锁文件安装的本机依赖，含 sharp 和 Electron 45.8.2。使用独占的构建目录。缺依赖时在空工作树按仓库 README 准备，禁止覆盖共享依赖、使用用户项目或自动联网补包。无需账号、API key、测试图片或外部服务。

```sh
V=.agents/skills/verify-eyes/verify.mjs
ego-browser skill
(
  set -eu
  mkdir -p .scratch/verify-eyes
  T=$(mktemp -d "$PWD/.scratch/verify-eyes/build-XXXXXX")
  trap 'test -d "$T" && test ! -L "$T" && rm -r -- "$T"' EXIT
  env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$T" TMPDIR="$T" \
    npm_config_cache="$T/npm" npm_config_offline=true "$(command -v npm)" run desktop:build
)
```

阅读到 `[ego-browser:skill] end of guide`。缺工具或指南失败时停止界面项，报告原因，不换工具。构建必须返回 0，且 `dist/index.html`、指向的 JS 和 `dist-electron/{main,preload,service}.cjs` 都来自当前构建。不要用上游 `npm run dev` 的 18770 端口验收 EYES。

```sh
"$V" doctor
"$V" desktop
```

除独立的 `doctor` 外，每条验证命令自行启动、检查、取证并退出，首行打印本轮证据目录。`desktop` 运行本地 Electron 可执行文件，参数为 `. --user-data-dir=$RUN/data --eyes-self-check --eyes-quit-on-request`。`$RUN` 由助手独占创建。应用在空目录建首张画板，主进程只向自己的窗口注入短期凭据，utilityProcess 监听随机 127.0.0.1 端口。只有 `image-check.json` 的工作台初始化、会话轮换、流重连和本地图片校验均成功才算启动完成。走应用内置退出请求回收。

本版本 `desktop/main.ts` 限定主窗口、禁用 DevTools。当前 ego-browser 的 TaskSpace 不能直接接管该窗口。不要复制会话头、直连私有端口操作、打开调试端口或另用界面驱动。`desktop` 只证明原生自检。交互用仓库 `tests/eyes/t12-browser-fixture.mjs --missing`，它加载构建后的工作台与实际本地服务，提供最小桥接和隔离代理，模型适配器不可用。需能监听两个随机回环端口。等待 `.eyes-desk[data-ready="true"][data-saving="0"]`、输入框、`t12-chat` 标识和空画板。仅弹窗或仅健康检查成功均不够。

**界面夹具的额外准备**。助手在本轮 `$RUN/dist` 独立复制构建，只给副本的 HTML 头加入 `<meta name="google" content="notranslate">`，再以 `$RUN` 为工作目录启动 T12。移除该标记后入口必须逐字等于构建原件，其他文件逐个比对 SHA-256。T12 仍按仓库原逻辑提供桥接。不要改项目的 `index.html`、构建原件或用户浏览器的翻译设置。Electron 不经过该副本。

## Doctor

异常时先在仓库根运行 `"$V" doctor`。它只读提交号、Node、Electron、入口和构建文件指纹，输出到终端，不碰任何现有实例。比对本轮 `launch.json` 的 `build`，重建或切分支后必须重跑。单独执行仅能判断构建条件。

每个模式在 Drive 前另做本轮只读核验，结果写在 `doctor.json`。不接受外部 PID、路径、端口或已有会话。

- 桌面要求回执 PID 与子进程相同、版本和架构吻合、`lsof` 证实端口属于回执中的服务 PID，裸 GET `/api/local/health` 必须返回 401。窗口内已授权读取由自检回执证明。
- UI 要求两个监听端口均由本轮夹具 PID 独占。ego-browser 在本轮选定的工作台页内只读健康、快照和项目列表，三次 GET 都应为 200，且服务为 eyes、项目为 proj_eyes、画板为 board_eyes，只有“未命名项目 1”。失败时不得继续点击。
- CLI 无常驻进程。`kit` 先在新目录运行仓库命令的 `--help`，核验两个 Mac 入口、构建指纹和空输出路径，再执行功能。

## Drive

每次选一条完整路线。把 `V` 设为上面的可执行文件路径。界面按指南先看快照，逐步记录操作并等待状态变化。每条界面路线使用新 TaskSpace，禁止接管旧页面、登录或并发驱动同一空间。

助手先用 `task.tabs()` 核对新空间内助手所开的初始页。初始页为 `about:blank` 时直接使用。遇到 `chrome://newtab/` 等浏览器新标签时，在**同一空间**调用 `task.newPage()`，核实新页归属且为 `about:blank` 后才导航到本轮回环地址。不要在浏览器新标签上执行页面操作，不改扩展权限。后续轮次只复用回执记录的空间和页号，每轮重新核对归属与完整 URL。

每次操作和取证前核对本轮 URL、桥接、保存状态、字体、项目名和视口内可见的 `.eyes-tabs > strong` 原文 `EYES`，就绪检查限 5 秒。取证前等两帧，读取 `page.snapshot({ scope: 'full_page' })`。须在同一份 ARIA 中看到独立的 `text "EYES"`、项目名和步骤内容。快照不齐时只重读，最多四次，经过 3 秒不再发起下一轮采样。禁止重放动作、拼接旧快照或把翻译后的“眼睛”当作通过。

| 验证命令 | 功能及通过条件 |
| --- | --- |
| `"$V" text` | [本地文字](features/text.md)通过按钮和回车各添加一次，重载两条仍在 |
| `"$V" edit` | [行内改字](features/edit.md)取消不写盘，回车与失焦各保存一次 |
| `"$V" search` | [项目搜索](features/search.md)查最近项目和项目页，空结果可恢复，画板不变 |
| `"$V" kit` | [Mac 接力命令](features/handoff.md)创建离线包、拒绝重复写入、核验回传并产生第二版，回传输入由本机夹具准备 |

只用 `ego-browser nodejs` 执行页面操作、读取页面与截图。禁止在页面写内部状态、直接 POST、模拟采纳、启用工具或点击生成。`--missing` 不证明未提交，必须核对下述观察记录。缺前置数据、入口不可达、超时、授权不明均报告失败或阻塞，附失败步骤，不用其他入口的通过补齐。

## Evidence

每次运行保留 `test-results/verify-eyes/模式-随机串/`。核对 `launch.json`、`doctor.json`、`actions.json`、`before.json`、`after.json` 和 `cleanup.json`。报告命令、退出码、提交、功能 ID、入口与证据相对路径。失败看 `failure.json`、子进程退出信号和已产生的文件，未到达的阶段没有证据。不得记录会话头、原始请求、账号、用户项目或真实提示词。

- UI 核对 `ego-space.json` 里的空间编号和初始页。`ego-rounds.jsonl` 须按 `launch → doctor → drive → finish` 恰有四条，空间编号一致，所选页号一致，允许所选页和初始页不同。逐轮要求退出码 0，回执和对应证据齐全。兼容 ego-browser 2.3.1，助手先声明函数再单独 `await` 调用，成功依据取自独占目录的文件，不依赖 console.log 写向哪个流，不保存原始输出。
- `renderer.json` 记录夹具副本与原件指纹。`ui-identity.jsonl` 逐组记录页号、DOM 原文、翻译标记、视口与各次 ARIA 采样结果。核对 `ui-before`、中间状态和 `ui-after` 的 ARIA、PNG、`ui-actions.jsonl` 及磁盘逐版内容。文字、改字、搜索应分别有 6、10、10 组图文。`snapshot.json` 是初始版，后续从 `board-0000000001.json` 连续递增。重载必须和最新版一致。
- ego-browser 2.3.1 的 `page.screenshot()` 曾在画布切换后超时。助手仅用当前 ego 页的 `page.cdp('Page.captureScreenshot', …)` 按原设备像素截取视口，校验 PNG 文件头尾及视口尺寸乘以像素比。每次限 3 秒。仅遇 `EGO_CDP_REQUEST_TIMEOUT`，记录 `ui-timeouts.jsonl`，复核原空间、页号、地址、DOM、视口和新 ARIA，确认角色与文本未变才重截一次。比对忽略临时 ref 编号和无名布局容器，保留两份原文及 `*.recheck.aria.txt`。后续操作前重新读快照。失败时查 `ego-阶段-error.json` 的步骤与错误码、`failure-disk.json` 的已落盘版本、已留图文和清理记录。缺截图须判失败，严禁补点按钮。
- 在 `observation.json` 查看 `libraryReads`、`posts`、`canvas` 和 `generation`。要求实际读到项目列表，只接受首张画布上的预期操作，以及生成接口的 `status` 查询，至少一次。三条路线均禁止 `POST /api/eyes/library` 和任何其他写入。检查回环连接、零执行记录、无新增图片、候选、导出和请求台账。
- 桌面核对快照和 16×16 PNG 文件指纹。图片来自本地 sharp 自检。原生自检不证明人工交互或真实生图，也没有全机网络审计。
- CLI 核对清单、命令输出摘要、原件及副本哈希、版本变化与 `*-observation.json`。Node 诊断通道只覆盖受观察的进程。`tsx` 查询独占临时目录中不存在的父进程管道会记为 `missingTsxPipe`，打包允许仓库 esbuild。未识别的连接、HTTP 或其他子进程判失败。不得由局部计数推断整机流量或外部账单。

## Cleanup

命令自动执行，失败也进清理流程。界面成功时另起一轮执行 `task.finish({ keep: [] })`，只关自有页面，核对 `cleanup.json` 的 `browserCleanup` 为 `finished`。出错不调用 finish，逐页复查归属和地址，再关闭本轮仍可安全关闭的工作台页及初始页。轮次之间中断时，助手可在记录的原空间补做一次清理。用户接管即停，不接管回来。失败时核对 `ego-cleanup.json` 的关闭列表及 `browserCleanup`。若为 `user-control` 或 `unconfirmed`，报告接管或未核实的页面，不能用进程退出推断页面已关闭。

桌面使用 `self-check.quit`，夹具向本轮子进程句柄发送 SIGTERM。退出超时仅对仍存活的同一句柄升级并记失败。禁止按进程名清杀、清用户缓存或回收其他运行目录。

`.scratch/verify-eyes/` 下每次使用不同空目录，独立 HOME、TMPDIR 和桌面数据。只回收本轮同一 inode 的临时树。`cleanup.json` 应有 `scratchRemoved: true`、`live: []`、`open: []` 及仍存在的 `kept` 文件。再核对 `ok` 和命令退出码，失败后的清理成功不能算功能通过。若强制中断导致缺回执，先核对目录归属、PID、端口和文件占用，归属不明时停下报告，不可批量删除。构建产物与证据独立保留。

## Helpers

[verify.mjs](verify.mjs) 是唯一可执行入口。只接受上列六个子命令。在应用源码、依赖和构建内容稳定时，运行目录、临时数据和端口互相独立。构建不要与验证并发。已有同版本打包件时，`npm run eyes:t02:test` 可另验原生包和服务边界，要求 `out/EYES-darwin-arm64/EYES.app` 及独立桌面环境。`node --import tsx --test tests/eyes/t25-atomic.test.mjs`、`npm run eyes:t28:engine:test` 和 `npm run eyes:t28:kit:test` 属于本地文件及引擎回归。按授权在独立 HOME、TMPDIR 中执行，不能替代功能页证据。

新增或修改入口时，同步更新[索引](features/README.md)、对应功能页与助手，重新验证受影响的入口和清理结果。
