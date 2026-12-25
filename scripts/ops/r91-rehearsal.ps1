# Temporary: install an old release on a disposable Windows runner, upgrade it to R91 and check the result. Synthetic data only.
param([Parameter(Mandatory=$true)][string]$From, [Parameter(Mandatory=$true)][string]$Commit)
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

Step 'database'
& "$bin\initdb.exe" -D C:\pgdata -U metasheet -A trust -E UTF8 --locale=C | Out-Null; Native 'initdb'
Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D','C:\pgdata','-l','C:\pgdata\server.log','-o','"-h 127.0.0.1 -p 55432"','start' -WindowStyle Hidden
foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 55432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'
& "$bin\createdb.exe" -U metasheet -h 127.0.0.1 -p 55432 ms; Native 'createdb'

Step 'configuration'
New-Item -ItemType Directory -Force "$root\docker", "$data\import", "$data\attachments", $work | Out-Null
$first = if ($case -eq 'fresh') { 'C:\R91' } else { 'C:\old' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead((One $first 'metasheet-multitable-onprem-*.zip'))
$e = @($z.Entries | Where-Object { $_.FullName -like '*docker/app.env.multitable-onprem.template' })[0]
[IO.Compression.ZipFileExtensions]::ExtractToFile($e, $envFile); $z.Dispose()
function Hex { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return -join ($b | ForEach-Object { $_.ToString('x2') }) }
$set = @{ JWT_SECRET = Hex; ENCRYPTION_KEY = Hex; ENCRYPTION_SALT = Hex; POSTGRES_PASSWORD = Hex; POSTGRES_DB = 'ms'
  DATABASE_URL = 'postgres://metasheet@127.0.0.1:55432/ms?sslmode=disable'; ATTENDANCE_IMPORT_UPLOAD_DIR = 'C:/ms89-data/import'; ATTACHMENT_PATH = 'C:/ms89-data/attachments' }
$lines = Get-Content $envFile | ForEach-Object { $l = $_; foreach ($k in $set.Keys) { if ($l -match "^$k=") { $l = "$k=$($set[$k])" } }; $l }
[IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

$expect = @{ r89 = 537; r891 = 539; 'r891-off' = 539 }
$want = 'true'
function Installed { return (Get-Content "$root\BUILD_PROVENANCE.json" -Raw | ConvertFrom-Json).gitCommit }
function Count { return [int](Sql 'select count(*) from kysely_migration') }
# An operator types or pastes one line at a time; every line below comes from START-HERE.txt or from what Plan printed.
function Typed([string]$line) { Write-Host "`nPS> $line"; $global:LASTEXITCODE = 0; Invoke-Expression $line; if ($LASTEXITCODE) { throw "failed with $LASTEXITCODE" } }
function Refused([string]$why, [string]$line) {
  $before = "$(Installed) $(Count)"
  Write-Host "`nPS> $line"; $out = @(Captured $line); $code = $LASTEXITCODE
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
  $off = $case -eq 'r891-off'; $was = if ($off) { 'true' } else { 'false' }; if ($off) { $want = 'false' }
  Step "install the old version, YiDa switches $was"
  $extra = @(); if (!$off) { $extra = @('-NoYidaPush') }
  Install 'C:\old' $extra | Out-Null
  if ((Count) -ne $expect[$case]) { throw 'unexpected old migration count' }
  Healthy; Switches $was; New-Administrator
  Sql "create table rehearsal_rows as select table_name, (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'" | Out-Null

  Step 'START-HERE.txt, line by line'
  $cmd = @(Get-Content 'C:\R91\START-HERE.txt' -Encoding UTF8 | Where-Object { $_ -match '^(\(Get-FileHash|cd |powershell\.exe )' })
  if ($cmd.Count -ne 7) { throw "expected 7 commands in START-HERE.txt, found $($cmd.Count)" }
  Set-Location 'C:\outer'; Write-Host "PS> $($cmd[0])"; $same = Invoke-Expression $cmd[0]; if ($same -isnot [bool] -or !$same) { throw 'the hash line does not say True' }; Write-Host 'True'
  Typed $cmd[1]; if ((Get-Location).Path -ne 'C:\R91') { throw 'not in the kit directory' }
  $planLine = if ($off) { "$($cmd[2]) -NoYidaPush" } else { $cmd[2] }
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
  if ($case -eq 'r89') {
    Refused 'another plan' ($apply[0] -replace "$id$", 'plan-00000000')
    Refused 'other parameters at apply' ($apply[0] + ' -NoYidaPush')
    $p = (Get-Content 'C:\R91\upgrade-state.json' -Raw -Encoding UTF8 | ConvertFrom-Json).plan; $keep = [IO.File]::ReadAllText($p)
    $cut = $keep | ConvertFrom-Json; $cut.migrations = @($cut.migrations | Select-Object -Skip 1); [IO.File]::WriteAllText($p, ($cut | ConvertTo-Json -Compress)); Refused 'a changed plan file' $apply[0]
    [IO.File]::WriteAllText($p, $keep)
  }
  if ($off) { if (!$first -or $first -eq $apply[0]) { throw 'two plans show the same command' }; Refused 'the plan that a later one replaced' $first }
  if ($case -eq 'r891') { Refused 'verify before the apply' $cmd[4] }
  Typed $apply[0]
  if ($case -eq 'r89') { Refused 'the same plan twice' $apply[0] }
  Typed $cmd[4]
  $id = @(Get-ChildItem "$root\output\yida-backup" -Directory | Sort-Object LastWriteTime)[-1].Name
  Typed ($cmd[5] -replace '<ID>', $id)
  if ($case -eq 'r891') { Refused 'another upgrade from the same folder' $planLine }
  if (!$off) { Register $cmd[6] }
} else {
  Step 'R89-Windows.zh-CN.md, as written, for a new site'
  New-Item -ItemType Directory -Force 'C:\R89' | Out-Null
  Set-Location 'C:\R91'; . "$repo\r91\guide.ps1"
  $id = @(Get-ChildItem "$root\output\yida-backup" -Directory | Sort-Object LastWriteTime)[-1].Name
  $line = [IO.File]::ReadAllText("$repo\r91\guide-rollback.ps1").Replace($rollbackText, $id); if (!$line.Contains($id)) { throw 'the rollback block has changed' }
  Invoke-Expression $line
  New-Administrator
  $line = @(Get-Content "$repo\r91\R89-Windows.zh-CN.md" -Encoding UTF8 | Where-Object { $_ -match 'Register-YidaOwner\.ps1 -RootDir' })
  if ($line.Count -ne 1) { throw 'the guide does not show one registration command' }
  Register $line[0].Trim()
}
Step 'independent checks'
$have = [int](Sql 'select count(*) from kysely_migration'); if ($have -ne 560) { throw "unexpected R91 migration count $have" }; Write-Host 'OK 560 migrations'
Healthy; Switches $want
if ((Installed) -ne $Commit) { throw 'installed commit differs' }; Write-Host "OK installed commit $Commit"
$on = node -e "const a=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8').replace(/^\uFEFF/,'')).find(x=>x.name==='metasheet-backend').pm2_env;console.log(Object.keys(a).filter(k=>/^[A-Z0-9_]+$/.test(k)&&/ENABLED|ENFORCE/.test(k)&&a[k]==='true').sort().join(' '))" "$work\pm2.json"
Write-Host "switches that are on in the running process: $on"
$new = @($on -split ' ' | Where-Object { $_ -match '^(STOCK_PREP_ASSISTANT_|STOCK_PREP_SANDBOX_|INTEGRATION_AUTOMATION_|INTEGRATION_CONNECTION_SHARING_|AUTOMATION_STEP_OUTPUTS_|MULTI_ORG_)' })
if ($new.Count) { throw "a new feature is on without being asked for: $new" }; Write-Host 'OK the features added since R89 are off'
if ($case -ne 'fresh') {
  $lost = Sql "select string_agg(table_name || ' ' || n, ', ') from rehearsal_rows r where table_name <> 'rehearsal_rows' and n > coalesce((xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint, 0)"
  if ($lost) { throw "fewer rows after the upgrade: $lost" }; Write-Host 'OK no table has fewer rows'
}
if ([int](Sql 'select count(*) from integration_yida_delivery_ledger') -ne 0) { throw 'something was sent' }; Write-Host 'OK nothing was sent to YiDa'
Write-Host "`nREHEARSAL PASS $case -> R91"
