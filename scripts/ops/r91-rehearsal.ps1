# Temporary: install an old release on a disposable Windows runner, upgrade it to R91 and check the result. Synthetic data only.
param([Parameter(Mandatory=$true)][string]$From, [Parameter(Mandatory=$true)][string]$Commit)
$ErrorActionPreference = 'Stop'
$root = 'C:\ms89'; $data = 'C:\ms89-data'; $port = 8900; $work = 'C:\kit'
$envFile = "$root\docker\app.env"; $bin = Join-Path $env:MS_PG17_FIXTURE 'pgsql\bin'
$keys = 'OWNER_SEND','MULTI_TARGET','SHEET_SOURCE','CONNECTION_TEST','FORM_FIELDS_READ','SAVED_CONNECTIONS','SETUP_DRAFTS' | ForEach-Object { "INTEGRATION_YIDA_${_}_ENABLED" }
function Step([string]$t) { Write-Host "`n==== $t" }
function Native([string]$what) { if ($LASTEXITCODE -ne 0) { throw "$what failed with $LASTEXITCODE" } }
function Sql([string]$q) { $r = & "$bin\psql.exe" -U metasheet -h 127.0.0.1 -p 55432 -d ms -Atc $q; Native 'psql'; return $r }
function One([string]$dir, [string]$filter) { $f = @(Get-ChildItem $dir -Recurse -File -Filter $filter); if ($f.Count -ne 1) { throw "expected one $filter in $dir, found $($f.Count)" }; return $f[0].FullName }
function Install([string]$dir, [string[]]$extra) {
  $zip = One $dir 'metasheet-multitable-onprem-*.zip'; $boot = One $dir 'metasheet-multitable-onprem-*-deploy-bootstrap.ps1'
  foreach ($f in $zip, $boot) { $want = ((Get-Content "$f.sha256" -Raw).Trim() -split '\s+')[0]; if ((Get-FileHash $f -Algorithm SHA256).Hash -ne $want) { throw "checksum $f" } }
  $plan = "$work\plan-$([Guid]::NewGuid().ToString('N')).json"
  $a = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$boot,'-RootDir',$root,'-PackageArchive',$zip,'-EnvFile',$envFile,'-BackendPort',"$port",'-MigrationPlan',$plan) + $extra
  powershell.exe @a -PlanMigrations | Out-Host; Native 'plan'
  $p = Get-Content $plan -Raw -Encoding UTF8 | ConvertFrom-Json; Write-Host "PLAN pending $(@($p.migrations).Count)"
  powershell.exe @a | Out-Host; Native 'apply'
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
Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D','C:\pgdata','-l','C:\pg.log','-o','"-h 127.0.0.1 -p 55432"','start' -WindowStyle Hidden
foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 55432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'
& "$bin\createdb.exe" -U metasheet -h 127.0.0.1 -p 55432 ms; Native 'createdb'

Step 'configuration'
New-Item -ItemType Directory -Force "$root\docker", "$data\import", "$data\attachments", $work | Out-Null
$first = if ($From -eq 'fresh') { 'C:\new' } else { 'C:\old' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z = [IO.Compression.ZipFile]::OpenRead((One $first 'metasheet-multitable-onprem-*.zip'))
$e = @($z.Entries | Where-Object { $_.FullName -like '*docker/app.env.multitable-onprem.template' })[0]
[IO.Compression.ZipFileExtensions]::ExtractToFile($e, $envFile); $z.Dispose()
function Hex { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return -join ($b | ForEach-Object { $_.ToString('x2') }) }
$set = @{ JWT_SECRET = Hex; ENCRYPTION_KEY = Hex; ENCRYPTION_SALT = Hex; POSTGRES_PASSWORD = Hex; POSTGRES_DB = 'ms'
  DATABASE_URL = 'postgres://metasheet@127.0.0.1:55432/ms?sslmode=disable'; ATTENDANCE_IMPORT_UPLOAD_DIR = 'C:/ms89-data/import'; ATTACHMENT_PATH = 'C:/ms89-data/attachments' }
$lines = Get-Content $envFile | ForEach-Object { $l = $_; foreach ($k in $set.Keys) { if ($l -match "^$k=") { $l = "$k=$($set[$k])" } }; $l }
[IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

$expect = @{ r89 = 537; r891 = 539 }
if ($From -ne 'fresh') {
  Step "install $From with the YiDa switches off"
  Install 'C:\old' @('-NoYidaPush') | Out-Null
  if ([int](Sql 'select count(*) from kysely_migration') -ne $expect[$From]) { throw 'unexpected old migration count' }
  Healthy; Switches 'false'
  Sql "create table rehearsal_rows as select table_name, (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'" | Out-Null
}
Step 'install R91 with the defaults'
$ran = Install 'C:\new' @()
$have = [int](Sql 'select count(*) from kysely_migration'); Write-Host "migrations now $have, run by this step $ran"
if ($have -ne 560) { throw 'unexpected R91 migration count' }
if ($From -ne 'fresh' -and $ran -ne 560 - $expect[$From]) { throw 'unexpected number of migrations in the plan' }
Healthy; Switches 'true'
if ((Get-Content "$root\BUILD_PROVENANCE.json" -Raw | ConvertFrom-Json).gitCommit -ne $Commit) { throw 'installed commit differs' }
if ($From -ne 'fresh') {
  $lost = Sql "select string_agg(table_name || ' ' || n, ', ') from rehearsal_rows r where n > coalesce((xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint, 0) and table_name not in ('rehearsal_rows')"
  if ($lost) { throw "fewer rows after the upgrade: $lost" }; Write-Host 'OK no table has fewer rows'
  Step 'rehearse turning the switches back'
  $id = @(Get-ChildItem "$root\output\yida-backup" -Directory | Sort-Object LastWriteTime)[-1].Name
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\scripts\ops\attendance-onprem-start-pm2.ps1" -RootDir $root -EnvFile $envFile -RollbackYidaPush $id -DryRun | Out-Host; Native 'rollback dry run'
}
Step 'plan again'
$plan = "$work\again.json"; $zip = One 'C:\new' 'metasheet-multitable-onprem-*.zip'; $boot = One 'C:\new' 'metasheet-multitable-onprem-*-deploy-bootstrap.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -MigrationPlan $plan -PlanMigrations | Out-Host; Native 'second plan'
if (@((Get-Content $plan -Raw -Encoding UTF8 | ConvertFrom-Json).migrations).Count -ne 0) { throw 'migrations still pending' }
if ([int](Sql "select count(*) from integration_yida_delivery_ledger") -ne 0) { throw 'something was sent' }
Write-Host "`nREHEARSAL PASS $From -> R91"
