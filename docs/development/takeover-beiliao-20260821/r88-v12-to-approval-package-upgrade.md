# R88 v12 升级审批办理测试包

起点为 R88 v12（`b4e7855108d9dbdb431c9992d7c4c944d2da9d92`）。先在隔离副本演练以下两条恢复路径。现场在批准的维护窗口操作，核对维护门已生效，暂停业务和写入任务。下载新版 ZIP、同版本 `-deploy-bootstrap.ps1` 与校验文件，核对 ZIP 的 SHA-256 和包内 `BUILD_PROVENANCE.json`。

## 升级前

1. 用现有 R88 启动账号和同一个 `PM2_HOME` 运行 PowerShell。记录安装根目录、配置文件位置、R88 提交和现有数据库备份位置。选定当前在线 PM2 实际使用的 `app.env`，保留该文件的备份。默认搜索顺序为安装根 `app.env`、`docker\app.env`。下方命令显式指定原路径。Windows 流程使用 `app.env` 的 `DATABASE_URL`，由 `env` provider 读取。配置不同或读不到现有 PM2 状态时须先核实启动账号和配置，升级会在迁移前停止。
2. 在变更窗口留存可恢复的 R88 安装目录副本，包含依赖、配置和 ACL。请把副本放在同卷、安装目录之外。留存数据库备份，用于独立恢复验证。确认安装目录有足够空间同时容纳旧依赖、新依赖和暂存包。
3. 在本地记录 R88 运行进程七项开关的实际值及缺省状态。开关按区分大小写的值比对，只有字面 `true` 启用。下表各项均保持原值。

| 宜搭开关 | 用途 |
|---|---|
| `INTEGRATION_YIDA_OWNER_SEND_ENABLED` | 单次授权发送 |
| `INTEGRATION_YIDA_MULTI_TARGET_ENABLED` | 多目标绑定 |
| `INTEGRATION_YIDA_SHEET_SOURCE_ENABLED` | 单目标表格来源 |
| `INTEGRATION_YIDA_CONNECTION_TEST_ENABLED` | 测试连接 |
| `INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED` | 读取表单字段 |
| `INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED` | 已保存连接 |
| `INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED` | 配置草稿 |

4. 由绑定负责人在集成工作台按槽分别核对报工、发料确认、项目号三张正式表单，记录各自的槽位、绑定、连接版本和映射。可在同一数据库的本地只读会话执行以下语句，为所有非首槽生成可比对的指纹。只保存本地对照，验收单记三张表单各自的匹配结果。没有绑定的表单记录为待办理。

```sql
SELECT t.slot, encode(sha256(convert_to((to_jsonb(t) ||
  jsonb_build_object('registration', to_jsonb(r)))::text, 'UTF8')), 'hex') AS binding_sha256
FROM integration_yida_approved_target t
JOIN integration_yida_target_registrations r USING (slot, target_ref)
ORDER BY t.slot;
```

## 执行升级

在确认的启动账号和维护窗口中执行。计划文件应位于安装目录之外。先生成只读清单，记下其中的数据库指纹、升级前账本和所有迁移名，交现场负责人确认这一份计划。保持 R88 在线直至迁移结束，供安装器核对服务进程实际连接的 PostgreSQL 会话。

```powershell
$installRoot = '<安装目录>'
$siteEnv = '<已确认的 app.env 路径>'
$bootstrap = '<新版 deploy-bootstrap.ps1 路径>'
$archive = '<新版 ZIP 路径>'
$migrationPlan = '<待生成的迁移清单 JSON 绝对路径>'
powershell -NoProfile -ExecutionPolicy Bypass -File $bootstrap `
  -RootDir $installRoot -EnvFile $siteEnv -PackageArchive $archive `
  -PlanMigrations -MigrationPlan $migrationPlan -InstallDeps 1 -RunMigrations 1
if ($LASTEXITCODE -ne 0) { throw 'Migration plan could not be prepared' }
Get-Content -LiteralPath $migrationPlan -Raw | ConvertFrom-Json | ConvertTo-Json
```

负责人确认后，使用同一安装包、配置和清单执行。实际数据库或迁移名单发生变化时，安装器停止并保留错误码。需要重新生成清单并再次确认。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File $bootstrap `
  -RootDir $installRoot -EnvFile $siteEnv -PackageArchive $archive -MigrationPlan $migrationPlan `
  -InstallDeps 1 -RunMigrations 1
```

保留确认过的计划与日志中的 `Before upgrade: MIGRATION_LEDGER_SHA256=...`。安装器在同一个迁移事务内，比对实际 PostgreSQL 目标、迁移账本、批准的名单和当前 PM2 进程所持的数据库会话。重启后用同一份文件复核 PM2。通过后验证 `/health` 返回的新提交、`/api/plugins`，再逐项复核七个开关和三张原正式表单。业务验收使用测试副本和合成数据，三张正式表单使用本地读取核对。

Linux 从安装目录之外暂存新包，并用暂存包执行获准的迁移。配置文件仍使用站点实际 `app.env`。迁移清单被拒时，旧安装目录和依赖保留原样。若迁移命令未返回成功，先核对同一数据库的账本，再决定是否生成新清单。设置 `EXTRACT_PARENT` 时指向安装目录之外有足够空间的目录。

### Linux · 迁移中断或安装尚未完成

若看到 `Deployment directory is not writable`，安装器已在迁移前停止。恢复安装账号对安装目录的写权限后，直接重试原命令，无需添加 `RESUME_ACTIVATION=1`。

提交迁移前，安装器会先保存 `.metasheet-package-activation`。若遇到 `PACKAGE_MIGRATION_UNCONFIRMED`，或进程意外终止后该文件仍在，请保留文件和原日志，维持维护窗口，使用下方续跑命令核对账本。不要手动删除标记或改用新包。

`PACKAGE_ACTIVATION_INCOMPLETE` 表示迁移已经成功，但文件覆盖、依赖安装、服务重启或健康检查尚未完成。安装目录可能已含新版文件。保持维护窗口，保留 `.metasheet-package-activation` 和原日志，先排除报错原因，再在原命令前加 `RESUME_ACTIVATION=1`。使用原来校验过的包、已确认的迁移清单、配置文件和安装选项。

```bash
RESUME_ACTIVATION=1 DEPLOY_ROOT="$install_root" ENV_FILE="$site_env" \
  MIGRATION_PLAN="$approved_plan" bash "$unpacked/scripts/ops/multitable-onprem-apply-package.sh" "$archive"
```

续跑会核对原始输入并只读查询账本。续跑期间不会再次执行迁移。

- 已确认提交且账本匹配，或待确认的账本已从清单中的迁移前状态变为提交后状态时，继续安装同一包，补装依赖并按原选项启动和检查服务。完成后自动移除状态文件。
- 若提交结果待确认，账本仍处于迁移前状态，安装器移除待确认标记并停止，不会激活新包。看到 `Still at the approved pre-migration ledger` 后，去掉 `RESUME_ACTIVATION=1` 再按原命令安装。前后账本相同且未确认执行成功的空迁移也按此处理。
- 输入不符、账本不可读或不符合上述条件时，保留恢复状态，保持维护窗口并联系研发核对。

## Windows 恢复路径 A · 迁移失败且账本指纹相同

安装器发现迁移账本与升级前相同时恢复 R88 文件与原来的 `node_modules`，随后重启旧服务并检查健康。要求看到 `Migration ledger unchanged; restored previous package files and workspace node_modules`。检查 `/health` 的 R88 提交、`/api/plugins`、七项开关及三张原绑定。若自动恢复失败，保留安装器日志与备份，确认账本指纹后按下方的目录恢复步骤替换 R88 安装目录。

## Windows 恢复路径 B · 迁移已提交，服务未起来

`PACKAGE_MIGRATION_RECOVERY_REQUIRED` 表示账本已变化或无法证实相同。安装器保留已激活的新版文件、迁移和旧依赖备份。先确认数据库可读，再在相同启动账号下用同一配置恢复新版服务。

```powershell
$newStart = Join-Path $installRoot 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell -NoProfile -ExecutionPolicy Bypass -File $newStart `
  -RootDir $installRoot -EnvFile $siteEnv -VerifyStartedConfig
```

复核健康、七项开关和三张表单。已有交接历史或已上传组织徽标时走此路径，保留记录和当前迁移账本。若必须恢复 R88 v12，保持维护窗口并停止后端与自动重启任务。确认当前 PowerShell 已按站点的受控流程加载 `$siteEnv` 中的数据库配置并使用 `NODE_ENV=production`。用**新版**迁移工具生成同一数据库的回退清单，交负责人核对目标指纹和拟执行的回退项。

```powershell
$migrate = Join-Path $installRoot 'packages\core-backend\dist\src\db\migrate.js'
$before = '<升级前 MIGRATION_LEDGER_SHA256 的 64 位值>'
node $migrate --ledger
if ($LASTEXITCODE -ne 0) { throw 'Cannot verify current migration ledger' }
$rollbackPlan = '<回退清单 JSON 绝对路径>'
$planLine = @(node $migrate --plan-rollback $before | Where-Object { $_ -cmatch '^PACKAGE_MIGRATION_PLAN=\{' })
if ($LASTEXITCODE -ne 0 -or $planLine.Count -ne 1) { throw 'Cannot prepare rollback on this database' }
[IO.File]::WriteAllText($rollbackPlan, $planLine[0].Substring('PACKAGE_MIGRATION_PLAN='.Length))
Get-Content -LiteralPath $rollbackPlan -Raw | ConvertFrom-Json | ConvertTo-Json
```

清单确认后执行。

```powershell
node $migrate --apply-package-plan $rollbackPlan down
if ($LASTEXITCODE -ne 0) { throw 'Keep the upgraded runtime and recover it with the current ledger' }
$confirmed = @(node $migrate --ledger)
if ($LASTEXITCODE -ne 0 -or $confirmed -cnotcontains "MIGRATION_LEDGER_SHA256=$before") {
  throw 'R88 ledger was not confirmed'
}
```

降级工具在一个 PostgreSQL 事务中回退到该数据库的账本前缀。交接历史或组织徽标触发迁移保护时，事务回滚。此时保留新版目录和数据库，恢复到路径 B 的新版运行状态。保留所有备份供后续复核。

### 恢复 R88 目录

仅在 R88 账本指纹确认后执行。在运行目录之外操作，记录下方三个目录的绝对路径。`$r88Copy` 是变更前准备的完整同卷副本，`$failedRoot` 须是尚未存在的同卷路径。确认正在运行的任务与服务已停止。先挪开本次安装目录，再放回 R88 副本；保留挪开的新版目录和原日志。

```powershell
Set-Location (Split-Path -Parent $installRoot)
Move-Item -LiteralPath $installRoot -Destination $failedRoot -ErrorAction Stop
try {
  Move-Item -LiteralPath $r88Copy -Destination $installRoot -ErrorAction Stop
} catch {
  Move-Item -LiteralPath $failedRoot -Destination $installRoot -ErrorAction Stop
  throw
}
$verifiedStart = Join-Path $failedRoot 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell -NoProfile -ExecutionPolicy Bypass -File $verifiedStart `
  -RootDir $installRoot -EnvFile $siteEnv -VerifyStartedConfig
```

在路径 A 自动恢复不完整时，从单独解压的新版包取同一个启动脚本执行最后一步。若外置配置未随目录恢复，需先核对其内容等同于升级前备份。健康检查、R88 提交、七个宜搭开关及三张正式表单原绑定全部对照通过后，再解除维护状态。

## 单独授权后手动启用宜搭

审批包升级沿用现场七项开关的实际值。完成安装和迁移、核对三张绑定并经 Harold 单独批准后，由现场使用 R88 **v15** 的 `r88-yida-switches.cjs`，按第九节操作。 [R88 v15 发布页](https://github.com/zensgit/metasheet2/releases/tag/onprem-r88-test-20261211-v15) · [R88 v15 安装说明](https://github.com/zensgit/metasheet2/releases/download/onprem-r88-test-20261211-v15/r88-test-install-and-verify.zh-CN.md)

在安装根目录，用实际路径和后端直连健康端口替换下面的变量。先执行 `show`，记录七项值、`otherKeys` 和 `otherKeysDigest`。工具要求恰好一个名为 `metasheet-backend` 的 PM2 实例，核对它的工作目录和入口脚本后，只按匹配的实例 ID 重启。另一套安装的同名实例或多个同名实例都会被拒绝。`apply on` 要求后端在线，且重启后的 `/health` 必须由新进程应答。

```powershell
$yidaTool = '<R88 v15 解包目录>\r88-yida-switches.cjs'
$healthPort = 8900 # 按实际后端直连端口填写
node $yidaTool show $installRoot
node $yidaTool apply on $installRoot $healthPort
node $yidaTool show $installRoot
```

执行 `apply on` 前先备份实际生效的 `app.env`，把获批的七项各写成一行大写键名和小写值 `true`。清理配置文件里这些键的其它大小写写法，否则工具拒绝执行。Windows 的 PM2 记录若仍留有旧的大小写写法，v15 会分轮重启把残留值同步到目标值。用 `show` 的 `switchCaseVariants` 复核，另外核对健康和三张表单。

回退按 v15 第 9.3 节。先在生效文件保留七条大写键并全部写成 `false`，清理其它大小写写法，再执行 `node $yidaTool apply off $installRoot $healthPort`。目标 PM2 实例处于 `stopped` 或 `errored` 时也可用这条命令恢复。随后用 `show` 确认 `switches`、`fileSwitches` 和残留写法均为 `false`，其它键摘要与启用前一致，并核对 `/health`。启用和回退均使用 v15 工具完成运行态更新。每条正式发送仍须在工作台逐行申请单次授权。发料确认写回、对账读取和测试目标各按对应授权办理。
