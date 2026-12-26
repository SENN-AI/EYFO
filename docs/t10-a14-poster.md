# T10 · 分层产品海报与 A14 验证

2026-12-27，Wave 1 基线 `5dc02fc`，macOS 26.6.2 arm64，Node 24.24.0，npm 11.21.3，sharp 0.34.5。

**本地隔离路径已通过。A14 真实双稿待授权，线上生成 0 次。** 下列背景由隔离夹具提供，未计入真实生图证据。未提交测试图片、项目目录、账户或请求内容。

## 接入和持久化

- `server/eyes/poster/index.ts` 导出 `generatePosters(hub, template, brief, options)`。T09 的 `bindTemplate` 校验 `converge-diverge-v1`，按痛点、产品、卖点分别绑定 inputs、center、outputs。标题独立。传入 T09 已解析的字号、颜色和偏好版本开关，不复制个人偏好库。
- 提交前校验模板、产品文件、文字和几何。每个候选使用独立请求号，AgentHub 逐次核权，执行层只收背景描述和画幅，附件为空。保留事件摘要和文件指纹，未确认结果不重试。第二稿返回待核实状态时仍能取回 A。
- `batch.preview('A' | 'B')` 返回副本。人选稿后由本地服务调用 `batch.saveSelection(空目录, 'B')`。T28 暂存两版再整体登记到新目录，避免只有未选稿落盘。锁定候选节点保留 A、B 原版，manifest 的当前和选中指针指向最新作品。
- `openPoster(目录)` 提供 `source`、`preview`、`compare('A')`、`exportPng()` 和 `editText({ layerId, text })`。编辑结果可先 `exportPng()` 获取派生 PNG 字节，再 `save()` 追加受保护版本。旧窗口写入被拒绝。此路径不依赖 AgentHub，调用方不能以自带图层、图像或预览覆盖正式稿。
- `server/eyes/design/schema.ts` 接受 T09 的 `templateRef.slotBindings` 和 T28 的规范格式。独立 `eyes-<版本 ID>.design.json` 使用 T28 严格允许的 `templateRef.bindings` 有序槽位对，`slotBindingsOf` 可还原命名槽位。源稿含 schemaVersion 1、artifactKind、canvas、模板 ID 与版本、图层边界、文字行和测量框、字体指纹、意图与执行版本、素材 SHA-256 和偏好开关。PNG 单独存放于 `eyes-<版本 ID>.preview.png`。
- Noto Sans SC EYES 常规 400 子集含 7,684 个码位，2,256,852 字节。来源和 OFL-1.1 见 [字体许可](../assets/fonts/LICENSE.txt) 与 [登记](upstream-baseline.json)。缺字、缺字体、摘要不符、文字超界或重叠均阻止导出。缺字体时仍可读取已存预览。

## 复验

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
