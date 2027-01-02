# 备料物料缺口演示与只读对账准备

本轮只向一次性测试库写入两组合成项目。PLM 使用合成 BOM，K3 使用合成库存查询结果。真实数据读取、部署、对外写入均未开启。演示账号只代表合成身份，不能作为客户权限验证的证据。

## 同一截止时间的离线联合对账

在仓库根目录用 Node 20 运行。以下命令只认内置合成场景，不接收文件路径、连接参数或客户导出。生成的页面可独立打开，不需要后台或数据库。

```sh
mkdir -p artifacts
node scripts/ops/stock-prep-joint-reconciliation.mjs --html > artifacts/stock-prep-joint.html
node scripts/ops/stock-prep-joint-reconciliation.mjs --scenario baseline --json
node scripts/ops/stock-prep-joint-reconciliation.mjs --scenario aligned --strict
node plugins/plugin-integration-core/__tests__/stock-preparation-joint-reconciliation.test.cjs
```

1. 打开[物料与缺口](../../pr/stock-prep-joint-materials.png)。统一业务截止时间为北京时间 2027 年 1 月 2 日 08 时，对应 `2027-01-02T00:00:00.000Z`。两个项目共 5 个非空需求编码，4 个在库存中命中，3 个编码和单位都可比。钢料缺 5.25 kg，垫圈缺 4 件。新件无匹配编码，线缆为米与卷，两项待核都不出缺口。
2. 看[预留与库位](../../pr/stock-prep-joint-reservations.png)。钢料默认仓的独立控制额、分摊合计、库存已扣预留均为 1.25 kg。批次 001 在 L1、L2 分别预留 0.75、0.25 kg，批次 002 在 L1 预留 0.25 kg。只从现存 6.25 kg 扣一次。垫圈仅他仓有货，默认仓已核实，且控制表明确为零行、零预留，方可按本仓零可用核算。
3. 看[安装位置](../../pr/stock-prep-joint-positions.png)。4 条根件不编造明细 ID。项目一的左、右子件分别保留原生文本 `001`、`002`。展开标识可核查父位置。先对照来源和独立登记册，再比较工作簿路径、编码、单位、单层用量和总数量。位置稳定仍需核对用量。
4. 切换到 `aligned`。合成 K3 将线缆按米计量，并为新件提供明确的零库存行和零预留。此时 5 个编码和单位均可比，新件缺 5 件。未在程序内换算米和卷。全部可比仍可有备料缺口。
5. 切到 [同料多单位](../../pr/stock-prep-joint-mixed.png)（`mixed`）。两个库位合计预留 1 kg，另一个库位预留 250 g。在「预留与库位」按编码和单位切换，两组分别核平。钢料缺口待核，其余 4 种物料继续计算。禁止跨单位汇总，禁止用不同单位重复登记同一物理位置。
6. 依次切换异常场景。替换原生 ID、改变位置用量、修改控制总额、同批错分预留、[等量错配位置](../../pr/stock-prep-joint-blocked.png)、偏移 1 毫秒、两遍库存变化、默认仓未核实，均须阻断整次核算，不保留上一场景的数字。`allocation` 中，批次 001 的 L1 库存预留为 0.75 kg，分摊为 0.25 kg。`misplaced` 中两笔均为 0.25 kg，报告分别列出库存与分摊的批号、库位和辅助属性。

不加 `--strict` 时，退出成功表示演练已执行。加上该参数后，选择的场景全部可比返回 0，有待核项返回 1，整批阻断返回 2。参数错误返回 64。JSON 中 `matchedCodes` 仅计编码命中，可比数为 `items.length - reviewCount`。仅 K3 存在的编码单列在 `inventoryOnly`，不并入需求分母。

### 合成来源与复核约束

- [合成输入](../../../scripts/ops/fixtures/stock-prep-joint.cjs)通过内存读取器展开两份 PLM BOM，并回放两次 K3 明细。组织、账套、项目、默认仓都要核实。PLM 每个项目、[独立位置登记册](../../../scripts/ops/fixtures/stock-prep-position-register.json)、默认仓设置、控制表、分摊明细及两遍库存的每行均须命中同一业务时点。只接受 UTC 秒或三位毫秒的 Z 格式。不得拿导出时间、最早一行或缓存有效期代替。
- 登记册来自两份已核对的合成工作簿和来源明细。位置 ID 与「项目、父位置、原生明细 ID」双向唯一。复用组件可以在不同父位置重复原生明细 ID。发现缺行、换号、换位或用量变化必须复查，不能按本次输入自动重建登记册。图号或单位列存在但双方均为空时，仅该物料待核。登记册缺列或与来源不一致时仍阻断。
- 合成读取器在展开前复核根订单数量和单层用量的十进制文本。尾随零不影响结果。若转成表内数值会丢失有效数字，则停止本次核对。展开总量沿用备料表的精度。
- 默认仓设置、控制行和分摊行都带 `TenantKey`、`LedgerKey`、`Warehouse`、`DataAsOf`。每个本仓物料及仅在他仓命中的需求物料，按 `FItemID`、`MaterialCode`、`InventoryUnit` 核对一条独立控制记录。`DetailCount` 包括零预留库存行，`ReservedTotal` 是该仓该料该单位的十进制文本，不跨单位加总。
- 分摊沿用同一物料维度，另带 `ReservationKey`、`BatchNo`、`LocationCode`、`AuxiliaryKey`、`Allocated`。由来源预先按位置归集，每条正预留只对应一个分摊键。核对位置、分摊数量、总额和条数，拒绝重复、遗漏、孤立分摊及单位置超额。零预留不配分摊。这里不推算项目配额或出库顺序。
- [数据库集成回归](../../../packages/core-backend/tests/integration/stock-preparation-shortage-realdb.cases.ts)另在隔离测试库中读取实际合成导出和库存两遍记录，对比既有缺口接口。离线命令不会调用刷新或写入接口。以上为合成协议，未验证客户字段、来源能否提供冻结视图或是否有独立控制表。

## 离线复验

使用 Node 20、仓库依赖和一次性 PostgreSQL 16 测试库。数据库必须专供测试，使用与 `.github/workflows/plugin-tests.yml` 中多维表集成任务相同的迁移基线。回归会在测试库写入合成数据，审计记录只追加，结束后销毁临时库。不要指向已有实例。

```sh
node plugins/plugin-integration-core/__tests__/stock-preparation-demo-runner.cjs
pnpm --filter @metasheet/core-backend exec vitest --config vitest.integration.config.ts run tests/integration/stock-preparation-p4-repair-once-realdb.test.ts -t synthetic-shortage
pnpm --filter @metasheet/web exec vitest run tests/StockPreparationShortageView.spec.ts
pnpm --filter @metasheet/web exec playwright test --config playwright.stock-prep-verification.config.ts stock-prep-shortage.spec.ts
```

第二条使用 CI 测试库环境，须看到 9 项 `synthetic-shortage` 用例实际通过。后台测试通过插件路由建表、试算、确认写入、导出和汇总。浏览器回归使用合成响应，单独核对页面行为。最后一条命令可去掉文件名，运行整组备料浏览器回归。

另用专属空库复验 [PLM 归档测试](../../../packages/core-backend/tests/integration/stock-preparation-selected-append-realdb.test.ts) 中的 `archives a paired name and model write` 两项。测试文件的 `isolatedDatabase` 约束了本机测试实例和端口，未设置 `ISOLATED_PORT` 时整组跳过。名称和规格一起变化时，人工确认仍只包含这两项。核对来料批次与主表的单位，并检查恢复用的执行记录同时覆盖名称、规格和单位。

## 演示核对表

1. 在工作台依次拉取 `SYN-PROJ-0001` 和 `SYN-PROJ-0002`，两次均预览新增 3 行。确认后各导出 3 行。两个项目的钢料分别为 2 × 3.125 = 6.25 kg、4 kg。默认的 31 列物料清单可核对图号和数量，选择「BOM 对账明细」可逐行核对位置、单位和用量。此样本未设交付计划，导出应提示需求日期暂无法计算。
2. 在物料缺口页按提示设置默认发料仓库 `SYN-W01`，由平台管理员手动刷新库存。跨项目需求共 10.25 kg。3 条库存明细共 2 批，现存 6.25 kg 减已预留 1.25 kg，合计可用 5 kg，仅扣一次。另一仓的 100 kg 与在途的 12 kg 均不抵扣。
3. 展开钢料核对分项目需求。5 个非空编码中 4 个在库存出现，匹配率 80%。其中 3 项可计算，2 项待核。编码匹配本身不代表单位或仓库正确。

| 合成物料 | 验收结果 |
| --- | --- |
| SYN-STEEL | 缺 5.25 kg |
| SYN-WASHER | 只在其他仓出现，默认仓可用 0，缺 4 件 |
| SYN-ASSY | 需求和可用均为 2 件，缺口 0 |
| SYN-NEW | 未找到编码，待核 |
| SYN-WIRE | 米与卷不一致，待核，不换算 |

4. 模拟 K3 两遍读取内容变化。拒绝发布不完整快照，页面只重查本地汇总。原快照满 24 小时后，缺口和匹配率均须隐藏。重新取得一致快照，钢料批 001 在 L1 的现存变为 9.75 kg，可用量为 10.25 kg，钢料缺口归零。垫圈仍缺 4 件。参见[库存读取不一致时的页面](../../pr/stock-prep-shortage-expired.png)。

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

## 核对默认仓、预留与批次

在物料缺口页展开钢料。对照[桌面版](../../pr/stock-prep-batch-1440.png)和[手机版](../../pr/stock-prep-batch-390.png)，检查各项目需求以及默认仓的可用量。页面只列汇总和批号，不返回库位、辅助属性、来源行键或预留分摊键。

| 仓库 | 批号 | 库位 | 现存 kg | 已预留 kg | 可用 kg | 计入本仓 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| SYN-W01 | 001 | L1 | 4.5 | 0.75 | 3.75 | 是 |
| SYN-W01 | 001 | L2 | 1 | 0.25 | 0.75 | 是 |
| SYN-W01 | 002 | L1 | 0.75 | 0.25 | 0.5 | 是 |
| SYN-W02 | 001 | L1 | 100 | 0 | 100 | 否 |

- 默认仓代码须与完整快照中的仓库匹配。整份快照没有该仓时保留可核实的需求，所有缺口待核。默认仓存在且同一物料仅在别仓出现，编码、内部标识和单位均无冲突时，本仓按零计算。全表查无此料、单位不符、默认仓预留不明或默认仓单条净库存为负时待核。他仓只参与物料身份与单位核对，不据此确认他仓可用量。
- 汇总前逐行从现存中扣除已分摊预留。默认仓 3 条明细归为 2 批，批 001 可用 4.5 kg，批 002 可用 0.5 kg。两个项目只共用这 5 kg 一次。需求 10.25 kg，缺口 5.25 kg。在途 12 kg 不参与抵扣。
- 更换默认仓后按同一有效快照重新计算。超过 20 批时只列完整总量、明细数和批数，避免把截断的清单当作全部。旧视图不能验证批数，页面单独说明。批次汇总不分配出库批次。
- 合成回归还会复制库位、重复预留分摊键、改为整仓预留。每次均须拒绝整次刷新。只可继续使用仍有效、来源一致的上一份已验证快照。

## 真实只读窗口前的核对

当前状态为未授权。以下仅是待核事项。项目、账号、连接和视图的具体值保留在受控位置。不得将原始行、截图、连接信息或标识值附入工单或公共仓库。

| 责任方 | 需核对内容 | 遇到以下情形停止 |
| --- | --- | --- |
| 业务负责人和信息部 | 分别批准 PLM 和 K3 的时间窗、组织、项目范围、账套、默认仓、只读对象和操作次数。确认执行人、复核人、撤销和留存方式 | 范围不明、未获批、授权过期或已用尽 |
| PLM | 确认项目匹配字段、根订单数量、BOM 父子关系、用量、物料编码、明细行和物料单位。明细有单位时优先，空时回退到物料。逐项核实 `readPlan.part.codeField` 与 K3 物料编码是否使用同一业务键 | 同名异义、用图号代替物料编码未经确认、单位缺失或项目未拉全 |
| K3 | 使用获批的唯一只读库存视图。确认组织与账套过滤，`MaterialCode` 和 `FItemID` 一一对应，`RecordKey` 能区分批次和库位，单位与 PLM 数量同口径 | 跨范围、重复键、默认仓不在库存中、默认仓负库存或预留来源不明 |
| 双方复核 | 按同一截止时间对照。核对项目数、各项目行数、非空去重编码、未填编码行、跨仓匹配、单位冲突、待核原因、可用量与缺口。保留十进制精度，不同单位分开核对 | 任一页缺失、重复、快照或计算时间变化、人工抽核差异未解释 |

### 字段对照

下列是代码约定，须由对方数据负责人另行确认。列名不代表客户现场已具备这些字段。

- [PLM 读取计划](../../../plugins/plugin-integration-core/lib/stock-preparation-bom-expansion.cjs) 默认从 `FileCode` 定位项目，经目录和订单头关联订单行。核对订单行 `part_id`、`quantity` 与有效 BOM 的父子关系、版本和用量。`Bom_ExAttr1` 只是默认的用量字段。物料编码默认取 `IdentityNo`。明细和物料的 `designUnitField` 需独立映射，不能从物料名、规格或数量猜测。
- [K3 库存读取](../../../plugins/plugin-integration-core/lib/stock-preparation-inventory-snapshot.cjs) 要求的 15 个基础列如下。单遍上限 100,000 行。两遍均核对独立总数和连续行号，逐键对比明细，空结果不当作零库存。

| 类别 | 字段 | 验收口径 |
| --- | --- | --- |
| 范围与分页 | `TenantKey`, `LedgerKey`, `RowNo`, `TotalRows` | 前两列为文本，后两列为整数。范围内按唯一键稳定排序，从 1 连续至总行数 |
| 库存键 | `RecordKey`, `FItemID`, `MaterialCode`, `Warehouse`, `InventoryUnit` | 文本列用 varchar 或 nvarchar，内部物料 ID 也可用整数。保留编码前导零，不能重复计算批次或跨仓抵扣 |
| 数量 | `OnHand`, `Reserved`, `InTransit` | 普通十进制文本，不使用科学计数。现存减预留得到可用量，在途单列 |
| 可信程度 | `ReservedStatus`, `InTransitStatus` | `ok`、`not_configured`、`permission_denied`、`read_failed`。非正常状态的对应数量返回文本类型的 NULL。预留不可读则待核，在途不可读则不显示不完整的在途合计 |
| 截止时间 | `DataAsOf` | UTC ISO 文本，以 Z 结尾。记录最早数据时间与开始读取时间，取更早者计算新鲜度，默认满 24 小时过期 |

### K3 明细模式的 6 个附加列

原有 15 列视图保持兼容。只有在来源明确配置 `config.objects.inventory.detailMode = 'batch_location'` 时才读取 21 列。未配置或为 null 时按原视图读取，不从 `RecordKey` 猜批次。其他配置值一律拒绝。切换口径后需重新刷新，旧快照不可混用。新列均为 varchar 或 nvarchar，空值使用有类型的 SQL NULL。

| 字段 | 验收口径 |
| --- | --- |
| `BatchManaged`, `BatchNo` | 同一物料在整个账套内一致。按批次管理用 `yes` 和非空批号，不按批次管理用 `no` 和 NULL。保留前导零 |
| `LocationCode`, `AuxiliaryKey` | 无库位或辅助属性时填 NULL。物料内部 ID、仓库、批号、库位与辅助属性组合唯一。不得过滤有预留的零现存记录 |
| `ReservedScope`, `ReservationKey` | 预留状态为 `ok` 时必须为 `detail`。正预留提供账套内唯一的明细分摊键，零预留键为 NULL。无法分摊时提供对应的不可用状态，预留量和这两列均为 NULL |

[库存明细核对逻辑](../../../plugins/plugin-integration-core/lib/stock-preparation-inventory-basis.cjs)要求标识为无首尾空白、无控制字符的文本，最多 128 个 UTF-16 代码单元。两遍读取逐键比对所有明细列。预留应由来源先分摊并逐位置汇总，不能给每条明细另造一个键再重复整仓预留。还须按上文的独立控制表与分摊明细交叉核对。未来窗口还须核实单位、冻结库存处理和在途归属，由数据负责人确认视图口径。

### 演练与真实窗口的边界

- 浏览器演练与整组 PostgreSQL 回归各用自己的空库。浏览器后台试算会留下合成身份的运行记录。共用测试库时，后续删除测试可能因无法判明历史归属而被拒绝。保留保护逻辑并销毁演练专库。
- 未来窗口须复核 [B2A 读取授权登记](../../../plugins/plugin-integration-core/lib/b2a-trial-registry.cjs)。分别核对租户、适配器类型、来源绑定、获准对象清单、用途、时限及一次性操作记录。PLM 试算按项目核对 `stock-preparation.table-action` 和读取计划所需的全部对象。K3 按账套核对 `stock-preparation.inventory-refresh` 和 `inventory`，一次刷新内含两遍分页读取。明确区分授权操作次数和实际查询次数。合成身份的演练结果不能代替真实窗口的授权登记。
- 只读窗口内禁止套用上述演示的建表、确认写入或归档操作。PLM 只做获批的只读校验。K3 刷新会在 MetaSheet 内落快照、记审计，需事先确认隔离的落点和留存授权。禁止生产主表写入、自动持久化和 K3 写回。重试也要满足独立的授权次数限制。
- 本版本按全部在用项目汇总，已发料行仍计入需求，归档项目不计入。抽样范围小于组织全量时，只能核对相同范围的样本。不得把样本匹配率当成全组织指标。
- 对外仅记录汇总计数、差异分类、处理结论和证据位置。待核行不能用 0 补齐。完成后撤销临时权限，确认没有外部写入，按批准方式处置临时材料。
