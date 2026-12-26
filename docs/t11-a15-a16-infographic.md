# T11 · A15 信息图重排与 A16 线宽偏好

2026-12-27，基线 `5dc02fc`，macOS 26.6.2 arm64，Node 24.24.0，ego-browser 技能 2.3.1。Mac 本地 SVG DOM 夹具完成 5 组导出和 1 组溢出拦截。线上模型调用为零。未验独立 Electron 工作台、Windows 11、跨端字体往返或 A14 真实出图。

## 接口与边界

- [exportInfographic](../server/eyes/infographic/index.ts) 接收 T09 模板快照、可供对照的海报模板引用、节点、字体、来源与 `run.preview()` 的结果。沿用 T09 的 4 槽两入两出、6 槽三入三出。单独计算中心和可选反馈。保留通用绑定 `inputs / center / outputs / feedback`，按母模板映射到 `dataSources / processor / applications / feedback`。反馈从末项应用指回末项数据源。
- 成功返回可编辑的 SVG、通过 T28 `designSchema` 的设计稿和映射。失败返回 `exportAllowed=false`、`code` 与 `hint`，无 SVG。输入改字或换布局后重新测量。支持手动换行，超框可缩短文案、换行或减小字号。
- [渲染端测量](../server/eyes/infographic/typography.ts) 从应用提供的可信字体字节、匹配的覆盖表、字族和字重建立 `FontEnvironment`。核对字节 SHA-256、实际加载的字体与字形覆盖，等待 `document.fonts.ready` 后取 `getBBox()`。测量与输出共用文字坐标。本地服务通过 `checkFonts` 拒绝未就绪、缺字体、截断、越框和重叠。测量函数只由运行环境提供，不能从项目载入。调用方用完需 `dispose()`。
- 节点和含箭头、线宽余量的连线路径分别检查包围框。[清洗器](../server/eyes/infographic/sanitizer.ts) 仅接收本渲染器的 SVG 子集，限定元素、层级、属性和取值。根节点唯一的标准 SVG 命名空间是标识符。禁外链、位图、脚本、事件属性、foreignObject、样式和自定义实体。无外部字体引用或位图，外部编辑器需具备同一字体才能复现字形。

## Mac 浏览器实测

只读使用并行 T10 工作树的 `NotoSansSC-EYES.ttf` 和 `coverage.txt`，未将字体写入本分支。字族 Noto Sans SC EYES，字重 400，字号 24，字体 2,256,852 字节，SHA-256 为 `8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1`。

[浏览器夹具](../tests/eyes/t11-browser.mjs) 用 T09 新建本地库和两个项目。分别测量输入文字、导出 SVG，再以 XML 解析实际输出并挂入 DOM。逐个用 Selection 选择文字、比较原文和导出前后边界，检查所有矩形和路径包围框。以下为 1280 × 720 逻辑像素，边界顺序为 x、y、宽、高。浏览器默认 getBBox 不含描边。

| 外围槽 | 反馈 | 偏好 | 文字可选 | 路径数 | 整体边界 | 主线 / 辅线 / 反馈宽度 |
| --- | --- | --- | --- | --- | --- | --- |
| 4 | 无 | 关 | 5/5 | 4 | 50, 142, 1180, 356 | 2 / 2 / — |
| 4 | 有 | 开 | 5/5 | 5 | 50, 142, 1180, 502 | 4 / 2 / 2 |
| 6 | 无 | 关 | 7/7 | 6 | 50, 68, 1180, 504 | 2 / 2 / — |
| 6 | 有 | 开 | 7/7 | 7 | 50, 68, 1180, 576 | 4 / 2 / 2 |
| 6 | 有 | 关 | 7/7 | 7 | 50, 68, 1180, 576 | 2 / 2 / 2 |

五组均无重叠或越界。四字标签均为 96 × 35。输入 x=152，输出 x=1032，中心“需求分析”位于 (592, 300.4)。4 槽两行的 y 为 174.4、426.4。6 槽三行的 y 为 100.4、300.4、500.4。数值保留一位小数，测试回放使用原始精度。

将中心改成“来自不同渠道的历史销售数据与实时库存变化”，浏览器测得 (400, 300.4, 480, 35)。文字框为 (510, 244, 260, 152)，左右各超 110 px，返回 `geometry_overflow`，未导出截断稿。3、5、7 槽及不平衡输入输出在隔离测试中返回 `unsupported_slot_count`。

## A16 对照与来源

同一 `converge-diverge-v1` 母模板 v1 绑定海报的痛点、产品和卖点，再绑定新项目的信息图。黑白仅为参考观察，保留显式配色 `#2656BF`、`#087B73` 及 16 px 圆角。另以并行 T10 开发中的 `generatePosters` 和本地纯色背景夹具做隔离联调，海报 PNG 31,716 字节、4 槽带反馈 SVG 3,655 字节。两份设计稿 ID、版本一致，内容 ID 不同，T10 的 `slotBindingsOf` 可读回信息图中心。此项使用隔离测量值，Fontconfig 提示未加载默认配置，命令退出 0。合入时仍需按最终 T10 版本联验。

用 `remember` 明确保存信息图场景规则。新项目只改本次开关，主线为中心到应用，辅线为数据源到中心。6 槽带反馈的三条主线从 4 px 回到 2 px，三条辅线和反馈均为 2 px。仅将主线宽度还原后两个 SVG 字节完全一致，涵盖画幅、锚点、文字、路径、配色、圆角和全部 ID。

| 本轮实际 SVG | SHA-256 |
| --- | --- |
| 开启 | `627368570267adc2e09fe2d750299ecf01b64a284dc3d4e25a041d5af05b6889` |
| 关闭 | `8e7f609b25d2a02bbe300332c2fbe2cc806922687d73bd93e64c12beb55fa130` |

每次新建项目会生成新 ID，哈希仅标识本轮。设计稿只携带偏好 ID、版本和开关，来源通过本地库按版本回查。隔离测试覆盖再开、锁定优先、撤销、新预览回到 1:1、旧版规则仍可读及磁盘旧稿不变。

## 复验

| 命令 | 退出码 | 范围 |
| --- | --- | --- |
| `npm run typecheck` | 0 | 根配置 |
| `npm run build` | 0 | Vite 提示动态导入未分块及部分包超过 500 kB |
| `node_modules/.bin/tsc -p desktop` | 0 | 含 server/eyes |
| `npm run eyes:t11:test` | 0 | [8 项隔离测试](../tests/eyes/t11-a15-a16-infographic.test.mjs)，回放上述测量，含故障注入 |
| `npm run eyes:t09:test` | 0 | 8 项 |
| `npm run eyes:t28:engine:test` | 0 | 47 项 |

浏览器复验先执行 `ego-browser skill`。在仓库根目录用下列命令构建临时夹具，`FONT_DIR` 指向含上述两个文件的 T10 字体目录。浏览器夹具只访问本地文件。

```sh
T11_TMP=$(mktemp -d)
node_modules/.bin/esbuild server/eyes/infographic/typography.ts --format=iife --global-name=T11 --outfile="$T11_TMP/measure.js"
node_modules/.bin/esbuild tests/eyes/t11-browser.mjs --bundle --platform=node --format=esm --outfile="$T11_TMP/browser.mjs"
node --input-type=module - "$T11_TMP" "$FONT_DIR" <<'JS'
import fs from 'node:fs'
import { join } from 'node:path'
const [dir, font] = process.argv.slice(2)
const data = fs.readFileSync(join(font, 'NotoSansSC-EYES.ttf')).toString('base64')
const coverage = fs.readFileSync(join(font, 'coverage.txt'), 'utf8')
fs.writeFileSync(join(dir,'index.html'), `<!DOCTYPE html><meta charset=utf-8><script src="measure.js"></script>
<script>window.fontBytes=Uint8Array.from(atob("${data}"),c=>c.charCodeAt(0)).buffer
window.coverage=${JSON.stringify(coverage)}</script>`)
JS
```

通过 `ego-browser nodejs` 在同一任务空间打开生成的本地 index.html。用绝对文件 URL 导入临时目录的 browser.mjs，调用 `await verify(page, 仓库根目录绝对路径)` 并打印返回值。若默认标签为受保护扩展页，在同一空间用 `task.newPage()`。完成后另起一轮 `task.finish({keep:[]})`，回收本轮临时目录，无截图入仓。
