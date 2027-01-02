# For the disposable GitHub-hosted Windows VM only. No external connections or delivery.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('fresh','r94','r94-off')][string]$Route,
  [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:RUNNER_OS -cne 'Windows' -or $PSVersionTable.PSVersion.Major -ne 5 -or
    $env:CANDIDATE_SHA256 -cnotmatch '^[0-9a-f]{64}$' -or $env:CANDIDATE_COMMIT -cne $Commit) {
  throw 'Use only the GitHub-hosted Windows rehearsal job.'
}
if ($env:GH_TOKEN -or $env:GITHUB_TOKEN -or $env:DATABASE_URL -or $env:PM2_HOME) {
  throw 'Unexpected inherited connection or runner credentials.'
}
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Get-ChildItem Env: | Where-Object { $_.Name -match '^PG[A-Z_]+$' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$root = 'C:\ms89'
$work = 'C:\kit'
$kit = 'C:\R95'
$old = 'C:\old'
$envFile = "$root\docker\app.env"
$port = 8900
$localApi = "http://127.0.0.1:$port"
$bin = Join-Path $env:MS_PG17_FIXTURE 'pgsql\bin'
$off = $Route -eq 'r94-off'
$want = if ($off) { 'false' } else { 'true' }
$login = 'owner@example.com'
$oldCommit = '6319565d143b6f956375f1ff3e58d735c9ef2fd5'
$probe = Join-Path $PSScriptRoot 'r95-runtime-probe.mjs'
$oldManifest = Get-Content "$old\R94-migrations.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$newManifest = Get-Content "$kit\R95-migrations.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$first = if ($Route -eq 'fresh') { $kit } else { $old }
$ps = 'powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File'
$offline = 'Offline\corepack-cache'

function Step([string]$Title) { Write-Host "==== $Title" }
function Native([string]$Operation) {
  if ($LASTEXITCODE -ne 0) { throw "$Operation failed with exit code $LASTEXITCODE" }
}
function Unique-File([string]$Dir, [string]$Pattern) {
  $found = @(Get-ChildItem -LiteralPath $Dir -File -Filter $Pattern)
  if ($found.Count -ne 1) { throw "Expected one $Pattern" }
  return $found[0].FullName
}
function New-RandomValue {
  $b = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($b) } finally { $rng.Dispose() }
  return -join ($b | ForEach-Object { $_.ToString('x2') })
}
# Use a file, never a pipeline. PM2 can leave child processes holding pipe handles.
# The VM discards these files at exit. No command output, account values or logs are uploaded.
function Run-Local([string]$Name, [string]$Command, [switch]$Refuse, [switch]$Trial) {
  $out = Join-Path $work ([guid]::NewGuid().ToString('N') + '.log')
  $p = Start-Process 'cmd.exe' -ArgumentList "/d /s /c `"$Command > $out 2>&1`"" -WorkingDirectory (Get-Location).Path -NoNewWindow -PassThru
  $null = $p.Handle
  if (!$p.WaitForExit(1200000)) { throw "$Name timed out" }
  $code = $p.ExitCode
  $script:exitCode = $code
  $script:lastLog = [IO.File]::ReadAllText($out, [Text.Encoding]::UTF8)
  if ($Trial -and $code -eq 1) { return }
  if ($Refuse) {
    if (!$code) { throw "$Name should have been refused" }
    Write-Host "OK rejected $Name"
    return
  }
  if ($code -ne 0) {
    $marker = @([regex]::Matches($script:lastLog, '\b(?:[A-Z][A-Z_]+_(?:ERROR|FAILED|MISMATCH|DENIED|INVALID)|ERR_[A-Z_]+|EACCES|ENOENT|ECONNREFUSED)\b') | ForEach-Object { $_.Value } | Sort-Object -Unique)
    throw "$Name failed with exit code $code ($marker)"
  }
  Write-Host "OK $Name"
}
function Sql([string]$Query, [string]$Db = 'ms') {
  $answer = & "$bin\psql.exe" -X -w -qAt -v ON_ERROR_STOP=1 -U metasheet -h 127.0.0.1 -p 55432 -d $Db -c $Query
  Native 'local SQL'
  return $answer
}
function Check-Ledger($Manifest, [string]$Db = 'ms') {
  $have = @(Sql 'select name from kysely_migration' $Db)
  if ($have.Count -ne $Manifest.freshCount -or (Compare-Object -CaseSensitive -ReferenceObject @($Manifest.freshMigrations) -DifferenceObject $have)) {
    throw 'The installed migration ledger differs from the release manifest.'
  }
  Write-Host "OK all $($have.Count) migration names match"
}
function Check-Plan([string]$File, [string[]]$Names) {
  $plan = Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($plan.direction -ne 'up' -or $plan.version -ne 1 -or @($plan.migrations).Count -ne $Names.Count -or
      (Compare-Object -CaseSensitive -ReferenceObject $Names -DifferenceObject @($plan.migrations))) {
    throw 'The release manifest and the proposed migrations differ.'
  }
  Write-Host "OK pending migration set ($($Names.Count))"
}
function Check-Health {
  foreach ($path in '/health','/api/health','/api/plugins') {
    $response = Invoke-WebRequest -UseBasicParsing "$localApi$path" -TimeoutSec 30
    if ($response.StatusCode -ne 200) { throw "Health check failed for $path" }
  }
  Write-Host 'OK three health checks'
}
function Check-Installation([string]$Dir, $Manifest, [string]$Enabled) {
  $installed = Get-Content "$root\BUILD_PROVENANCE.json" -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($installed.gitCommit -cne $Manifest.gitCommit) { throw 'Wrong installed commit.' }
  Check-Ledger $Manifest
  Check-Health
  $tools = @(Get-ChildItem -LiteralPath $Dir -Directory -Filter 'R*-YiDa')
  if ($tools.Count -ne 1) { throw 'Missing or ambiguous companion.' }
  $tool = Join-Path $tools[0].FullName 'metasheet-r88-test-package.mjs'
  Run-Local 'companion files' "node $tool verify"
  $flags = if ($Enabled -eq 'false') { ' --no-yida-push' } else { '' }
  Run-Local 'companion check' "node $tool check $root $port --env-file $envFile$flags"
  $result = $script:lastLog | ConvertFrom-Json
  if (!$result.pm2.online -or !$result.packagedIndex -or $result.currentIndex -cne $result.packagedIndex -or
      $result.frozenCommit -cne $Manifest.gitCommit -or @($result.yidaPush.flags).Count -ne 7 -or
      $null -eq $result.yidaPush.willSet -or @($result.yidaPush.willSet).Count) { throw 'Companion check mismatch.' }
  $settings = Get-Content -LiteralPath $envFile -Encoding UTF8
  foreach ($name in 'OWNER_SEND','MULTI_TARGET','SHEET_SOURCE','CONNECTION_TEST','FORM_FIELDS_READ','SAVED_CONNECTIONS','SETUP_DRAFTS') {
    $k = 'INTEGRATION_YIDA_' + $name + '_ENABLED'
    if ($result.yidaPush.runningNow.$k -cne $Enabled -or @($settings -match "^$k=").Count -ne 1 -or $settings -cnotcontains "$k=$Enabled") {
      throw 'YiDa switches differ in config or PM2.'
    }
  }
  if ($settings -cnotcontains 'AUTH_SELF_REGISTRATION_ENABLED=false' -or $settings -cnotcontains 'AUTH_TRUSTED_PROXY_COUNT=1') {
    throw 'Unexpected registration or proxy settings.'
  }
  foreach ($k in 'INTEGRATION_YIDA_OWNER_ROLE_ENABLED','INTEGRATION_YIDA_CREDENTIAL_ROTATION_ENABLED','COMMERCIAL_LICENSE_ENFORCEMENT_ENABLED') {
    if ($settings -match "^\s*$k\s*=\s*[`"']?true[`"']?\s*(#.*)?$") { throw 'Unexpected optional switch.' }
  }
  if ([int](Sql 'select count(*) from integration_yida_delivery_ledger') -ne 0) { throw 'Unexpected delivery.' }
  Write-Host "OK installed commit, frontend bundle, switches ($Enabled) and empty delivery ledger"
}
function Install-Kit([string]$Dir, $Manifest) {
  $zip = Unique-File $Dir 'metasheet-multitable-onprem-*.zip'
  $boot = Unique-File $Dir 'metasheet-multitable-onprem-*-deploy-bootstrap.ps1'
  $env:COREPACK_HOME = Join-Path $Dir $offline
  $env:COREPACK_ENABLE_AUTO_PIN = '0'
  $env:COREPACK_ENABLE_NETWORK = '0'
  $env:npm_config_offline = 'true'
  Run-Local 'offline cache only' "$ps $Dir\Prepare-Offline.ps1 -RootDir $root"
  $plan = "$work\fresh.json"
  $call = "$ps $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -MigrationPlan $plan"
  Run-Local 'fresh install plan' "$call -PlanMigrations"
  Check-Plan $plan $Manifest.freshMigrations
  Run-Local 'fresh install apply' $call
  Check-Installation $Dir $Manifest 'true'
}
function Owner-Status {
  $body = @{ email = $login; password = $secret } | ConvertTo-Json -Compress
  $auth = Invoke-RestMethod -Method Post -Uri "$localApi/api/auth/login" -ContentType 'application/json' -Body $body -TimeoutSec 30
  if (!$auth.data.token) { throw 'Synthetic administrator login failed.' }
  $headers = @{ Authorization = 'Bearer ' + $auth.data.token }
  return (Invoke-RestMethod -Uri "$localApi/api/integration/yida-owner-send/initialization" -Headers $headers -TimeoutSec 30).data.status
}
function New-SyntheticOwner {
  Run-Local 'local administrator' "$ps $root\scripts\ops\multitable-onprem-bootstrap-admin.ps1 -RootDir $root -EnvFile $envFile -ApiBase $localApi/api -PsqlPath `"$bin\psql.exe`" -AdminEmail $login -AdminPassword $secret -AdminName SiteOwner"
  $register = "$ps $first\Register-YidaOwner.ps1 -RootDir $root -EnvFile $envFile -Login $login"
  Run-Local 'registration preview' $register
  $codes = @([regex]::Matches($script:lastLog, '(?m) -Code ([0-9a-f]{12})\s*$'))
  if ($codes.Count -ne 1 -or [int](Sql 'select count(*) from integration_yida_initialization_anchor') -ne 0) {
    throw 'Expected one preview and no registered owner.'
  }
  Run-Local 'local registration' "$register -Code $($codes[0].Groups[1].Value)"
  if ((Owner-Status) -cne 'ready') { throw 'The synthetic owner cannot open the page.' }
  Write-Host 'OK locally registered synthetic owner'
}
function Backup([string]$Name) {
  & "$bin\pg_dump.exe" -w -U postgres -h 127.0.0.1 -p 55432 -Fc -f "$work\$Name.dump" ms
  Native 'local backup'
  if (!(Get-Item -LiteralPath "$work\$Name.dump").Length) { throw 'Empty backup.' }
}
function Trial([string]$Name) {
  foreach ($attempt in 1..3) {
    Backup $Name
    Run-Local 'trial restore' "$restore -Backup $work\$Name.dump" -Trial
    if ([int](Sql "select count(*) from pg_database where datname = 'metasheet_restore_test'" 'postgres')) { throw 'Trial left a database behind.' }
    if ($script:exitCode -eq 0) { return }
    # A background job can add a row between dump and comparison. Retry with a new dump only on mismatch.
    Write-Host "Trial comparison differed in attempt $attempt"
  }
  throw 'Backup trial could not reproduce the live database.'
}
function Check-Rows([string]$Db) {
  $missing = Sql "select count(*) from r95_rehearsal_rows where n > coalesce((xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint, 0)" $Db
  if ([int]$missing -ne 0) { throw 'At least one pre-upgrade table lost rows.' }
  if ((Sql 'select md5(row_to_json(a)::text) from integration_yida_initialization_anchor a' $Db) -cne $anchor) {
    throw 'The registered synthetic owner changed.'
  }
  Write-Host 'OK no pre-upgrade table lost rows, registered owner preserved'
}

Step 'check candidate archive, baseline and host isolation'
foreach ($path in $root,$work,'C:\pgdata','C:\ms89-data') {
  if (Test-Path -LiteralPath $path) { throw 'Expected an empty disposable runner.' }
}
if (Get-NetTCPConnection -State Listen -LocalPort 55432,8900 -ErrorAction SilentlyContinue) { throw 'A fixture port is already occupied.' }
$archive = @(Get-ChildItem -LiteralPath 'C:\inspect' -Directory)
if ($archive.Count -ne 1) { throw 'Unexpected inner application ZIP layout.' }
$archive = $archive[0].FullName
& node $probe archive $archive $root $kit $old $Commit
Native 'archive and migration inventory'
if ($oldManifest.gitCommit -cne $oldCommit -or $oldManifest.freshCount -ne 573) { throw 'Wrong R94 baseline.' }
$next = @($newManifest.pendingFrom.'6319565d14')

Step 'start disposable PostgreSQL 17 on loopback'
& "$bin\initdb.exe" -D C:\pgdata -U metasheet -A trust -E UTF8 --locale=C | Out-Null
Native 'initdb'
$server = Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D','C:\pgdata','-l','C:\pgdata\server.log','-o','"-h 127.0.0.1 -p 55432"','-w','start' -WindowStyle Hidden -PassThru
$null = $server.Handle
if (!$server.WaitForExit(90000) -or $server.ExitCode -ne 0) { throw 'Local PG17 start failed.' }
try {
  Sql 'CREATE ROLE postgres LOGIN SUPERUSER' 'postgres' | Out-Null
  & "$bin\createdb.exe" -w -U metasheet -h 127.0.0.1 -p 55432 -O metasheet ms
  Native 'createdb'
  if ((Sql 'show server_version_num') -ne '170012') { throw 'Unexpected PostgreSQL version.' }

  Step 'configure offline synthetic data and a local-only database'
  New-Item -ItemType Directory -Path "$root\docker",'C:\ms89-data\import','C:\ms89-data\attachments',$work -Force | Out-Null
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zipReader = [IO.Compression.ZipFile]::OpenRead((Unique-File $first 'metasheet-multitable-onprem-*.zip'))
  try {
    $entries = @($zipReader.Entries | Where-Object { $_.FullName -like '*docker/app.env.multitable-onprem.template' })
    if ($entries.Count -ne 1) { throw 'Expected exactly one environment template.' }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $envFile)
  } finally { $zipReader.Dispose() }
  $set = @{
    JWT_SECRET = New-RandomValue
    ENCRYPTION_KEY = New-RandomValue
    ENCRYPTION_SALT = New-RandomValue
    POSTGRES_PASSWORD = New-RandomValue
    POSTGRES_DB = 'ms'
    DATABASE_URL = 'postgres://metasheet@127.0.0.1:55432/ms?sslmode=disable'
    ATTENDANCE_IMPORT_UPLOAD_DIR = 'C:/ms89-data/import'
    ATTACHMENT_PATH = 'C:/ms89-data/attachments'
  }
  $secret = 'Aa1-' + (New-RandomValue)
  foreach ($hidden in $set.JWT_SECRET,$set.ENCRYPTION_KEY,$set.ENCRYPTION_SALT,$set.POSTGRES_PASSWORD,$secret) {
    Write-Host "::add-mask::$hidden"
  }
  $lines = @(Get-Content -LiteralPath $envFile -Encoding UTF8 | ForEach-Object {
    $line = $_
    foreach ($key in $set.Keys) { if ($line -match "^$key=") { $line = "$key=$($set[$key])" } }
    $line
  })
  foreach ($key in $set.Keys) {
    if (@($lines -match "^$key=").Count -ne 1 -or $lines -cnotcontains "$key=$($set[$key])") { throw 'Unexpected settings template.' }
  }
  [IO.File]::WriteAllText($envFile, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))
  $restore = "$ps $kit\Restore-Backup.ps1 -EnvFile $envFile -PgBin `"$bin`""
  $initial = if ($Route -eq 'fresh') { $newManifest } else { $oldManifest }
  Install-Kit $first $initial
  New-SyntheticOwner

  if ($Route -ne 'fresh') {
    Step 'trial restore of R94 and plan a direct R94 upgrade'
    $anchor = Sql 'select md5(row_to_json(a)::text) from integration_yida_initialization_anchor a'
    if ($anchor -cnotmatch '^[0-9a-f]{32}$') { throw 'Expected one R94 registration.' }
    Sql "create table r95_rehearsal_rows as select table_name, (xpath('/row/c/text()', query_to_xml('select count(*) as c from public.' || quote_ident(table_name), false, true, '')))[1]::text::bigint as n from information_schema.tables where table_schema='public' and table_type='BASE TABLE'" | Out-Null
    Trial 'before'
    $upgrade = "$ps $kit\Upgrade-Offline.ps1"
    $choice = if ($off) { ' -NoYidaPush' } else { '' }
    Run-Local 'upgrade plan' "$upgrade -Step Plan -RootDir $root -EnvFile $envFile$choice"
    $state = Get-Content "$kit\upgrade-state.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.from -cne '6319565d14' -or $state.id -cnotmatch '^plan-[0-9a-f]{8}$' -or
        $state.noYidaPush -ne $off -or !$script:lastLog.Contains("-Step Apply -PlanId $($state.id)")) {
      throw 'Unexpected baseline, choice or apply command.'
    }
    Check-Plan $state.plan $next
    Check-Installation $old $oldManifest 'true'
    $apply = "$upgrade -Step Apply -PlanId $($state.id)"
    Run-Local 'verify before apply' "$upgrade -Step Verify" -Refuse
    Backup 'final'
    Run-Local 'upgrade apply' $apply
    Run-Local 'already used apply' $apply -Refuse
    Run-Local 'upgrade verify and zero pending migrations' "$upgrade -Step Verify"
    Check-Installation $kit $newManifest $want
    Check-Rows 'ms'
    if (!$off -and (Owner-Status) -cne 'ready') { throw 'R94 owner no longer recognized.' }

    Step 'restore the pre-upgrade backup next to the upgraded database'
    Run-Local 'restore R94 backup to a new database' "$restore -Backup $work\final.dump -NewDatabase ms_restored"
    Check-Ledger $oldManifest 'ms_restored'
    Check-Rows 'ms_restored'
    Check-Ledger $newManifest
  }

  Step 'exercise the installed inventory and readback modules and trial restore R95'
  if ([int](Sql "select count(*) from information_schema.tables where table_schema='public' and table_name in ('integration_stock_prep_inventory_snapshot','integration_stock_prep_default_warehouse')") -ne 2) {
    throw 'Stock preparation tables missing.'
  }
  if ([int](Sql "select count(*) from permissions where code='admin:yida-operate'") -ne 1) { throw 'Missing YiDa permission.' }
  if ([int](Sql 'select count(*) from integration_yida_delivery_ledger') -ne 0) { throw 'Unexpected delivery.' }
  & node $probe installed $archive $root $kit $old $Commit
  Native 'installed runtime smoke'
  Trial 'candidate'
  Check-Health
  $evidence = [ordered]@{
    route = $Route
    candidate = $Commit
    outerSha256 = $env:CANDIDATE_SHA256
    source = if ($Route -eq 'fresh') { 'empty' } else { $oldCommit }
    sourceMigrations = if ($Route -eq 'fresh') { 0 } else { $oldManifest.freshCount }
    targetMigrations = $newManifest.freshCount
    ownerPreservedAndR94Restored = if ($Route -eq 'fresh') { $null } else { $true }
    candidateTrialRestore = $true
    stockExpiryAndReadbackFixtures = $true
    yidaSwitches = $want
    deliveryRows = 0
    result = 'PASS'
  }
  $evidence | ConvertTo-Json | Set-Content -LiteralPath 'C:\r95assets\evidence.json' -Encoding UTF8
  Write-Host "REHEARSAL PASS $Route -> R95 ($($newManifest.freshCount) migrations)"
} finally {
  try { & pm2.cmd kill *> $null } catch { }
  $global:LASTEXITCODE = 0
  & "$bin\pg_ctl.exe" -D C:\pgdata -m fast -w stop | Out-Null
}
exit 0
