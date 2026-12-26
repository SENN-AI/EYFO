# T27 · Windows x64 运行时与双端中文字体

基线为 `SENN-AI/m1-wave2-integrate` 的 `f728c41`，本分支为 `SENN-AI/t27-win-runtime`。2026-12-27 在 Mac arm64 上完成针对 `3c05608` 初审与 `d182a26` 复审意见的离线复验。Windows 原生分支、打包运行和真实账号仍待分端验证。本次线上模型调用、登录触发和扣费请求均为 0。

## 发现和执行

- [generationHost](../desktop/platform/generation.ts) 从 [createCliPlatform](../desktop/platform/index.ts) 获取进程管理器。[生产运行时](../server/eyes/generation-service.ts) 在工具列表查询和创建适配器时都重新发现。未传隔离解析器时，[发现层](../server/eyes/agents/discovery.ts) 使用同一个管理器进行平台准备、版本探测和后续执行。关闭 Windows 管理器会中止正在准备的解析器。
- Windows x64 沿用 T26 的 `prepareWindowsResolver`，将入口绑定到工具名、项目根和已确认路径。受支持的 Codex 包装入口最终固定到原生程序。版本探测仅传 `--version`，执行仍经 `WindowsProcessOwner` 和 Job Object 复核。未安装返回 `not_installed`，两个工具都缺失时列表为空。核验失败会清除旧能力并显示不可用，不尝试登录、探测模型、切换工具或绕过审批。
- 准备 Windows 监督进程时，[win32-build.ts](../desktop/platform/win32-build.ts) 与 [win32-host.ts](../desktop/platform/win32-host.ts) 已调用 `windowsSystem()`，从进程中唯一匹配的 `System32\kernel32.dll` 推导系统目录并核对 `SystemRoot`。按需执行的是 `MachineGuid` 查询。生产发现通过 CLI 版本探测后，首次需要机器身份时才再次调用 `windowsSystem()` 并核验固定 `reg.exe` 的文件类型和真实绝对路径。禁用 shell，限定工作目录、环境、缓冲区和两秒超时，只查询 64 位视图下 `HKLM\SOFTWARE\Microsoft\Cryptography` 的 `MachineGuid`。只缓存 SHA-256，执行异常不向外传递原始输出。
- Windows agy 以用户目录下 `.gemini/antigravity-unified-session` 的设备、文件标识、大小、变更与修改时间摘要绑定本地会话。只检查元数据，拒绝重定向目录、链接、空文件和多硬链接。缺失或不安全时抛出 `No local session`。该约定参考本机同名会话文件，仍需 Windows 已登录实机确认。仅有文件不能证明远程登录有效或具备读图能力。
- Mac 保留原有签名验证、进程组管理、IOPlatformUUID 和钥匙串元数据查询。主进程、webRequest 凭据注入、预加载脚本、ASAR 解包范围均未改动。

## 字体

[Forge](../forge.config.cjs) 从仓库根逐级检查 `assets/fonts`，拒绝目录链接、重定向、额外文件、非普通文件和多硬链接。三份资源均按下表固定 SHA-256 校验原始字节，文本不转换换行符。配置加载时从已核对文件标识的句柄读取三份 Buffer，校验后仅在内存保留。

`packageAfterExtract` 在签名前逐级检查目标目录，新建 `fonts`，按白名单以 `wx` 独占写入已验字节，不向 `extraResource` 传入源码路径。Mac 模板的 `Electron.app` 随后由打包器改名。`postPackage` 再从每个成品根逐级检查目录、文件、单链接和摘要，任何不符均使打包命令失败。Mac 位置为 `EYES.app/Contents/Resources/fonts`，Windows 为 `EYES-win32-x64/resources/fonts`。

平台函数 `bundledFontDir()` 从模块位置解析源码、开发构建或 ASAR 外的目录，每次调用都独立检查路径、链接、文件集合和三份固定摘要。后续桌面海报调用方可传入 `{ fontDirectory: bundledFontDir() }`。本轮未新增海报路由。检查重打包后的 main、service 和 preload，三者都未包含该字体摘要，当前入口尚未调用此函数。Mac 包内实测覆盖资源复制、打包后校验和 Node 直接读取，运行时定位函数由源码与 CJS 隔离夹具覆盖。

Mac 包内三个文件与源码逐字节相同。在 Node 中将包内目录直接传给 `loadPosterFont`，sharp 渲染 24 px 的“中文”测得 46 × 23 px。测试中 Fontconfig 提示找不到默认配置，显式字体的加载、测量、覆盖表篡改拒绝和海报导出均通过。

| 文件 | Mac 包内 SHA-256 |
| --- | --- |
| NotoSansSC-EYES.ttf | `8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1` |
| coverage.txt | `fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a` |
| LICENSE.txt | `8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45` |

## 本机复验

Node 24.24.0、npm 11.21.3、Electron 45.8.2、sharp 0.34.5。以下命令全部重新执行，退出码均为 0。构建保留 Vite 的混合导入和大分块警告。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build`、`./node_modules/.bin/tsc -p desktop` | 通过 |
| `npm run desktop:package:mac` | Forge 配置的 postPackage 钩子执行通过，重打包 app.asar SHA-256 与初审版相同，为 `61d161bda03919d26cf939c49ec7d0f288375ca152aca1e440673705efa49cd4` |
| `npm run eyes:t02:test` | 2/2，允许 7、拒绝 80，过期及轮换为 401/200/401，三种启动退出路径均释放进程和端口，安装目录清单不变 |
| `TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" npm run eyes:t04:test` | 20/20，含本机签名 CLI 的版本和帮助查询、进程回收 |
| `TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" npm run eyes:t05:offline:test` | 17/17，隔离协议与候选回执 |
| `npm run eyes:t12:a21:test` | 54/54 |
| `npm run eyes:t27:runtime:test` | 8/8，Mac 原生及 Windows 隔离接口、双工具缓存、零提交、身份异常、字体来源及成品替换、中文渲染 |
| `npm run eyes:t10:test` | 6/6 |
| `npm run eyes:t27:test` | 16/16，含本次运行时测试 |

在 `3c05608` 的临时资源副本上复现了三种误放行，包括 `assets` 目录链接、字体硬链接和许可证篡改。修复后，同类反例在 Forge 与路径函数检查中均被拒绝。复测还覆盖了 `assets/fonts` 目录链接、逐一替换三份文件、包内追加换行和打包后硬链接。所有目录与文件替换均限于隔离副本。

在 `d182a26` 的隔离副本中，校验后替换源目录会让旧的递归复制带入额外文件，直到成品检查才报错。新增反例在加载后替换整个源目录，篡改全部三份文件并新增第四份文件。Mac 和 Windows 目录夹具均只收到原始三份已验字节，重复写入与目录重定向均被阻断。保留本工作树的 `out/EYES-darwin-arm64/EYES.app` 供复审。

## Windows 待验

- 现有 CI 的 `eyes:t27:test` 通配符覆盖[新增测试](../tests/eyes/t27-win-runtime.test.mjs)。Windows x64 分支读取本机指纹，为 `codex.exe` 和 `agy.exe` 分别编译隔离桩，显式绑定各自路径，不依赖预装入口。断言两者各自只有一次单参数 `--version`、缓存身份匹配且无已验证能力、无提交台账或请求占用文件，关闭后拒绝准备。Mac 上仅 Windows 隔离接口执行过，未实测 Windows 注册表、ACL、Job Object 或编译器。
- `npm run desktop:package:win` 后运行 `npm run eyes:t25:test`。[打包测试](../tests/eyes/t25-win-packaged.test.mjs) 追加资源校验，并由外部夹具在干净 CI 环境启动原包 utility，请求 `tools` 前确认尚未创建发现目录。在无 CLI 的 CI 镜像上，要求返回空列表、产生两份独立的新缓存且身份为空、能力为空。禁止出现 `receipts.v1.jsonl`、提交占用文件和残留任务目录，同时核验正常退出和安装清单不变。Mac 已检查测试及内嵌夹具语法。
- Windows 实际登录布局、真实模型读图、生图、回看及跨端联验未执行。本轮打包修复待主控安排独立复核。

## 后续桌面接入建议（P2，未在本轮改动）

- [design/font.ts](../server/eyes/design/font.ts) 校验文件内容后，sharp 仍按路径重新打开字体。桌面渲染接入时建议将已验字节写入受保护的私有副本，限制替换和链接，渲染期间保持副本有效，结束后回收。本轮的来源与成品检查无法消除两次读取之间的替换窗口。
- [agents/codex.ts](../server/eyes/agents/codex.ts) 仍在共享层为临时 `CODEX_HOME` 创建指向 `auth.json` 的符号链接。后续应将授权文件挂接和回收收口到平台层，核验 Windows 标准用户的权限、失败阻断和清理，不复制密钥、不触发登录。版本探测未覆盖这条真实执行路径。
