# 备料工作台上机与验收检查单

适用于主线 `efaa46e2b8`。两段只读 SQL 已在隔离的 PostgreSQL 17.12 上用合成数据验证。现场版本、数据和配置尚未验证。第 3 节检查这版已有的功能，第 4 节只检查安装包实际包含的候选修复。

**先取得负责人对本次操作的授权。** 部署、读取真实客户数据或 PLM、写入生产、修改权限、连接或启用宜搭都需单独批准。以下数据库查询由获授权的管理员在本地执行。会写入的验收只用隔离环境和合成数据。不要把项目号、租户、地址、凭据、查询结果或截图中的真实值带进工单和 PR。

## 0. 确认升级范围

- [ ] 记下当前安装包的源码提交、目标提交和数据库迁移记录。逐项对照目标包的迁移清单，检查缺项、同名内容变更和已执行的额外项。准备可恢复的完整备份，在隔离副本上演练升级和还原。先完成迁移，再启动新版本。
- [ ] 确认站点使用项目独立表还是多个项目共用一张表。与拉取人员确认是否有中断过的普通拉取，再按第 1 节查大项目。旧写入即便缺行，升级后也可能仍显示「可以导出」。
- [ ] 按第 2 节检查已经撤下入口的旧数据，按第 5 节核对旧批次。按第 6 节核对宜搭保持关闭、登录限流及权限变化。

下表只统计各基线到 `efaa46e2b8` **新增的迁移文件**。不同起点的行不能相加，实际待执行数取决于数据库记录。换目标版本必须重算。

| 起点 | 源码提交 | 新增迁移 |
|---|---|---:|
| R89 | `a933175fdd` | 35 |
| R89.1 | `786ad0f144` | 33 |
| R91 | `eb3d202668` | 12 |
| R92 | `2ca057ffd2` | 10 |
| 本批改动之前 | `d27b0717ed`（`d0501f7c61^`） | 13 |

### 两项可能停下来的迁移

以下只读查询用于提前发现异常。若旧版尚未安装对应扩展或组织登记函数，先核对前置迁移和演练结果。不要在现场临时改函数或迁移记录。

```sql
BEGIN TRANSACTION READ ONLY;
SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_extension
  WHERE extname = 'pgcrypto' AND extnamespace = 'public'::regnamespace
) AS pgcrypto_in_public;
SELECT p.oid IS NOT NULL AS function_exists,
       pg_catalog.pg_get_function_result(p.oid) AS result_type,
       encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') AS body_sha256
FROM (SELECT pg_catalog.to_regprocedure('mo.mo_scoped_table_blockers()') AS oid) f
LEFT JOIN pg_catalog.pg_proc p ON p.oid = f.oid;
ROLLBACK;
```

- `zzzz20261225140000` 要求 `pgcrypto` 位于 `public`。已安装但位于其他架构时会拒绝继续。
- `zzzz20261227180000` 校验组织检查函数的签名、属性和函数体。由开发将摘要与该迁移的 `PREVIOUS_BODIES` 或目标定义的函数体比对。仅有同名函数不足以证明能通过。遇到 `ORG_SCOPED_BLOCKERS_UNRECOGNIZED` 或 `ORG_SCOPED_BLOCKERS_SOURCE_CHANGED` 时停止升级，核对来源。

## 1. 升级前后都查未完成的写入

**先暂停相关项目的正式导出和交接。** 凡是中断、部分成功或结果不明的项目，都可能缺行，包括「都留着组数」为 0 的项目。先交开发和负责人评估，确认处理方案后再升级。升级后由获授权的拉取人员重新拉取，核对行数、数量、已填内容和未处理项，确认完整后再恢复导出。

下列查询只列出 `plugin_kv` 中未结束的大 BOM 写入和需要复核的 `partial` 记录。普通拉取、已过期的作业和历史上没有记下的中断不在结果内。查不到记录也要核对交接记录。项目号为空时由管理员在本地追溯，不能把空值当成没有问题。

```sql
BEGIN TRANSACTION READ ONLY;
SELECT a.value->>'status' AS 状态,
       p.value#>>'{parameters,projectNo}' AS 项目号,
       a.value#>>'{plan,summary,duplicateExpandedKeyResolution,resolvedGroupCount}' AS 都留着组数,
       a.value#>'{approval,acceptDuplicateResolution}' AS 已确认,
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
  AND COALESCE(a.value->>'status','') NOT IN ('succeeded','cancelled','expired')
ORDER BY a.updated_at;
ROLLBACK;
```

| 查到的情况 | 如何处理 |
|---|---|
| `partial` | 作业已结束，但有失败或暂缓的行。核对遗漏项和后续是否补齐，不把它计入未结束作业。 |
| 「都留着组数」大于 0，且确认值不是布尔真 | 旧计划缺少逐组确认，继续写入会被拒绝。按新流程重新同步、核对提示。不要直接修改数据库中的作业。 |
| `queued`、`running`、`paused`、`failed` 或无法识别的状态 | 查清是否仍有请求在执行、是否已重新拉取。旧作业即使后来补写成功，也可能仍挡住该表的启用检查。不要手工清记录。 |

删除项目的判定另算。按 #7708，写入作业处于 `queued`、`running`、`paused`、`failed` 且超过 5 分钟未更新，删除检查会把它视为过期。进行中的请求仍有活动锁，这条规则不会改写作业状态，也不会解除启用检查。**不要用删除项目来验证或修复中断。**

## 2. 核对已撤下菜单的历史数据

在还保留旧入口的版本，用平台管理员账号到「深度工具」→「项目工作台」，选一个项目点「查看归档快照」，再看「物料映射确认」的「一共记了多少条对应关系」和「单位换算确认」的「一共记了多少条换算规则」。不要点「项目接入」「去找可能对得上的物料」或确认按钮。

入口已撤下时，由平台管理员或集成管理员通过已登录的受控客户端核对以下只读接口。两项统计均按租户计，含停用记录，选该租户一个有效项目即可。

| 请求 | 核对字段 |
|---|---|
| `GET /api/integration/stock-preparation/material-mappings/summary?projectId=<项目标识>` | `totalMappingCount` |
| `GET /api/integration/stock-preparation/unit-conversions/summary?projectId=<项目标识>` | `totalRuleCount` |

两个数均为 0 才记为未发现旧数据。任一非零就请负责人确认后续如何查询和维护。请求出错、无权限或字段缺失时记为未核实。

## 3. 在目标版本验收工作台

### 3.1 批次标识

用备料主管理员账号打开项目的多维表，点工具栏「表设置」→「批次标识」。检查项目、首次批次判定、批次格式和锁定状态。只有未锁定时才可修改，尚未记录设置时会显示「安装时采用」。检查后关闭，不保存。

批次功能已开、账号和表都符合条件却没有入口，或报「现在看不到这张表的批次设置」时，记录为失败。项目备料页内的同名「表设置」不提供这个入口。

### 3.2 首页和菜单

用有列表权限的账号直接打开 `/stock-prep`，应进入「项目列表」。首次使用可以是空列表。只有冲突确认权限时应进入「数据冲突确认」。检查「物料变更确认」只对有拉取权限的账号显示。帮助里提到旧称「拉取待确认」属于正常情况。

### 3.3 旧链接、前进和后退

打开 `/stock-prep?tab=project-query`，应进入「项目列表」，菜单不再列出「项目查询」。「更多筛选」里应勾选「每行显示来源和最近导出」。本机有移除记录时也应勾选显示这些项目。用同一标签页先后访问两条带不同 `q` 的有效列表链接，再用浏览器前进、后退。检查搜索框、筛选和显示行与当前地址一致。#7722 已包括这项行为。经确认页返回时恢复原筛选另见第 4 节。

### 3.4 同步和写入确认（仅隔离测试项目）

1. 准备含「几条都留着」裁决的合成项目。普通拉取和能触发大 BOM 分批写入的项目分别验收。发起同步，核对目标项目、保留组数和行数。若没有需要写入的变化，显示这些行已在表中属于正常情况。
2. 有名称、图号、材料或源版本变化时，先核对涉及的字段和行数。名称中不再含规格时，确认框可能另列将清空的规格数。拿不准时选「先不写」。检查备料表没有被改动。
3. 再次发起同步，确认变化与预期一致后点「确认写入」。分批写入时保持页面打开，不刷新或切换项目。结束后逐行核对数量、人员填写的列和有效状态。重复拉取不应增加重复行。提示待人工确认或无法算清组数时应停止写入，记录原因后再处理。
4. 发现「上次没有写完」时，先确认没有人仍在拉取。请拉取人员重新拉取，核对缺项，写完前正式导出应被拒绝。主线中这项标记覆盖有独立项目表的大项目写入。普通拉取、共用表或升级前中断的情况仍须按第 1 节人工核对。

### 3.5 按批次查看

用有拉取权限的账号在「项目备料」→「按批次查看」选「第 N 批」，依次打开「查看本批详情」「查看本批变更」。读取可能留下审计记录。

- 首批应提示作为比较基准。后续批次应说明比较对象，或明确说明归档不完整、缺上一批、没有接收登记等无法比较的原因。
- 核对「物料」「变更」「PLM 数量」「规格型号」。存在版本、材料、名称、上级或层级等变化时，查看「其他内容」里的前后值。「未比较」表示数量或位置不能确定，仍可能列出可确定的零件自身变化。
- 「待核对 N」按清单条目计。翻完各页核对原因和两批行数。存在重复位置、图号缺失或上下级无法对应时，系统可以要求人工核对。
- 无法比较却报没有变化、漏报已知变化且没有说明、待核对数和清单不符、读取重试后仍失败，均记为未通过。新页面没有接收批次时先按第 5 节查原因。

### 3.6 部署和数据来源

备料主管理员打开「部署与接入」→「部署」（旧名「开始使用」），检查进度、下一步和「一、接上数据来源」「二、把表建好」「三、交给一线」三组步骤，共 7 步。再到「数据来源与体检」检查「数据来源」「部署检查」「安装」三格。点「检查一下」或「重新检查」应显示已齐或还差几项。未检查的项目不得显示已完成。「没读到」时不能判为通过。

只看检查结果。不要点「开始安装」。「检查这个源」会读取客户库，必须另批。

### 3.7 宜搭首次接入

平台管理员在「数据来源与体检」找到「宜搭首次接入」。首次打开前显示「尚未读取接入状态，打开后显示」。点「查看首次接入」后核对「已接入」「未接入」或「已接入，但服务器未开多目标」，然后收起。若始终无法确认，记录未通过。其他账号看不到此入口可以是正常权限限制。

整个部署只需一次首次接入。这里只核对状态，不填配置，不测试连接，不保存、不更换凭据、不推送。

## 4. 七项候选修复的回归验收

各项按实际装入的提交分别验收。表中第二列是 `efaa46e2b8` 的已知风险，第三列仅在包含对应修复后作为通过条件。尚未装入的项记「未装入」，没有合成场景的项记「未验证」。不要为了触发故障中断现场服务。

| 项目 | 修复前须防范 | 隔离验收动作与通过条件 |
|---|---|---|
| 1. 保留多行 | 同一零件行数增减时，原有填写可能留在无效行，或拉取被拦。 | 对可辨识的明细从一行增至两行，再减回一行并重复拉取。保留下来的行应保有自己的填写，新增行不得继承别行的填写。无法对应时先说明旧行失效、新行需重填，取消不写，确认后仍能在无效行核对原填写。 |
| 2. 取消规格 | PLM 取消规格而名称未变时，旧规格可能留下。 | 在未启用分批拉取治理、PLM 未单列规格而从名称提取规格的测试配置中，移除名称里的规格、保持解析后的零件名称不变。普通和大 BOM 两条路径均要先告知清空数。取消后原值保留，确认后只清空提示的规格，人工填写列不变。 |
| 3. 中断与导出 | 普通拉取或共用表写到一半，可能仍显示可导出。 | 用合成故障分别模拟普通写入、大 BOM 写入在首批行落表后中断。独立表和共用表都应识别未完成并拒绝正式导出，共表其他项目不受影响。仅重试但仍有未处理的行时不能放行。完整拉取并核对后再验证可导出。此项不追溯升级前没有标记的写入。 |
| 4. 角色重读（#7728） | 两名管理员各改一项，后保存者可能盖掉先保存者的勾选。 | 甲保留未保存的勾选，乙修改同一测试角色的另一项并保存，甲在页面内重读角色后再保存。核对两人的改动均保留，甲未动的权限跟随新值。同一页面始终不重读的并发冲突另由 #7693 处理，不能据此判定已覆盖。 |
| 5. 写入中离开（#7727） | 后退到另一个项目可能直接停止写入。 | 在读取 PLM、等待确认和大 BOM 分批写入期间，分别后退到另一个会中断当前拉取的项目。应先询问一次，选择留下后原流程继续。选择离开后按第 1 节核对中断项目。 |
| 6. 清单未读到（#7517） | 仅有本机记忆的项目时，仍可能显示总数或「待确认 0」。 | 模拟清单读取中和读取失败，保留本机项目。状态筛选和页脚不显示项目数，已筛选提示可以保留。读取成功后再核对数字。 |
| 7. 筛选恢复（#7727） | 打开项目再去确认页，返回列表可能丢筛选。 | 带搜索词、来源和状态进入项目，经过「数据冲突确认」或「物料变更确认」后点返回项目列表。原搜索、筛选和显示结果都应恢复。另开无参数工作台应回到默认列表。 |

另验第 4 项的权限边界。甲只能编辑部分权限，先改一项勾选但不保存。乙给同一测试角色新增一项甲看不到的权限并保存。甲在页面内重读后，系统应阻止用不完整的勾选覆盖整个角色。甲撤回勾选修改后，应能只改名称。由乙重新读取，确认名称已更新，所有原权限和乙新增的权限都保留。

## 5. 旧批次对账与旧页面保留

#7479 仍为草稿。本基线保留「项目工作台」「BOM 快照批次与差异」。先逐项目核对，再由负责人决定是否撤下旧页。

1. 平台管理员进入「深度工具」→「项目工作台」，记下「归档快照数」。点「查看归档快照」进入「BOM 快照批次与差异」，逐项核对「快照版本」，另记「不完整」项。不要点「项目接入」。
2. 在「项目备料」→「按批次查看」翻完所有页，每页最多 20 批。「第 N 批」对应旧页「快照版本 N」。新页只与第 N−1 批比较，且两批都要有接收登记。旧页与更早版本中最近的一份比较。
3. 旧页按内部标识区分项目。下列 PowerShell 只在本机计算常规拉取路径的标识，对照旧页 `projectId`。另一条只读导入路径使用不同标识，同一项目可能有两行。核对前不要将两行直接相加。

```powershell
$tenant = '<租户标识>'
$no = '<项目号>'
$s = "$tenant`nplm.stock-preparation.pull-bom.v1`n$no"
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($s))
  'stockprep_' + (-join ($hash | ForEach-Object { $_.ToString('x2') })).Substring(0, 32)
} finally {
  $sha.Dispose()
}
```

**旧页多于新页时**，先核对当前项目表和登记版本。旧页列归档快照，新页按当前登记和表列接收记录。小项目沙箱路径还需开启归档配置、具备有效登记并完成归档校验。登记前、换表前、不完整、部分成功、归档载荷超过 16 MiB 或走大 BOM 通道的批次，都不能仅凭旧页有记录就断定新页应有。不要为对账临时打开开关。

**新页有而旧页找不到时**，复核两种项目标识后交开发排查。若仍需查看没有接收登记的历史批次，应保留旧入口，先明确替代查询方式再决定下线。

## 6. 运维核对明细

### 6.1 本批 13 个新增迁移

范围为 `d27b0717ed..efaa46e2b8`，以下编号省略文件名前缀 `zzzz`。旧版本起点另按第 0 节核算。

| 迁移编号 | 影响与回退注意事项 |
|---|---|
| `20261209010000`、`20261209210000` | 成员工作邮箱、考勤花名册权限。回退后者会撤销该权限的用户和角色授权。 |
| `20261214195500`、`20261214211000` | 通讯录电话与分组。电话分组仍在使用时拒绝回退。 |
| `20261223220000` | 用户所属组织。强制状态离开观察模式、已有多组织数据锁定或管理员手工指定所属组织时，回退会被拒绝。 |
| `20261224100000` | 公共规则方案库及项目表登记的 3 列。已有方案时拒绝回退。 |
| `20261225140000`、`20261226220000`、`20261227180000` | 检查函数查找路径、任务评论创建键、组织检查函数。前后两个见第 0 节。组织检查函数的回退会保留更新后的检查。 |
| `20261227210000`、`20261227220000` | 宜搭凭据更换记录及对账凭据代次。已有更换记录或使用过非首代凭据时，相关回退会被拒绝。 |
| `20261228090000`、`20261228100000` | 宜搭负责人权限和配置操作记录。已授予的权限回退时可能保留，有配置操作记录时相关表拒绝回退。 |

另有两个既有迁移文件变动（`20261223120000`、`20261223130000`），不计入新增数。遇到迁移校验不一致先核对升级工具的报告。不要为回退删除业务记录、停用保护或手工修改迁移账本。

### 6.2 开关和权限

按 `scripts/ops/global-history-flag-manifest.mjs` 对照来源。下列首五组共 14 个新增配置项。其他 9 项属于旧开关补登记。只核对配置，不在验收中临时开通能力。

| 核对项 | 变化 |
|---|---|
| 登录与代理 | `AUTH_SELF_REGISTRATION_ENABLED` 默认关闭。依赖自助注册的站点须先确认影响。`AUTH_TRUSTED_PROXY_COUNT` 默认 1，可配 0 至 5。核实可信代理实际层数，层数错误可能让多名用户共用登录限流。 |
| 成员与许可 | `LOCAL_MEMBER_PROFILE_ENABLED`、`EMPLOYEE_DIRECTORY_PHONE_ENABLED`、`COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED` 默认关闭。检查站点既有安排。 |
| 宜搭 | `INTEGRATION_YIDA_OWNER_ROLE_ENABLED` 和 `INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED` 默认关闭。前者启用时还须在登记组织通过实时管理员校验，并由角色授予 `admin:yida-operate`。后者允许变更凭据。两者均不授权发送。 |
| 自动化通知 | `AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED` 默认关闭。 |
| 自动化步骤 | 以下六项共用前缀 `INTEGRATION_AUTOMATION_`，后缀为 `LARGE_READS_ENABLED`、`ROW_WRITEBACK_ENABLED`、`ROW_FILL_ENABLED`、`STEP_ON_ERROR_ENABLED`、`STEP_CONDITIONS_ENABLED`、`BRANCH_STEPS_ENABLED`，默认关闭。 |
| 多组织检查补登记 | `DINGTALK_AUTH_AUTO_LINK_EMAIL`、`DINGTALK_AUTH_AUTO_PROVISION`、`DINGTALK_ALLOWED_CORP_IDS`、`DINGTALK_CONTAINER_LOGIN_ENABLED`、`DIRECTORY_DEPROVISION_ENABLED`、`APPROVAL_S1_ORG_PIN_ENABLED`、`ENABLE_PLM`、`RBAC_BYPASS`、`ENABLE_METRICS_STREAM`。不要在部署中打开 `RBAC_BYPASS`。 |

新增权限码包括 `attendance:roster-edit`（维护花名册）和 `admin:yida-operate`（宜搭操作）。仅登记权限码不会自动授予角色。备料公共规则方案由有拉取权限的人查看，保存方案和套用到项目由备料主管理员操作。已撤菜单的历史数据按第 2 节检查。

### 6.3 Windows 套件中的宜搭选项

- **直接使用支持该选项的引导脚本**时，包元数据 `windowsYidaPush` 为真会默认将七项宜搭开关设为开启，即使升级前已关闭。要保持关闭，预检和执行两次都带 `-NoYidaPush`。
- **使用分步套件 `Upgrade-Offline.ps1`** 时，只在 `-Step Plan` 带 `-NoYidaPush`。确认预检显示「升级后全部关闭」，按预检输出执行 `-Step Apply -PlanId <预检编号>`，随后 `-Step Verify`。执行和验证沿用预检选择，再传 `-NoYidaPush` 会报错。选错时重新预检。
- 不支持该参数的包（包括采用不同配置的历史套件）按随包说明核对。无法确认关闭时暂停。升级后复核七项实际运行值均为关闭，另查第 6.2 节两个新开关。不要以真实发送作为验证。

## 附录　开发复核依据

以下位置固定在 `efaa46e2b8`。`P` 表示 `plugins/plugin-integration-core/lib`，`W` 表示 `apps/web/src/components/integration/stockPreparation`，`S` 表示 `apps/web/src/services/integration/stockPreparation`，`M` 表示 `packages/core-backend/src/db/migrations`。

- 第 0、6 节可用 `git diff --name-only --diff-filter=A <起点提交> efaa46e2b8 -- packages/core-backend/src/db/migrations` 复算新增文件，剔除辅助文件后按迁移编号核对。检查条件见 `M/zzzz20261225140000_check_functions_fix_search_path.ts:35-43` 和 `M/zzzz20261227180000_refresh_org_scoped_table_blockers.ts:8-46`。回退条件见表列编号所对应的 `down` 函数。
- 第 1 节见 `P/stock-preparation-large-bom-jobs.cjs:72-78, 563-627, 1295-1304, 1400-1444, 1547-1556, 1611`，`P/stock-preparation-project-delete-runtime.cjs:145-154, 181-186`，`P/http-routes.cjs:6115-6118, 6675, 7088-7094, 16382-16385`。
- 第 2 节见 `P/http-routes.cjs:169-171` 和 `P/stock-preparation-confirm-reads.cjs:294-305, 362-373`。
- 第 3 节见 `W/StockPreparationWorkspace.vue:518-580, 865-923`，`S/projectQuery.ts:92-139`，`S/plainLanguage.ts:1864-1869, 5412-5452, 5786-5793`，`W/StockPreparationBatchChanges.vue:7-78, 221-228, 255-283`，`W/StockPreparationGettingStarted.vue:537-541`，`W/StockPreparationInstallView.vue:1557-1592` 和 `W/StockPreparationYidaSetupEntry.vue:3-16, 35-50`。
- 第 4 节的候选行为分别见保留多行与规格、写入中断两组回归测试，以及 #7728、#7727、#7517 的前端测试。实际验收时另记安装包包含的提交。
- 第 5 节见 `P/http-routes.cjs:6188-6204, 6311-6327, 11328-11329`，`P/stock-preparation-readonly-intake.cjs:151`，`P/stock-preparation-selected-original-archive.cjs:145-150, 194-199` 和 `packages/core-backend/src/multitable/stock-preparation-selected-batch-history.ts:48-81`。
- 第 6 节见 `P/stock-preparation-workbench-access.cjs:401-424`，`scripts/ops/global-history-flag-manifest.mjs:55-78, 210-250, 294-315, 1387-1396, 1489-1565, 1734-1842`，`scripts/ops/multitable-onprem-apply-package.ps1:1136-1152` 和 `scripts/ops/Upgrade-Offline.ps1:79, 103-108, 140-163, 189-197`。
