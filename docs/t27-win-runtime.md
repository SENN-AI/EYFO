# T27 · Windows x64 运行时与双端中文字体

基线为 `SENN-AI/m1-wave2-integrate` 的 `f728c41`，本分支为 `SENN-AI/t27-win-runtime`。2026-12-27 在 Mac arm64 上完成离线复验。Windows 原生分支、打包运行和真实账号仍待分端验证。本次线上模型调用、登录触发和扣费请求均为 0。

## 发现和执行

- [generationHost](../desktop/platform/generation.ts) 从 [createCliPlatform](../desktop/platform/index.ts) 获取进程管理器。[生产运行时](../server/eyes/generation-service.ts) 在工具列表查询和创建适配器时都重新发现。未传隔离解析器时，[发现层](../server/eyes/agents/discovery.ts) 使用同一个管理器进行平台准备、版本探测和后续执行。关闭 Windows 管理器会中止正在准备的解析器。
- Windows x64 沿用 T26 的 `prepareWindowsResolver`，将入口绑定到工具名、项目根和已确认路径。受支持的 Codex 包装入口最终固定到原生程序。版本探测仅传 `--version`，执行仍经 `WindowsProcessOwner` 和 Job Object 复核。未安装返回 `not_installed`，两个工具都缺失时列表为空。核验失败会清除旧能力并显示不可用，不尝试登录、探测模型、切换工具或绕过审批。
- 仅在需要机器身份时调用 `windowsSystem()`。它从进程中唯一匹配的 `System32\kernel32.dll` 推导系统目录并核对 `SystemRoot`。另核验固定 `reg.exe` 的文件类型和真实绝对路径。禁用 shell，限定工作目录、环境、缓冲区和两秒超时，只查询 64 位视图下 `HKLM\SOFTWARE\Microsoft\Cryptography` 的 `MachineGuid`。只缓存 SHA-256，执行异常不向外传递原始输出。
- Windows agy 以用户目录下 `.gemini/antigravity-unified-session` 的设备、文件标识、大小、变更与修改时间摘要绑定本地会话。只检查元数据，拒绝重定向目录、链接、空文件和多硬链接。缺失或不安全时抛出 `No local session`。该约定参考本机同名会话文件，仍需 Windows 已登录实机确认。仅有文件不能证明远程登录有效或具备读图能力。
- Mac 保留原有签名验证、进程组管理、IOPlatformUUID 和钥匙串元数据查询。主进程、webRequest 凭据注入、预加载脚本、ASAR 解包范围均未改动。

## 字体

[Forge](../forge.config.cjs) 在复制前检查资源目录只含三个预期文件。Mac 位置为 `EYES.app/Contents/Resources/fonts`，Windows 为 `EYES-win32-x64/resources/fonts`。平台函数 `bundledFontDir()` 从模块位置解析源码、开发构建或 ASAR 外的目录，检查目录、文件、真实路径和链接数。桌面海报调用方可传入 `{ fontDirectory: bundledFontDir() }`。本工单未新增海报路由或修改 [字体内容校验](../server/eyes/design/font.ts)。

Mac 包内三个文件与源码逐字节相同。在 Node 中将包内目录直接传给 `loadPosterFont`，sharp 渲染 24 px 的“中文”测得 46 × 23 px。测试中 Fontconfig 提示找不到默认配置，显式字体的加载、测量、覆盖表篡改拒绝和海报导出均通过。

| 文件 | Mac 包内 SHA-256 |
| --- | --- |
| NotoSansSC-EYES.ttf | `8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1` |
| coverage.txt | `fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a` |
| LICENSE.txt | `8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45` |

## 本机复验

Node 24.24.0、npm 11.21.3、Electron 45.8.2、sharp 0.34.5。以下命令退出码均为 0。构建保留 Vite 的混合导入和大分块警告。

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck`、`npm run build`、`./node_modules/.bin/tsc -p desktop` | 通过 |
| `npm run desktop:package:mac` | 通过，最终 app.asar SHA-256 为 `61d161bda03919d26cf939c49ec7d0f288375ca152aca1e440673705efa49cd4` |
| `npm run eyes:t02:test` | 2/2，允许 7、拒绝 80，过期及轮换为 401/200/401，三种启动退出路径均释放进程和端口，安装目录清单不变 |
| `TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" npm run eyes:t04:test` | 20/20，含本机签名 CLI 的版本和帮助查询、进程回收 |
| `TMPDIR="$(getconf DARWIN_USER_TEMP_DIR)" npm run eyes:t05:offline:test` | 17/17，隔离协议与候选回执 |
| `npm run eyes:t12:a21:test` | 54/54 |
| `npm run eyes:t27:runtime:test` | 5/5，Mac 原生及 Windows 隔离接口、无 CLI、仅版本探测、身份异常、字体路径和渲染 |
| `npm run eyes:t10:test` | 6/6 |
| `npm run eyes:t27:test` | 13/13，含本次运行时测试 |

## Windows 待验

- 现有 CI 的 `eyes:t27:test` 通配符覆盖[新增测试](../tests/eyes/t27-win-runtime.test.mjs)。Windows x64 分支读取本机指纹，核对解析器范围，用隔离编译的原生 CLI 记录唯一一次 `--version`，再检查关闭后拒绝准备。Mac 上仅 Windows 隔离接口执行过，未实测 Windows 注册表、ACL、Job Object 或编译器。
- `npm run desktop:package:win` 后运行 `npm run eyes:t25:test`。[打包测试](../tests/eyes/t25-win-packaged.test.mjs) 追加资源校验，并由外部夹具在干净 CI 环境启动原包 utility，单独请求一次 `tools`，断言空列表、正常退出和完整安装清单不变。Mac 已检查测试及内嵌夹具语法。
- Windows 实际登录布局、真实模型读图、生图、回看及跨端联验未执行。独立安全审查由主控另行安排。
