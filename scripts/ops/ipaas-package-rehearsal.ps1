# Temporary: on a disposable Windows machine, upgrade the release that customers run now with a package of the pending
# changes, as the rollout manual and the installation guide say, and go back again. Synthetic data only.
param([Parameter(Mandatory = $true)][ValidateSet('upgrade', 'branches', 'share', 'schedule', 'write', 'list', 'back')][string]$Part, [ValidateSet('script', 'task')][string]$StartedBy = 'script')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$utf8 = New-Object Text.UTF8Encoding($false); $utf8bom = New-Object Text.UTF8Encoding($true)
$src = $env:GITHUB_WORKSPACE; $root = 'C:\metasheet'; $envFile = "$root\docker\app.env"; $port = 8900; $work = 'C:\kit'; $backups = 'D:\metasheet-backup'
$pg = 'C:\Program Files\PostgreSQL\17'; $bin = "$pg\bin"
New-Item -ItemType Directory -Force $work | Out-Null
Set-Location $work # no program started here may sit in a directory that is renamed later
function Step([string]$t) { Write-Host "`n################ $t" }
function Native([string]$what) { if ($LASTEXITCODE -ne 0) { throw "$what failed with $LASTEXITCODE" } }
function Check([string]$what, $ok) { if (!$ok) { throw "NOT AS THE MANUAL SAYS: $what" }; Write-Host "OK  $what" }
function Hex([int]$n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return -join ($b | ForEach-Object { $_.ToString('x2') }) }
function One([string]$dir, [string]$filter) { $f = @(Get-ChildItem $dir -Recurse -File -Filter $filter); if ($f.Count -ne 1) { throw "expected one $filter in $dir, found $($f.Count)" }; return $f[0].FullName }
# Nothing here reads a program through a pipe: PM2 leaves a process behind that would keep the pipe open.
function Run([string]$program, [string]$arguments, [switch]$Admin) {
  if (!$Admin) { Remove-Item Env:PGPASSWORD, Env:PGCLIENTENCODING -ErrorAction SilentlyContinue }
  $p = Start-Process $program -ArgumentList $arguments -NoNewWindow -PassThru -WorkingDirectory $work
  $null = $p.Handle; $p.WaitForExit(); $global:LASTEXITCODE = $p.ExitCode
  $env:PGPASSWORD = $state.adminPassword; $env:PGCLIENTENCODING = 'UTF8'
}
function Move-Installation([string]$from, [string]$to) {
  foreach ($i in 1..10) { try { [IO.Directory]::Move($from, $to); Write-Host "$from is $to now, attempt $i"; return } catch { $why = $_.Exception.Message; Start-Sleep 2 } }
  throw "$from cannot be renamed: $why"
}
function Contents([string]$path) {
  $r = New-Object IO.StreamReader((New-Object IO.FileStream($path, 'Open', 'Read', 'ReadWrite')), $utf8)
  try { return $r.ReadToEnd() } finally { $r.Dispose() }
}

# ---- the two documents: the manual of the pending changes, and the guide inside the new package
$ref = @(Get-ChildItem 'C:\ref' -Directory)[0].FullName
function Blocks-Of([string]$path) {
  $found = New-Object Collections.ArrayList; $open = $null
  foreach ($l in [IO.File]::ReadAllLines($path)) {
    if ($null -eq $open) { if ($l -match '^( *)```(powershell|sql)$') { $open = @{ Indent = $Matches[1].Length; Text = @() } } }
    elseif ($l -match '^ *```$') { [void]$found.Add($open.Text -join "`r`n"); $open = $null }
    else { $open.Text += $l.Substring([Math]::Min($open.Indent, $l.Length)) }
  }
  return , $found.ToArray()
}
$manual = "$src\docs\development\takeover-beiliao-20260821\ipaas-rollout-runbook-20261225.md"
$blocks = Blocks-Of $manual; $guideBlocks = Blocks-Of "$ref\docs\deployment\R89-Windows.zh-CN.md"
Write-Host "$($blocks.Count) command blocks in the manual, $($guideBlocks.Count) in the guide"
function Pick([string[]]$from, [string]$has) { $b = @($from | Where-Object { $_.Contains($has) }); if ($b.Count -ne 1) { throw "expected one block with '$has', found $($b.Count)" }; return $b[0] }
function Block([string]$has) { return Pick $blocks $has }
# The documents say which example values to change. Each has to be there, once.
function Changed([string]$text, [hashtable]$values) {
  foreach ($k in $values.Keys) { if ([regex]::Matches($text, [regex]::Escape($k)).Count -ne 1) { throw "expected '$k' once" }; $text = $text.Replace($k, $values[$k]) }
  return $text
}
$variables = Block '$pgbin   ='
$settings = Block 'ReadAllLines($envFile)'
$start = Block 'attendance-onprem-start-pm2.ps1" -RootDir $root -EnvFile $envFile'; $ready = '[attendance-onprem-start-pm2] pm2 service is ready: metasheet-backend'
$oneProcess = Block 'if (-not (Test-Path $pm2))'
$tool = Block 'function Set-Switch'; $shown = Block 'Select-String -LiteralPath $envFile -Pattern ''^\s*(INTEGRATION_'
$copy = Changed (Block 'function Copy-All') @{ "'附件目录'" = "'C:\数据'" }
$dump = Block 'pg_dump.exe" -Fc'; $trial = Block 'Restore-Backup.ps1" -EnvFile $envFile'
$openPsql = @($blocks | Where-Object { $_ -ceq '& "$pgbin\psql.exe" -X -P pager=off -d $env:DATABASE_URL' })
if ($openPsql.Count -ne 1) { throw 'the block that opens psql has changed' }
# One window of the manual is a process of its own. Its statements run one after the other, as when they are pasted one by one.
function Window([string]$name, [string[]]$texts, [switch]$Admin, [string]$Expected = '') {
  $s = New-Object Text.StringBuilder
  foreach ($text in $texts) {
    $errors = $null; $tokens = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw "$name cannot be parsed: $($errors[0].Message)" }
    $units = New-Object Collections.ArrayList
    foreach ($one in $ast.EndBlock.Statements) {
      if ($units.Count -and $one.Extent.StartLineNumber -eq $units[$units.Count - 1].Line) { $units[$units.Count - 1].To = $one.Extent.EndOffset; $units[$units.Count - 1].Line = $one.Extent.EndLineNumber }
      else { [void]$units.Add(@{ From = $one.Extent.StartOffset; To = $one.Extent.EndOffset; Line = $one.Extent.EndLineNumber }) }
    }
    foreach ($u in $units) {
      $entered = $text.Substring($u.From, $u.To - $u.From)
      [void]$s.AppendLine("Write-Host 'PS> " + $entered.Replace("'", "''") + "'"); [void]$s.AppendLine($entered)
    }
  }
  $file = "$work\$name.ps1"; $out = "$work\$name.txt"
  [IO.File]::WriteAllText($file, $s.ToString(), $utf8bom)
  Run 'cmd.exe' "/d /s /c `"chcp 65001 >nul & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $file > $out 2>&1 < nul`"" -Admin:$Admin
  $said = Contents $out
  Write-Host "---- window $name"; Write-Host $said
  foreach ($red in [regex]::Matches($said, '(?m)^\s+\+ FullyQualifiedErrorId : (.+?)\r?$')) {
    if (!$Expected -or $red.Groups[1].Value -notmatch $Expected) { throw "NOT AS THE MANUAL SAYS: the window shows red text: $($red.Groups[1].Value)" }
  }
  return $said
}

# ---- what both parts ask the machine
$stateFile = "$work\state.json"
if ($Part -ne 'upgrade') { $state = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json }
else { $state = [pscustomobject]@{ adminPassword = Hex 16; appPassword = Hex 16; readerPassword = Hex 16; login = 'owner@example.com'; secret = 'Aa1-' + (Hex 16); day = ''; restless = @(); startedBy = $StartedBy } }
foreach ($v in $state.adminPassword, $state.appPassword, $state.readerPassword, $state.secret) { Write-Host "::add-mask::$v" }
function Save-State { [IO.File]::WriteAllText($stateFile, ($state | ConvertTo-Json), $utf8) }
# The machines of GitHub have PGUSER and more for the whole system: every step gets them again, and a scheduled task would.
foreach ($name in @(Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | ForEach-Object Name)) { Remove-Item "Env:$name" }
$env:PGPASSWORD = $state.adminPassword; $env:PGCLIENTENCODING = 'UTF8'; $env:PGPASSFILE = "$work\pgpass.conf"
function Admin([string]$db, [string]$q) { $r = & "$bin\psql.exe" -X -At -U postgres -d $db -v ON_ERROR_STOP=1 -c $q; Native 'psql'; return $r }
function Url([string]$database) { return "postgres://ms_app:$($state.appPassword)@127.0.0.1:5432/${database}?sslmode=disable" }
function Installed { return (Get-Content "$root\BUILD_PROVENANCE.json" -Raw | ConvertFrom-Json).gitCommit }
function Migrations { return [int](Admin metasheet 'SELECT count(*) FROM kysely_migration') }
function Up { try { return [bool](Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 5).status } catch { return $false } }
function Healthy { foreach ($i in 1..90) { if (Up) { return }; Start-Sleep 2 }; throw 'the backend does not answer' }
function Token { return (Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/auth/login" -ContentType 'application/json' -Body (@{ email = $state.login; password = $state.secret } | ConvertTo-Json -Compress) -TimeoutSec 30).data.token }
# What the page does first when somebody gets a role. The program compares the whole structure of the database before it answers.
function Role-Preview {
  $body = @{ targetUserId = 'u2'; action = @{ kind = 'role.assign'; roleId = 'attendance_employee' }; admissionChanges = @() } | ConvertTo-Json -Compress -Depth 5
  try { $r = [int](Invoke-WebRequest -UseBasicParsing -Method Post -Uri "http://127.0.0.1:$port/api/admin/authorization-operations/preview" -Headers @{ Authorization = "Bearer $(Token)" } -ContentType 'application/json' -Body $body -TimeoutSec 60).StatusCode }
  catch { if (!$_.Exception.Response) { throw }; $r = [int]$_.Exception.Response.StatusCode }
  Write-Host "the preview of a role returns $r"; return $r
}
$features = 'integrationAutomationCallConnection', 'automationStepOutputs', 'integrationAutomationCallConnectionSchedule', 'integrationAutomationStepConditions', 'integrationAutomationBranchSteps', 'integrationAutomationStepOnError', 'integrationAutomationRowWriteBack'
function On {
  $f = (Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/auth/me" -Headers @{ Authorization = "Bearer $(Token)" } -TimeoutSec 30).data.features
  return (@($features | Where-Object { if ($null -eq $f.$_) { throw "$_ is not in features" }; $f.$_ -eq $true }) -join ' ')
}
function Made([string]$said) { $m = [regex]::Matches($said, '(?m)^备份做完了：(D:\\metasheet-backup\\\d{8}-\d{6})\r?$'); if ($m.Count -ne 1) { throw 'NOT AS THE MANUAL SAYS: one backup, in a directory named after the time' }; return $m[0].Groups[1].Value }
function Digest([string]$database) { $r = & "$bin\psql.exe" -X -q -U postgres -d $database -f "$src\scripts\ops\ipaas-package-digest.sql"; Native 'digest'; return $r }
function Differing([string[]]$a, [string[]]$b) {
  $kinds = @(Compare-Object $a $b | ForEach-Object { ($_.InputObject -split '\|')[0] } | Sort-Object -Unique)
  Write-Host "$($a.Count) lines compared; differing: $kinds"
  if ($a.Count -le 500) { throw 'too little to compare' }
  return @($kinds | Where-Object { $_ -ne 'constraints' }).Count
}
$databases = "SELECT string_agg(datname, ' ' ORDER BY datname) FROM pg_database WHERE NOT datistemplate AND datname <> 'site_plm'"
# Who keeps the backend running: the task of the site, or a PM2 that one of the windows here left behind.
function Keeper {
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort $port | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($listening.Count -ne 1) { throw "$($listening.Count) processes listen on $port" }
  $own = Get-CimInstance Win32_Process -Filter "ProcessId=$($listening[0])"; $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($own.ParentProcessId)"
  Write-Host "backend $($own.ProcessId), session $($own.SessionId), parent: $($parent.CommandLine)"
  if ($parent.CommandLine -match 'pm2-runtime') { return 'task' }; if ($parent.CommandLine -match 'Daemon\.js') { return 'script' }; return 'unknown'
}
function Links([string]$dir) {
  $list = & cmd.exe /d /c "dir /AL /S `"$dir`" 2>nul"
  Write-Host "$dir has $(@($list | Where-Object { $_ -match '<JUNCTION>' }).Count) junctions and $(@($list | Where-Object { $_ -match '<SYMLINKD?>' }).Count) symbolic links"
}

if ($Part -eq 'upgrade') {
  Step 'a machine in China, PostgreSQL 17 with the Chinese locale on the default port'
  tzutil.exe /s 'China Standard Time'; Native 'tzutil'
  foreach ($scope in 'Machine', 'User') {
    foreach ($name in @([Environment]::GetEnvironmentVariables($scope).Keys | Where-Object { $_ -like 'PG*' })) { Write-Host "without $name"; [Environment]::SetEnvironmentVariable($name, $null, $scope) }
  }
  if (!(Test-Path $pg)) { New-Item -ItemType Directory -Force (Split-Path $pg) | Out-Null; New-Item -ItemType Junction -Path $pg -Target (Join-Path $env:MS_PG17_FIXTURE 'pgsql') | Out-Null }
  [IO.File]::WriteAllText("$work\pw", $state.adminPassword)
  & "$bin\initdb.exe" -D C:\pgdata -U postgres --auth=scram-sha-256 "--pwfile=$work\pw" --locale-provider=libc '--locale=Chinese (Simplified)_China.936' --encoding=UTF8 | Select-Object -Last 3; Native 'initdb'
  Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D', 'C:\pgdata', '-l', 'C:\pgdata\server.log', '-o', '"-h 127.0.0.1 -p 5432"', 'start' -WindowStyle Hidden
  foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 5432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'
  # The restore asks for the password of postgres. It cannot be typed here; the programs find it in the usual file.
  [IO.File]::WriteAllText($env:PGPASSFILE, "127.0.0.1:5432:*:postgres:$($state.adminPassword)`nlocalhost:5432:*:postgres:$($state.adminPassword)`n")
  Admin postgres "CREATE ROLE ms_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$($state.appPassword)'" | Out-Null
  & "$bin\createdb.exe" -U postgres -O ms_app -T template0 -E UTF8 metasheet; Native 'createdb'
  Admin metasheet 'ALTER SCHEMA public OWNER TO ms_app' | Out-Null
  Save-State

  Step 'the settings file of a new site, from the template of the old release: UTF-8 with a byte order mark, a Chinese path'
  New-Item -ItemType Directory -Force "$root\docker", 'C:\数据\附件', 'C:\数据\导入' | Out-Null
  $oldZip = One 'C:\old' 'metasheet-multitable-onprem-*.zip'
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [IO.Compression.ZipFile]::OpenRead($oldZip)
  try { [IO.Compression.ZipFileExtensions]::ExtractToFile(@($z.Entries | Where-Object { $_.FullName -like '*docker/app.env.multitable-onprem.template' })[0], "$work\template.env") } finally { $z.Dispose() }
  $set = @{ JWT_SECRET = Hex 32; ENCRYPTION_KEY = Hex 32; ENCRYPTION_SALT = Hex 32; POSTGRES_PASSWORD = $state.appPassword; DATABASE_URL = Url 'metasheet'; ATTENDANCE_IMPORT_UPLOAD_DIR = 'C:/数据/导入'; ATTACHMENT_PATH = 'C:/数据/附件' }
  $text = @([IO.File]::ReadAllLines("$work\template.env") | ForEach-Object { $l = $_; foreach ($k in $set.Keys) { if ($l -match "^$k=") { $l = "$k=$($set[$k])" } }; $l })
  $text += 'MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED=true'
  $text += @(& node "$src\scripts\ops\ipaas-walk.mjs" settings); Native 'the settings of the pull'
  [IO.File]::WriteAllText($envFile, (($text -join "`r`n") + "`r`n"), $utf8bom)
  [IO.File]::WriteAllText('C:\数据\附件\图纸.txt', '合成附件', $utf8)

  Step 'the release that customers run now, installed from its own file, YiDa off'
  $oldBoot = One 'C:\old' 'metasheet-multitable-onprem-*-deploy-bootstrap.ps1'
  foreach ($f in $oldZip, $oldBoot) { if ((Get-FileHash $f -Algorithm SHA256).Hash -ne ((Get-Content "$f.sha256" -Raw).Trim() -split '\s+')[0]) { throw "checksum $f" } }
  $install = "-NoProfile -ExecutionPolicy Bypass -File `"$oldBoot`" -RootDir $root -PackageArchive `"$oldZip`" -EnvFile $envFile -BackendPort $port -MigrationPlan $work\plan-old.json -NoYidaPush"
  Run 'powershell.exe' "$install -PlanMigrations"; Native 'the plan of the old release'
  Run 'powershell.exe' $install; Native 'the old release'
  Healthy; Check '539 migrations' ((Migrations) -eq 539); $was = Installed; Write-Host "installed: $was"
  Check 'it is the release that customers run now' ($was -like '786ad0f144*')
  & "$bin\psql.exe" -X -q -U postgres -d metasheet -f "$src\scripts\ops\ipaas-package-seed.sql"; Native 'seed'
  Run 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -File $root\scripts\ops\multitable-onprem-bootstrap-admin.ps1 -RootDir $root -EnvFile $envFile -ApiBase http://127.0.0.1:$port/api -PsqlPath `"$bin\psql.exe`" -AdminEmail $($state.login) -AdminPassword $($state.secret) -AdminName Owner"; Native 'bootstrap-admin'
  Check 'the old program lets an administrator give a role' ((Role-Preview) -eq 200)
  Run 'node.exe' "`"$src\scripts\ops\ipaas-walk.mjs`" project"; Native 'a project pulled with the old program'
  if ($StartedBy -eq 'task') {
    Step 'from now on the scheduled task MetaSheet-PM2 starts this site, as on the demo site'
    $runtime = (Get-Command pm2-runtime.cmd).Source
    New-Item -ItemType Directory -Force 'C:\start' | Out-Null
    [IO.File]::WriteAllLines('C:\start\start-pm2-runtime-persistent.bat', [string[]]@('@echo off', "set PM2_HOME=$env:USERPROFILE\.pm2-runtime", "set PATH=$(Split-Path (Get-Command node.exe).Source);$(Split-Path $runtime);%PATH%", "cd /d $root",
      "call `"$runtime`" start ecosystem.config.cjs --only metasheet-backend --env production >> C:\start\runtime.log 2>&1"), (New-Object Text.UTF8Encoding($false)))
    Run 'cmd.exe' '/d /c pm2 kill'; if (Up) { throw 'the backend is still there' }
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U -RunLevel Highest
    Register-ScheduledTask -TaskName 'MetaSheet-PM2' -Action (New-ScheduledTaskAction -Execute 'C:\start\start-pm2-runtime-persistent.bat') -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $principal -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)) | Out-Null
    Start-ScheduledTask -TaskName 'MetaSheet-PM2'; Healthy
  }
  Check "the backend belongs to: $StartedBy" ((Keeper) -eq $StartedBy)

  Step '3.1: three files out of the new package'
  $three = 'data-source-upgrade-precheck.mjs', 'ipaas-predeploy-checks.sql', 'Restore-Backup.ps1'
  foreach ($f in $three) { if (Test-Path "$root\scripts\ops\$f") { throw "$f is already there" } }
  $said = Window 'operate-1' @($variables, (Changed (Block '$ref =') @{ "'C:\ref\metasheet-multitable-onprem-版本号'" = "'$ref'" }))
  Check 'copying prints nothing' ($said.TrimEnd().EndsWith('"$root\scripts\ops\"'))
  foreach ($f in $three) { Check "$f is in place" (Test-Path "$root\scripts\ops\$f") }

  Step '3.2 to 3.4: both checks, a query in psql, one process'
  [IO.File]::WriteAllText("$work\typed.sql", ("SET default_transaction_read_only = on;`n" + (Block "WHERE s.id = '<编号>'").Replace('<编号>', 'sys-read') + "`nUPDATE users SET name = 'x';`n\q`n"), $utf8)
  $said = Window 'check-1' @($variables, $settings, '"[path] $env:ATTACHMENT_PATH"', (Block 'node "$root\scripts\ops\data-source-upgrade-precheck.mjs"'), (Block '-f "$root\scripts\ops\ipaas-predeploy-checks.sql"'), ("Get-Content '$work\typed.sql' | " + $openPsql[0]))
  Check 'the check window says True and reads a Chinese path as it is' ($said -match '(?m)^True\r?$' -and $said -match '(?m)^\[path\] C:/数据/附件\r?$')
  Check 'the first check returns 1 and names items 2, 5 and 6' ($said -match '(?m)^返回码：1\r?$' -and $said -match 'Items needing review: 2,5,6')
  Check 'the second check has four parts, Chinese text and ends with ROLLBACK' ([regex]::Matches($said, '(?m)^[1-4]\. ').Count -ge 8 -and $said.Contains('用旧写法（expression）存的定时规则') -and $said -match '(?m)^ROLLBACK\r?$')
  Check 'psql says SET, shows the owner, and refuses to write' ($said -match '(?m)^SET\r?$' -and $said -match 'sys-read.*u1@example\.test' -and $said -match '(ERROR|错误):.*UPDATE')
  $said = Window 'operate-2' @($variables, $oneProcess)
  Check 'one backend, fork, online, and the lock is not set' ([regex]::Matches($said, '(?m)^.*metasheet-backend.*fork.*online.*$').Count -eq 1 -and $said.TrimEnd().EndsWith("\s*='"))

  Step '3.5 and 3.6: a backup and a trial restore, with the script from the package'
  $live = Digest 'metasheet'
  Links "$root\node_modules"
  $said = Window 'check-2' @($variables, $settings, $dump, $copy, $trial)
  $state.day = Made $said
  Check 'both directories are copied' ([regex]::Matches($said, '(?m)^复制好了：').Count -eq 2 -and $said -notmatch '(?m)^没有复制好')
  Links "$($state.day)\files\node_modules"
  Check 'the backup can be read, and the trial is done: at most some numbers of rows differ' ($said -match '(?m)^备份从头到尾都能读\r?$' -and $said -match '试恢复(成功|做完了)，用了 \d+ 分 \d+ 秒' -and $said -notmatch '(?m)^  (database|setting|function|extension)\b' -and (Admin postgres $databases) -eq 'metasheet postgres')
  # The program keeps running, so a few tables change by themselves. They are left out of the comparison after the way back.
  $state.restless = @(Compare-Object $live (Digest 'metasheet') | ForEach-Object { ($_.InputObject -split '\|')[0] } | Sort-Object -Unique)
  Write-Host "changed by the running program meanwhile: $($state.restless)"
  [IO.File]::WriteAllLines("$work\live.txt", $live, $utf8)
  Check 'the old program is still up' (Up)
  Save-State

  Step 'section 4: the upgrade, with the commands of the guide inside the new package'
  $verify = Pick $guideBlocks '$zip = (Get-Item'
  $plan = Changed (Pick $guideBlocks '-PlanMigrations -MigrationPlan $plan') @{ "'C:\ms89'" = "'$root'"; "'C:\R89\plan-01.json'" = "'C:\R92\plan-01.json'"; '-PlanMigrations -MigrationPlan $plan' = '-PlanMigrations -MigrationPlan $plan -NoYidaPush' }
  $apply = Changed (Pick $guideBlocks "throw '安装失败，先核对迁移登记及日志'") @{ '-BackendPort $port -MigrationPlan $plan' = '-BackendPort $port -MigrationPlan $plan -NoYidaPush' }
  $between = "`"[after the plan] `$(& '$bin\psql.exe' -X -At -d '$(Url 'metasheet')' -c 'SELECT count(*) FROM kysely_migration') migrations, `$((Get-Content '$root\BUILD_PROVENANCE.json' -Raw | ConvertFrom-Json).gitCommit)`""
  if ($StartedBy -eq 'task') {
    $said = Window 'another-window' @("Set-Location 'C:\R92'", $verify, $plan) -Expected '^预检失败，请停止$'
    Check 'from another window the plan is refused, and nothing is changed' ($said.Contains('PACKAGE_PM2_CONFIG_UNVERIFIED') -and !(Test-Path 'C:\R92\plan-01.json') -and (Migrations) -eq 539 -and (Up))
  }
  $said = Window 'upgrade' @($variables, "Set-Location 'C:\R92'", $verify, $plan, $between, $apply)
  Check 'the installer ends well, both times' ([regex]::Matches($said, 'apply exit=0').Count -eq 2 -and $said -notmatch 'PACKAGE_[A-Z0-9_]+_(REQUIRED|MISMATCH|UNVERIFIED)')
  Check 'the plan alone changes nothing' ($said.Contains("[after the plan] 539 migrations, $was"))
  $pending = @((Get-Content 'C:\R92\plan-01.json' -Raw -Encoding UTF8 | ConvertFrom-Json).migrations).Count
  Healthy; $now = Installed; Write-Host "installed: $now, $(Migrations) migrations, $pending of them new"
  Check 'the new version is installed, with every migration of the plan' ($now -eq (Get-Content "$ref\BUILD_PROVENANCE.json" -Raw | ConvertFrom-Json).gitCommit -and $now -ne $was -and $pending -gt 0 -and (Migrations) -eq 539 + $pending)
  Check "the backend still belongs to: $StartedBy" ((Keeper) -eq $StartedBy)
  Check 'the seven YiDa switches stay off' (@([IO.File]::ReadAllLines($envFile) | Where-Object { $_ -match '^INTEGRATION_YIDA_(OWNER_SEND|MULTI_TARGET|SHEET_SOURCE|CONNECTION_TEST|FORM_FIELDS_READ|SAVED_CONNECTIONS|SETUP_DRAFTS)_ENABLED=false$' }).Count -eq 7)
  Check 'the Chinese path in the settings is as it was' ([IO.File]::ReadAllText($envFile).Contains('ATTACHMENT_PATH=C:/数据/附件'))

  Step 'section 5'
  $said = Window 'operate-4' @($variables, (Block '/health"'), $shown, $oneProcess)
  Check 'status is ok' ($said -match '(?m)^status\s*:\s*ok\r?$|(?m)^ok\s')
  Check 'only the project sheets switch is shown' ([regex]::Matches($said, '(?m)^[A-Z_]+_ENABLED=').Count -eq 1 -and $said -match '(?m)^MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED=true\r?$')
  Check 'one backend, fork, online' ([regex]::Matches($said, '(?m)^.*metasheet-backend.*fork.*online.*$').Count -eq 1)
  Check 'the new program lets the same administrator give a role' ((Role-Preview) -eq 200)
  Check 'all seven are false' ((On) -eq '')
  $said = Window 'check-3' @($variables, $settings, $dump, $trial)
  Check 'a backup of the upgraded database can be restored as well' ($said -match '试恢复成功')

  Step 'section 6: switches 1 and 2 on, with one start'
  $one = "Set-Switch 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED' 'true'"
  $said = Window 'operate-5' @($variables, (Block 'Copy-Item -LiteralPath $envFile -Destination'), $tool, (Block $one), $one.Replace('INTEGRATION_AUTOMATION_CALL_CONNECTION', 'AUTOMATION_STEP_OUTPUTS'), $shown, $start)
  Check 'the last line says that the service is ready' ($said.TrimEnd().EndsWith($ready)); Healthy
  Check 'both are true on the page, the others are not' ((On) -eq 'integrationAutomationCallConnection automationStepOutputs')
  Check "a new start leaves the backend with: $StartedBy" ((Keeper) -eq $StartedBy)

  Step '7.1 and 7.2: the right account, and the practice database'
  $asked = "$work\asked.sql"; [IO.File]::WriteAllText($asked, ((Block "WHERE u.email = '<登录邮箱>'").Replace('<登录邮箱>', $state.login)), $utf8)
  $who = & "$bin\psql.exe" -X -At -U postgres -d metasheet -f $asked; Native 'psql'; Write-Host $who
  Check 'the administrator is one, and belongs to one organisation' ($who -match '^[^|]+\|t\|1$')
  $practice = Block 'createuser.exe" -U postgres -P ipaas_practice_reader'
  $said = Window 'operate-6' @($variables, $practice.Replace(' -P ipaas_practice_reader', ' ipaas_practice_reader')) -Admin
  Check 'seven tables, INSERT 0 7 last, GRANT' ([regex]::Matches($said, '(?m)^CREATE TABLE\r?$').Count -eq 7 -and $said -match '(?s)INSERT 0 7\r?\nPS> & "\$pgbin\\createuser' -and $said.TrimEnd().EndsWith('GRANT') -and $said -cnotmatch 'ERROR:|错误:')
  Admin postgres "ALTER ROLE ipaas_practice_reader PASSWORD '$($state.readerPassword)'" | Out-Null
  Save-State
  Write-Host "`nTHE UPGRADE WORKS AS WRITTEN on $($PSVersionTable.PSVersion), $(Admin postgres 'SHOW server_version')"
  exit 0
}

if (@('branches', 'share', 'schedule', 'write') -contains $Part) {
  # Section 8 says: one group at a time. The groups before this one stay on.
  $groups = @(
    @{ Part = 'branches'; Section = '8.1, switches 5, 6 and 7'; Names = 'INTEGRATION_AUTOMATION_STEP_CONDITIONS', 'INTEGRATION_AUTOMATION_BRANCH_STEPS', 'INTEGRATION_AUTOMATION_STEP_ON_ERROR'; Features = 'integrationAutomationStepConditions', 'integrationAutomationBranchSteps', 'integrationAutomationStepOnError' },
    @{ Part = 'share'; Section = '8.2, switch 3'; Names = @('INTEGRATION_CONNECTION_SHARING'); Features = @() },
    @{ Part = 'schedule'; Section = '8.3, switch 4'; Names = @('INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE'); Features = @('integrationAutomationCallConnectionSchedule') },
    @{ Part = 'write'; Section = '8.4, switch 8'; Names = @('INTEGRATION_AUTOMATION_ROW_WRITEBACK'); Features = @('integrationAutomationRowWriteBack') }
  )
  $until = [array]::IndexOf(@($groups | ForEach-Object { $_.Part }), $Part); $group = $groups[$until]
  Step "section 6, for $($group.Section)"
  $said = Window "operate-$Part" (@($variables, $tool) + @($group.Names | ForEach-Object { "Set-Switch '${_}_ENABLED' 'true'" }) + @($shown, $start))
  Check 'the last line says that the service is ready' ($said.TrimEnd().EndsWith($ready)); Healthy
  foreach ($n in $group.Names) { Check "$n is shown as on" ($said -match "(?m)^${n}_ENABLED=true\r?`$") }
  $wanted = @('integrationAutomationCallConnection', 'automationStepOutputs') + @($groups[0..$until] | ForEach-Object { $_.Features })
  Check 'the page has these switches and no others' ((On) -eq (@($features | Where-Object { $wanted -contains $_ }) -join ' '))
  exit 0
}

# ---- sections 11 and 12
if ($Part -eq 'list') {
  Step 'section 11: the list of the rules to stop'
  $said = Window 'stop-1' @($variables, $settings, ("@'`r`n" + (Block "WHERE action_type = 'call_connection'") + "`r`n'@ | " + $openPsql[0]))
  Check 'the rules with a read step are listed, those with one in a branch as well' (@('练习读取', '练习分支', '练习分支读取', '另一位的规则', '练习定时', '练习写回' | Where-Object { $said -notmatch "\| +$_ +\|" }).Count -eq 0)
  exit 0
}

Step 'section 11: the switch that stops all reads'
$off = "Set-Switch 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED' 'false'"
$said = Window 'stop-2' @($variables, $tool, $off, $start); Healthy
Check 'switch 1 is off on the page' ((On) -notmatch 'integrationAutomationCallConnection( |$)')

Step 'the end of 7.4: the practice database and its account go'
$said = Window 'operate-7' @($variables, (Block 'dropdb.exe" -U postgres ipaas_practice')) -Admin
Check 'nothing is said, and both are gone' ($said -cnotmatch 'ERROR:|错误:|error:' -and (Admin postgres "SELECT (SELECT count(*) FROM pg_database WHERE datname = 'ipaas_practice') + (SELECT count(*) FROM pg_roles WHERE rolname = 'ipaas_practice_reader')") -eq '0')

Step 'section 12, step 3: stop, then save the upgraded database as well'
$kill = @([regex]::Matches([IO.File]::ReadAllText($manual), '`(& \$pm2 kill)`') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
if ($kill.Count -ne 1) { throw 'the command that stops the backend has changed' }
if ($state.startedBy -eq 'task') { Disable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null }
$said = Window 'back-1' @($variables, $oneProcess, $kill[0]); Check 'the backend does not answer any more' (!(Up))
if ($state.startedBy -eq 'task') { Start-Sleep 5; Check 'the task has ended' ("$((Get-ScheduledTask 'MetaSheet-PM2').State)" -eq 'Disabled') }
$said = Window 'back-2' @($variables, $settings, $dump, $copy); Check 'the backup of before the upgrade is another one' ((Made $said) -ne $state.day)

Step 'section 12, steps 4 and 5: the old data under the old name'
$upgraded = Migrations
$said = Window 'back-3' @($variables, $settings, "`$backup = '$($state.day)'", "$trial -NewDatabase metasheet_old")
Check 'the first number is smaller' ($said -match '恢复完成：metasheet_old，用了' -and $said -match "它有 539 项数据库升级，现在的 metasheet 有 $upgraded 项")
$said = Window 'back-4' @($variables, $settings, (Block 'RENAME TO metasheet_upgraded'))
Check 'two lines ALTER DATABASE' ([regex]::Matches($said, '(?m)^ALTER DATABASE\r?$').Count -eq 2 -and $said -cnotmatch 'ERROR:|错误:')
function Steady([string[]]$lines) { return @($lines | Where-Object { @($state.restless) -notcontains ($_ -split '\|')[0] }) }
Check 'the data of before the upgrade is back' ((Differing (Steady ([IO.File]::ReadAllLines("$work\live.txt", $utf8))) (Steady (Digest 'metasheet'))) -eq 0)

Step 'section 12, step 6: the directories of that day in their old place'
Move-Installation $root 'C:\metasheet-upgraded'; Move-Installation 'C:\数据' 'C:\数据-upgraded'
$said = Window 'back-5' @($variables, "`$backup = '$($state.day)'", ($copy -split "`r`n")[0], 'Copy-All "$backup\files" $root', "Copy-All `"`$backup\data`" 'C:\数据'")
Check 'both directories are copied back' ([regex]::Matches($said, '(?m)^复制好了：').Count -eq 2 -and $said -notmatch '(?m)^没有复制好')
Links "$root\node_modules"
Check 'no link leads to the renamed directory or to the backup' (!(& cmd.exe /d /c "dir /AL /S `"$root`" 2>nul" | Select-String -SimpleMatch 'metasheet-upgraded', 'metasheet-backup'))
Check 'the attachment is back' ([IO.File]::ReadAllText('C:\数据\附件\图纸.txt', $utf8) -eq '合成附件')

Step 'section 12, steps 7 and 8: the old program on it'
if ($state.startedBy -eq 'task') { Enable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Start-ScheduledTask -TaskName 'MetaSheet-PM2' }
else { $said = Window 'back-start' @($variables, $start); Check 'the old program is started' ($said.TrimEnd().EndsWith($ready)) }
Healthy; Check "the backend belongs to: $($state.startedBy)" ((Keeper) -eq $state.startedBy)
Check 'it is the release of before' ((Installed) -like '786ad0f144*')
$said = Window 'back-6' @($variables, (Block '/health"'), $oneProcess); Check 'status is ok, one backend' ($said -match '(?m)^status\s*:\s*ok\r?$|(?m)^ok\s' -and [regex]::Matches($said, '(?m)^.*metasheet-backend.*fork.*online.*$').Count -eq 1)
Check 'the administrator of before can log in and give a role' ((Role-Preview) -eq 200)
$said = Window 'back-7' @($variables, $settings, (Block 'SELECT count(*) FROM kysely_migration')); Check 'the number is the first one of step 4' ($said -match '(?m)^539\r?$')

Step 'and the next upgrade, from the restored site: the kit that is published, as its own instructions and section 4 say'
$offline = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Upgrade-Offline.ps1'
if (!((Contents 'C:\R91\START-HERE.txt').Contains("$offline -Step Plan -RootDir C:\ms89 -EnvFile C:\ms89\docker\app.env"))) { throw 'the instructions of the kit have changed' }
# The installer of this kit still takes a mark that the pm2 command leaves for a changed setting. A start with the
# script of the old version leaves that mark beforehand.
if ($state.startedBy -eq 'task') { $said = Window 'kit-before' @($variables, $start); Healthy; Check 'the backend stays with the task' ((Keeper) -eq 'task') }
$said = Window 'kit-plan' @($variables, "Set-Location 'C:\R91'", "$offline -Step Plan -RootDir $root -EnvFile $envFile -NoYidaPush")
$line = [regex]::Match($said, '(?m)^powershell\.exe .*-Step Apply -PlanId \S+?(?=\r?$)').Value
Check 'the plan is good, YiDa stays off, and the last line is the next command' ($said.Contains('预检通过') -and $said.Contains('升级后全部关闭') -and $line -and $said.TrimEnd().EndsWith($line))
$said = Window 'kit-apply' @($variables, "Set-Location 'C:\R91'", $line); Healthy
Check 'the upgrade is done' ($said.Contains('升级命令已完成。请执行核验') -and $said -notmatch 'PACKAGE_[A-Z0-9_]+_(REQUIRED|MISMATCH|UNVERIFIED)')
$said = Window 'kit-verify' @($variables, "Set-Location 'C:\R91'", "$offline -Step Verify")
Check 'the last line says that it is verified' ($said -match '核验通过：版本 eb3d202668，迁移 560 项，没有待执行项。')
Check 'the published version is installed' ((Migrations) -eq 560 -and (Installed) -like 'eb3d202668*')
Check "and the backend belongs to: $($state.startedBy)" ((Keeper) -eq $state.startedBy)

if ($state.startedBy -eq 'task') {
  # Not a step of the manual, but the reason for one of its warnings.
  foreach ($between in 'nothing', 'pm2 list') {
    Step "stopped, then $between, then the task: who keeps the backend"
    Disable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null
    $said = Window "between-$($between.Length)" (@($variables, $oneProcess, $kill[0]) + $(if ($between -eq 'nothing') { @() } else { @('& $pm2 list') }))
    Start-Sleep 20; Check 'the backend is down' (!(Up))
    Enable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Start-ScheduledTask -TaskName 'MetaSheet-PM2'
    Healthy; Write-Host "AFTER $($between.ToUpper()): $(Keeper)"
  }
}
Write-Host "`nGOING BACK WORKS AS WRITTEN on $($PSVersionTable.PSVersion), $(Admin postgres 'SHOW server_version')"
exit 0
