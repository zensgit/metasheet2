# R90 宜搭配置和手动发送开关

适用于已完成升级且七项开关均已关闭的 R90 Windows 测试实例。部署、配置测试和开启手动发送需分别获得负责人批准。工具只处理本机配置与 PM2，重启后通过原包的健康检查确认进程。它不访问宜搭，不创建或修改业务表单，也不代替用户批准、提交或重试业务请求。

**手动发送开关在整个后端实例上持续生效。** 它无法把发送能力限定为某个测试人员、一条记录、一个表单或指定时段。十分钟有效期仅适用于切换计划。测试人员应在页面中自行核对来源、记录、目标和字段映射，并在测试结束后关闭发送。原有权限、所有者绑定及逐次授权检查继续生效。

|目标模式|前置状态及效果|管理员确认短语|
|---|---|---|
|status|核对当前状态，不重启、不保存|无需确认|
|setup|从 off 开启多目标、连接测试、表单字段读取、连接保存与复用、配置草稿。从 manual-send 返回时关闭发送|APPROVE-R90-SETUP-NO-SEND|
|manual-send|只能从一致的 setup 进入，仅增加 OWNER_SEND|APPROVE-R90-MANUAL-SEND|
|off|关闭全部七项，可收回已识别的混合状态|APPROVE-R90-ALL-OFF|

三种配置下 SHEET_SOURCE 始终为 false。配置页面中的连接测试会向外部系统请求临时令牌，启用读取字段时还会读取表单定义。保存配置可能占用正式槽位。关闭开关不会删除已保存的数据，也不能撤回已送达的内容。

## 准备

1. 使用 Windows PowerShell 5.1 和 Node.js 20 或精确版本 24.14.0。使用原服务账户及原 PM2 安装，要求该管理进程仅管理一个在线的 metasheet-backend，主重启记录已经保存。PM2 保存会影响整个管理进程，共享管理进程时工具会停止。
2. 从可信渠道核验工具和应用包的完整性。将 yida-mode.mjs、yida-profile.mjs 和 replace-env.ps1 放入独立工具目录。不要单独调用替换脚本。应用包另解压到受保护的参考目录，保留原始内容。参考目录必须与安装目录分离。工具会从参考目录加载安装包附带的 PM2 校验模块，禁止使用未经核验的参考目录。
3. 确认允许重启，暂停并发部署与配置修改，保留原配置、PM2 主备重启文件和应用备份。使用原部署脚本启动的实例。已知版本、数据库绑定、端口、PID、配置、文件或 PM2 主备记录有疑问时先停下核对。禁止为通过校验而删除 PM2 条目。
4. 操作前在当前 PowerShell 窗口设置下表变量。文件及目录使用已核实的本机绝对路径，避免目录链接。不要在命令行填写业务凭据。

|变量|含义|
|---|---|
|$release|已核验的应用内包解压根目录，包含 PACKAGE-METADATA.json|
|$commit|从可信发布记录独立取得的完整 40 位小写提交标识|
|$root|当前安装根目录|
|$envFile|服务实际绑定的配置文件|
|$pm2Home|原服务账户所用的 PM2_HOME 目录|
|$pm2Cli|同一 PM2 模块内的 bin/pm2 文件，不能使用命令包装脚本|
|$port|后端实际监听端口|

## 分步操作

在工具目录先执行状态核对。第一次使用预期 profile 为 off，send 为 false，fallbackSafe 为 true。

~~~powershell
$ErrorActionPreference = 'Stop'
$tool = (Resolve-Path -LiteralPath '.\yida-mode.mjs').ProviderPath
$target = @($release, $commit, $root, $envFile, $pm2Home, $pm2Cli, "$port")
node $tool status @target
if ($LASTEXITCODE) { throw '当前状态未确认，停止操作' }
~~~

每次切换先生成计划。将 $mode 设为本次已批准的一个目标模式。PLAN_ONLY 只报告计划结果，尚未写入。UNCHANGED 表示无须切换。不要外发计划票据、原始环境或 PM2 转储。

~~~powershell
$mode = 'setup'
$raw = node $tool $mode @target
if ($LASTEXITCODE) { throw '计划检查未通过' }
$plan = $raw | ConvertFrom-Json
$plan | Select-Object result, profile, send, validMinutes
~~~

再次核对授权及停写窗口，再输入对应的完整确认短语。票据绑定本机操作账户、脚本和应用版本、配置、进程和已保存状态。超过十分钟、进程变化或参数变化时重新生成计划。

~~~powershell
if ($plan.result -ne 'PLAN_ONLY' -or $plan.profile -ne $mode -or !$plan.ticket) { throw '需要重新核对计划' }
$approval = Read-Host '确认本次授权，输入对应目标模式的完整确认短语'
node $tool $mode @target $plan.ticket $approval
if ($LASTEXITCODE) { throw '切换失败，按错误类别核对恢复状态' }
node $tool status @target
if ($LASTEXITCODE) { throw '复检失败，继续停写' }
~~~

切换应返回 VERIFIED，复检应返回 CHECKED。核对 profile 与目标一致、fallbackSafe 为 true。只有 manual-send 的 send 为 true，备用重启记录应为 setup。恢复 setup 或 off 时会检查主备记录中均未保留发送能力。若需再次切换，回到生成计划步骤，禁止复用票据。

## 异常与恢复

- 若出现 SETUP_CONFIRMED 或 OFF_CONFIRMED，说明本次操作失败，工具已复核相应安全状态。
- 若出现 MIXED_PROFILE_USE_OFF、UNSAFE_FALLBACK_USE_OFF 或 RECOVER_OFF_FIRST，暂停访问并隔离外部连接。核实目标身份及当前文件后，按批准步骤单独生成并执行 off 计划。
- 若出现 MANUAL_RECOVERY_REQUIRED，工具无法证明已恢复安全状态，发送能力可能仍开启。保持停写并隔离外部系统，保护备份，由管理员核查实际实例与进程。无法确认进程、非开关设置或版本时，工具会停止，避免误改替换后的实例。
- 升级、回退或使用强制全关的原版启动脚本前，先恢复 off 并复核。恢复旧应用和数据库仍须遵循原版回退流程。

## 合成回归

从仓库根目录执行下列命令。测试使用本地临时文件、模拟 PM2 和模拟健康检查。Windows 会额外执行文件替换和配置漂移检查。测试不启动服务，不连接数据库或宜搭。

~~~sh
node --test scripts/ops/r90/yida/yida-mode.test.mjs
~~~
