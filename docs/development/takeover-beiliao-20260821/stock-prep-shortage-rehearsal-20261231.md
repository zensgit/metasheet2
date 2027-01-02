# 备料物料缺口演示与只读对账准备

本轮只向一次性测试库写入两组合成项目。PLM 使用合成 BOM，K3 使用合成库存查询结果。真实数据读取、部署、对外写入均未开启。演示账号只代表合成身份，不能作为客户权限验证的证据。

## 离线复验

使用 Node 20、仓库依赖和一次性 PostgreSQL 16 测试库。数据库必须专供测试，使用与 `.github/workflows/plugin-tests.yml` 中多维表集成任务相同的迁移基线。回归会在测试库写入合成数据，审计记录只追加，结束后销毁临时库。不要指向已有实例。

```sh
node plugins/plugin-integration-core/__tests__/stock-preparation-demo-runner.cjs
pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run tests/integration/stock-preparation-p4-repair-once-realdb.test.ts -t synthetic-shortage
pnpm --filter @metasheet/web exec vitest run tests/StockPreparationShortageView.spec.ts
pnpm --filter @metasheet/web exec playwright test --config playwright.stock-prep-verification.config.ts stock-prep-shortage.spec.ts
```

第二条使用 CI 测试库环境，须看到 6 项 `synthetic-shortage` 用例实际通过。后台测试通过插件路由建表、试算、确认写入、导出和汇总。浏览器回归使用合成响应，单独核对页面行为。最后一条命令可去掉文件名，运行整组备料浏览器回归。

另用专属空库复验 [PLM 归档测试](../../../packages/core-backend/tests/integration/stock-preparation-selected-append-realdb.test.ts) 中的 `archives a paired name and model write` 两项。测试文件的 `isolatedDatabase` 约束了本机测试实例和端口，未设置 `ISOLATED_PORT` 时整组跳过。名称和规格一起变化时，人工确认仍只包含这两项。核对来料批次与主表的单位，并检查恢复用的执行记录同时覆盖名称、规格和单位。

## 演示核对表

1. 在工作台依次拉取 `SYN-PROJ-0001` 和 `SYN-PROJ-0002`，两次均预览新增 3 行。确认后各导出 3 行。两个项目的钢料分别为 2 × 3.125 = 6.25 kg、4 kg。默认的 31 列物料清单可核对图号和数量，选择「BOM 对账明细」可逐行核对位置、单位和用量。此样本未设交付计划，导出应提示需求日期暂无法计算。
2. 在物料缺口页按提示设置默认发料仓库 `SYN-W01`，由平台管理员手动刷新库存。跨项目需求共 10.25 kg。两批可用量之和为 (4.5 − 0.75) + (1.75 − 0.5) = 5 kg，仅扣一次。另一仓的 100 kg 与在途的 12 kg 均不抵扣。
3. 展开钢料核对分项目需求。5 个非空编码中 4 个在库存出现，匹配率 80%。其中 3 项可计算，2 项待核。编码匹配本身不代表单位或仓库正确。

| 合成物料 | 验收结果 |
| --- | --- |
| SYN-STEEL | 缺 5.25 kg |
| SYN-WASHER | 只在其他仓出现，默认仓可用 0，缺 4 件 |
| SYN-ASSY | 需求和可用均为 2 件，缺口 0 |
| SYN-NEW | 未找到编码，待核 |
| SYN-WIRE | 米与卷不一致，待核，不换算 |

4. 模拟 K3 两遍读取内容变化。拒绝发布不完整快照，页面只重查本地汇总。原快照满 24 小时后，缺口和匹配率均须隐藏。重新取得一致快照，钢料第一批现存变为 9.75 kg，可用量为 10.25 kg，钢料缺口归零。垫圈仍缺 4 件。参见[库存读取不一致时的页面](../../pr/stock-prep-shortage-expired.png)。

5. 模拟第二遍合成查询中断。此时页面提示未能读取库存来源。第 4 步中两遍读到的明细不一致，页面提示校验失败。两种情况都不发布新快照，页面先撤下原数字，再复核本地汇总。参见[查询中断后复核原快照的页面](../../pr/stock-prep-shortage-rechecked.png)。

翻页或重试若仍使用原来有效的库存批次，页面继续提示刷新失败。仅计算时间变化不会清除此提示。换成新批次、成功刷新或切换组织后清除旧提示。重试汇总不会再次请求 K3。

独立回归还会在第一个项目写入合成备注，重新拉取同一项目，检查备注没有丢失、没有串到第二个项目、需求没有翻倍。另模拟预留无权限与在途未配置，分别核对待核原因和在途未知标记。

## 核对 PLM 的每个安装位置

在[工作台导出预览](../../pr/stock-prep-bom-reconciliation.png)选「BOM 对账明细」，或在项目备料页点「导出 BOM 对账明细」。[手机预览](../../pr/stock-prep-bom-reconciliation-mobile.png)使用同一入口。默认物料清单保留原打印布局。对账文件按当前项目有效行逐行导出，包括待核和人工行，同父同料的两个位置各保留自己的子件。核对时先看「核对提示」，再按以下口径处理。

- 「BOM 路径」是从根件到当前件的 PLM 零件标识数组。「安装位置路径」是逐层配置值数组，根件为空数组。两者均为 JSON 文本。不得按斜杠拆分或将编码转为数字。
- 「BOM 行标识」标识本组织、本项目中的一个位置。取 `bom-v1-` 加上 `JSON.stringify([tenantId, idempotencyKey])` 的 UTF-8 SHA-256 十六进制摘要。唯一键由[展开器](../../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs)按项目、当前件、父件、完整零件路径和逐层配置生成。重排、重拉、改用量或改单位不改变位置标识，换父件或换位置会改变标识。沿「父行标识」能回到同一条安装分支。
- PLM 原生明细 ID 由 `bomDetail.relationshipIdField` 提供，稳定安装配置由 `relationshipConfigField` 提供。合成样本分别用 `LineId` 与 `Position`。这两列必须独立，同一父位置内各自唯一，禁止用排序号或用量代替。原生明细 ID 只在来源侧核对，表内的位置标识不能证明两次拉取的原生 ID 没有换过。来源核对时保留每个父位置和原生 ID 的对应关系，出现变化即暂停。
- 人工行、沿用行、旧表缺安装位置、重复位置、路径与唯一键不符或找不到上级时保留明细，留空无法验证的行标识。单位或用量缺失单独标为待核。未解释的待核行不得按零或按合计相等通过。
- 「单层用量」和「总数量」按十进制文本导出。单位来自同一行的独立用量单位列。合成项目一的钢料是左侧位置，路径 `["assy","steel"]`，单层用量 3.125 kg，总用量 6.25 kg。项目二的钢料是根件，路径 `["steel"]`，总用量 4 kg。即使图号相同，两行也必须分别对应。
- 请求沿用项目导出接口，显式传 `layout=reconciliation`。仅读取当前项目表，复用导出保护与审计，并在读表前与生成文件后核对表和列权限。拒绝时不返回文件。审计模式 `bom_reconciliation` 不改变「最近导出物料清单」的时间。下载不会发起 PLM 或 K3 查询。

## 真实只读窗口前的核对

当前状态为未授权。以下仅是待核事项。项目、账号、连接和视图的具体值保留在受控位置。不得将原始行、截图、连接信息或标识值附入工单或公共仓库。

| 责任方 | 需核对内容 | 遇到以下情形停止 |
| --- | --- | --- |
| 业务负责人和信息部 | 分别批准 PLM 和 K3 的时间窗、组织、项目范围、账套、默认仓、只读对象和操作次数。确认执行人、复核人、撤销和留存方式 | 范围不明、未获批、授权过期或已用尽 |
| PLM | 确认项目匹配字段、根订单数量、BOM 父子关系、用量、物料编码、明细行和物料单位。明细有单位时优先，空时回退到物料。逐项核实 `readPlan.part.codeField` 与 K3 物料编码是否使用同一业务键 | 同名异义、用图号代替物料编码未经确认、单位缺失或项目未拉全 |
| K3 | 使用获批的唯一只读库存视图。确认组织与账套过滤，`MaterialCode` 和 `FItemID` 一一对应，`RecordKey` 能区分批次和库位，单位与 PLM 数量同口径 | 跨范围、重复键、默认仓不在库存中、负库存、预留来源不明 |
| 双方复核 | 按同一截止时间对照。核对项目数、各项目行数、非空去重编码、未填编码行、跨仓匹配、单位冲突、待核原因、可用量与缺口。保留十进制精度，不同单位分开核对 | 任一页缺失、重复、快照或计算时间变化、人工抽核差异未解释 |

### 字段对照

下列是代码约定，须由对方数据负责人另行确认。列名不代表客户现场已具备这些字段。

- [PLM 读取计划](../../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs) 默认从 `FileCode` 定位项目，经目录和订单头关联订单行。核对订单行 `part_id`、`quantity` 与有效 BOM 的父子关系、版本和用量。`Bom_ExAttr1` 只是默认的用量字段。物料编码默认取 `IdentityNo`。明细和物料的 `designUnitField` 需独立映射，不能从物料名、规格或数量猜测。
- [K3 库存读取](../../../plugins/plugin-integration-core/lib/stock-preparation-inventory-snapshot.cjs) 要求的 15 列如下。单遍上限 100,000 行。两遍均核对独立总数和连续行号，逐键对比明细，空结果不当作零库存。

| 类别 | 字段 | 验收口径 |
| --- | --- | --- |
| 范围与分页 | `TenantKey`, `LedgerKey`, `RowNo`, `TotalRows` | 前两列为文本，后两列为整数。范围内按唯一键稳定排序，从 1 连续至总行数 |
| 库存键 | `RecordKey`, `FItemID`, `MaterialCode`, `Warehouse`, `InventoryUnit` | 文本列用 varchar 或 nvarchar，内部物料 ID 也可用整数。保留编码前导零，不能重复计算批次或跨仓抵扣 |
| 数量 | `OnHand`, `Reserved`, `InTransit` | 普通十进制文本，不使用科学计数。现存减预留得到可用量，在途单列 |
| 可信程度 | `ReservedStatus`, `InTransitStatus` | `ok`、`not_configured`、`permission_denied`、`read_failed`。非正常状态的对应数量返回文本类型的 NULL。预留不可读则待核，在途不可读则不显示不完整的在途合计 |
| 截止时间 | `DataAsOf` | UTC ISO 文本，以 Z 结尾。记录最早数据时间与开始读取时间，取更早者计算新鲜度，默认满 24 小时过期 |

### 演练与真实窗口的边界

- 浏览器演练与整组 PostgreSQL 回归各用自己的空库。浏览器后台试算会留下合成身份的运行记录。共用测试库时，后续删除测试可能因无法判明历史归属而被拒绝。保留保护逻辑并销毁演练专库。
- 未来窗口须复核 [B2A 读取授权登记](../../../plugins/plugin-integration-core/lib/b2a-trial-registry.cjs)。分别核对租户、适配器类型、来源绑定、获准对象清单、用途、时限及一次性操作记录。PLM 试算按项目核对 `stock-preparation.table-action` 和读取计划所需的全部对象。K3 按账套核对 `stock-preparation.inventory-refresh` 和 `inventory`，一次刷新内含两遍分页读取。明确区分授权操作次数和实际查询次数。合成身份的演练结果不能代替真实窗口的授权登记。
- 只读窗口内禁止套用上述演示的建表、确认写入或归档操作。PLM 只做获批的只读校验。K3 刷新会在 MetaSheet 内落快照、记审计，需事先确认隔离的落点和留存授权。禁止生产主表写入、自动持久化和 K3 写回。重试也要满足独立的授权次数限制。
- 本版本按全部在用项目汇总，已发料行仍计入需求，归档项目不计入。抽样范围小于组织全量时，只能核对相同范围的样本。不得把样本匹配率当成全组织指标。
- 对外仅记录汇总计数、差异分类、处理结论和证据位置。待核行不能用 0 补齐。完成后撤销临时权限，确认没有外部写入，按批准方式处置临时材料。
