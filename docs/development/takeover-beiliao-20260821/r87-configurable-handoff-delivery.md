# R87 可配置交接与审批中心复用

本增量把原选中行交接与原生审批实例绑定。业务办理仍使用备料工作台，办理节点、审批节点和抄送节点使用现有审批中心。没有配置 `entryFlow` 时维持直接交接。配置后，系统只认指定节点的有效办理或人工审批记录，整个流程的 `approved` 状态不能代替该记录。

## 配置

配置入口沿用 `INTEGRATION_CORE_STOCK_PREPARATION_HANDOFF_PATH` 指向的交接 JSON。以下 UUID 和人员 ID 应替换为本组织已发布模板与有效人员。模板在审批中心配置和发布，不需要另建流程引擎。

```json
{
  "tenantId": "default",
  "steps": [
    { "key": "prep_entry", "handlerUserIds": ["requester-id"] },
    { "key": "process", "handlerUserIds": ["handler-id"], "editableFieldKeys": ["quantity"] }
  ],
  "entryFlow": {
    "templateId": "11111111-1111-4111-8111-111111111111",
    "releaseOn": "handler_completed",
    "nodeKey": "release_gate",
    "formDataMapping": { "summary": "batch.summary", "project": "batch.projectNo" }
  },
  "completionCc": {
    "templateId": "22222222-2222-4222-8222-222222222222",
    "formDataMapping": { "summary": "batch.summary", "project": "batch.projectNo" }
  }
}
```

| 客户选择 | 配置 |
|---|---|
| 直接办理 | 省略 `entryFlow` |
| 指定人员办理后交接 | `releaseOn: handler_completed`，`nodeKey` 指向办理节点 |
| 指定节点人工批准后交接 | `releaseOn: human_approved`，`nodeKey` 指向审批节点 |
| 完工后在中心知会 | `completionCc` 指向「开始 → 抄送 → 结束」的已发布模板 |
| 完工不发中心知会 | 省略 `completionCc` |

映射沿用自动化模板解释器，可读取 `batch.id`、`batch.projectNo`、`batch.recordIds`、`batch.summary` 和 `batch.url`。模板字段的必填与类型校验仍由原审批服务负责。映射只需包含摘要或入口，实际物料值由详情页根据当前权限读取。

## 状态与恢复

创建交接时固定原始记录 ID 与顺序，并保留完工知会配置。启用入口流程时，原始行立即占用，下一办理人的行操作和通知等待指定节点放行。原生实例创建与绑定在同一数据库事务完成，丢失 HTTP 返回不会再建同一实例。后台每五秒扫描待创建和待处理流程，重启后继续。

放行前重新读取发起人的当前业务权限和有效决定人的原始行读取权限。拒绝、撤销和取消不会放行。退回后原发起人可重试，或撤回原物料；撤回过原物料的批次不能按旧清单重试。界面显示当前流程与重试入口，服务器同时检查版本和尝试 ID。

完工只创建一个本批次知会流程，使用创建批次时保留的配置。无效或下线模板不会回滚已经完成的业务，流程保留待处理状态。修复配置或权限后，通过重试入口恢复。下一办理人通知继续使用原通知账本与恢复工作器。

所有绑定实例强制校验本组织成员身份，独立于普通审批的可选组织开关。原始物料面板另行校验当前表、行和字段权限。审批席位没有附带备料写权限。模板级办理人去重仍支持逐步办理、连续去重和历史去重，审批人去重单独配置。

绑定实例的审批待办与完成事件只分发给原业务表上的自动化规则，并再次核对规则创建人的活动组织成员身份。其他表即使复用同一审批模板，也不会接收这批物料的流程事件。未绑定的普通审批保留原来的规则行为。

## 升级与验证

本增量包含两项数据库迁移，部署前需要执行现有迁移工具。

- `zzzz20261212160000_stock_prep_handoff_flows`，保存绑定、尝试、配置与恢复状态。
- `zzzz20261212160100_stock_prep_handoff_flow_recipients`，为绑定流程的后续分派和抄送执行组织校验。

迁移回退会拒绝删除已有业务流程记录。测试应覆盖直接交接、指定办理节点放行、指定人工审批节点放行、拒绝重试、完工抄送、并发/丢返回、权限撤销及跨组织读取。正式部署证据以最终提交和隔离验收回执为准。

真实企业个人钉钉送达、现场 PLM 数据与后续批次对照属于现场验收。隔离验收使用合成数据和受控通知设施。

## 2026-12-13 本地收尾验收

基线为 `242b5223f`，本轮补充恢复工作器回归测试。新建本机 PostgreSQL 16 测试实例，执行完整迁移后，五个实库套件共 **73 项通过、零跳过**；后端 `tsc --noEmit` 通过。

新增的三个用例直接启动、停止并重新启动生产恢复工作器：已提交的创建意图自动绑定实例；工作器停机期间的批准或驳回在重启后生效；已提交的完工知会意图只生成一个原生抄送实例。断言保留原始行 ID 与顺序、原实例和尝试号，批准只生成一次放行事件及下一岗通知，驳回不生成这些记录。这里验证的是工作器生命周期，未模拟操作系统强杀整个后端进程。

重跑命令（数据库必须是已迁移的独立测试库）：

```sh
EXPECT_DB=1 pnpm --filter @metasheet/core-backend exec vitest \
  --config vitest.integration.config.ts run \
  tests/integration/stock-preparation-handoff-flow.db.test.ts \
  tests/integration/stock-preparation-row-handoffs.db.test.ts \
  tests/integration/stock-preparation-row-handoff-migration.db.test.ts \
  tests/integration/stock-preparation-request-record-approval.db.test.ts \
  tests/integration/approval-handler-node.db.test.ts
```

Chromium 使用四个合成普通账号，通过真实登录页进入完整工作台与审批详情，后端关闭 RBAC 绕过和令牌权限信任。前端使用当前源码开发服务，显式关闭审批开发模拟数据，所有业务请求走真实 HTTP 和上述测试库。五项页面验收通过：

- 发起人从十行中选择 1、3、8，生成一份等待审批的清单；下一岗页面没有办理按钮，直接请求办理也返回 409。
- 审核人看到原三行的只读材料，点击批准后，由后台工作器自动放行。
- 下一岗只办理原三行，逐行保存结果后完成交接，触发已配置的完工知会。
- 抄送收件人可打开知会及原始材料，没有新的人工审批任务。
- 非参与人的普通只读账号读取绑定实例及物料上下文被拒绝，页面不显示原始材料。

数据库复核为一个完成批次、一个入口实例、一个完工知会实例、一次放行事件和一条抄送记录；另外七行没有交接事件。页面未出现未捕获的 JavaScript 异常。本地脚本、日志及截图保存在 `tmp/r87-closeout-20261213/`，不包含在提交中。

本轮浏览器合成表只配置现有行交接所需的字段，人工新增行的模板完整性提示仍在；这不构成人工新增行验收。上述结果也不替代最终编译包、目标环境部署、真实钉钉送达或现场 PLM 批次对照验收。

## 2026-12-13 编译包验收

最终本地候选包为 `metasheet-r87-candidate-v2.5.0-20261213-242b5223f-wc1`。运行代码来源是基线 `242b5223fdca1f25e31b6c4c83510d5d29232c19` 加尚未提交的 `StockPrepFlowContext.vue` 布局修复，不能当作该提交的纯净构建。完整模板的 35 列曾把材料名称挤成竖排；修复为保留最小列宽、限制长值宽度并横向滚动。包内 `BUILD_PROVENANCE.gitCommit` 标识基线；伴随的 `runtime-source.patch` 保存实际运行代码差异，SHA-256 为 `4f3bdaa9c56b5a7df63f1fd78671d0e4aaf817b640e10747c5b493313b1724a8`。

交付目录为 [artifacts/r87-candidate-20261213](https://github.com/zensgit/metasheet2/releases)，包含 ZIP、TGZ、校验和、部署入口、来源补丁及 [验收回执](https://github.com/zensgit/metasheet2/releases)。旧候选包保留在忽略的临时目录中，最终目录只保留上述 `wc1` 版本。

- 后端编译、前端类型检查和生产构建成功；材料面板现有 3 项测试及打包契约 6 项测试通过。
- TGZ 与 ZIP 均通过原有完整校验器，包括校验和、必要文件、来源、人工补充行及前端地址检查。ZIP 另用 macOS 上的 PowerShell 7.4.6 执行 .NET ZipFile 解压检查，不等同于 Windows 整机部署验收。
- TGZ 在源码仓库外的独立目录解压，按包内锁文件用 pnpm 9.15.9 安装依赖。Node 20.20.2 执行包内编译后的迁移程序，在另一个空库完成全部 519 项迁移；应用以生产模式运行包内 JavaScript。页面直接提供包内静态产物和同源 API 代理，未使用开发服务器或审批模拟数据。
- 四个普通账号、完整 35 列合成模板和十行数据重新通过上述五项真实页面流程。数据库确认原 1、3、8 三行及顺序不变、三份办理结果、一份完成批次、一次放行、一份完工抄送且没有抄送审批任务，另外七行没有交接事件。外部通知账本只有一条，状态为 `not_configured`，未验证钉钉实际送达。
- 桌面 1440 像素及手机 390 像素宽度均验证材料表横向滚动、名称横排且表格区域不越出页面；页面没有未捕获的 JavaScript 异常。账号没有评论读取和模板管理权限，相关辅助请求的 403 不计为页面脚本异常。
- 运行后逐个比较归档内 3,255 个原始文件，全部保持一致。脚本、日志、截图及数据库回执位于 `tmp/r87-package-final-20261213/`。

本候选仅完成本机合成数据验收，未提交、合并、发布或部署到目标环境。人工新增行操作、Windows 服务安装、客户数据库权限配置、真实 PLM 与企业通知送达仍属于各自的目标环境验收范围。

## 2026-12-13 已有交接数据升级演练

继续使用上述同一个 `wc1` 编译包。本轮新增 3 项持久化迁移回归，所在套件 **4/4 通过**，后端类型检查通过；该套件已在现有 CI 实库步骤中运行，无需新增工作流。代码覆盖旧未结单及已结单的升级保留、无流程时的迁移往返，以及保存完工知会配置或流程后拒绝回退。

独立合成库先建立前置 517 项迁移的状态，保存两份旧交接、六条有序明细、七条事件、两条通知和十条原始物料，再执行包内编译迁移程序。两项新迁移成功后共 519 项；旧数据的完整 JSON 快照一致，没有追加入口流程或完工知会配置。再次运行迁移没有新增执行项，快照仍一致。这是新增两项流程迁移的兼容性演练，不是 R86 或 12 月 7 日整版升级证明；目标库若更早，还须核对其余待执行迁移。

升级后由普通办理账号通过真实页面读取旧已结单，并继续办理旧未结单的剩余两行直至完成，原先办理结果和行顺序保留。另一份新选中清单使用物料 5、6、7，重新通过等待审批、批准放行、办理、完工抄送及非参与人拒绝读取五项流程。旧单保持直接交接，没有被当前新配置补发审批或知会。

完成新流程后停止应用，在此合成库调用包内 `migrate.js --rollback`。程序按预期退出 1，拒绝移除组织收件人保护；迁移记录、三份业务清单、两个流程实例、审批和事件数据均与操作前快照一致，两个组织检查触发器保留。

回执见 [upgrade-acceptance.json](https://github.com/zensgit/metasheet2/releases)。脚本、日志和截图位于 `tmp/r87-upgrade-20261213/`。本轮未改动运行代码，ZIP/TGZ 及其校验和保持不变。

## 当前候选的目标环境安装

当前候选使用通用 on-prem 包的部署入口，不能调用冻结在旧提交的 `metasheet-r87-test-package.mjs`。包不含 `node_modules`；本候选需要安装锁定依赖并执行迁移，保留 `InstallDeps=1` 和 `RunMigrations=1`。不要以跳过迁移处理升级错误。

目标环境尚未指定。确定测试机、安装根目录、现有版本和环境文件位置后，先核对 ZIP 及部署脚本各自的 SHA-256，并备份现有数据库、应用目录和环境配置。下例适用于已有 Windows 安装且环境文件位于安装根目录的 `docker/app.env`；根目录必须替换为该环境的实际位置。

```powershell
$r87Archive = (Resolve-Path '.\\metasheet-r87-candidate-v2.5.0-20261213-242b5223f-wc1.zip').Path
$r87InstallRoot = '<已核对的安装根目录>'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File '.\\metasheet-r87-candidate-v2.5.0-20261213-242b5223f-wc1-deploy-bootstrap.ps1' -PackageArchive $r87Archive -RootDir $r87InstallRoot -InstallDeps 1 -RunMigrations 1
```

此入口从新包提取安装助手并加载现有环境文件，再安装依赖、执行迁移和重启服务。使用非默认环境文件或健康检查地址的环境，应按包内 `multitable-onprem-apply-package.ps1` 的 `EnvFile`、`ApiBase`、`BaseUrl` 参数准备对应命令，不能直接套用上例。

安装后在加载同一数据库环境的会话中，用包内编译迁移工具的 `--list` 确认无待执行项，分别用 `--confirm zzzz20261212160000_stock_prep_handoff_flows` 和 `--confirm zzzz20261212160100_stock_prep_handoff_flow_recipients` 确认两项新迁移；再核对健康接口构建来源、旧清单可读可办和一份新审批交接。文件恢复不会自动撤销数据库迁移；已有流程时禁止通过删记录绕过回退保护，恢复方案须保留业务历史。
