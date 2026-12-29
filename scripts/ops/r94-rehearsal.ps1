# Temporary: install an old release on a disposable Windows runner, upgrade it to R94 and check the result. Synthetic data only.
param([Parameter(Mandatory=$true)][string]$From, [Parameter(Mandatory=$true)][string]$Commit)
Get-ChildItem Env: | Where-Object { $_.Name -match '^PG[A-Z]+$' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$ErrorActionPreference = 'Stop'; $case = $From; $repo = (Get-Location).Path
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$rollbackText = '安装日志中的 YiDa rollback ID'
$root = 'C:\ms89'; $data = 'C:\ms89-data'; $port = 8900; $work = 'C:\kit'
$envFile = "$root\docker\app.env"; $bin = Join-Path $env:MS_PG17_FIXTURE 'pgsql\bin'
$keys = 'OWNER_SEND','MULTI_TARGET','SHEET_SOURCE','CONNECTION_TEST','FORM_FIELDS_READ','SAVED_CONNECTIONS','SETUP_DRAFTS' | ForEach-Object { "INTEGRATION_YIDA_${_}_ENABLED" }
function Step([string]$t) { Write-Host "`n==== $t" }
function Native([string]$what) { if ($LASTEXITCODE -ne 0) { throw "$what failed with $LASTEXITCODE" } }
# The installer can leave a process behind that keeps the output open. A pipe would then never end, so nothing here reads
# the installer through one: wait for the program itself, and let cmd write what is needed later to a file.
function Run([string]$program, [string]$arguments) {
  $p = Start-Process $program -ArgumentList $arguments -NoNewWindow -PassThru -WorkingDirectory (Get-Location).Path
  $null = $p.Handle; $p.WaitForExit(); $global:LASTEXITCODE = $p.ExitCode
}
function Captured([string]$line) {
  $file = "$work\said-$([Guid]::NewGuid().ToString('N')).txt"
  $line = $ExecutionContext.InvokeCommand.ExpandString($line)
  Run 'cmd.exe' "/d /s /c `"$line > $file 2>&1`""
  Get-Content -LiteralPath $file -Encoding UTF8 | ForEach-Object { Write-Host $_; $_ }
}
function Sql([string]$q) { $r = & "$bin\psql.exe" -U metasheet -h 127.0.0.1 -p 55432 -d ms -Atc $q; Native 'psql'; return $r }
function One([string]$dir, [string]$filter) { $f = @(Get-ChildItem $dir -Recurse -File -Filter $filter); if ($f.Count -ne 1) { throw "expected one $filter in $dir, found $($f.Count)" }; return $f[0].FullName }
function Install([string]$dir, [string[]]$extra) {
  $zip = One $dir 'metasheet-multitable-onprem-*.zip'; $boot = One $dir 'metasheet-multitable-onprem-*-deploy-bootstrap.ps1'
  foreach ($f in $zip, $boot) { $want = ((Get-Content "$f.sha256" -Raw).Trim() -split '\s+')[0]; if ((Get-FileHash $f -Algorithm SHA256).Hash -ne $want) { throw "checksum $f" } }
  $plan = "$work\plan-$([Guid]::NewGuid().ToString('N')).json"
  $a = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$boot,'-RootDir',$root,'-PackageArchive',$zip,'-EnvFile',$envFile,'-BackendPort',"$port",'-MigrationPlan',$plan) + $extra
  Run 'powershell.exe' (($a + '-PlanMigrations') -join ' '); Native 'plan'
  $p = Get-Content $plan -Raw -Encoding UTF8 | ConvertFrom-Json; Write-Host "PLAN pending $(@($p.migrations).Count)"
  Run 'powershell.exe' ($a -join ' '); Native 'apply'
  return @($p.migrations).Count
}
function Switches([string]$want) {
  $text = Get-Content $envFile
  $live = (pm2 jlist | Out-String); $live = $live.Substring($live.IndexOf('[{')) ; Set-Content "$work\pm2.json" $live -Encoding UTF8
  foreach ($k in $keys) {
    $file = @($text | Where-Object { $_ -match "^$k=" }); if ($file.Count -ne 1 -or $file[0] -cne "$k=$want") { throw "app.env $k is not $want" }
    $run = node -e "const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8').replace(/^\uFEFF/,'')).find(x=>x.name==='metasheet-backend');console.log(String(a.pm2_env[process.argv[2]]))" "$work\pm2.json" $k
    if ($run -cne $want) { throw "running $k is '$run', not $want" }
  }
  Write-Host "OK seven YiDa switches are $want in app.env and in the running process"
}
function Healthy() {
  foreach ($u in '/health', '/api/plugins', '/api/health') { $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port$u" -TimeoutSec 30; if ($r.StatusCode -ne 200) { throw $u }; Write-Host "OK $u $($r.StatusCode)" }
}

function Wait-Healthy {
  foreach ($i in 1..90) { try { if ((Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/health" -TimeoutSec 5).StatusCode -eq 200) { break } } catch { }; Start-Sleep 2 }
  Healthy
}
# Outside production mode anybody can have an administrator token made. The address below changes nothing in either mode.
function Production {
  try { $shown = [string](Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/internal/cache" -TimeoutSec 10).Content } catch { $shown = [string]$_.ErrorDetails.Message }
  if ($shown -notlike '*Not available in production*') { throw "the backend does not run in production mode: $shown" }; Write-Host 'OK the backend runs in production mode'
}
function Up { try { return (Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/health" -TimeoutSec 5).StatusCode -eq 200 } catch { return $false } }
# Who keeps the backend running: the task, or a PM2 that one of the windows here left behind.
function Keeper {
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort $port | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($listening.Count -ne 1) { throw "$($listening.Count) processes listen on $port" }
  $own = Get-CimInstance Win32_Process -Filter "ProcessId=$($listening[0])"; $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($own.ParentProcessId)"
  Write-Host "backend $($own.ProcessId), session $($own.SessionId), parent: $($parent.CommandLine)"
  if ($parent.CommandLine -match 'pm2-runtime') { return 'task' }; if ($parent.CommandLine -match 'Daemon\.js') { return 'script' }; return 'unknown'
}
function Start-ByTask {
  Enable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Start-ScheduledTask -TaskName 'MetaSheet-PM2'; Wait-Healthy
  if ((Keeper) -ne 'task') { throw 'the backend does not belong to the scheduled task' }
}
# After this no pm2 command may run before the task does: it would leave an empty PM2 behind, and the task would use that one.
function Stop-Backend { Run 'cmd.exe' '/d /c pm2 kill'; Start-Sleep 20; if (Up) { throw 'the backend is still there' } }
function New-Task {
  foreach ($scope in 'Machine', 'User') { foreach ($name in @([Environment]::GetEnvironmentVariables($scope).Keys | Where-Object { $_ -like 'PG*' })) { [Environment]::SetEnvironmentVariable($name, $null, $scope) } }
  $runtime = (Get-Command pm2-runtime.cmd).Source; New-Item -ItemType Directory -Force 'C:\start' | Out-Null
  [IO.File]::WriteAllLines('C:\start\start-pm2-runtime-persistent.bat', [string[]]@('@echo off', "set PM2_HOME=$env:USERPROFILE\.pm2-runtime",
    "set PATH=$(Split-Path (Get-Command node.exe).Source);$(Split-Path $runtime);%PATH%", "cd /d $root",
    "call `"$runtime`" start ecosystem.config.cjs --only metasheet-backend --env production >> C:\start\runtime.log 2>&1"), (New-Object Text.UTF8Encoding($false)))
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U -RunLevel Highest
  Register-ScheduledTask -TaskName 'MetaSheet-PM2' -Action (New-ScheduledTaskAction -Execute 'C:\start\start-pm2-runtime-persistent.bat') -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $principal -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)) | Out-Null
}
function Api([string]$path, $body, [string]$token) {
  $a = @{ Method = 'Post'; Uri = "http://127.0.0.1:$port$path"; ContentType = 'application/json'; TimeoutSec = 60; UseBasicParsing = $true; Body = ($body | ConvertTo-Json -Compress); Headers = @{} }
  if ($token) { $a.Headers = @{ Authorization = "Bearer $token" } }
  try { return [int](Invoke-WebRequest @a).StatusCode } catch { return [int]$_.Exception.Response.StatusCode }
}
# Plain pg_dump and pg_restore into an empty database, then every table compared. On copies: the site itself is only read.
function Restore-Check([string]$name) {
  $c = '-U metasheet -h 127.0.0.1 -p 55432'
  foreach ($d in 'src', 'dst') { Run "$bin\createdb.exe" "$c ${name}_$d"; Native 'createdb' }
  Run "$bin\pg_dump.exe" "$c -Fc -f $work\$name-site.dump ms"; Native 'pg_dump of the site'
  Run "$bin\pg_restore.exe" "$c -d ${name}_src $work\$name-site.dump"; Native 'pg_restore of the site'
  Run "$bin\psql.exe" "$c -d ${name}_src -q -v ON_ERROR_STOP=1 -f $repo\r94\restore-rows.sql"; Native 'synthetic attendance rows'
  Run "$bin\pg_dump.exe" "$c -Fc -f $work\$name.dump ${name}_src"; Native 'pg_dump'
  Run "$bin\pg_restore.exe" "$c -d ${name}_dst $work\$name.dump"; $code = $LASTEXITCODE
  foreach ($d in 'src', 'dst') { Run "$bin\psql.exe" "$c -d ${name}_$d -At -v ON_ERROR_STOP=1 -o $work\$name-$d.txt -f $repo\r94\digest.sql"; Native 'digest' }
  $a = @(Get-Content "$work\$name-src.txt"); $b = @(Get-Content "$work\$name-dst.txt")
  if ($a.Count -lt 500) { throw "only $($a.Count) tables were compared" }
  $different = @($a | Where-Object { $b -notcontains $_ } | ForEach-Object { $_.Split('|')[0].Replace('public.', '') } | Sort-Object)
  Write-Host "$name`: pg_restore exit $code, $($a.Count) tables, different: $($different -join ' ')"
  return @{ code = $code; different = ($different -join ' ') }
}
# The lines of START-HERE.txt with the paths and the port of this machine.
$usual = 'C:\Program Files\PostgreSQL\17' # the folder in the instructions, with a space in it: here a link, so that the lines run as they are written
if (!(Test-Path $usual)) { New-Item -ItemType Directory -Force (Split-Path $usual) | Out-Null; New-Item -ItemType Junction -Path $usual -Target (Split-Path $bin) | Out-Null }
if ("$(& "$usual\bin\pg_dump.exe" --version)" -notmatch '\) 17\.') { throw 'PostgreSQL 17 is not in the folder that the instructions name' }
function Here([string]$line) { return $line.Replace('<数据库地址>', '127.0.0.1').Replace('-p 5432 ', '-p 55432 ').Replace('C:\backup\', "$work\") }
# The PLM bridge as the runbook installs it: a task of SYSTEM, started from the site's own folder. There is no SQL Server behind it.
# The program file holds Chinese text without a byte order mark. A Chinese Windows reads it, this English runner
# cannot. Only while the task starts, the same text stands there with a mark; then the shipped bytes are back.
function With-Mark([scriptblock]$do) {
  $f = "$root\scripts\ops\bridge-agent-readonly.ps1"; $b = [IO.File]::ReadAllBytes($f)
  if ($b[0] -eq 0xEF) { throw 'the bridge program has a mark now: remove this step' }
  [IO.File]::WriteAllBytes($f, [byte[]](0xEF, 0xBB, 0xBF) + $b)
  try { & $do } finally { [IO.File]::WriteAllBytes($f, $b) }
}
function New-Bridge {
  $script:bridgeSecret = Hex; $dir = 'C:\ProgramData\MetaSheet\BridgeAgent'; New-Item -ItemType Directory -Force $dir | Out-Null
  $c = Get-Content "$root\scripts\ops\fixtures\bridge-agent-readonly\config.example.json" -Raw -Encoding UTF8 | ConvertFrom-Json
  $c.database.server = '127.0.0.1,1'; $c.database.database = 'nothing'; $c.database.connectTimeoutSec = 2
  [IO.File]::WriteAllText("$dir\config.json", ($c | ConvertTo-Json -Depth 9), (New-Object Text.UTF8Encoding($false)))
  foreach ($k in @{ SQL_USERNAME = 'nobody'; SQL_PASSWORD = (Hex); SHARED_SECRET = $script:bridgeSecret }.GetEnumerator()) { [Environment]::SetEnvironmentVariable("METASHEET_BRIDGE_$($k.Key)", $k.Value, 'Machine') }
  With-Mark { Run 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -File $root\scripts\ops\bridge-agent-readonly-scheduled-task.ps1 -Action Install -RootDir $root -StartAfterInstall"; Native 'bridge task' }
}
function Bridge-Version { $v = (Invoke-RestMethod -Uri 'http://127.0.0.1:19091/health' -Headers @{ 'X-MetaSheet-Bridge-Secret' = $script:bridgeSecret } -TimeoutSec 60).version; Write-Host "the bridge answers with version $v"; return $v }
function Backup-Ids {
  $dir = "$root\output\yida-backup"
  if (Test-Path $dir) { Get-ChildItem $dir -Directory | Select-Object -ExpandProperty Name }
}
function Elsewhere([string]$db, [string]$q) { $r = & "$bin\psql.exe" -U metasheet -h 127.0.0.1 -p 55432 -d $db -Atc $q; Native 'psql'; return $r }
# The backend is running and may write a row between the backup and the comparison, so a difference is given two more chances.
function Try-Restore([string]$line, [string]$again) {
  foreach ($i in 1..3) {
    Write-Host "`nPS> $line"; $shown = @(Captured $line); $code = $LASTEXITCODE
    if ($code -eq 0 -and @($shown | Where-Object { $_ -like '试恢复成功*' }).Count -eq 1) { break }
    if ($code -ne 1 -or !$again -or $i -eq 3) { throw "the trial restore ended with $code" }
    Typed $again
  }
  if ([int](Elsewhere 'postgres' "select count(*) from pg_database where datname = 'metasheet_restore_test'") -ne 0) { throw 'the trial left its database behind' }
}
$six = 'attendance_import_jobs attendance_import_legacy_execution_plan_chunks attendance_import_legacy_execution_plans attendance_import_legacy_terminal_responses attendance_result_operations attendance_scheduled_run_targets'

Step 'database'
$like = $case -eq 'r891-task' # as at the customer: Chinese locale, and an ordinary account owns the database and its schema
$account = if ($like) { 'ms_app' } else { 'metasheet' }
if ($like) { & "$bin\initdb.exe" -D C:\pgdata -U metasheet -A trust --encoding=UTF8 --locale-provider=libc '--locale=Chinese (Simplified)_China.936' | Out-Null }
else { & "$bin\initdb.exe" -D C:\pgdata -U metasheet -A trust -E UTF8 --locale=C | Out-Null }
Native 'initdb'
Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D','C:\pgdata','-l','C:\pgdata\server.log','-o','"-h 127.0.0.1 -p 55432"','start' -WindowStyle Hidden
foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 55432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'
if ($like) { & "$bin\psql.exe" -U metasheet -h 127.0.0.1 -p 55432 -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE ms_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE'; Native 'CREATE ROLE' }
& "$bin\psql.exe" -U metasheet -h 127.0.0.1 -p 55432 -d postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE postgres LOGIN SUPERUSER'; Native 'CREATE ROLE postgres'
& "$bin\createdb.exe" -U metasheet -h 127.0.0.1 -p 55432 -O $account ms; Native 'createdb'
if ($like) { Sql 'ALTER SCHEMA public OWNER TO ms_app' | Out-Null }

Step 'configuration'
New-Item -ItemType Directory -Force "$root\docker", "$data\import", "$data\attachments", $work | Out-Null
$first = if ($case -eq 'fresh') { 'C:\R94' } else { 'C:\old' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead((One $first 'metasheet-multitable-onprem-*.zip'))
$e = @($z.Entries | Where-Object { $_.FullName -like '*docker/app.env.multitable-onprem.template' })[0]
[IO.Compression.ZipFileExtensions]::ExtractToFile($e, $envFile); $z.Dispose()
function Hex { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return -join ($b | ForEach-Object { $_.ToString('x2') }) }
$set = @{ JWT_SECRET = Hex; ENCRYPTION_KEY = Hex; ENCRYPTION_SALT = Hex; POSTGRES_PASSWORD = Hex; POSTGRES_DB = 'ms'
  DATABASE_URL = "postgres://${account}@127.0.0.1:55432/ms?sslmode=disable"; ATTENDANCE_IMPORT_UPLOAD_DIR = 'C:/ms89-data/import'; ATTACHMENT_PATH = 'C:/ms89-data/attachments' }
$from92 = $case -in 'r92', 'r92-task', 'r93', 'r93-task', 'r93site' # and R93
$initial = if ($case -eq 'workbench') { 'r891' } elseif ($case -eq 'r93site') { 'r93' } else { $case }
$open = $initial -in 'r891', 'r91', 'r91-task', 'r92', 'r93'
$editSignIn = $open -and !$from92
$task = $case -like '*-task'
if ($from92 -and $open) { $set.AUTH_SELF_REGISTRATION_ENABLED = 'true'; $set.AUTH_TRUSTED_PROXY_COUNT = '2' }
$lines = Get-Content $envFile | ForEach-Object { $l = $_; foreach ($k in $set.Keys) { if ($l -match "^$k=") { $l = "$k=$($set[$k])" } }; $l }
[IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

$expect = @{ r89 = 537; r891 = 539; 'r891-off' = 539; 'r891-task' = 539; workbench = 552; r91 = 560; 'r91-task' = 560; r92 = 562; 'r92-task' = 562; r93 = 572; 'r93-task' = 572; r93site = 572 }
$want = 'true'
function Installed { return (Get-Content "$root\BUILD_PROVENANCE.json" -Raw | ConvertFrom-Json).gitCommit }
function Count { return [int](Sql 'select count(*) from kysely_migration') }
# An operator types or pastes one line at a time; every line below comes from START-HERE.txt or from what Plan printed.
function Typed([string]$line) { Write-Host "`nPS> $line"; $global:LASTEXITCODE = 0; Invoke-Expression $line; if ($LASTEXITCODE) { throw "failed with $LASTEXITCODE" } }
function Refused([string]$why, [string]$line) {
  $before = "$(Installed) $(Count)"
  Write-Host "`nPS> $line"; $out = @(Captured $line); $code = $LASTEXITCODE; $script:refusal = ($out -join '') -replace '\s+', ''
  if ($code -eq 0) { throw "was not refused: $why" }
  if ("$(Installed) $(Count)" -ne $before) { throw "something changed although it was refused: $why" }
  $said = @($out | Where-Object { $_ -match '[。：]' })
  if (!$said.Count) { throw "refused without a reason: $why" }
  Write-Host "OK refused, nothing changed ($why): $($said[0])"
}
$login = 'owner@example.com'; $secret = 'Aa1-' + (Hex)
# The packaged script for the first administrator, against the backend itself: this machine has no reverse proxy.
function New-Administrator {
  Push-Location $root
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\scripts\ops\multitable-onprem-bootstrap-admin.ps1" -RootDir $root -EnvFile $envFile -ApiBase "http://127.0.0.1:$port/api" -PsqlPath "$bin\psql.exe" -AdminEmail $login -AdminPassword $secret -AdminName 'Site Owner' | Out-Host
  Native 'bootstrap-admin'; Pop-Location
}
function Owner-Page {
  $body = @{ email = $login; password = $secret } | ConvertTo-Json -Compress
  $token = (Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/auth/login" -ContentType 'application/json' -Body $body -TimeoutSec 30).data.token
  try { return (Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/integration/yida-owner-send/initialization" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 30).data.status }
  catch { return "HTTP $([int]$_.Exception.Response.StatusCode)" }
}
function Anchors { return [int](Sql 'select count(*) from integration_yida_initialization_anchor') }
# The line of the instructions first, then the line that the script shows.
function Register([string]$line) {
  Step 'register the YiDa owner'
  $before = Owner-Page; Write-Host "page before: $before"; if ($before -ne 'HTTP 503') { throw 'unexpected answer before the registration' }
  $wrong = $line.Replace($login, 'nobody@example.com'); Refused 'an unknown account' $wrong
  Write-Host "`nPS> $line"; $shown = @(Captured $line); if ($LASTEXITCODE) { throw 'the look failed' }
  if ((Anchors) -ne 0) { throw 'the look wrote something' }
  $next = @($shown | Where-Object { $_ -match '^powershell\.exe .*Register-YidaOwner\.ps1 .* -Code [0-9a-f]{12}$' })
  if ($next.Count -ne 1) { throw 'the script did not show one next command' }
  Typed $next[0]
  if ((Anchors) -ne 1) { throw 'nothing was registered' }
  Typed $line; Typed $next[0]
  Refused 'another account' $wrong
  $after = Owner-Page; Write-Host "page after, without a restart: $after"; if ($after -ne 'ready') { throw 'the owner cannot use the page' }
  Write-Host 'OK the YiDa owner is registered'
}
if ($case -ne 'fresh') {
  $off = $case -eq 'r891-off'; $was = if ($off -or $from92) { 'true' } else { 'false' }; if ($off) { $want = 'false' }
  Step "install the old version, YiDa switches $was"
  $extra = @(); if ($was -eq 'false') { $extra = @('-NoYidaPush') }
  Install 'C:\old' $extra | Out-Null
  if ((Count) -ne $expect[$initial]) { throw 'unexpected old migration count' }
  Healthy; Switches $was; New-Administrator
  if ($case -eq 'workbench') {
    Step 'R89.1 to workbench-7366 with its own launcher and the R89.1 offline cache'
    if ((Installed) -cne '786ad0f144ca67bcc59a976eb72f40c49d581bb3') { throw 'unexpected R89.1 kit' }
    $env:COREPACK_HOME = 'C:\old\Offline\corepack-cache'
    $env:COREPACK_ENABLE_AUTO_PIN = '0'; $env:COREPACK_ENABLE_NETWORK = '0'; $env:npm_config_offline = 'true'
    Run 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -File C:\old\Prepare-Offline.ps1 -RootDir $root"; Native 'R89.1 offline cache'
    $pending = Install 'C:\workbench' @()
    if ($pending -ne ($expect.workbench - $expect.r891)) { throw "unexpected workbench plan: $pending" }
    if ((Installed) -cne 'a1104cfb6def4e2f5693572047a0c582ac2b567a' -or (Count) -ne $expect.workbench) { throw 'unexpected workbench commit or ledger' }
    $was = 'true' # The workbench launcher enables all seven switches by default.
    Healthy; Switches $was
    Write-Host "OK workbench $(Installed), $(Count) migrations"
  }
  if ($case -eq 'r93site') {
    Step 'R93 to the build of the branch ci/r93-windows-rehearsal-ten, with the R93 offline cache'
    if ((Installed) -cne 'efaa46e2b84c19e1a6725ac2385c8ac4d47f5e4a') { throw 'unexpected R93 kit' }
    $env:COREPACK_HOME = 'C:\old\Offline\corepack-cache'
    $env:COREPACK_ENABLE_AUTO_PIN = '0'; $env:COREPACK_ENABLE_NETWORK = '0'; $env:npm_config_offline = 'true'
    Run 'powershell.exe' "-NoProfile -ExecutionPolicy Bypass -File C:\old\Prepare-Offline.ps1 -RootDir $root"; Native 'R93 offline cache'
    $pending = Install 'C:\site' @(); if ($pending -ne 0) { throw "unexpected plan: $pending" }
    if ((Installed) -cne '4a7e85326fdc2cb5fc21743fd456def2cfb1936b' -or (Count) -ne 572) { throw 'unexpected commit or ledger of the site build' }
    $was = 'true' # This launcher enables all seven switches by default.
    Healthy; Switches $was
    Write-Host "OK site build $(Installed), $(Count) migrations"
  }
  $oldIds = @(Backup-Ids)
  if ($from92) {
    $old = if ($case -eq 'r93site') { '4a7e85326fdc2cb5fc21743fd456def2cfb1936b' } elseif ($case -like 'r93*') { 'efaa46e2b84c19e1a6725ac2385c8ac4d47f5e4a' } else { '2ca057ffd2ec33555ca8971bcc0b123911137e88' }
    if ((Installed) -cne $old) { throw 'unexpected R92 or R93 kit' }
    if ((Get-FileHash "$root\scripts\ops\Restore-Backup.ps1").Hash -ne (Get-FileHash 'C:\old\Restore-Backup.ps1').Hash) { throw 'unexpected R92 restore script' }
  }
  if ($case -eq 'r91') {
    Step 'before the upgrade a plain restore loses the rows of six attendance tables'
    $old = Restore-Check 'old'; if ($old.code -eq 0 -or $old.different -cne $six) { throw 'the old version does not show the fault, so the check after the upgrade proves nothing' }
  } elseif ($case -in 'r92', 'r93') {
    Step 'R92 and R93 already preserves the six attendance tables and can have an owner registered'
    $old = Restore-Check 'old'; if ($old.code -ne 0 -or $old.different) { throw 'a plain restore of R92 is not complete' }
    Push-Location 'C:\old'
    try { Register "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register-YidaOwner.ps1 -RootDir $root -EnvFile $envFile -Login $login" }
    finally { Pop-Location }
  }
  if ($case -in 'r891-task', 'r91', 'r92', 'r93') {
    # A database in use is not as small as the ones here. The restore script once stopped as soon as the existing database passed 682 MB,
    # so an unused file makes this one large: PostgreSQL counts every file in the folder of a database and never opens this one.
    $file = [IO.File]::Open("C:\pgdata\base\$(Sql "select oid from pg_database where datname = 'ms'")\zz_rehearsal", 'CreateNew'); $file.SetLength(900MB); $file.Close()
    $mb = [int](Sql "select pg_database_size('ms') / 1048576"); if ($mb -lt 900) { throw "the existing database has only $mb MB" }; Write-Host "OK the existing database now counts as $mb MB"
  }
  if ($case -eq 'r93-task') { Step 'this site also reads its PLM through the bridge program of the old version'; New-Bridge; if ((Bridge-Version) -ne '0.1.0') { throw 'unexpected old bridge' } }
  if ($task) { Step 'from now on the scheduled task MetaSheet-PM2 starts this site'; Stop-Backend; New-Task; Start-ByTask }
  if ($editSignIn) { [IO.File]::AppendAllText($envFile, "`nAUTH_SELF_REGISTRATION_ENABLED=true`nAUTH_TRUSTED_PROXY_COUNT=2`n") }
  Sql "create table rehearsal_rows as select table_name, (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'" | Out-Null

  Step 'START-HERE.txt, line by line'
  $cmd = @(Get-Content 'C:\R94\START-HERE.txt' -Encoding UTF8 | Where-Object { $_ -match '^(\(Get-FileHash|if \(\(Get-ScheduledTask|cd |& "|powershell\.exe )' })
  $back = @($cmd | Where-Object { $_ -match 'pg_dump\.exe|Restore-Backup\.ps1' }); $cmd = @($cmd | Where-Object { $back -notcontains $_ })
  if ($back.Count -ne 4 -or $back[0] -notlike '& "*pg_dump.exe"*\ms.dump ms' -or $back[1] -notlike '*-Backup *\ms.dump' -or $back[2] -notlike '& "*pg_dump.exe"*\ms-final.dump ms' -or $back[3] -notlike '*-Backup *\ms-final.dump -NewDatabase ms_restored') { throw 'START-HERE.txt does not show the four commands for the backup' }
  $bridge = @($cmd | Where-Object { $_ -like '*bridge-agent-readonly-scheduled-task.ps1*' }); $cmd = @($cmd | Where-Object { $bridge -notcontains $_ })
  if ($bridge.Count -ne 2 -or $bridge[0] -notlike '* -Action Stop' -or $bridge[1] -notlike '* -Action Start') { throw 'START-HERE.txt does not show the two commands for the PLM bridge' }
  if ($cmd.Count -ne 9) { throw "expected 9 other commands in START-HERE.txt, found $($cmd.Count)" }
  $window = $cmd[1]; if ($window -notlike 'if ((Get-ScheduledTask *') { throw 'the second command is not the one for scheduled tasks' }
  $restart = $cmd[2]; if ($restart -notlike '*attendance-onprem-start-pm2.ps1 -RootDir *') { throw 'the third command is not the restart' }
  $cmd = @($cmd[0]) + $cmd[3..8]
  $cmd[6] = $cmd[6].Replace('<负责人登录名>', $login)
  Set-Location 'C:\outer'; Write-Host "PS> $($cmd[0])"; $same = Invoke-Expression $cmd[0]; if ($same -isnot [bool] -or !$same) { throw 'the hash line does not say True' }; Write-Host 'True'
  Typed (Here $back[0]); Try-Restore (Here $back[1]) (Here $back[0]); Write-Host 'OK the backup was tried as START-HERE.txt says'
  if ($case -in 'r91', 'r92', 'r93') {
    # Both copies have synthetic rows in all six tables.
    [IO.File]::WriteAllText("$work\copy.env", "DATABASE_URL=postgres://metasheet@127.0.0.1:55432/old_src?sslmode=disable`n")
    Try-Restore (Here $back[1]).Replace($envFile, "$work\copy.env").Replace("$work\ms.dump", "$work\old.dump") ''; Write-Host 'OK the script keeps the rows of the six attendance tables'
  }
  if ($like) {
    Typed (Here $back[3]).Replace('ms-final.dump', 'ms.dump').Replace('ms_restored', 'ms_probe')
    $can = foreach ($d in 'ms', 'ms_probe') { & node "$repo\r94\fence.mjs" $root "postgres://ms_app@127.0.0.1:55432/${d}?sslmode=disable"; Native 'fence' }
    Write-Host "roles can be changed: on the site $($can[0]), in the restored database $($can[1])"; if ("$can" -ne 'yes yes') { throw 'the restored database is not as good as the site' }
  }
  Typed $cmd[1]; if ((Get-Location).Path -ne 'C:\R94') { throw 'not in the kit directory' }
  $planLine = if ($off) { "$($cmd[2]) -NoYidaPush" } else { $cmd[2] }
  $folder = '*cannotconfirmthePM2applicationenvironment*'; $signIn = '*AUTH_SELF_REGISTRATION_ENABLEDdiffers*attendance-onprem-start-pm2.ps1*'
  if ($task -and $editSignIn) {
    # Both causes at once: the first reason is the setting. Whoever restarts right there, in the wrong window, must not end in a dead end.
    Refused 'a window without the PM2 folder of the scheduled task, and sign-in settings that the running backend does not have yet' $planLine
    if ($script:refusal -notlike $signIn) { throw 'the reason does not name the setting and the next step' }
    Typed $restart; Wait-Healthy
  } elseif ($task) {
    Refused 'a window without the PM2 folder of the scheduled task' $planLine
    if ($script:refusal -notlike $folder) { throw 'the reason is not the one that START-HERE.txt names' }
  }
  Typed $window; if ([bool]$env:PM2_HOME -ne $task) { throw 'the line for scheduled tasks did not do what it says' }
  if ($editSignIn) {
    if ($task) {
      Refused 'the right window after a restart in the wrong one' $planLine
      if ($script:refusal -notlike $folder) { throw 'the reason is not the one that START-HERE.txt names' }
    } else {
      Refused 'sign-in settings that the running backend does not have yet' $planLine
      if ($script:refusal -notlike $signIn) { throw 'the reason does not name the setting and the next step' }
    }
    Typed $restart; Wait-Healthy
  }
  if ($case -eq 'r89') {
    Refused 'no plan yet' ($cmd[3] -replace '<[^>]*>', 'plan-00000000')
    $p = "$root\BUILD_PROVENANCE.json"; $keep = [IO.File]::ReadAllText($p)
    [IO.File]::WriteAllText($p, $keep.Replace('a933175fdd', '0123456789')); Refused 'unknown installed version' $planLine
    [IO.File]::WriteAllText($p, $keep.Replace('a933175fdd', '786ad0f144')); Refused 'the ledger is not the one of the installed version' $planLine
    [IO.File]::WriteAllText($p, $keep)
    Refused 'a failed plan leaves nothing to apply' ($cmd[3] -replace '<[^>]*>', 'plan-00000000')
  }
  $id = 'plan-[0-9a-f]{8}'
  if ($off) {
    Write-Host "`nPS> $($cmd[2])"; $shown = @(Captured $cmd[2]); if ($LASTEXITCODE) { throw 'plan failed' }
    $first = @($shown | Where-Object { $_ -match "^powershell\.exe .* -Step Apply -PlanId $id$" })[0]
  }
  Write-Host "`nPS> $planLine"; $shown = @(Captured $planLine); if ($LASTEXITCODE) { throw 'plan failed' }
  if ("$(Installed) $(Count)" -notmatch " $($expect[$case])$") { throw 'the plan changed the database' }
  $apply = @($shown | Where-Object { $_ -match "^powershell\.exe .* -Step Apply -PlanId $id$" })
  if ($apply.Count -ne 1 -or ($apply[0] -replace "$id$", '') -cne ($cmd[3] -replace '<[^>]*>', '')) { throw 'the command that Plan shows is not the one in START-HERE.txt' }
  if (!@($shown | Where-Object { $_ -like "*YiDa: seven switches will be set to $want on apply*" }).Count) { throw 'the YiDa choice was not passed on' }
  if ($case -eq 'r93site') {
    $state = Get-Content 'C:\R94\upgrade-state.json' -Raw -Encoding UTF8 | ConvertFrom-Json
    $plan = Get-Content $state.plan -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.from -cne '4a7e85326f' -or @($plan.migrations).Count -ne 1) { throw 'expected 1 pending migration from the site build' }
  }
  if ($case -eq 'workbench') {
    $state = Get-Content 'C:\R94\upgrade-state.json' -Raw -Encoding UTF8 | ConvertFrom-Json
    $plan = Get-Content $state.plan -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.from -cne 'a1104cfb6d' -or @($plan.migrations).Count -ne 21) { throw 'expected 21 pending migrations from workbench-7366' }
  }
  if ($case -eq 'r89') {
    Refused 'another plan' ($apply[0] -replace "$id$", 'plan-00000000')
    Refused 'other parameters at apply' ($apply[0] + ' -NoYidaPush')
    $p = (Get-Content 'C:\R94\upgrade-state.json' -Raw -Encoding UTF8 | ConvertFrom-Json).plan; $keep = [IO.File]::ReadAllText($p)
    $cut = $keep | ConvertFrom-Json; $cut.migrations = @($cut.migrations | Select-Object -Skip 1); [IO.File]::WriteAllText($p, ($cut | ConvertTo-Json -Compress)); Refused 'a changed plan file' $apply[0]
    [IO.File]::WriteAllText($p, $keep)
  }
  if ($off) { if (!$first -or $first -eq $apply[0]) { throw 'two plans show the same command' }; Refused 'the plan that a later one replaced' $first }
  if ($initial -eq 'r891') { Refused 'verify before the apply' $cmd[4] }
  if ($case -in 'r91-task', 'r92-task', 'r93-task') {
    # The upgrade on another day in a new window, without the line for scheduled tasks: it must stop before anything changes, and a new plan must do.
    Remove-Item Env:PM2_HOME; Refused 'the upgrade in a window without the PM2 folder of the scheduled task' $apply[0]
    if ($script:refusal -notlike $folder) { throw 'the reason is not the one that START-HERE.txt names' }
    Healthy; if ((Keeper) -ne 'task') { throw 'the backend no longer belongs to the scheduled task' }
    Typed $window; Refused 'the plan that this used up' $apply[0]
    Write-Host "`nPS> $planLine"; $shown = @(Captured $planLine); if ($LASTEXITCODE) { throw 'plan failed' }
    $apply = @($shown | Where-Object { $_ -match "^powershell\.exe .* -Step Apply -PlanId $id$" }); if ($apply.Count -ne 1) { throw 'the new plan shows no command' }
    Write-Host 'OK the line for scheduled tasks and a new plan are all that is needed'
  }
  Typed (Here $back[2]); Typed $apply[0]
  if ($case -eq 'r89') { Refused 'the same plan twice' $apply[0] }
  Typed $cmd[4]
  $created = @(Backup-Ids | Where-Object { $oldIds -notcontains $_ })
  if ($created.Count -ne [int]($was -ne $want)) { throw "unexpected number of new YiDa backups: $($created.Count)" }
  $id = $null
  if ($created.Count) { $id = $created[0]; Typed ($cmd[5] -replace '<ID>', $id) }
  if ($initial -eq 'r891') { Refused 'another upgrade from the same folder' $planLine }
  if ($case -in 'r92', 'r93') {
    Typed $cmd[6]
    if ((Anchors) -ne 1 -or (Owner-Page) -ne 'ready') { throw 'the existing R92 owner did not survive the upgrade' }
  } elseif (!$off) { Register $cmd[6] }
} else {
  Step 'R89-Windows.zh-CN.md, as written, for a new site'
  New-Item -ItemType Directory -Force 'C:\R89' | Out-Null
  Set-Location 'C:\R94'; . "$repo\r94\guide.ps1"
  $id = @(Get-ChildItem "$root\output\yida-backup" -Directory | Sort-Object LastWriteTime)[-1].Name
  $line = [IO.File]::ReadAllText("$repo\r94\guide-rollback.ps1").Replace($rollbackText, $id); if (!$line.Contains($id)) { throw 'the rollback block has changed' }
  Invoke-Expression $line
  New-Administrator
  $line = @(Get-Content "$repo\r94\R89-Windows.zh-CN.md" -Encoding UTF8 | Where-Object { $_ -match 'Register-YidaOwner\.ps1 -RootDir' })
  if ($line.Count -ne 1) { throw 'the guide does not show one registration command' }
  Register $line[0].Trim()
}
if ($task) {
  Step 'the upgrade leaves the backend with the scheduled task, and the task starts the new version by itself'
  if ((Keeper) -ne 'task') { throw 'the backend no longer belongs to the scheduled task' }
  Disable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Stop-Backend; Start-ByTask
  Typed $cmd[4]; if ($id) { Typed ($cmd[5] -replace '<ID>', $id) }
  Write-Host 'OK the scheduled task starts the new version, the kit and any new rollback ID still pass'
}
if ($case -eq 'r93-task') {
  Step 'the PLM bridge: the old program goes on until the two lines of START-HERE.txt'
  if ((Bridge-Version) -ne '0.1.0') { throw 'the instructions say that the old program is still running' }
  With-Mark { foreach ($line in $bridge) { Typed $line } }
  if ((Bridge-Version) -ne '0.2.0') { throw 'the bridge is not the new one' }; Write-Host 'OK the two lines replace the running bridge program with the new version'
}
Step 'independent checks'
Production
if ([IO.File]::ReadAllText("$root\scripts\ops\bridge-agent-readonly.ps1") -notlike "*version = '0.2.0'*") { throw 'the installed PLM bridge program is not the new one' }
# The two commands of ACCEPTANCE.txt, with this runner's loopback address.
$said = @([regex]::Matches([IO.File]::ReadAllText('C:\R94\ACCEPTANCE.txt', [Text.Encoding]::UTF8).Replace('<本机地址>', '127.0.0.1'), 'curl\.exe [!-~ ]*[!-~]') | ForEach-Object { $_.Value })
if ($said.Count -ne 2 -or $said[0] -notlike '*/api/auth/register' -or $said[1] -notlike '*/internal/cache') { throw "ACCEPTANCE.txt does not show the two commands: $($said -join ' | ')" }
Write-Host "`nPS> $($said[0])"; $shown = "$(Captured $said[0])"; if (($shown -like '*Self-registration is disabled*') -eq $open) { throw 'ACCEPTANCE.txt names another answer for self-registration' }
Write-Host "`nPS> $($said[1])"; $shown = "$(Captured $said[1])"; if ($shown -notlike '*Not available in production*') { throw 'ACCEPTANCE.txt names another answer for the mode' }
Write-Host 'OK the two commands of ACCEPTANCE.txt answer as it says'
$have = [int](Sql 'select count(*) from kysely_migration'); if ($have -ne 573) { throw "unexpected R94 migration count $have" }; Write-Host 'OK 573 migrations'
Healthy; Switches $want
if ((Get-FileHash "$root\scripts\ops\Restore-Backup.ps1").Hash -ne (Get-FileHash 'C:\R94\Restore-Backup.ps1').Hash) { throw 'installed restore script differs from the new kit' }
$manifest = Get-Content 'C:\R94\R94-migrations.json' -Raw -Encoding UTF8 | ConvertFrom-Json
$added = @($manifest.pendingFrom.'2ca057ffd2')
$ledger = @(Sql 'select name from kysely_migration')
$missing = @($added | Where-Object { $ledger -cnotcontains $_ })
if (!$added.Count -or $missing.Count) { throw "missing migrations since R92: $missing" }
if ([int](Sql "select count(*) from permissions where code = 'admin:yida-operate'") -ne 1) { throw 'missing admin:yida-operate' }
Write-Host "OK all $($added.Count) migrations since R92 and the YiDa operator permission are present"
$disabled = 'INTEGRATION_YIDA_OWNER_ROLE_ENABLED', 'INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED', 'COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED'
$text = Get-Content $envFile -Encoding UTF8
if ($from92) {
  $signIn = if ($open) { 'true' } else { 'false' }; $proxies = if ($open) { 2 } else { 1 }
  if ($text -cnotcontains "AUTH_SELF_REGISTRATION_ENABLED=$signIn" -or $text -cnotcontains "AUTH_TRUSTED_PROXY_COUNT=$proxies") { throw 'R92 sign-in settings changed' }
}
foreach ($key in $disabled) {
  if ($text -match "^\s*$key\s*=\s*[`"']?true[`"']?\s*(#.*)?$") { throw "installer enabled $key in app.env" }
}
$unexpected = node -e "const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8').replace(/^\uFEFF/,'')).find(x=>x.name==='metasheet-backend').pm2_env;for(const k of process.argv.slice(2)) if([a[k],a.env?.[k]].some(v=>String(v)==='true')) console.log(k)" "$work\pm2.json" $disabled
Native 'read PM2 defaults'
if ($unexpected) { throw "installer enabled $unexpected in PM2" }
Write-Host 'OK YiDa owner role, credential rotation and license enforcement are off'
if ((Installed) -ne $Commit) { throw 'installed commit differs' }; Write-Host "OK installed commit $Commit"
$on = node -e "const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8').replace(/^\uFEFF/,'')).find(x=>x.name==='metasheet-backend').pm2_env;console.log(Object.keys(a).filter(k=>/^[A-Z0-9_]+$/.test(k)&&/ENABLED|ENFORCE/.test(k)&&a[k]==='true').sort().join(' '))" "$work\pm2.json"
Write-Host "switches that are on in the running process: $on"
$new = @($on -split ' ' | Where-Object { $_ -match '^(STOCK_PREP_ASSISTANT_|STOCK_PREP_SANDBOX_|INTEGRATION_AUTOMATION_|INTEGRATION_CONNECTION_SHARING_|AUTOMATION_STEP_OUTPUTS_|MULTI_ORG_)' })
if ($new.Count) { throw "a new feature is on without being asked for: $new" }; Write-Host 'OK the features added since R89 are off'
if ($case -ne 'fresh') {
  $lost = Sql "select string_agg(table_name || ' ' || n, ', ') from rehearsal_rows r where table_name <> 'rehearsal_rows' and n > coalesce((xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint, 0)"
  if ($lost) { throw "fewer rows after the upgrade: $lost" }; Write-Host 'OK no table has fewer rows'
  $line = Here $back[3]; Write-Host "`nPS> $line"; $shown = @(Captured $line); if ($LASTEXITCODE) { throw "restoring the backup from before the upgrade ended with $LASTEXITCODE" }
  if (@($shown | Where-Object { $_ -like '恢复完成*ms_restored*' }).Count -ne 1) { throw 'the script does not say that it is done' }
  if ([int](Elsewhere 'ms_restored' 'select count(*) from kysely_migration') -ne $expect[$case]) { throw 'the restored database is not the one from before the upgrade' }
  $lost = Elsewhere 'ms_restored' "select string_agg(table_name || ' ' || n, ', ') from rehearsal_rows r where table_name <> 'rehearsal_rows' and n > coalesce((xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint, 0)"
  if ($lost) { throw "fewer rows in the restored database: $lost" }; Write-Host 'OK the backup from before the upgrade was restored next to the site, as section six says'
}
$token = (Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/auth/login" -ContentType 'application/json' -Body (@{ email = $login; password = $secret } | ConvertTo-Json -Compress) -TimeoutSec 30).data.token
$got = Api '/api/auth/register' @{ email = 'self@example.com'; password = $secret; name = 'Rehearsal Self' } ''
$wanted = if ($open) { 201 } else { 403 }; if ($got -ne $wanted) { throw "self-registration answered $got, not $wanted" }; Write-Host "OK self-registration answers $got"
$got = Api '/api/admin/users' @{ email = 'clerk@example.com'; password = $secret; name = 'Rehearsal Clerk' } $token
if ($got -notin 200, 201) { throw "creating an account answered $got" }
$clerk = Sql "select id from users where email = 'clerk@example.com'"
foreach ($act in 'assign', 'unassign') {
  $got = Api "/api/admin/users/$clerk/roles/$act" @{ roleId = 'attendance_employee' } $token; $held = [int](Sql "select count(*) from user_roles where user_id = '$clerk' and role_id = 'attendance_employee'")
  if ($got -ne 200 -or $held -ne [int]($act -eq 'assign')) { throw "roles/$act answered $got, rows $held" }
}
Write-Host 'OK the administrator can make an account, give it a role and take the role away'
if ($like) {
  Step 'a backup of the new version, tried in the same way'
  Typed (Here $back[0]); Try-Restore (Here $back[1]) (Here $back[0]); Write-Host 'OK a backup of the new version can be restored with the script'
  Step 'a plain restore of this kind of database, by the account of the site and by the administrator of the server'
  Sql 'drop table rehearsal_rows' | Out-Null
  Run "$bin\pg_dump.exe" "-h 127.0.0.1 -p 55432 -U metasheet -Fc -f $work\like.dump ms"; Native 'pg_dump'
  $answer = & node "$repo\r94\fence.mjs" $root 'postgres://ms_app@127.0.0.1:55432/ms?sslmode=disable'; Native 'fence'; Write-Host "the site itself: roles can be changed: $answer"
  if ($answer -ne 'yes') { throw 'this check does not agree with the role that was just given' }
  foreach ($who in 'ms_app', 'metasheet') {
    Run "$bin\createdb.exe" "-h 127.0.0.1 -p 55432 -U metasheet -O ms_app like_$who"; Native 'createdb'
    Run "$bin\pg_restore.exe" "-h 127.0.0.1 -p 55432 -U $who -d like_$who $work\like.dump"; $code = $LASTEXITCODE
    $answer = & node "$repo\r94\fence.mjs" $root "postgres://ms_app@127.0.0.1:55432/like_${who}?sslmode=disable"; Native 'fence'
    Write-Host "RESTORED BY ${who}: pg_restore exit $code, roles can be changed: $answer"
  }
}
if ($case -in 'r91', 'r92', 'r93', 'fresh') {
  Step 'after the upgrade a plain restore keeps everything'
  $new = Restore-Check 'new'; if ($new.code -ne 0 -or $new.different) { throw 'a plain restore is not complete' }; Write-Host 'OK a plain restore keeps every row of every table'
}
if ($task) {
  Step 'the server restarts, and PostgreSQL is ready later than the backend'
  function Sources { return @((Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/data-sources" -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 30).data.items).Count }
  function Plugins { try { return [int](Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/api/plugins" -TimeoutSec 10).StatusCode } catch { return [int]$_.Exception.Response.StatusCode } }
  $got = Api '/api/data-sources' @{ id = 'rehearsal-source'; name = 'Rehearsal source'; type = 'postgresql'; connection = @{ host = '127.0.0.1'; port = 55432; database = 'ms' }; credentials = @{ username = 'metasheet' } } $token
  if ($got -ne 201) { throw "creating a data source answered $got" }; $had = Sources; if ($had -lt 1) { throw 'the new data source is not in the list' }
  Disable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Stop-Backend
  Run "$bin\pg_ctl.exe" '-D C:\pgdata -m fast -w stop'; Native 'pg_ctl stop'
  Enable-ScheduledTask -TaskName 'MetaSheet-PM2' | Out-Null; Start-ScheduledTask -TaskName 'MetaSheet-PM2'
  foreach ($i in 1..60) { if (Up) { break }; Start-Sleep 2 }; if (!(Up)) { throw 'the backend does not even listen while PostgreSQL is away' }
  Start-Sleep 15; $got = Plugins; if ($got -ne 503) { throw "while PostgreSQL is away /api/plugins answers $got" }; Write-Host 'OK while PostgreSQL is away the backend waits and refuses work'
  Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D','C:\pgdata','-l','C:\pgdata\server.log','-o','"-h 127.0.0.1 -p 55432"','start' -WindowStyle Hidden
  foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 55432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'; $since = Get-Date
  foreach ($i in 1..90) { if ((Plugins) -eq 200) { break }; Start-Sleep 1 }; $seconds = [int]((Get-Date) - $since).TotalSeconds
  Healthy; Production; if ((Keeper) -ne 'task') { throw 'the backend does not belong to the scheduled task' }
  $token = (Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/auth/login" -ContentType 'application/json' -Body (@{ email = $login; password = $secret } | ConvertTo-Json -Compress) -TimeoutSec 30).data.token
  $now = Sources; if ($now -ne $had) { throw "$now of $had data sources after the restart" }
  Write-Host "OK the backend was complete again $seconds seconds after PostgreSQL, without any help, with all $had data sources"
}
if ([int](Sql 'select count(*) from integration_yida_delivery_ledger') -ne 0) { throw 'something was sent' }; Write-Host 'OK nothing was sent to YiDa'
Write-Host "`nREHEARSAL PASS $case -> R94"
