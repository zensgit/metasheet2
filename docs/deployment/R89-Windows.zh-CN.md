# R89 / R91 Windows 安装和宜搭验收

本指南适用于 R89 和 R91，两版的安装、宜搭默认值和回退步骤相同，下文写 R89 的地方对 R91 同样有效，迁移数量以各自的发布说明为准。R90 安装和恢复时强制关闭七项宜搭开关，请使用同版校验包中的 `R90-Windows.md`。

R89 和 R91 的 Windows 新装和升级默认将七项宜搭开关写为 `true`，包括原来显式关闭的项。需要全部关闭时，在同版 PowerShell 引导脚本预检和执行时都带 `-NoYidaPush`。后续每次升级重新选择。预检和普通 PM2 重启只读取配置。

安装只开放保存连接、连接测试、字段读取、配置草稿、表格来源、多目标和负责人发送。问题确认回写、对账读取、未绑定测试目标清单独立管理。安装、启动和确认授权均不会提交宜搭表单。发送需要另行操作，三张正式表单各自第一次真实推送前都要 Harold 单独确认。验收仅使用合成数据和模拟接收端。

## 一、核验与准备

1. 用同附件的 `.zip.sha256` 核对**外层 ZIP**，再将它解压到独立短目录，例如 `C:\R89`。从该目录打开 Windows PowerShell 5.1。只保留同一冻结版本的套件文件。下面的命令只将**内层应用 ZIP**交给引导脚本。
2. 准备 Node.js 20、pnpm 9.15.9、PM2、能访问的 PostgreSQL 和可用的依赖源或完整缓存。建议使用专用 Windows 测试机，确认没有其他同名 PM2 服务。测试目标必须位于其他安装目录和源码仓库之外。全程使用同一账户及 PM2 环境。测试机不要放生产凭据。路径尽量短，暂存目录默认 `C:\ms-tmp`。
3. 先运行以下核验。全新安装时把应用 ZIP 解压到另一个**只供阅读和取模板**的短目录，如 `C:\R89ref`。阅读其中的 `INSTALL.txt`、`DEPLOYMENT.txt` 及 Windows 快速指南。**禁止解压到安装目标，禁止先手工复制后端**，否则会触发已有站点在线核验。

```powershell
$zip = (Get-Item -Path '.\metasheet-multitable-onprem-*.zip').FullName
$boot = (Get-Item -Path '.\metasheet-multitable-onprem-*-deploy-bootstrap.ps1').FullName
foreach ($file in @($zip, $boot)) {
  if (!$file -or $file -is [array]) { throw '必须唯一匹配同版文件' }
  $expected = (Get-Content -LiteralPath "$file.sha256" -Raw -ErrorAction Stop).Trim().Split(' ')[0]
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw '文件校验失败' }
}
```

### 离线套件的依赖准备

使用带缓存的套件时，先校验由可信渠道获得的外层 ZIP。套件根目录应包含仓库中的 `scripts/ops/Prepare-Offline.ps1`（交付时放在根目录）和 `Offline` 子目录。后者包含 Corepack 打包的 `pnpm-9.15.9.tgz`、对应应用锁文件且含 Windows 目标依赖的 `pnpm-store-v3.tar.gz`（顶层为 `v3/files`）以及各自同名的 `.sha256`。普通应用 ZIP 不附带依赖缓存。

在套件根目录运行以下命令。将安装路径改成实际值。该目录须已创建并与套件目录分开。先按下一节准备好配置。保持同一窗口继续预检和执行。

```powershell
$root = 'C:\ms89'
$env:COREPACK_HOME = Join-Path $PWD.Path 'Offline\corepack-cache'
$env:COREPACK_ENABLE_AUTO_PIN = '0'
$env:COREPACK_ENABLE_NETWORK = '0'
$env:npm_config_offline = 'true'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Prepare-Offline.ps1 -RootDir $root
if ($LASTEXITCODE) { throw '离线缓存准备失败，请停止' }
```

脚本校验两个归档，预热套件内的 Corepack 缓存，向安装目录的 `.pnpm-store` 补充缺失文件，保留已有文件。它不会安装应用、操作 PM2、迁移数据库或更改宜搭开关。仍需 Node.js 20、Corepack、tar.exe、PM2 和可用的 PostgreSQL。预检和执行必须使用相同的宜搭开关选择。

## 二、新装或升级

升级后，PM2 管理的后端也应使用 Node.js 20。只调整当前窗口的 PATH 不会改变正在运行的后端所用的 Node.js 版本。

**新装**只新建空目标目录及其 `docker` 子目录。从参考目录中应用包顶层的 `docker\app.env.multitable-onprem.template` 复制一份到目标的 `docker\app.env`，只复制此文件。按模板完整配置测试库、端口、加密材料及其他必需项，勿留下占位值或重复键。新装用空库。配置文件用 UTF-8。

**已有站点升级**使用带 `Upgrade-Offline.ps1` 的离线套件时，按套件里的 `START-HERE.txt` 执行，脚本会识别原版、核对迁移记录，并在任一步失败时停止。没有该脚本的套件按本节操作。保持目标后端在线并暂停业务写入，核实数据库、安装目录、依赖、配置和 PM2 启动信息均有可恢复的备份。后端离线应先恢复原服务。不要移走入口文件绕过预检。全量升级涉及运行实例与数据库连接核验，不能把生成计划当作升级完成。

把下列示例改成实际绝对路径和后端端口。配置也可位于目标之外。若有两份配置，必须选实际启动使用的那一份。计划放在安装目录外，父目录必须已存在，文件名必须未使用。两次命令使用相同的 ZIP、目标、配置、端口和计划。要显式关闭七项时，在下面两条引导命令末尾均加 `-NoYidaPush`。以下命令直接检查本机后端，无需另设反向代理。

```powershell
$root = 'C:\ms89'
$envFile = (Resolve-Path -LiteralPath "$root\docker\app.env").Path
$port = 8900
$plan = 'C:\R89\plan-01.json'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -PlanMigrations -MigrationPlan $plan
if ($LASTEXITCODE) { throw '预检失败，请停止' }
Get-Content -LiteralPath $plan -Raw | ConvertFrom-Json | Format-List
```

核对目标指纹、迁移清单和备份，**计划获批后**再运行下一段。以交付版本的实际计划为准。不要跳过依赖和迁移。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -MigrationPlan $plan
if ($LASTEXITCODE) { throw '安装失败，先核对迁移登记及日志' }
```

确认依赖预检、离线激活、迁移、PM2 启动核验和 `/health`、`/api/plugins` 均成功。已有站点仅在使用默认配置、默认本机反向代理及支持计划的新版入口时，可在安装根目录使用 `deploy.bat <应用ZIP> <已批准计划>` 执行已批准的计划。自定义配置继续用上面的 PS1。

## 三、核验开关与服务

全量安装在迁移后、启动前处理选定配置。有变化时，先把原文件和校验记录备份到安装目录下的 `output\yida-backup\<ID>`，核验后写入。保存安装日志中的 `YiDa rollback ID`。配置文件和备份仅供服务管理账号使用。选定配置、数据库或 PM2 实例不一致时，先核对原始安装记录。

使用同版套件的 `R89-YiDa`（R91 为 `R91-YiDa`）子目录核对。`check` 和 `install --dry-run` 只读，`--env-file` 必须与全量安装的 `-EnvFile` 是同一绝对路径。`appEnv` 是该路径，`runningNow` 是七项运行值。按默认安装时应全部为 `true`，`willSet` 为空。按关闭方式安装时，给这两条命令加 `--no-yida-push`，置于 `--dry-run` 前，运行值应全部为 `false`。没有连接或表单绑定时两个健康端点仍应为 200，模拟端新增记录为 0。

```powershell
$tool = (Resolve-Path '.\R*-YiDa\metasheet-r88-test-package.mjs').Path
node $tool verify
if ($LASTEXITCODE) { throw '清单核验失败' }
node $tool check $root $port --env-file $envFile
if ($LASTEXITCODE) { throw '宜搭检查失败' }
node $tool install $root $port --env-file $envFile --dry-run
if ($LASTEXITCODE) { throw '宜搭预演失败' }
```

日常验收执行到预演即可。需要在隔离站复验配套工具时，核对版本、备份和计划后去掉 `--dry-run`。该操作还会应用程序文件并重启后端。默认等同于 `--enable-yida-push`，显式关闭用 `--no-yida-push`。两者互斥。使用套件内这一入口，勿混用 R88 开关工具。

### 第一次使用宜搭前登记负责人

宜搭只由一个负责人账号配置和推送。没有登记时，页面读不到宜搭配置，只会提示网络或服务器问题。每个站点登记一次，**登记后不能更换，也不能撤销**，请由项目负责人指定一个长期使用的专用账号。更换负责人时，请重置密码，把账号交给新负责人。不要删除这个账号。它必须已启用、只加入一个组织，并且是平台管理员或集成管理员。新站点先按快速指南用 `bootstrap-admin.bat` 建好第一个管理员。它只读取 `docker\app.env`，并经 80 端口的反向代理核对登录。配置放在别处，或没有反向代理时，改用 `scripts\ops\multitable-onprem-bootstrap-admin.ps1`，带上 `-EnvFile` 和 `-ApiBase http://127.0.0.1:<后端端口>/api`。配置文件里的 `ENCRYPTION_KEY` 和 `ENCRYPTION_SALT` 要先设置好，保存宜搭凭据后不能再改。

使用带 `Register-YidaOwner.ps1` 的离线套件时，在套件根目录先执行下面的命令，把登录名换成实际值。它只查看，不写入。已经登记过时会直接显示是谁。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register-YidaOwner.ps1 -RootDir $root -EnvFile $envFile -Login owner@example.com
if ($LASTEXITCODE) { throw '不能登记，请按提示处理' }
```

核对显示的姓名、登录名和数据库，确认数据库已有备份，再整行执行它最后显示的命令。看到“已登记的宜搭负责人”才算完成，不用重启服务。

## 四、回退及再预检

**全量安装的七项开关**使用安装日志中的备份 ID。先把下面第一行引号里的文字换成该 ID。核对回退预演后，获批再去掉 `-DryRun`。此路径恢复选定配置并重启后端。预演需要原实例在线并且仍绑定该配置。

```powershell
$id = '安装日志中的 YiDa rollback ID'
$start = Join-Path $root 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $start -RootDir $root -EnvFile $envFile -RollbackYidaPush $id -DryRun
if ($LASTEXITCODE) { throw '全量安装开关回退预演失败' }
```

**配套工具的 install** 使用该工具首次安装的独立备份。若两种操作都执行过，先回退最近一次操作。核对预演后，获批再去掉 `--dry-run`。

```powershell
node $tool rollback $root $port --env-file $envFile --dry-run
if ($LASTEXITCODE) { throw '工具回退预演失败' }
```

确认配置逐字节恢复、其他文件及运行设置与基线相符。PM2 合并环境时，原来缺省的开关可以在进程中保留小写 `false`。重做 `/health`、`/api/plugins`，更换 `$plan` 为未使用的文件名，再按第二节执行 `-PlanMigrations`。

开关回退不撤销数据库迁移、业务授权或外部写入。全量安装异常时保持停写，核对迁移登记、`output\logs` 和整站恢复方案。若 PM2 改绑或配置被修改，保留现场记录并先确认新进程归属。
