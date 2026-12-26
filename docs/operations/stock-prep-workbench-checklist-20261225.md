# 备料工作台本批改动:上机前后检查单

**正式上机(部署)要 owner 单独批准。本单不是批准。**

- 依据:代码 `c36f0192a2`(只读了代码,没有连任何服务器或数据库,下面的步骤都没实际跑过)。
- 除标了【验收动作】的步骤外,全部只看不改。【验收动作】只在测试项目上做。
- 查到的项目号、租户标识只在内部记,不要写进本单、issue 或 PR。

## 0. 先弄清目标系统现在是哪个版本

- 目标系统当前版本:**未确认**。先问运维,记下来。
- 本批新增 2 个数据库迁移(见第 5 节)。但如果目标系统停在 r89.1 或更早,实际要跑的迁移多得多(从 r89.1 算起有 22 个),不能按「只有 2 个」安排。
- 必须先跑完迁移,再启动新版本:登录时要查新迁移建的表,缺表会取不到用户所属的组织。

## 1. 没跑完的大 BOM 后台作业(升级前查一次,升级后再查一次)

**会怎样:** 旧的未完成写入作业,如果计划里有「几条都留着」的行,升级后再续跑会被拒绝,对应的提示是:
「有物料要按「几条都留着」写入,但系统没有收到您对这些行的确认,所以没有继续写入」。
按提示「重新同步一次」即可写入,已写进去的行不会重复写。

**存在哪:** 数据库表 `plugin_kv`。服务重启后还在。

**页面上看不到清单。** 也没有列出作业的接口(现有接口都要先知道作业号)。只能由数据库管理员跑下面的只读查询(已在本机 PostgreSQL 上用合成作业验证:排队、暂停、失败的都能查到,已完成的不会列出;**没有在目标系统上跑过**):

```sql
BEGIN TRANSACTION READ ONLY;
SELECT a.value->>'status' AS 状态,
       p.value#>>'{parameters,projectNo}' AS 项目号,
       a.value#>>'{plan,summary,duplicateExpandedKeyResolution,resolvedGroupCount}' AS 都留着组数,
       a.value#>>'{approval,acceptDuplicateResolution}' AS 已确认,
       a.value#>>'{checkpoint,nextDecisionIndex}' AS 已处理到,
       a.value->>'totalDecisions' AS 总数,
       a.updated_at AS 最后更新
FROM plugin_kv a
LEFT JOIN plugin_kv p
  ON p.plugin = a.plugin
 AND p.key LIKE 'stock-preparation:large-bom:background:%'
 AND p.value->>'jobId' = a.value->>'sourceJobId'
 AND p.value->>'tenantId' = a.value->>'tenantId'
 AND p.value->>'workspaceId' IS NOT DISTINCT FROM a.value->>'workspaceId'
 AND p.value->>'actionId' = a.value->>'actionId'
WHERE a.plugin = 'plugin-integration-core'
  AND a.key LIKE 'stock-preparation:large-bom:apply:%'
  AND COALESCE(a.value->>'status','') NOT IN ('succeeded','partial','cancelled','expired')
ORDER BY a.updated_at;
ROLLBACK;
```

- 「都留着组数」大于 0 且「已确认」为空:就是会被拒绝的作业。记下项目号。
- 状态是 `running` 且很久没更新:可能是重启时卡住的,记下来交开发。
- **注意:** 被拒绝的旧作业目前没有办法关闭(页面也没有续跑入口,升级前中断的写入作业同样如此)。重新同步成功后它仍算「没结束」,会挡住该表的启用检查(「没有未结束的大 BOM 后台作业」过不了),也会挡住删除该项目。查到有这种作业,**先交开发和 owner 决定,再升级**。

## 2. 「物料映射确认」「单位换算确认」菜单已撤:确认没有历史数据

**升级前(旧页面还在时,最省事):** 用平台管理员账号,先在「项目工作台」选一个项目(点那一行的「查看归档快照」),再从「深度工具」打开这两页:

| 页面 | 看哪个数 | 没有数据 |
|---|---|---|
| 物料映射确认 | 「一共记了多少条对应关系」 | 0 |
| 单位换算确认 | 「一共记了多少条换算规则」 | 0 |

不要点「去找可能对得上的物料」或任何确认按钮,也不要用「项目工作台」上方的「项目接入」(会读客户 PLM,也会写数据)。

**升级后:** 页面没了,只读接口还在(要平台管理员或集成管理员,带登录身份访问):
- `GET /api/integration/stock-preparation/material-mappings/summary?projectId=<项目标识>`,看 `totalMappingCount`
- `GET /api/integration/stock-preparation/unit-conversions/summary?projectId=<项目标识>`,看 `totalRuleCount`

两个总数都是整个租户的(含停用的),查一个项目即可。表从没建过也显示 0。
直接在地址栏输入能否带上登录身份:**未确认**。

不为 0:停下来,告诉 owner。

## 3. 验收步骤

### 3.1 批次设置在「表设置」里
- 点:用备料主管理员账号,打开某个项目的备料表(多维表),工具栏「表设置」→「批次标识」。
- 应看到:标题「批次标识」和「项目 X」;「首次批次判定」「批次格式」;「已锁定:本表已有批次标签…」或「未锁定:本表还没有批次,可改」。只有「未锁定」时才有「修改本表设置」;显示「安装时采用」(本表还没记下设置)也正常。只看,看完点「关闭」。
- 算失败:主管理员在项目表上看不到「批次标识」,或提示「现在看不到这张表的批次设置。」。
- 说明:批次开关没开、账号不是主管理员、不是项目备料表时,不显示是正常的。
- 注意:「项目备料」页里也有一块「表设置」,那里没有批次标识。

### 3.2 页面新名字
- 点:打开备料工作台,看工作台的菜单。
- 应看到:「数据冲突确认」;有拉取权限的账号还能看到「物料变更确认」。
- 算失败:菜单里还出现「拉取待确认」等旧名;有权限的账号找不到入口。
- 不算失败:「物料变更确认」的说明里写着「这一页原来叫「拉取待确认」。」

### 3.3 旧链接 `?tab=project-query`
- 点:打开旧链接 `/stock-prep?tab=project-query`(账号要有操作权限)。
- 应看到:进到「项目列表」,有「搜索项目号或名称」框,「更多筛选」里「每行显示来源和最近导出」已勾上,已移除的项目也显示;菜单里没有「项目查询」。
- 算失败:空白页、报错,或链接里原来带的筛选条件丢了。
- 请用新标签页打开链接。「项目列表始终跟着地址栏」的修正(PR 7517)不在本批。

### 3.4 写「几条都留着」的行之前先问人 【验收动作,只用测试项目,会写数据】
- **先要 owner 授权:** 同步会读客户的 PLM。没有授权不要做这一节。
- 准备:测试项目里有一条在「数据冲突确认」选了「几条都留着」的。大项目通道还要求 BOM 大到提示「这个项目的 BOM 太大,没法当场展开」。怎样造出这样的测试数据:**未确认**。普通大小的项目本批起也会先问,可以先用它验。
- 点:在「项目备料」发起从 PLM 同步,等到出现确认框。
- 应看到:「有 N 组物料是按「几条都留着」写入的,共 M 行,会写进项目 X 的备料表。」和按钮「确认写入」「先不写」。
- 先点「先不写」:应提示已取消或「这次什么都没写入」,表里没有变化。
- 再做一次点「确认写入」:大项目应显示「BOM 已经写进多维表」,表里行数和提示一致。
- 算失败:没问就写了;提示里没有组数、行数;点「先不写」后表变了;重复写行。
- 不算失败:停在「有几行系统拿不准,需要人工确认」;提示「系统没能算清是几组、几行,所以没有写入」(记下来交开发)。

### 3.5 「按批次查看」
- 点:「项目备料」页(要有拉取权限)→「按批次查看」→ 选「第 N 批」→「查看本批详情」/「查看本批变更」。每次读取会留一条读取记录。
- 应看到:「首批接收，作为后续比较基准」或「与 PLM 第 N 批比较」;下面是各类变化的数量和变更表,多的话要翻页。
- 变更表的列:「物料」「变更」「PLM 数量」「规格型号」;有版本、材料、名称、上级、层级等变化时,多一列「其他内容」,写明前后值。
- 「PLM 数量」写「未比较」:这个零件自身的变化(如版本、材料)能确定,但数量和位置没有比。它同时会列在「待核对」里。
- 「待核对 N」:N 是下面清单的条数,不是行数。每条写明物料、原因、两批各几行,请到 PLM 核对。原因例如「同一 BOM 位置有重复行」「有的行没有图号」「这个图号不止一行，分不清两批里哪一行对应哪一行」「分不清它的上级在两批里是不是同一个，所以不能确定它有没有换位置」。
- **设计如此,不算失败:**
  - 零件换到别的部件下,约四分之一会列「待核对」,而不是「BOM 位置变更」(用生成的 BOM 测得,客户数据上的比例**未确认**)。
  - 提示「有些内容缺少记录，无法判断是否变化」。
  - 整批不比较,但说明了原因,例如上一批找不到、归档不完整、有没读全的 BOM 行、「没有接收登记」。照提示做。
- 算失败:
  - 不能比较,或有「待核对」时,却显示未发现变化。
  - 有「待核对 N」,翻完各页却没有清单或原因。
  - 在 PLM 里确认两批之间版本、材料或数量变了,变更表和「待核对」里都没有,也没有「有些内容缺少记录」的提示。
  - 重试后仍提示「暂时无法核对本批变更：读取没有成功，不代表没有变化。请稍后重试。」或「暂时无法读取这个项目的批次。」。
- 「当前项目暂无可查看的接收批次。」不一定是故障,见第 4 节。

### 3.6 「开始使用」和「数据来源与体检」
- 点:用备料主管理员账号打开这两页。
- 「开始使用」应看到:「进度 x/7」、「下一步」,三组「一、接上数据来源」「二、把表建好」「三、交给一线」。打开时会自动做一次只读检查。
- 「数据来源与体检」应看到:「数据来源」「部署检查」「安装」三格;点「检查一下」或「重新检查」后给出「都齐了」或「还差 N 项」。
- **不要点**「开始安装」。「检查这个源」会读客户库,没有 owner 授权不要点。
- 算失败:没检查过的项显示为已完成;显示「没读到」。

### 3.7 「宜搭首次接入」换了位置
- 点:用平台管理员账号打开「数据来源与体检」,找到「宜搭首次接入」这一行。整个部署只做一次,只看不填。
- 应看到:没打开时写「尚未读取接入状态，打开后显示」;点「查看首次接入」后写「已接入」「未接入」或「已接入，但服务器未开多目标」。看完点「收起」。
- 算失败:平台管理员找不到这一行;一直显示「暂时无法确认接入状态」。
- 不算失败:不是平台管理员的账号看不到;项目页「高级」里不再有「宜搭首次接入与维护」。
- **不要点**里面的测试、保存或推送按钮。会连宜搭或写配置,要 owner 另外批准。

## 4. 新旧批次数量对比(供决定是否撤掉「项目工作台」「BOM 快照批次与差异」)

这两个旧页面本批还在;撤掉它们的 PR 7479 是草稿,没有合并。逐个项目做,只读。

**旧页面**(平台管理员,「深度工具」):「项目工作台」的「归档快照数」(不要用页面上方的「项目接入」,会读客户 PLM,也会写数据);点「查看归档快照」进「BOM 快照批次与差异」,记「归档快照 N 份」和每个「快照版本」,带「不完整」的单独记。

**新页面:**「项目备料」→「按批次查看」,记所有「第 N 批」(每页 20 个,要翻完)。「第 N 批」对应旧页面的「快照版本 N」。

**旧页面不显示项目号。** 可在自己电脑上算出某项目号对应的内部标识,再和旧页面地址栏里的 `projectId=` 比对(算法已在本机核对,和系统代码一致;另一条导入途径用别的标识,所以同一项目在旧页面可能有两行):

```powershell
$tenant = '<租户标识>'; $no = '<项目号>'
$s = "$tenant`nplm.stock-preparation.pull-bom.v1`n$no"
$h = [System.Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($s))
'stockprep_' + (-join ($h | ForEach-Object { $_.ToString('x2') })).Substring(0,32)
```

**这些差异是设计如此(新的比旧的少):**
- 旧页面列出全部归档快照;新页面只列「有接收登记」的批次。
- 接收登记只在沙箱模式、归档开关和配置都打开时,由小项目通道产生:写入成功后,或试算遇到物料变更时。开关一直没开过,新页面就是空的。目标系统开没开:**未确认**。
- 开始记登记之前的批次、换过项目表或重新登记之前的批次、部分成功的、超过 16 MB 的:新页面没有。大项目通道的批次按代码也没有(实机**未确认**)。
- 目标系统如果还在 r89.1 或更早,登记表本身还不存在,历史批次基本都不会出现。
- 「不完整」的快照只在旧页面看得到。
- 比较方式不同:旧页面和更早的版本里最近的一个比;新页面只和第 N-1 批比,且两批都要有登记。

**要查的异常:** 新页面有「第 N 批」,旧页面(含两种标识)找不到「快照版本 N」。

**给决定人:** 现在撤掉旧页面,没有接收登记的批次在界面上就没有地方看了。

## 5. 本批有没有新迁移、新开关、权限变化

范围:`git diff --stat d0501f7c61^ c36f0192a2`(394 个文件:路径带「备料」英文名的 149 个,其余 245 个。其余里也有少数备料共用文件)。

| 项 | 备料相关 | 与备料无关 |
|---|---|---|
| 数据库迁移 | 1 个:`zzzz20261224100000_stock_prep_rule_plans`(新表「公共规则方案库」,项目表登记加 3 列)。一旦存了方案,这个迁移就回退不了 | 1 个:`zzzz20261223220000_org_home_organization`(记录每个用户属于哪个组织,并按现有成员关系补数据)。默认只记录、不拒绝。管理员手工改过某人的所属组织后,这个迁移就回退不了 |
| 环境开关 | 没发现新增 | 新增 4 个自动化开关,默认关,只认 `true`:`INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED`、`…_STEP_ON_ERROR_ENABLED`、`…_STEP_CONDITIONS_ENABLED`、`…_BRANCH_STEPS_ENABLED`。已有的 `MULTI_ORG_ENABLED` 多管一个接口(切换「一人只属一个组织」的强制)。上机时都保持关闭 |
| 权限 | 没有新权限码。新增 3 个接口:看方案(拉取权限)、存方案(备料主管理员)、套用到项目(备料主管理员)。撤掉 3 个菜单:项目查询、物料映射确认、单位换算确认(接口还在)。宜搭目标设置可读到视图里隐藏的列名;后续环节办理人不再看到打不开的「打开来源表」链接 | 没发现新权限码。新增接口:查看、修改用户所属组织,切换强制(都只限平台管理员);自动化预览结果写回(受上面第 1 个开关控制) |

**宜搭开关要留意(不是本批新增):** 用 Windows 安装或升级脚本时,七项宜搭开关默认会被写成打开,原来关着的也会打开。owner 没有批准打开宜搭时,预检和执行都要带 `-NoYidaPush`。R90 套件例外,见它自带的说明。

## 附:代码依据(给开发核对,`c36f0192a2`)

简写:`P` = `plugins/plugin-integration-core/lib`,`W` = `apps/web/src/components/integration/stockPreparation`,`S` = `apps/web/src/services/integration/stockPreparation`。

**第 0 节**
- 登录查新表:`packages/core-backend/src/auth/AuthService.ts:462-502`,`packages/core-backend/src/org/org-membership-at-home.ts:14-19`

**第 1 节**
- 持久存储:`packages/core-backend/src/plugins/plugin-durable-storage.ts:105-170`
- 键名与状态:`P/stock-preparation-large-bom-jobs.cjs:48-74, 548-575`
- 拒绝条件:同文件 `:1291-1300, :1359, :1603`;`running` 拒绝续跑 `:1540-1547`;取消只针对展开作业 `:819-847`
- 接口清单(无列表、无写入作业取消):`P/http-routes.cjs:74-81`
- 挡启用:`P/http-routes.cjs:6652`,`P/stock-preparation-large-bom-jobs.cjs:576-627`
- 挡删除项目:`P/stock-preparation-project-delete-runtime.cjs:171-176`
- 页面总是新开展开、不续旧作业:`S/largeBomPull.ts:293, 355-380`
- 提示文字:`S/plainLanguage.ts:2241`

**第 2 节**
- 页面数字:`W/StockPreparationMappingConfirmView.vue:49-50`,`W/StockPreparationUnitConfirmView.vue:49-50`
- 接口:`P/http-routes.cjs:169, 171, 13060, 13103`;统计:`P/stock-preparation-confirm-reads.cjs:181, 294-372`

**第 3 节**
- 表设置:`apps/web/src/multitable/components/MetaMaterialChangeRules.vue:3-13`,`MetaPullBatchSheetSettings.vue:2-16, 92`,`apps/web/src/multitable/views/MultitableWorkbench.vue:49-52`
- 菜单名:`W/StockPreparationWorkspace.vue:556-657`;旧名说明:`W/StockPreparationRefreshQueueView.vue:507`;旧链接:`W/StockPreparationWorkspace.vue:1156`,`S/projectQuery.ts:92, 128-136`
- 确认框:`S/plainLanguage.ts:4592-4630, 4892-4893, 5249`;`W/StockPreparationProjectSyncPanel.vue:194-207`
- 按批次:`W/StockPreparationProjectBatches.vue`,`W/StockPreparationBatchChanges.vue:9-78`(页面)、`:129-138`(待核对原因)、`:221-228`(未比较)、`:255-283`(不能比较的原因);比较:`P/stock-preparation-snapshot-reads.cjs:1207-1376`
- 开始使用 / 体检:`W/StockPreparationGettingStarted.vue:5-32, 537-541`,`S/gettingStarted.ts:59-65`,`W/StockPreparationInstallView.vue:50, 102, 227, 1551-1583`
- 宜搭首次接入:`W/StockPreparationYidaSetupEntry.vue:3-18, 38-50`,挂在 `W/StockPreparationInstallView.vue:620`

**第 4 节**
- 旧页面:`P/stock-preparation-project-reads.cjs:226`,`P/stock-preparation-snapshot-reads.cjs:205, 236`
- 内部标识:`P/http-routes.cjs:11185-11186`,`P/stock-preparation-readonly-intake.cjs:151`
- 新列表:`packages/core-backend/src/multitable/stock-preparation-selected-batch-history.ts:34-84`
- 登记的产生条件:`P/http-routes.cjs:6165-6236, 6288`,`P/stock-preparation-selected-original-archive.cjs:107, 195-199`(写入成功后),`P/stock-preparation-selected-runtime-source.cjs:987, 1122`(试算时)

**第 5 节**
- `packages/core-backend/src/db/migrations/zzzz20261224100000_stock_prep_rule_plans.ts`,同目录 `zzzz20261223220000_org_home_organization.ts:214-225`(回退条件)
- `scripts/ops/global-history-flag-manifest.mjs:1412-1445`
- `P/stock-preparation-workbench-access.cjs:401-424`
- `packages/core-backend/src/routes/admin-home-org.ts`
- `scripts/ops/multitable-onprem-apply-package.ps1`(`-NoYidaPush`),`docs/deployment/R89-Windows.zh-CN.md`
- `packages/core-backend/src/routes/multitable-batch-push.ts:852`
