#requires -Version 5.1
# Run only on a disposable, GitHub-hosted Windows x64 runner. Dependencies and
# both release archives must already be local. The OS-level disconnect is real.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$AppRoot,
  [Parameter(Mandatory)][string]$PackageA,
  [Parameter(Mandatory)][string]$PackageB,
  [Parameter(Mandatory)][string]$FixtureRoot,
  [string]$NginxExe,
  [ValidateRange(1024,65535)][int]$BackendPort = 38900,
  [string]$EvidenceFile,
  [ValidateSet('source','target')][string]$RecoveryPhase,
  [string]$BackupRoot
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    [Environment]::OSVersion.Platform -ne 'Win32NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  throw 'This preparation is restricted to a disposable GitHub-hosted Windows x64 runner.'
}
$AppRoot=(Resolve-Path -LiteralPath $AppRoot).Path
$PackageA=(Resolve-Path -LiteralPath $PackageA).Path
$PackageB=(Resolve-Path -LiteralPath $PackageB).Path
$null=New-Item -ItemType Directory -Force -Path $FixtureRoot
$FixtureRoot=(Resolve-Path -LiteralPath $FixtureRoot).Path
if (!$EvidenceFile) { $EvidenceFile=Join-Path $FixtureRoot 'acceptance-windows.json' }
$evidenceDir=Split-Path -Parent ([IO.Path]::GetFullPath($EvidenceFile))
$null=New-Item -ItemType Directory -Force -Path $evidenceDir
if ($RecoveryPhase) {
  if (!$BackupRoot -or $PackageA -ne $PackageB) { throw 'Recovery requires one immutable kit and a local backup directory.' }
  $BackupRoot=[IO.Path]::GetFullPath($BackupRoot)
  if ($RecoveryPhase -eq 'source') { [void][IO.Directory]::CreateDirectory($BackupRoot) }
  if (!(Test-Path -LiteralPath $BackupRoot -PathType Container)) { throw 'Recovery bundle directory is missing.' }
  . (Join-Path $PSScriptRoot 'elearning-silo-dr-state.ps1')
  . (Join-Path $PSScriptRoot 'elearning-silo-dr-host.ps1')
}
$trace=Join-Path $FixtureRoot 'operator-private.log'
$utf8=[Text.UTF8Encoding]::new($false)
$envFile=Join-Path $AppRoot 'docker/app.env'
if ((Test-Path -LiteralPath $envFile) -or (Test-Path -LiteralPath (Join-Path $AppRoot 'app.env'))) {
  throw 'Use a pristine CI application root.'
}

function Write-Phase([string]$Name) { Write-Host ("Windows acceptance: " + $Name) }
function Write-UatDiagnosis([string]$Raw) {
  $tail=$Raw -replace '\x1b\[[0-9;]*m',''
  foreach ($entry in [regex]::Matches($tail,'(?m)^\s*(?:SILO_UAT_(?:CHECK_OFFLINE|READ_[AB]|INSTALL_A|VERIFY_A|UPLOAD_AND_PLAY|EDGE_[AB]|UPGRADE_B|PLAY_B|REINSTALL)|SILO_UAT_(?:CHILD_EXIT|GATE_LINE)=-?\d{1,10}|SILO_UAT_EXCEPTION=[a-zA-Z]{1,55}Exception)\s*$|(?:=== Step [1-8]/8)')) {
    Write-Host ('QA ' + $entry.Value.Trim())
  }
  $ops=Split-Path $PSScriptRoot -Parent
  # Lookup labels and literal throws in the source tree. A trace can contain
  # credentials, URLs or paths; only matching, checked-in source is emitted.
  foreach ($file in @((Join-Path $ops 'install-elearning-silo.ps1'),(Join-Path $ops 'multitable-onprem-package-upgrade-inplace.ps1'),(Join-Path $PSScriptRoot 'elearning-offline-media.windows.tests.ps1'))) {
    $name=[IO.Path]::GetFileName($file)
    foreach ($item in (Select-String -LiteralPath $file -Pattern 'throw ''([^''\r\n]{12,})''' -AllMatches)) {
      foreach ($entry in $item.Matches) {
        $phrase=$entry.Groups[1].Value
        if ($tail.IndexOf($phrase.Substring(0,[Math]::Min(43,$phrase.Length)),[StringComparison]::OrdinalIgnoreCase) -ge 0) {
          Write-Host ("QA source {0}:{1} {2}" -f $name,$item.LineNumber,$phrase)
        }
      }
    }
  }
  $pattern='(?:install-elearning-silo|multitable-onprem-package-upgrade-inplace|elearning-offline-media\.windows\.tests)\.ps1:\d{1,5}|\b(?:UnauthorizedAccessException|IOException|MethodInvocationException|FileNotFoundException|DirectoryNotFoundException|PathTooLongException|ParameterBindingException|MissingMethodException|InvalidOperationException|CryptographicException|NativeCommandError|CommandNotFoundException)\b|\b(?:ERR_ASSERTION|ERR_MODULE_NOT_FOUND|ERR_DLOPEN_FAILED|ECONNREFUSED|ENOENT|EACCES|EPERM|ENOSPC)\b'
  $matchesFound=@([regex]::Matches($tail,$pattern) | ForEach-Object { $_.Value } | Select-Object -Unique)
  foreach ($entry in $matchesFound) { Write-Host ('QA error '+$entry) }
  # Stock upgrader's public reason codes appear alongside operator values.
  # Intersect with the literal codes that actually exist in its source.
  $upgrader=[IO.File]::ReadAllText((Join-Path $ops 'multitable-onprem-package-upgrade-inplace.ps1'))
  foreach ($code in @([regex]::Matches($tail,'\b(?:PM2|PLUGIN|WEB_DIST|UPGRADE|PACKAGE|MIGRATE|BACKEND|RESTORE|COPY|HEALTHCHECK|ENV_FILE|MAINTENANCE)_[A-Z0-9_]{3,60}\b') | ForEach-Object { $_.Value } | Select-Object -Unique)) {
    if ($code -ne 'PM2_HOME' -and $upgrader.Contains($code)) { Write-Host ('QA upgrader '+$code) }
  }
  foreach ($entry in [regex]::Matches($tail,'(?im)^\s*(?:backend health:\s+(?:OK|FAILED)|plugin loaded:\s+(?:OK|NOT CONFIRMED)|health:\s+(?:OK|FAILED)|maintenance gate:\s+(?:WIRED|NOT_WIRED)|migration exit:\s+\d{1,3})')) { Write-Host ('QA '+$entry.Value.Trim()) }
}
function Write-UatState {
  $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
  foreach ($item in @('installation.json','initialized','data/.minio.sys/format.json')) {
    Write-Host ("QA media {0}={1}" -f $item,(Test-Path -LiteralPath (Join-Path $state $item)))
  }
  $task=Get-ScheduledTask -TaskName 'MetaSheet-Elearning-Silo' -ErrorAction SilentlyContinue
  if ($task) {
    $info=Get-ScheduledTaskInfo -InputObject $task
    Write-Host ("QA Silo task {0} result={1}" -f $task.State,[int64]$info.LastTaskResult)
  }
  $maint=Test-Path -LiteralPath (Join-Path $AppRoot 'output/maintenance.flag')
  $logs=@(Get-ChildItem -LiteralPath (Join-Path $AppRoot 'output/logs') -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^metasheet-backend\.out(-\d+)?\.log$' } | Sort-Object LastWriteTimeUtc -Descending)
  $latest=''
  if ($logs) { $latest=(Get-Content -LiteralPath $logs[0].FullName -Tail 800 -ErrorAction SilentlyContinue) -join "`n" }
  Write-Host ("QA maintenance={0} backendLogs={1} timestamped={2} integrationPluginLoaded={3}" -f $maint,$logs.Count,($latest -match '(?m)^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?: '),($latest -match 'Plugin loaded: plugin-integration-core\b'))
}
function Run-Local([string]$Program,[string[]]$Argv,[string]$Phase) {
  $preference=$ErrorActionPreference
  try {
    $ErrorActionPreference='Continue'
    & $Program @Argv *> $trace
    $code=$LASTEXITCODE
  } finally { $ErrorActionPreference=$preference }
  if ($code -ne 0) {
    # Avoid publicly printing raw DB errors, account inputs and deployment paths.
    $hint=@(Get-Content -LiteralPath $trace -Tail 120 | ForEach-Object {
      [regex]::Matches($_,'(?:MODULE_NOT_FOUND|ERR_[A-Z_]+|EADDRINUSE|ECONNREFUSED|ENOENT|EACCES|EPERM|SQLSTATE [A-Z0-9]{5}|PM2_[A-Z_]+|PLUGIN_LOAD_NOT_CONFIRMED|WEB_DIST_[A-Z_]+|SILO_UAT_[A-Z_]+)') |
        ForEach-Object { $_.Value }
    } | Select-Object -Unique)
    if ($RecoveryPhase) {
      $raw=(Get-Content -LiteralPath $trace -Tail 300) -join "`n"
      $hint+=@([regex]::Matches($raw,'(?m)^(?:DR_|COURSE_DR_)[A-Z_0-9]{2,65}(?=\s|$)') | ForEach-Object { $_.Value } | Select-Object -Unique)
      if ($Phase -eq 'provision packaged private storage') { Write-UatDiagnosis $raw; Write-UatState }
    }
    if ($Phase -eq 'offline installation and app upgrade') {
      # Decode the private trace before PowerShell's exception renderer wraps
      # long lines. Print one whitelisted marker per line during finalization.
      try {
        $raw=(Get-Content -LiteralPath $trace -Tail 1500) -join "`n"
        Write-UatDiagnosis $raw
        Write-UatState
        $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
        if ($raw -match 'Scoped media identity failed' -and (Test-Path -LiteralPath (Join-Path $state 'initialized'))) {
          $diagnosis=Join-Path $PSScriptRoot 'elearning-silo-storage-diagnosis.cjs'
          & $node $diagnosis $AppRoot $state 2>$null | Where-Object { $_ -cmatch '^QA storage (?:[A-Z_]{2,24} [A-Za-z0-9_]{2,40}|space freeBytes=\d{1,18} totalBytes=\d{1,18} percent=\d{1,3})$' } | ForEach-Object { Write-Host $_ }
        }
      } catch { Write-Host ("QA diagnostic unavailable " + $_.Exception.GetType().Name) }
      $hint=@()
    }
    if ($Phase -eq 'validate nginx') {
      $diagnosis=(Get-Content -LiteralPath $trace -Tail 8 | Out-String)
      if ($diagnosis -match 'CreateDirectory.+failed') { $hint+='NGINX_CREATE_DIRECTORY' }
      if ($diagnosis -match 'CreateFile.+failed') { $hint+='NGINX_OPEN_FILE' }
      if ($diagnosis -match 'bind\(.+failed') { $hint+='NGINX_BIND' }
      if ($diagnosis -match '(?:invalid|unknown) (?:number of arguments|parameter|directive|condition)') { $hint+='NGINX_CONFIG_INVALID' }
      if ($diagnosis -match '\((\d+):') { $hint+=('OS_ERROR_'+$Matches[1]) }
      if ($diagnosis -match 'nginx\.conf:(\d+)') { $hint+=('NGINX_LINE_'+$Matches[1]) }
    }
    throw ("Local CI phase failed: " + $Phase + " (" + $code + ") " + ($hint -join ','))
  }
}
function Wait-Ready([string]$Endpoint) {
  for ($attempt=0;$attempt -lt 90;$attempt++) {
    try {
      if ((Invoke-WebRequest -UseBasicParsing -Uri $Endpoint -TimeoutSec 2).StatusCode -eq 200) { return }
    } catch { }
    Start-Sleep -Seconds 1
  }
  throw 'Prepared CI service did not pass its health check.'
}
function New-FixtureSecret { return ([Guid]::NewGuid().ToString('N')+[Guid]::NewGuid().ToString('N')) }

Write-Phase 'preparing the compiled baseline application from its exact archive'
$sidecar=(Get-Content -LiteralPath ($PackageA+'.sha256') -Raw).Trim()
if ($sidecar -notmatch '^([a-fA-F0-9]{64}) [ *][^\r\n]+$' -or
    (Get-FileHash -LiteralPath $PackageA -Algorithm SHA256).Hash -ne $Matches[1]) {
  throw 'Baseline package checksum mismatch before preparing the application.'
}
if ($RecoveryPhase -and ($sidecar -split '\s+')[0] -ne '811a23ac04a934b61b10955c17cf0d401fbeb7f66c70b97a2e7651791aa25fb7') {
  throw 'Recovery must use the R61 acceptance kit.'
}
# Only materialize built application directories. Checkout dependencies and the
# installed node_modules trees must stay in place for the normal upgrade.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip=[IO.Compression.ZipFile]::OpenRead($PackageA)
try {
  $markers=@($zip.Entries | Where-Object { $_.FullName -match '^[^/]+/BUILD_PROVENANCE\.json$' })
  if ($markers.Count -ne 1) { throw 'Expected one baseline release root.' }
  $prefix=$markers[0].FullName.Split('/')[0]+'/'
  foreach ($entry in $zip.Entries) {
    if (!$entry.Name -or !$entry.FullName.StartsWith($prefix,'Ordinal')) { continue }
    $relative=$entry.FullName.Substring($prefix.Length)
    $runtime=$relative -match '^(apps/web/dist/|packages/core-backend/dist/|packages/openapi/dist-sdk/)'
    $media=$RecoveryPhase -and $relative -cmatch '^(scripts/ops/(?:install|start)-elearning-silo\.ps1|media-runtime/windows-amd64/(?:SHA256SUMS|silo\.exe|mcli\.exe|ffprobe\.exe))$'
    if (!$runtime -and !$media) { continue }
    if ($relative -match '(^|/)(?:\.\.|node_modules)(/|$)|[:\\]') { throw 'Unexpected baseline runtime path.' }
    $dest=if ($media) { Join-Path (Join-Path $FixtureRoot 'verified-kit') $relative } else { Join-Path $AppRoot $relative }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$dest,$true)
  }
} finally { $zip.Dispose() }
Write-Phase 'preparing a disposable PostgreSQL database'
$pg=Get-Service -Name 'postgresql-x64-*' | Sort-Object Name -Descending | Select-Object -First 1
if (!$pg) { throw 'The runner PostgreSQL service is missing.' }
Set-Service -Name $pg.Name -StartupType Manual
Start-Service -Name $pg.Name
$psql=Join-Path $env:PGBIN 'psql.exe'
if (!(Test-Path -LiteralPath $psql)) { throw 'PostgreSQL client is missing.' }
$env:PGPASSWORD='root'  # public GitHub runner-image fixture account
$dbName='course_'+[Guid]::NewGuid().ToString('N').Substring(0,12)
$dbSecret=New-FixtureSecret
$dbCommand=Join-Path $FixtureRoot 'create-role.sql'
try {
  [IO.File]::WriteAllText($dbCommand,("CREATE ROLE $dbName LOGIN PASSWORD '$dbSecret';"),$utf8)
  Run-Local $psql @('-h','127.0.0.1','-U','postgres','-d','postgres','-X','-v','ON_ERROR_STOP=1','-f',$dbCommand) 'create role'
  Run-Local $psql @('-h','127.0.0.1','-U','postgres','-d','postgres','-X','-v','ON_ERROR_STOP=1','-c',("CREATE DATABASE $dbName OWNER $dbName")) 'create database'
} finally {
  if (Test-Path -LiteralPath $dbCommand) { Remove-Item -LiteralPath $dbCommand -Force }
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
}
$settings=[ordered]@{
  NODE_ENV='production'; HOST='127.0.0.1'; PORT=[string]$BackendPort; DB_SSL='false'
  DATABASE_URL=("postgresql://${dbName}:${dbSecret}@127.0.0.1:5432/${dbName}?sslmode=disable")
  JWT_SECRET=(New-FixtureSecret); ENCRYPTION_KEY=(New-FixtureSecret); ENCRYPTION_SALT=(New-FixtureSecret)
  ELEARNING_ENABLED='true'; ELEARNING_CONTENT_ENABLED='true'; ELEARNING_MEDIA_ENABLED='false'
  SKIP_SEED='true'
}
foreach($dir in @('docker','output/logs')) { $null=New-Item -ItemType Directory -Force -Path (Join-Path $AppRoot $dir) }
[IO.File]::WriteAllLines($envFile,[string[]]@($settings.GetEnumerator() | ForEach-Object { $_.Key+'='+$_.Value }),$utf8)
foreach($entry in $settings.GetEnumerator()){ [Environment]::SetEnvironmentVariable($entry.Key,$entry.Value,'Process') }
Set-Location -LiteralPath $AppRoot
$env:PM2_HOME=Join-Path $FixtureRoot 'pm2'
$null=New-Item -ItemType Directory -Path $env:PM2_HOME
$pm2=Get-Command pm2.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
$node=(Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$migrate=Join-Path $AppRoot 'packages/core-backend/dist/src/db/migrate.js'

$disconnectTestNetwork = {
  # GitHub-hosted guests have no external test dependency after this point.
  # A bounded, independent SYSTEM task restores connectivity if the step dies.
  $adapterIds=@(Get-NetAdapter | Where-Object Status -eq 'Up' | Select-Object -ExpandProperty InterfaceGuid)
  if (!$adapterIds) { throw 'Connected baseline network was not observed.' }
  $idList=@($adapterIds | ForEach-Object { [guid]::Parse($_).ToString('D') })
  $restore=Join-Path $FixtureRoot 'restore-uat-network.ps1'
  $restoreBody='$ids=@(' + (($idList | ForEach-Object { "'"+$_+"'" }) -join ',') + "); " +
    'Get-NetAdapter | Where-Object { $ids -contains ([guid]$_.InterfaceGuid).ToString("D") } | Enable-NetAdapter -Confirm:$false'
  [IO.File]::WriteAllText($restore,$restoreBody,$utf8)
  $restoreTask='MetaSheet-Silo-UAT-Restore-'+[guid]::NewGuid().ToString('N')
  $winPs=(Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source
  $action=New-ScheduledTaskAction -Execute $winPs -Argument ('-NoProfile -ExecutionPolicy Bypass -File "'+$restore+'"')
  $trigger=New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(45))
  Register-ScheduledTask -TaskName $restoreTask -Action $action -Trigger $trigger -User 'SYSTEM' -RunLevel Highest | Out-Null
  Write-Phase 'disconnecting all previously active network adapters'
  foreach($adapter in @(Get-NetAdapter | Where-Object Status -eq 'Up')) {
    Disable-NetAdapter -Name $adapter.Name -Confirm:$false -ErrorAction Stop
  }
  if (@(Get-NetAdapter | Where-Object Status -eq 'Up').Count) { throw 'Offline isolation could not be established.' }
}
# Use a real PM2 daemon, production ecosystem file and ordinary PM2 log format.
$nginx=$null; $pmStarted=$false; $iisWasRunning=$false; $restoreTask=$null; $adapterIds=@()
try {
  if ($RecoveryPhase) {
    $winPs=(Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source
    Write-Phase 'blocking external network access for classroom workloads'
    Block-CourseWorkloadEgress
    $kit=Join-Path $FixtureRoot 'verified-kit'
    $installer=Join-Path $kit 'scripts/ops/install-elearning-silo.ps1'
    $payload=Join-Path $kit 'media-runtime/windows-amd64'
    $installOptions=@('-NoProfile','-ExecutionPolicy','Bypass','-File',$installer,'-AppRoot',$AppRoot,'-PayloadRoot',$payload)
    Write-Phase 'checking empty, distinct recovery host'
    Initialize-CourseRecoveryHost -Phase $RecoveryPhase -BackupRoot $BackupRoot -FixtureRoot $FixtureRoot
  }
  if ($RecoveryPhase -eq 'target') {
    Write-Phase 'restoring database, media volume and service identity'
    Restore-CourseState -AppRoot $AppRoot -FixtureRoot $FixtureRoot -BackupRoot $BackupRoot
    Write-Phase 'starting the restored Silo volume with the released installer'
    $targetSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    Run-Local $winPs ($installOptions + @('-BackendIdentity',$targetSid,'-SkipBackendRestart')) 'provision packaged private storage'
    Sync-CourseTestEnvironment $envFile
  } else {
    if ($RecoveryPhase -eq 'source') { $env:AUTH_REGISTER_MAX_PER_IP='6' }
    Run-Local $node @($migrate) 'migrate prepared app'
  }
  Write-Phase 'starting the installed backend in PM2'
  Run-Local $pm2.Source @('start',(Join-Path $AppRoot 'ecosystem.config.cjs'),'--env','production') 'start PM2'
  $pmStarted=$true
  $backendOrigin="http://127.0.0.1:$BackendPort"
  Write-Phase 'waiting for backend direct health'
  try { Wait-Ready ($backendOrigin+'/health') } catch {
    if ($RecoveryPhase) { try { Show-CourseStartupDiagnosis } catch { Write-Host 'QA startup diagnosis unavailable' } }
    throw
  }
  Write-Phase 'starting the local reverse proxy'
  if (!$NginxExe -or !(Test-Path -LiteralPath $NginxExe -PathType Leaf)) {
    $candidates=@(Get-ChildItem 'C:\tools\nginx*\nginx.exe' -File -ErrorAction SilentlyContinue)
    if ($candidates.Count -ne 1) { throw 'An explicit nginx.exe is required.' }
    $NginxExe=$candidates[0].FullName
  }
  # Microsoft's Windows runner image restarts IIS while provisioning its bundled
  # nginx. Release port 80 for the ordinary on-prem reverse proxy in this VM.
  $iis=Get-Service -Name W3SVC -ErrorAction SilentlyContinue
  if ($iis -and $iis.Status -eq 'Running') { Stop-Service $iis.Name; $iisWasRunning=$true }
  $nginxRoot=(Join-Path $FixtureRoot 'nginx').Replace('\','/')
  # The Windows build places its five HTTP temp directories below temp/.
  # nginx creates individual directories, not the missing parent.
  foreach ($dir in @('logs','temp')) {
    $null=New-Item -ItemType Directory -Path ($nginxRoot+'/'+$dir) -Force
  }
  $testApp=$AppRoot.Replace('\','/')
  $nginxConf=@"
daemon off;
worker_processes 1;
events { worker_connections 128; }
http {
  access_log off;
  server {
    listen 127.0.0.1:80;
    root "$testApp/apps/web/dist";
    types { text/html html; application/javascript js mjs; text/css css; application/json json; image/svg+xml svg; }
    location /api {
      if (-f "$testApp/output/maintenance.flag") { return 503; }
      client_max_body_size 120m;
      proxy_pass $backendOrigin;
    }
    location / { try_files `$uri `$uri/ /index.html; }
  }
}
"@
  [IO.File]::WriteAllText(($nginxRoot+'/nginx.conf'),$nginxConf,$utf8)
  Run-Local $NginxExe @('-p',($nginxRoot+'/'),'-c','nginx.conf','-t') 'validate nginx'
  $nginx=Start-Process $NginxExe -WorkingDirectory $nginxRoot -PassThru -ArgumentList ('-p "'+$nginxRoot+'/" -c nginx.conf')
  Wait-Ready 'http://127.0.0.1/api/health'
  if ($RecoveryPhase -ne 'target') {
    Write-Phase 'seeding synthetic accounts'
    $seeder=Join-Path $PSScriptRoot 'elearning-silo-windows-seed.mjs'
    $seedArgs=@($seeder,$AppRoot,$FixtureRoot,$backendOrigin)
    if ($RecoveryPhase -eq 'source') { $seedArgs+='5' }
    Run-Local $node $seedArgs 'seed synthetic users'
    $video=Join-Path $FixtureRoot 'video.mp4'
    if (!(Test-Path -LiteralPath $video)) {
      if ($RecoveryPhase) { throw 'Source test video must have been staged from the pinned fixture.' }
      $ffmpeg=(Get-Command ffmpeg.exe -CommandType Application | Select-Object -First 1).Source
      Run-Local $ffmpeg @('-v','error','-f','lavfi','-i','color=c=navy:s=160x90:r=10','-t','70','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',$video) 'prepare video fixture'
    }
    $accounts=Join-Path $FixtureRoot 'accounts.json'
    if (!(Test-Path -LiteralPath $accounts)) { throw 'Seeder did not create the expected fixture.' }
  }
  if ($RecoveryPhase) {
    if ($RecoveryPhase -eq 'source') {
      Write-Phase 'provisioning private storage with the released installer'
      Run-Local $winPs $installOptions 'provision packaged private storage'
    }
    Confirm-CourseServiceIdentity
    $learners=Join-Path $PSScriptRoot 'elearning-silo-dr-learners.mjs'
    Write-Phase ('verifying original course on '+$RecoveryPhase)
    Run-Local $node @($learners,$RecoveryPhase,$AppRoot,$FixtureRoot,$BackupRoot,'http://127.0.0.1') 'verify recovery learners'
    if ($RecoveryPhase -eq 'source') {
      Write-Phase 'stopping writers and taking the consistent backup'
      Backup-CourseState -AppRoot $AppRoot -FixtureRoot $FixtureRoot -BackupRoot $BackupRoot
    } elseif (!(Test-Path -LiteralPath (Join-Path $FixtureRoot 'acceptance-concurrent.json') -PathType Leaf)) {
      throw 'Concurrent browser evidence is missing.'
    }
  } else {
    . $disconnectTestNetwork
    $gate=Join-Path $PSScriptRoot 'elearning-offline-media.windows.tests.ps1'
    $gateArgs=@('-NoProfile','-ExecutionPolicy','Bypass','-File',$gate,'-AppRoot',$AppRoot,'-PackageA',$PackageA,
      '-PackageB',$PackageB,'-AccountsJson',$accounts,'-Video',$video,'-BackendPort',([string]$BackendPort),
      '-WebOrigin','http://127.0.0.1','-EvidenceFile',$EvidenceFile)
    Run-Local $winPs $gateArgs 'offline installation and app upgrade'
    if (!(Test-Path -LiteralPath $EvidenceFile -PathType Leaf)) { throw 'Acceptance receipt is missing.' }
  }
  if ($RecoveryPhase) {
    if ((Test-CourseExternalTCP $script:courseProbe) -ne 79) { throw 'Workload isolation expired during recovery.' }
    Write-CourseHostReceipt $RecoveryPhase $FixtureRoot
  } elseif (@(Get-NetAdapter | Where-Object Status -eq 'Up').Count) { throw 'Offline isolation expired during acceptance.' }
} finally {
  if ($RecoveryPhase -and $script:courseFirewallGroup) {
    Get-NetFirewallRule -Group $script:courseFirewallGroup -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  }
  if ($restoreTask) {
    & $restore
    for($retry=0;$retry -lt 30;$retry++) {
      $up=@(Get-NetAdapter | Where-Object Status -eq 'Up' | ForEach-Object { ([guid]$_.InterfaceGuid).ToString('D') })
      if (@($idList | Where-Object { $_ -notin $up }).Count -eq 0) {
        Unregister-ScheduledTask -TaskName $restoreTask -Confirm:$false
        break
      }
      Start-Sleep -Seconds 1
    }
  }
  if ($nginx -and !$nginx.HasExited) { & $NginxExe -p ($nginxRoot+'/') -c nginx.conf -s quit *> $null }
  if ($nginx -and !$nginx.HasExited) { [void]$nginx.WaitForExit(10000) }
  if ($iisWasRunning) { Start-Service -Name W3SVC }
  if ($pmStarted) { & $pm2.Source kill *> $null }
}
if ($RecoveryPhase) { Write-Phase ('completed recovery '+$RecoveryPhase+' gate') }
else { Write-Phase 'physical adapter disconnect, first install, original course playback and upgrade evidence complete' }
