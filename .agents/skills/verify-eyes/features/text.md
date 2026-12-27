# 添加本地文字

将输入内容直接放到画布，重新打开后仍能看到每张文字卡。整个过程不需要配置理解或执行工具。

## Sub-features

- `text-button` 通过“添加文字”保存第一张卡。
- `text-enter` 保持文字模式，通过回车保存第二张卡。
- `text-reload` 重载核对两张卡、历史版本与零生成提交。

## How to get to it (user POV)

在“画布 1”的输入框旁点 T 图标“本地文字模式”，或在空闲画布直接按 T。可以点“添加文字”，也可以在输入框按回车。

## Driving it with ego-browser

Preconditions:

按[索引](README.md)准备，空白画布可用。运行 `"$V" text` 会连续执行以下步骤。

- **打开模式**。`await page.click('.eyes-compose [title="本地文字模式"]')`。确认按下状态为 true，按钮已变为“添加文字”。
- **点击添加**。`await page.fill('.eyes-compose input', '山谷')` 后留存 `ui-draft`。`await page.click('loc=role:button[name="添加文字"]')` 后 `.eyes-card p` 只含“山谷”，`data-saving` 回到 0。保存 `ui-added`。
- **回车添加**。`await page.fill('.eyes-compose input', '清晨')`，确认本地模式仍按下，“添加文字”可用，留存 `ui-enter-draft`。再 `await page.press('.eyes-compose input', 'Enter')`。等待两张文字卡都出现并保存完成，留存 `ui-enter-added`。
- **复核**。`await page.reload()`。对照 `ui-before`、`ui-actions.jsonl` 和 `ui-after`，两条文字都可见。`after.json` 应从空快照依次变为一张卡和两张卡，初始哈希不变。`observation.json` 的 `canvas` 须连续两次为 `note`，生成接口仅有 `status`，不写项目列表。版本内的资产和执行记录均为 0。

## Gotchas

- 脚本仍覆盖 T 按钮。另在空白画布按 T，核对输入框获得焦点、模式已按下且输入框中没有多出 t。输入中、输入法组词、按住修饰键、打开面板或预览时不能切换模式。普通“发送”、首页创意框和“AI 生图”均不能代替本地文字入口。
- 输入法选词期间的回车可能只结束组词。缺第二张卡应判失败，不能改用按钮凑数。
- 如果启动时已经有卡片，立刻停止，核对运行目录和任务空间。
- 浏览器自动翻译曾把顶部 EYES 改为“眼睛”。查 `renderer.json`、`ui-identity.jsonl` 与错误阶段，保留原文断言。若添加后截图超时，先看 `failure-disk.json`，不要在同一画布再按一次。
