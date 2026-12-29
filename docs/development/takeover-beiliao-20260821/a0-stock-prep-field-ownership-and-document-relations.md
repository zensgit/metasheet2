# A0 备料字段归属、单据关系与缺口样例（草稿）

> 代码基线：`origin/main` `0e4df8e35caf97664ab00b931813279741a1423b`。本页只整理代码事实与合成样例；业务规则和业务预期均未核准。R-06 的通用备料线继续封存（`docs/development/takeover-beiliao-20260821/decision-register.md:32`）。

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
| **批准明细版本（待验证）** | attempt 保存模板版本、发布定义和摘要表单，指定节点的有效办理记录可推动放行（`packages/core-backend/src/db/migrations/zzzz20261212160000_stock_prep_handoff_flows.ts:6-30`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:335-360`，`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:388-407`）。 | 批准如何绑定不可变的逐行明细版本、改量后哪个版本可继续使用，尚未形成已核准语义。 |
| **收件方（待验证）** | 审批办理人和抄送对象有组织校验，行通知另存 `recipient`（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:308-323`，`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:26-31`）。 | 每次业务交付的实际收件方、其与批准明细版本及回执的关系，不能由这些身份字段直接替代。 |
| **发送尝试（待验证）** | `attempt_no` 记录交接审批阶段轮次，通知有 `pending/sending/sent/failed/not_configured` 状态（`packages/core-backend/src/db/migrations/zzzz20261212160000_stock_prep_handoff_flows.ts:6-25`，`packages/core-backend/src/db/migrations/zzzz20261211123500_create_stock_prep_row_handoffs.ts:26-31`）。 | 面向某一批准明细版本、某一收件方的一次业务发送及重试边界，尚待定义和验证。 |
| **回执（待验证）** | 放行可关联审批证据记录；通知的 `sent` 来自传输调用的 `response.ok`，超时未明的 `sending` 会按失败展示以避免盲目重发（`packages/core-backend/src/multitable/stock-preparation-handoff-flow.ts:388-407`，`packages/core-backend/src/multitable/stock-preparation-row-handoff.ts:340-398`）。 | 平台受理、收件方收到、打开、阅读和业务签收须分别取证，现有审批证据或通知状态不等于完整签收回执。 |

## 给计划员和仓库的问题

| # | 问题（各一句） | 合成小例子 | 答案 |
|---|---|---|---|
| Q1 | 需求与库存是否应以 ERP 物料内码作为唯一分组身份，图号、名称或版本变化时仍沿用同一内码？ | 合成内码 `MAT-A` 的图号从 `DR-A/V1` 改为 `DR-A/V2`，两行内码不变。 | 待核 |
| Q2 | 每种物料以哪个单位核算发料，基本、库存和发料单位之间采用哪条已批准换算及其生效日期？ | 合成物料 `MAT-A` 的库存单位是箱、发料单位是件，候选规则为 1 箱 = 12 件。 | 待核 |
| Q3 | 库存与缺口是否必须按物料内码和仓库分别核算且不得跨仓互抵？ | `MAT-A` 在合成仓 `WH-A`、`WH-B` 各有一笔需求和一笔库存。 | 待核 |
| Q4 | 可用量按哪个库存快照时点和需求日期认定，在途量到哪一时点才计入可用？ | 当日 09:00 快照有一批现货，另有一批次日到达的在途料，需求日为次日。 | 待核 |
| Q5 | 可用量若已扣占用，是否还需按本项目或本行再扣一次，其他项目占用又应如何处理？ | 合成库存记录写明可用 70 件、已扣占用 8 件，本次两行属于不同项目。 | 待核 |
| Q6 | 换算、合计和缺口分别应在哪一步按什么小数位、取整方向或最小发料量取整？ | 两行合成需求分别为 0.1 kg 和 0.2 kg，另一物料的最小发料量为 1 件。 | 待核 |
| Q7 | 同一备料行改量后是否保持原有 98 行且旧明细版本的批准立即失效并不得继续发送或签收？ | 合成行 `LINE-A` 的 V1 数量 60 已批准，V2 只把数量改为 80，行身份不变。 | 待核 |
