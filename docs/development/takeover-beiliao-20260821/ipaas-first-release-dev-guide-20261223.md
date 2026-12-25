# iPaaS 首版：开发与使用说明（2026-12-23）

只写已经实现的内容和操作步骤。设计理由见 [ADR](./adr-ipaas-steps-s1-s4-20261116.md)（首版范围看 §15），裁定见[登记册](./decision-register.md) R-94、R-99、R-114。

## 1. 首版能做什么

登记一个 SQL 只读连接，选表、选列、试读并批准；在多维表的自动化规则里用这份读取；点选表里的一行，在面板里看到按这一行读到并转换后的结果。

首版不含：写回表格、任何外部写入、宜搭草稿、在规则里使用 HTTP 或 K3、多人共用一个连接。

**定时运行不在首版的使用范围内。** 代码已经支持，由单独的开关拦住（见第 2 节，默认关）。关着时，含读取步骤的规则只能存为停用、手动预览。

## 2. 打开之前

| 环境变量 | 作用 | 关着时 |
|---|---|---|
| `INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED` | 允许规则读取外部连接 | 不能保存、执行或预览，界面不显示 |
| `AUTOMATION_STEP_OUTPUTS_ENABLED` | 步骤之间传值，以及转换步骤 | 用到传值的规则不能保存或执行 |
| `INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED` | 允许含读取步骤的规则启用并定时读取。**首版不要打开** | 这类规则不能启用、不能重试，到点也不读；手动预览不受影响 |
| `MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED` | 已有开关：项目表登记 | 含读取步骤的规则一律不能保存 |

- 四个都默认关，只认原文 `true`。`INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED` 只是登记了名字，代码不读它。
- 规则所在的表必须是**在用的项目表**，并且登记在规则创建者的租户下。普通多维表不行。
- 数据源、规则和预览必须是**同一个人**的：只有数据源属主能读，只有规则创建者能预览。
- 这个人还要有集成写权限（进入连接器目录、试读和批准），并对点选的行有读取和导出权限。
- 外部数据库请使用只读账号。
- 部署、打开开关、读取真实系统，每一项都要 owner 单独批准。上线顺序见 ADR §8。

## 3. 配一条规则并预览

1. **登记连接**：打开「数据工厂」（`/integrations/workbench`），新增 SQL 只读连接并测试。重名会提示换名，不会覆盖。
2. **设置读取**：在 SQL 卡片上点「设置读取」，选表、选列，再选方式：「按编号查一条」或「读出一批」。试读成功后保存，再批准。
3. **新建规则**：在项目表的自动化里新建规则，触发方式选定时，间隔不短于 15 分钟。
4. **加读取步骤**：动作选「读取外部连接」，选刚批准的读取，给步骤起名。打开「预览时用点选的那一行」，指定本表的哪个字段作为编号。
5. **加转换步骤**（可选）：动作选「转换读到的数据」，选数据来自哪一步，逐列填写目标列名和处理方式。
6. **保存**：用了点选行的规则只能预览、不能启用，新建时会自动存为停用。定时开关关着时，所有含读取步骤的规则都是这样。
7. **预览**：在自动化抽屉的「预览读取结果」里选规则、选一行，点「开始预览」。这会真正读取一次外部系统。

读到的值只在面板里显示，不写入表格、数据库或日志。执行记录只留结果、原因和行列数。

## 4. 限制

| 项目 | 上限 |
|---|---|
| 一次读取 | 99 行；满 100 行或来源还有数据时整步失败，不给半份 |
| 在目录里试读 | 10 行 |
| 一份读取配置 | 50 列 |
| 一次读取 | 来源 5 秒内没有答复就算超时。定时执行会等同一连接空出来，最多 20 秒，一步合计最多 30 秒；预览不等，直接提示正忙 |
| 单步结果 | 1 MiB |
| 预览频率 | 每人每分钟 20 次 |
| 一条规则的动作数 | 编辑器里 3 个；服务端最多 8 个读取步骤 |
| 同一连接 | 同时只有一个自动化读取 |

- SQL 读取只取第一页，不排序，也不接受手写 SQL。
- 有一行转换不了，整个转换步骤失败。
- 设了关联查询（`lookupProjection`）的连接不能用。连接设了 `schema` 时，读取里的表名要写全，如 `dbo.items`；在目录里选的表已经是这样。
- PostgreSQL 上，表名和「按编号取一条」的编号列不能带大写字母，其他列可以。遇到时建一个全小写名字的视图。
- 来源里没有配置的那一列时，读取失败并提示缺列；一行都没有读到时看不出来。
- 数据库的值按来源里看到的样子给出：`2026-12-25`、`2026-12-25 16:30:05`，`char` 列不带尾部空格。带时区的列（如 `datetimeoffset`、`timestamptz`、MySQL 的 `TIMESTAMP`）给出的是确切时刻，写成 `2026-12-25T08:30:05.000Z`。这种时刻和 SQL Server 的时间最细到毫秒，其他的来源里有几位就是几位。PostgreSQL 改过 `DateStyle`，或 MySQL 开了 `PAD_CHAR_TO_FULL_LENGTH` 时，按数据库自己的写法给出。
- MySQL 的 `TIMESTAMP` 按后端服务器的时区来读。数据库会话用的是别的时区时，要在数据源的选项里把 `timezone` 设成那个时区，否则会差几个小时。有夏令时的地区，回拨的那一小时分不清先后，会话和 `timezone` 都用 UTC 才准。
- 数值里的整数超出 ±9007199254740991 时读取会失败，因为末几位可能已经不准。请让来源以文字给出，例如建一个视图。PostgreSQL 的 `numeric` 和 `bigint`、SQL Server 的 `bigint`、MySQL 的 `DECIMAL` 和过长的 `BIGINT` 本来就以文字给出，没有这个问题。
- SQL Server 的 `decimal` 保证 15 位有效数字，更长的末几位可能不准，也请以文字给出。
- 「转成日期」认得的写法例如 `2026-12-25`、`2026/12/25`、`2026年12月25日`、`20261225`，都可以带时间（如 `202612251630`、`20261225163005`），还有 12 或 13 位的毫秒时间戳（以 19、20 开头的 12 位总是按年月日时分读）。空的还是空的，认不出的会让这一步失败，例如 `12/25/2026`、以秒计的时间戳和 Excel 的天数。
- 选「日期时间」时，来源没写时区的就保持原来的钟点；来源给的是确切时刻的，换成业务时区并带上偏移，如 `2026-12-25 16:30:05+08:00`。很早年份的偏移不是整分钟，那时保留 UTC 的写法。

## 5. 常见提示

| 提示 | 怎么办 |
|---|---|
| 本部署没有开启这个功能 | 检查第 2 节的开关 |
| 本部署没有开启定时读取，只能手动预览 | 首版的正常状态：把规则停用，用预览来读取 |
| 规则所在的表不是在用的项目表 | 换到已登记的项目表 |
| 只有规则的创建者、并且有权使用这个连接，才能预览 | 用创建规则、也拥有数据源的账号预览 |
| 你看不到读取配置，请联系集成管理员 | 给账号加集成权限 |
| 读取配置在规则保存后变了 | 重新打开规则并保存 |
| 这个读取配置已不再是批准状态 | 停用的版本不能恢复：保存并批准一个有改动的新版本，再在规则里选它 |
| 连接已停用 | 在目录里启用连接 |
| 选中的那一行不可用 | 确认行还在、作为编号的字段有值，并且本人能读取和导出 |
| 数据太多，超过一次读取的上限 | 改用「按编号查一条」，或让数据库方提供更小的视图 |
| 这次读取需要先登记授权 | 该部署启用了读取登记：一条登记只能读一次，定时读取一律拒绝 |
| 同一个连接正在读取 | 等上一次读取结束再试 |

全部提示见 `apps/web/src/multitable/callConnectionStepView.ts`。

## 6. 代码在哪

| 部分 | 位置 |
|---|---|
| 连接器目录、读取设置 | `apps/web/src/views/IntegrationConnectorCatalogView.vue`、`apps/web/src/components/integration/IntegrationSqlReadConfigPanel.vue` |
| 规则编辑与预览面板 | `apps/web/src/multitable/components/` 下的 `MetaAutomationCallConnectionConfig.vue`、`MetaAutomationTransformRecordsConfig.vue`、`MetaAutomationStepsPreview.vue` |
| 保存检查、执行 | `packages/core-backend/src/multitable/` 下的 `automation-call-connection*.ts`、`automation-transform-records.ts` |
| 步骤间传值 | 同目录的 `automation-run-values.ts`、`automation-step-outputs.ts` |
| 手动预览 | `packages/core-backend/src/integration/` 下的 `automation-steps-preview.ts`、`automation-picked-row.ts` |
| core 与插件的接口 | `packages/core-backend/src/core/connection-call-port.ts` |
| 插件：准入与读取 | `plugins/plugin-integration-core/lib/` 下的 `connection-call-service.cjs`、`connection-call-admission.cjs`、`read-source-*.cjs` |

一次预览的路径：预览路由 → 检查开关、归属和权限 → 读点选行 → core 接口 → 插件核对已批准的读取 → SQL 只读适配器 → 转换 → 再查一次权限 → 返回结果。

**改代码时要守住的几条：**
- 每次读取前、交出结果前都要重新检查权限，不能只在保存时查。
- 读到的值不进数据库、日志、指标或报错。
- 失败原因是固定清单。加一种原因，前后端要一起加，单测会对拍。
- 新增动作类型要改数据库约束，迁移必须按顺序合并。
- 改了 `http-routes.cjs`，要同步更新 `lib/sealed-export/vectors/s6a-package-provenance-pins.json` 里的指纹。

## 7. 在本机跑

只用合成数据，不要连接客户系统。

1. 准备一个本机 PostgreSQL，建两个库：一个给 MetaSheet，一个假装成外部系统，并给后者建只读账号。
2. 配好数据库等必需的环境变量（见 `.env.example`），再把第 2 节的开关设为 `true`（定时那个不用）。
3. 执行 `pnpm --filter @metasheet/core-backend migrate`。
4. 分别启动 `pnpm --filter @metasheet/core-backend dev` 和 `pnpm dev`。
5. 准备一张已登记、状态为在用的项目表，租户要与登录账号一致，再按第 3 节操作。

相关测试：

```bash
pnpm --filter plugin-integration-core test
pnpm --filter @metasheet/core-backend test:unit
pnpm --filter @metasheet/web exec vitest run --watch=false
```

## 8. 部署前检查与停用

- **部署前**：先跑 `scripts/ops/ipaas-predeploy-checks.sql`（#7399，只读），确认已有数据没有冲突。
- **停用**：把 `INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED` 改成非 `true` 并重启，规则不再读取，已存的规则保留。只想停一个来源，就在目录里停用那个连接。
- **回退迁移**：先删除用到这两种动作的规则，否则迁移会拒绝回退。
- **创建者离职或换岗**：数据源不能转移，由接手人重建，步骤见 ADR §15.5。

## 9. 验证到哪里

- 本机用合成数据走通过完整流程，包括在浏览器里新建规则、保存和预览。
- 没有连接过任何客户系统。MySQL 和 SQL Server 没有用真实服务器试过。
- 各部分的测试结果和审阅记录在对应 PR 里：

| 部分 | PR |
|---|---|
| 读取通道 | #6961、#6962、#7378、#7379 |
| 规则保存、执行、日志 | #7383、#7387、#7388 |
| 目录与读取设置 | #7384、#7385、#7386 |
| 转换与预览 | #7389、#7390、#7391 |
| 规则编辑界面 | #7392、#7394 |
| 定时读取的开关 | #7405 |
