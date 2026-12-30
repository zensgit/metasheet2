# A0 备料字段归属、单据关系与缺口样例（草稿）

> 代码基线：`origin/main` `0e4df8e35caf97664ab00b931813279741a1423b`。本页整理代码事实、缺口计算的产品默认规则和合成样例。缺口计算尚未实现。R-06 的通用备料线继续封存（`docs/development/takeover-beiliao-20260821/decision-register.md:32`）。

## 字段核对

`fields-observed.json` 的 35 个逻辑键已按当前主表模板逐项核对：顺序、类型、`ownership`、`required`、中文标签和快照来源文件一致，无差异；其中 13 个字段属于 `human_preserved`，其余 22 个属于 `plm_system`（`plugins/plugin-integration-core/lib/stock-preparation-templates.cjs:723-887`）。字段文件是独立冻结的观察快照，契约测试只读比较，不从实现刷新预期。

## 四类单据或记录是什么、不是什么

1. **拉取批次：是创建行的一次逻辑拉取及其来源证据，不是交接单或审批单。** 它属于一个项目的一张表，由共享来源内容摘要的一次或多次执行创建行，到首个成功执行收尾；批次台账保存来源摘要、来源类别和执行关联（`plugins/plugin-integration-core/lib/stock-preparation-pull-batch.cjs:9-18`，`plugins/plugin-integration-core/lib/stock-preparation-pull-batch-store.cjs:376-406`，`plugins/plugin-integration-core/lib/stock-preparation-pull-batch-store.cjs:647-700`）。它不是 MVP 档案的 `snapshotBatchId`，也不表示“最近一次拉取”或已经批准（`plugins/plugin-integration-core/lib/stock-preparation-pull-batch.cjs:11-18`，`plugins/plugin-integration-core/lib/stock-preparation-pull-batch.cjs:201-209`）。

2. **行交接：是所选记录的固定顺序清单和分步办理关系，不是整表锁，也不自身等于批准。** 清单项以 `(batch_id, record_id)` 为主键并固定 `position`，创建时写入所选记录及步骤；记录守卫只命中清单中的 `sheet_id + record_id`，限制删除和绕过交接的受保护修改（`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:12-25`，`packages/core-backend/src/multitable/stock-preparation-row-handoff.ts:165-197`，`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:49-66`）。审批流程另建 attempt 并绑定交接批次，创建清单本身不创建审批实例（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:224-246`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:288-307`）。

3. **审批表单：是已发布模板的批次摘要视图，不是逐行明细快照或签收回执。** 表单映射只能由当前数据渲染批次 ID、项目号、记录数、摘要和清单链接；绑定时再核对模板版本与发布定义（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:187-224`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:249-274`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:288-307`）。这段表单数据没有逐行数量、明细版本或明细摘要，不能把摘要批准直接解释为某一版明细的批准。

4. **下载记录：是导出和浏览器下载动作的证据，不是指定收件方的签收。** 当前导出响应返回 xlsx、附件文件名和有效行数，前端取得 Blob 与文件名后触发一次 `<a download>` 点击（`plugins/plugin-integration-core/lib/http-routes.cjs:16657-16662`，`apps/web/src/services/integration/stockPreparation/confirmationQueue.ts:314-362`，`apps/web/src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue:2622-2651`）。这条链路没有收件方确认、打开文件或同意明细的证明，因此下载不得记作签收。

## 待验证语义

| 语义 | 当前代码能证明什么 | 尚需验证的业务含义 |
|---|---|---|
| **批准明细版本（待验证）** | attempt 保存模板版本、发布定义和摘要表单，指定节点的有效办理记录可推动放行（`packages/core-backend/src/db/migrations/zzzz20261212160000_stock_prep_handoff_flows.ts:6-30`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:335-360`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:388-407`）。 | 批准如何绑定不可变的逐行明细版本、改量后哪个版本可继续使用，产品尚未实现。 |
| **收件方（待验证）** | 审批办理人和抄送对象有组织校验，行通知另存 `recipient`（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:308-323`，`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:26-31`）。 | 每次业务交付的实际收件方、其与批准明细版本及回执的关系，不能由这些身份字段直接替代。 |
| **发送尝试（待验证）** | `attempt_no` 记录交接审批阶段轮次，通知有 `pending/sending/sent/failed/not_configured` 状态（`packages/core-backend/src/db/migrations/zzzz20261212160000_stock_prep_handoff_flows.ts:6-25`，`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:26-31`）。 | 面向某一批准明细版本、某一收件方的一次业务发送及重试边界，尚待定义和验证。 |
| **回执（待验证）** | 放行可关联审批证据记录；通知的 `sent` 来自传输调用的 `response.ok`，超时未明的 `sending` 会按失败展示以避免盲目重发（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:388-407`，`packages/core-backend/src/multitable/stock-preparation-row-handoff.ts:340-398`）。 | 平台受理、收件方收到、打开、阅读和业务签收须分别取证，现有审批证据或通知状态不等于完整签收回执。 |

## 缺口计算的产品默认规则

这是标准产品的默认规则，适用于所有客户，不需要逐个客户确认。客户的做法不同，以后用配置处理，不改默认规则，也不写客户专用代码。数据不足以算出可靠结果时标为“待核”，不猜数字。整批校验通过后，只将受影响的物料分组标为“待核”，其余照常计算。

| # | 主题 | 默认规则 | 样例 |
|---|---|---|---|
| 1 | 物料 | 按 ERP 物料内码认定同一物料。图号、名称和版本只用于显示。 | S19 |
| 2 | 单位 | 按发料单位计算，沿用备料行已有的换算结果。缺单位，或库存单位与发料单位不同，标为“待核”。 | S09、S20 |
| 3 | 仓库 | 每种物料按仓库分别计算，不跨仓互抵。 | S05 |
| 4 | 可用量 | 只算同一库存快照里的现有可用量。在途量单独显示，不算可用。快照过期或没有库存记录，标为“待核”；记录为零就是零。 | S06、S07、S08、S10 |
| 5 | 占用 | 使用来源给出的净可用量，已扣过的占用不再扣。多个项目共用同一份库存，只抵扣一次，不替用户排项目先后。 | S01、S10 |
| 6 | 数量与取整 | 用十进制精确合计，这一步不再取整，也不再加损耗。负数需求标为“待核”。 | S12、S17 |
| 7 | 改量 | 行身份不变，按新数量重新计算。旧版本只供对照，它的批准不能用于新数量。批准失效这一条尚未实现。 | S01、S02 |

缺口 = max(0, 合计需求 - 净可用量)。范围不完整、租户或账套不一致、同一行或同一库存出现不同数值时，同样标为“待核”（S04、S11、S13、S14、S16、S18）。
