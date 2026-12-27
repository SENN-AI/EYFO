# 双击修改文字

直接修改画布上的文字卡。放弃草稿时保留旧文字，保存后重新打开仍能看到新值。

## Sub-features

- `inline-cancel` 按 Escape 放弃草稿，不追加版本。
- `inline-enter` 按 Enter 保存。
- `inline-blur` 点击别处保存，再重载验证。

## How to get to it (user POV)

在画布上双击一张文字卡的正文。编辑时可以按 Escape、按回车，或点画布工具栏的“选择”让编辑框失焦。

## Driving it with ego-browser

Preconditions:

按[索引](README.md)准备。`"$V" edit` 从空画布开始，先按[添加文字](text.md)的按钮路径创建“山谷”。必须恰有一张可编辑文字卡。

- **进入编辑**。每次先 `await page.dblclick('.eyes-card p')`，等待 `.eyes-card textarea` 出现。
- **取消**。`await page.fill('.eyes-card textarea', '放弃')`，`await page.press('.eyes-card textarea', 'Escape')`。编辑框消失，正文回到“山谷”，不出现“放弃”的保存版本。
- **回车保存**。再次双击，`await page.fill('.eyes-card textarea', '海岸')`，`await page.press('.eyes-card textarea', 'Enter')`。正文变为“海岸”，等待自动保存。
- **失焦保存**。再次双击，`await page.fill('.eyes-card textarea', '日落')`，`await page.click('.eyes-view [title="选择"]')`。正文变为“日落”。
- **复核**。`await page.reload()` 后只显示“日落”。对照 `draft-` 和 `result-` 开头的三组图文、`ui-actions.jsonl` 和 `ui-after`。`after.json` 应只有空快照及“山谷”“海岸”“日落”三个版本。`observation.json` 的 `canvas` 必须依次为 `note`、`changeText`、`changeText`。Escape 不提交，回车与失焦各提交一次。生成接口仅查询 `status`，不写项目列表。

## Gotchas

- 空库没有现成的文字卡。若准备步骤没创建“山谷”，记为前提失败，不能直接写快照。
- 图片卡不能这样改字。空白或与原文相同的文本不会追加版本。
- 先点击其他地方再按 Escape 已经触发失焦保存，不能据此验收取消。
- `ui-added` 截图失败时，“山谷”可能已经保存。核对 `failure-disk.json` 和 `observation.json`，本次记失败，清理后从空画布重新开始。
