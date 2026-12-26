# T10 · 分层产品海报与 A14 验证

2026-12-27，Wave 1 基线 `5dc02fc`，macOS 26.6.2 arm64，Node 24.24.0，npm 11.21.3，sharp 0.34.5。

**真实背景已生成两张，选 B 改字、导出和重开均已实测。原始 PNG 直接入项目仍受阻，A14 暂不全量签收。** 两张原图都含 T28 不接受的 `caBX` 块。下文分别记录原图直合成、项目副本重开和离线夹具证据。未提交测试图片、项目目录、账户或可重放请求。

## A14 真实双稿 · 2026-12-27 Mac

测试提交 `b0ba420289168cef0e5df556f914f28d34c49be4`。本轮重新执行 `npm ci --no-audit --no-fund --prefer-offline` 和 `npm run eyes:t10:test`，退出码均为 0，离线 6 项全部通过。

### 授权与工具事件

用户授权本机签名 Codex CLI 0.179.0-alpha.5.1，经 `codex-image-generation` 适配器使用 OpenAI / ChatGPT Pro 的 app-server 原生 `image_generation`。请求模型为 `gpt-6.3-astra`，实际底层生图模型和额度消耗未知。暖色 A、冷色 B 各提交一次通用空景描述，每次一张，附件均为 0。产品、文案和项目文件均留在本地。无理解、回看或其他模型调用，应用层重试 0 次。

两次均通过账号档位、原生生图能力、线程模型与提供方检查。每次均收到一对同线程、同轮、同事件 ID 的 `imageGeneration` 开始与完成事件，随后收到完成的 turn 和保存文件路径。AgentHub 校验本次专属目录新文件、完整解码和事件防重。台账依次为两组 `submitted → candidate_ready`，请求标识不同。事件列仅记录 ID 的 SHA-256 摘要。

| 实图 | 原生事件摘要 | 原 PNG SHA-256 | 尺寸 | 字节数 | 至候选就绪 |
| --- | --- | --- | --- | ---: | ---: |
| A 暖色 | `056db360df910038bd66a61864d2db5d104e17d9110dbbd8dadbad6b03db39d2` | `9f3dd863a535d048e77d08d6bff66bb988d5b754eb6c07c152dbb7a52c9852c8` | 1122 × 1402 | 1,618,703 | 39,629 ms |
| B 冷色 | `6c452d3a6a851b184d1dbca6b2365623aeec5d9f8508570dc117793e53254c9d` | `fa52ef75a3b02e9e5aea98c040e52c90e5bead5c3968f6a4cd5045313c976e89` | 1122 × 1402 | 1,403,669 | 35,596 ms |

### 原图直合成与项目重开

1. **发现兼容问题。** `generatePosters` 收到 A 后，T28 `verifyFile` 在 PNG 块白名单检查处返回 `private_metadata`，双稿流程在提交 B 前中断。保留 A 原件，单独通过同一 AgentHub 和原生适配器提交尚未调用的 B 一次。B 也在本地复现相同拒绝。两图各含一个 23,654 字节的 `caBX` 数据块，含块头和校验共 23,666 字节。未放宽校验，未重发 A。
2. **原图对照。** 自制 480 × 720 透明随行杯 PNG，25,411 字节。产品与两份生成原件全部按原字节保留到复验结束。在临时目录单独保存引用原件指纹的 A、B 和改字 B 三份分层源稿。独立进程重读源稿、核验原件与 AgentHub 候选文件逐字节一致，用 `renderPoster` 直接合成，每份输出与下述项目版本的 PNG 逐字节相同。
3. **项目路径。** 本轮临时测试脚本为两张背景各建立一份不含 `caBX` 的本地副本，未重新编码。逐字节比较 PNG 压缩图像数据 `IDAT` 和解码后的全部 RGBA，均与对应原图一致。通过本地只读输入将两份副本交给 T10 排版与合成，复用 T09 母模板。该导入步骤只在测试脚本中执行。**项目保存的是副本指纹，不能据此认定 T28 已支持完整原始 PNG。**
4. **选稿与改字。** 保存选稿 B 后，独立进程打开项目，将「一杯清凉随行」改为「清凉随心出发」，导出 PNG 后追加版本。再次用独立进程重开，当前指针与选中指针一致，仍选 B。找回 A 和原 B 后，源稿与预览均和选稿前一致。三个版本各自有独立源稿和 PNG。每份源稿均通过 T28 严格校验，锁定背景和产品，标题、痛点和两条卖点保留为文字。只有标题内容、测量行和测量框变化。
5. **像素与调用。** 导出 1024 × 1280 PNG，1,215,797 字节。与原 B 比较，16,663 个变化像素全部位于标题区，区外差异为 0。产品框内 92,459 个不透明像素与缩放后的产品一致，352,969 个全透明位置与 B 底图一致。目检 A 暖、B 冷，中文清晰。重开后重新导出与首次导出逐字节一致。产品及项目内两份底图从入项到重开均逐字节不变。两次生成后已关闭受管进程，选稿、改字、导出、重开和对照合成前后台账逐字节相同，新增生图调用 **0**。

| 本轮实图复验对象 | SHA-256 |
| --- | --- |
| 透明产品原件 | `f397d426a7d7c730618f3d5efe5eaa745d72e4c4c865e62ae2edcc5b44df0088` |
| 项目背景 A | `71387a568ec2ff4a713591fbcd62ad42711ace6913916ef06a376455e5a73846` |
| 项目背景 B | `afce224049aaaffb33e00d58881d7f1cc4a202f3077c4a159875782080a948ce` |
| 合成 A | `dad9d2a4c0e3667922c3b1028c8aa89e469e65fdd79299cffcdcb03b469d1288` |
| 合成 B | `caf9e65bbc960e2acdbec90d5d2aa3c589f0a75059d58fb29f2c07b4d612083a` |
| 改字 B 导出 PNG | `acc5a323aa7168693bbe991d5aa312c93d1747acbafb3302044fe1c45e740159` |
| 改字 B 项目 design.json | `d5dff20e54063dd47b03d56570e895250534f91ce0fdf00d5c978852fa2ebfeb` |
| 改字 B 引用原件的对照 design.json | `317768859110637de44c14cf2bf0847436447d88e8fb685c13c95d850111bf52` |

## 接入和持久化

- `server/eyes/poster/index.ts` 导出 `generatePosters(hub, template, brief, options)`。T09 的 `bindTemplate` 校验 `converge-diverge-v1`，按痛点、产品、卖点分别绑定 inputs、center、outputs。标题独立。传入 T09 已解析的字号、颜色和偏好版本开关，不复制个人偏好库。
- 提交前校验模板、产品文件、文字和几何。每个候选使用独立请求号，AgentHub 逐次核权，执行层只收背景描述和画幅，附件为空。保留事件摘要和文件指纹，未确认结果不重试。第二稿返回待核实状态时仍能取回 A。
- `batch.preview('A' | 'B')` 返回副本。人选稿后由本地服务调用 `batch.saveSelection(空目录, 'B')`。T28 暂存两版再整体登记到新目录，避免只有未选稿落盘。锁定候选节点保留 A、B 原版，manifest 的当前和选中指针指向最新作品。
- `openPoster(目录)` 提供 `source`、`preview`、`compare('A')`、`exportPng()` 和 `editText({ layerId, text })`。编辑结果可先 `exportPng()` 获取派生 PNG 字节，再 `save()` 追加受保护版本。旧窗口写入被拒绝。此路径不依赖 AgentHub，调用方不能以自带图层、图像或预览覆盖正式稿。
- `server/eyes/design/schema.ts` 接受 T09 的 `templateRef.slotBindings` 和 T28 的规范格式。独立 `eyes-<版本 ID>.design.json` 使用 T28 严格允许的 `templateRef.bindings` 有序槽位对，`slotBindingsOf` 可还原命名槽位。源稿含 schemaVersion 1、artifactKind、canvas、模板 ID 与版本、图层边界、文字行和测量框、字体指纹、意图与执行版本、素材 SHA-256 和偏好开关。PNG 单独存放于 `eyes-<版本 ID>.preview.png`。
- Noto Sans SC EYES 常规 400 子集含 7,684 个码位，2,256,852 字节。来源和 OFL-1.1 见 [字体许可](../assets/fonts/LICENSE.txt) 与 [登记](upstream-baseline.json)。缺字、缺字体、摘要不符、文字超界或重叠均阻止导出。缺字体时仍可读取已存预览。

## 前轮离线夹具与构建复验

| 本轮命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `npm ci --no-audit --no-fund --prefer-offline` | 0 | 按锁文件安装 |
| `npm run typecheck` | 0 | 主工程 |
| `npm run build` | 0 | Vite 构建完成，有已有动态导入和包体积提示 |
| `node_modules/.bin/tsc -p desktop` | 0 | 包含 server/eyes |
| `npm run eyes:t10:test` | 0 | 6 通过，0 跳过 |
| `npm run eyes:t09:test` | 0 | 8 通过，0 跳过 |
| `npm run eyes:t28:engine:test` | 0 | 47 通过，0 跳过 |

双稿主用例经 AgentHub 隔离适配器执行 2 次，每次单图。选 B 后把「自在听见世界」改为「静享每一刻」，改字、导出、保存、重开、找回 A 的新增执行和授权均为 0。导出 640 × 800 PNG，像素差异仅在标题区，共 7,042 个像素。中心原产品像素为 RGBA (220,37,62,255)，左上角为 B 底色 (203,242,250,255)。重开重新合成的 PNG 与导出逐字节一致。三份素材与输入逐字节相同，三个版本的源稿与预览均独立校验。

| 本轮隔离产物 | SHA-256 |
| --- | --- |
| 产品 180 × 210 | `d7d7c81a76efcc758804988524fcf8743682e43100a050a6186200f03fc51807` |
| 背景 A 810 × 720 | `2500e9e8deb655b01736f42cb4132d1476d895580af2d7cbdf567531012e8e0d` |
| 背景 B 960 × 960 | `296ea9e94f0f75a484a7a86f896bc38336f07eb874066f8a8fefef3be8638ec4` |
| 改字后 PNG | `a1a436347bd460621b4e03c86291e79438eb66992ec36ecb3ba9056c15f5045f` |
| 改字后 design.json，含本轮随机 ID | `ea0b139cc318abe8c045bfa032cf90334f02975413298fd53a478ebdaa289871` |

## 验证边界

本机 Fontconfig 提示找不到默认配置。已显式传入校验过的字体文件，人工查看 sharp 中文字样，另以字形宽高、墨色像素和逐像素差异验证输出。本轮无头测试采用 sharp 实际文字栅格边界。`design/measure.ts` 提供渲染进程 `svgMeasurement`，等待字体加载及 `document.fonts.ready` 后调用 SVG `getBBox()`，通过 `options.measure` 传入时同时校验 DOM 和实际栅格。

本工单限定服务模块和资源目录，未接入桌面路由、双击改字界面或打包配置。后续桌面集成需将字体和覆盖表放入可供 sharp 读取的应用资源目录，通过 `options.fontDirectory` 指定并接入实时测量。尚未验收打包应用、浏览器 DOM、Windows 真机或跨端往返。
