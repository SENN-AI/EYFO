# 搜索本地项目

从最近项目或完整项目列表查找画布，确认无结果提示、清空恢复和重新进入项目。查询不应更改画布。

## Sub-features

- `recent-search` 从首页的“最近项目”查找。
- `project-search` 从首页左侧“项目”查找。
- `search-recover` 两处都要验证命中、无匹配、清空与打开结果。

## How to get to it (user POV)

点击顶部“首页”查看最近项目。也可在画布标题栏点“关闭当前画布”返回首页，再点左侧“项目”。两个列表标题旁都有“搜索项目”。

## Driving it with ego-browser

Preconditions:

按[索引](README.md)准备。运行 `"$V" search`。首个项目名必须为“未命名项目 1”。本页只要求单项目查询，不能据此推断多项目排序。

- **最近项目**。`await page.click('.eyes-tabs [title="首页"]')`，确认标题“最近项目”，执行下面的查询和打开步骤。
- **项目列表**。返回画布后 `await page.click('.eyes-top [title="关闭当前画布"]')`，再 `await page.click('loc=css:.eyes-home nav button:text-is("项目")')`，确认标题“项目”。重复全部查询和打开步骤。
- **命中**。在两处均用 `const field = '.eyes-library input[placeholder="搜索项目"]'`。`await page.fill(field, '未命名')` 后 `.eyes-grid button b` 应只有“未命名项目 1”。
- **无结果**。`await page.fill(field, '无此画布')` 后出现“没有匹配的项目”，列表按钮为零。
- **恢复并打开**。`await page.fill(field, '')` 后等待查询框为空且唯一卡片恢复，保留 `-clear` 图文，再 `await page.click('.eyes-grid button')`。首页消失，回到空白“画布 1”。
- **复核**。`await page.reload()` 后保持空画布。对照“首页”和“项目”各自的 `-match`、`-empty`、`-clear`、`-open` 图文和操作记录。两次打开后均核对项目名和选中的“画布 1”。`before.json`、`after.json` 应有同一初始快照哈希，无新增版本。`observation.json` 的 `libraryReads` 大于 0，`canvas` 为空，POST 仅有生成接口的 `status` 查询。

## Gotchas

- 唯一结果就是当前画板。点卡片仅退出首页，不发 `POST /api/eyes/library`，不新建 `workbench.json`。启动、只读检查和重载的 `GET /api/eyes/library` 是正常读取。将来若改为切换到另一项目，应单列验证切换与持久化。
- 顶部“首页”和左侧“首页”同名，必须限定区域。工具栏“资产”页没有项目搜索框。
- 顶部关闭项目标签会改变标签可见性。本页用“关闭当前画布”，不会删除项目。
- 空列表但没有“没有匹配的项目”提示不能判通过。初始项目缺失时报告夹具未就绪。
