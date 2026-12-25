# R90 Windows 升级与校验

适用起点是 R89 的 539 项迁移，目标是同一数据库新增 12 项备料迁移，共 551 项。仅供已授权的 Windows 测试环境使用。版本、迁移范围、PM2 实例或开关状态不符时停止操作。升级期间暂停业务写入、计划任务和宜搭模式切换。

## 构建校验包

在与目标提交一致的干净工作树中按仓库流程构建前后端，再从仓库根目录运行以下命令。构建环境需要 Bash、Git、Node、tar、zip 或 7-Zip 以及项目依赖。每次使用新的输出目录或标签。

```bash
VITE_MULTITABLE_RANGE_FILL_ENABLED=true BUILD_WEB=1 BUILD_BACKEND=1 \
  PACKAGE_TAG="r90-test-$(git rev-parse --short=10 HEAD)" \
  bash scripts/ops/multitable-onprem-package-build.sh
```

首段标签为 `r90` 时，打包器在暂存目录应用 R90 的 Windows 安装策略。五个脚本的源模板或输出不匹配时构建失败。应用包与外部 PowerShell 引导脚本使用同一个启动入口。生成的 `*-verification` 目录包含应用 ZIP、同版引导脚本、只读校验工具、宜搭模式工具和空白验收表。迁移名称来自构建产物，并按已审核的 551 项名称摘要核对。校验工具绑定本次构建提交和清单。

在 Git Bash 下用 `/c/...` 形式指定自定义输出目录，避免 tar 把盘符解释为远程主机。将 `ZIP` 设为本次生成的应用压缩包路径，执行以下校验。此处保留 API 路由原文，避免 Git Bash 把传给 Windows 版 ripgrep 的路由转换成本机路径。

```bash
MSYS2_ARG_CONV_EXCL='/manual-fields;/target/manual-rows;/manual-rows/parent-options;/manual-parent-dependents;/integrations/' \
  bash scripts/ops/multitable-onprem-package-verify.sh "$ZIP"
```

交付前以独立可信渠道确认整个校验包的来源和摘要。包内摘要用于检查传输完整性，不能证明来源。此目录不含离线依赖缓存、Node、PM2、站点配置或数据库备份。断网安装须另行准备与锁文件及 pnpm 版本匹配的可信缓存。请勿将历史版本的引导脚本、工具或依赖缓存混入目录。

## 升级前

1. 将校验包放在安装目录外。在校验包根目录运行 `node ./Verify-R90-Kit.mjs`，确认退出码为零。核对 `R90-migrations.json` 中的新旧提交。不要编辑原包，验收表另存到工作目录填写。
2. 备份并在隔离副本验证数据库恢复。保留对应时点的程序、依赖、上传文件、实际配置和 PM2 启动配置，保存到安装目录之外。确认可恢复后再申请执行本次计划。
3. 在原服务账户下，指定实际 PM2 环境。以下变量均由操作员按已核验的环境设置。将 `$root`、`$config`、`$plan`、`$recheck` 设为绝对路径，后两个必须是不同的新文件。使用同版的 `$boot` 引导脚本和 `$zip`，将 `$port` 设为直接后端端口。每条命令均须核对退出码，失败立即停止。

```powershell
node ./Verify-R90-Runtime.mjs before $root $config $port
if ($LASTEXITCODE) { throw 'Runtime precheck failed' }
$deploy = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $boot, '-PackageArchive', $zip, '-RootDir', $root, '-EnvFile', $config, '-BackendPort', $port, '-NoYidaPush')
powershell.exe @deploy -PlanMigrations -MigrationPlan $plan
if ($LASTEXITCODE) { throw 'Planning failed' }
node ./Verify-R90-Plan.mjs $plan preflight
if ($LASTEXITCODE) { throw 'Plan rejected' }
```

## 已批准计划的执行与复检

确认备份、数据库、配置、应用包及计划与审批时一致。重新核验校验包并保留原计划用于复检。仅在获批的维护窗口逐步执行。

```powershell
node ./Verify-R90-Kit.mjs
if ($LASTEXITCODE) { throw 'Kit changed' }
node ./Verify-R90-Plan.mjs $plan preflight
if ($LASTEXITCODE) { throw 'Plan rejected' }
powershell.exe @deploy -MigrationPlan $plan
if ($LASTEXITCODE) { throw 'Apply failed' }
powershell.exe @deploy -PlanMigrations -MigrationPlan $recheck
if ($LASTEXITCODE) { throw 'Recheck failed' }
node ./Verify-R90-Plan.mjs $recheck recheck $plan
if ($LASTEXITCODE) { throw 'Ledger or database mismatch' }
node ./Verify-R90-Runtime.mjs after $root $config $port
if ($LASTEXITCODE) { throw 'Runtime check failed' }
```

核实迁移待执行数为零、页面与健康检查正常，按 `ACCEPTANCE.txt` 做合成业务验收。安装、安装恢复和 R90 启动脚本均强制关闭七项宜搭开关。运行态检查会核对实际进程、配置、PM2 保存文件及已有的备用文件。若备用文件仍保留开启状态，须先核对实例和恢复方案，再由管理员按批准流程修复并复检。

## 宜搭与回退

升级验收完成后，若另有授权，请按 [宜搭模式工具](yida/README.md) 单独操作。工具不会发送业务记录。手动推送模式持续生效，无法限制为一条记录或一个目标。仅使用指定测试表和合成数据，测试后切回配置模式或全部关闭。不要同时升级、切换模式或由其他窗口操作 PM2。

若迁移或启动失败，停止写入，核对实际迁移账本和服务状态。配置备份仅覆盖配置文件。需要整体回退时，应按获批恢复方案恢复同一时点的数据库、程序、依赖、文件和配置，复检 R89 版本与账本、服务、权限、业务数据及宜搭关闭状态。已写入新业务数据时先做对账，避免直接逆迁移造成数据丢失。只回传脱敏后的检查结果。
