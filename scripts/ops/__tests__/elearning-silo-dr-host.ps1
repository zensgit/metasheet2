# Helpers for the disposable two-guest recovery test. Private host identifiers
# travel only in digest form inside the encrypted backup.
function Get-CourseHostDigest([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { throw 'Missing recovery host identity.' }
  $sha=[Security.Cryptography.SHA256]::Create()
  try {
    return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Value)))).Replace('-','')
  } finally { $sha.Dispose() }
}

function Initialize-CourseRecoveryHost([string]$Phase,[string]$BackupRoot,[string]$FixtureRoot) {
  # Hosted guests can share image-derived registry IDs and local SID namespaces.
  $machine=Get-CourseMachineId
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
  $principal=[Security.Principal.WindowsPrincipal]::new($identity)
  if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Recovery requires a disposable guest administrator.' }
  if ($identity.User.Value -notmatch '^S-1-5-21-') { throw 'Expected a machine-local synthetic service operator.' }
  $witness=Join-Path $BackupRoot 'source-host.json'
  $guest=[ordered]@{ machine=Get-CourseHostDigest $machine; account=Get-CourseHostDigest $identity.User.Value }
  if ($Phase -eq 'source') {
    if (Test-Path -LiteralPath $witness) { throw 'A previous source backup is present.' }
    [IO.File]::WriteAllText($witness,($guest | ConvertTo-Json -Compress),$utf8)
  } else {
    $source=Get-Content -Raw -LiteralPath $witness | ConvertFrom-Json
    if ($source.machine -notmatch '^[A-Fa-f0-9]{64}$' -or $source.account -notmatch '^[A-Fa-f0-9]{64}$' -or
        $source.machine -eq $guest.machine) {
      throw 'A different hypervisor VM is required for this recovery.'
    }
    $script:courseDifferentAccount=($source.account -ne $guest.account)
    foreach ($name in @('accounts.json','video.mp4')) {
      if (Test-Path -LiteralPath (Join-Path $FixtureRoot $name)) { throw 'Source fixture inputs found on clean destination.' }
    }
  }
  if ((Test-Path -LiteralPath (Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia')) -or
      (Get-ScheduledTask -TaskPath '\' -TaskName 'MetaSheet-Elearning-Silo' -ErrorAction SilentlyContinue)) {
    throw 'The disposable guest already has installed media state.'
  }
  # Do not accept a migrated or pre-seeded database on either guest.
  $query="SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'"
  $env:PGPASSWORD=$dbSecret
  try {
    $count=& $psql -h 127.0.0.1 -U $dbName -d $dbName -X -v ON_ERROR_STOP=1 -At -c $query 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]$count -cne '0') { throw 'A truly empty PostgreSQL database is required.' }
  } finally { Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue }
}

function Sync-CourseTestEnvironment([string]$EnvFile) {
  # The rehearsal creates plain, single-line KEY=value entries. Replace the
  # provisional process settings too, because PM2 inherits parent env first.
  foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
    if ($line -notmatch '^([A-Z_][A-Z_0-9]*)=(.*)$') { throw 'Unexpected environment entry in restored test configuration.' }
    [Environment]::SetEnvironmentVariable($Matches[1],$Matches[2],'Process')
  }
}

function Confirm-CourseServiceIdentity {
  $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
  $manifest=Get-Content -LiteralPath (Join-Path $state 'installation.json') -Raw | ConvertFrom-Json
  $listenerPids=@(Get-NetTCPConnection -LocalPort $BackendPort -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($listenerPids.Count -ne 1) { throw 'Ambiguous backend service on the recovery guest.' }
  $process=Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$listenerPids[0])
  $owner=(Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid).Sid
  $expected=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($manifest.backendSid -ne $expected -or $owner -ne $expected) { throw 'Installed and running backend identities differ.' }
}

function Write-CourseHostReceipt([string]$Phase,[string]$FixtureRoot) {
  $result=[ordered]@{
    phase=$Phase; result='pass'; packageSHA256='811a23ac04a934b61b10955c17cf0d401fbeb7f66c70b97a2e7651791aa25fb7'
    previouslyEmptyDatabase=$true; previouslyAbsentMediaAndTask=$true
    workloadExternalTcpBlocked=$true; managementNetworkConnected=$true; firewallPrograms=$script:courseFirewallCount
    externalTcpControlBeforeBlock=$true; actualBackendOwnerVerified=$true
  }
  if ($Phase -eq 'target') {
    $result.differentWindowsMachine=$true; $result.differentLocalAccount=$script:courseDifferentAccount
    $result.sourceUploadFixtureAbsent=$true; $result.targetWasNotSeeded=$true
  }
  [IO.File]::WriteAllText((Join-Path $FixtureRoot ("acceptance-host-"+$Phase+".json")),($result | ConvertTo-Json),$utf8)
}

# Keep the hosted runner's own control connection available while isolating
# the actual application, storage, browser, database and proxy processes.
function Test-CourseExternalTCP([string]$Address) {
  $source=@'
const socket=require('node:net').connect({host:process.argv[1],port:443})
socket.on('connect',()=>{socket.destroy();process.exit(0)})
socket.setTimeout(4000,()=>{socket.destroy();process.exit(79)})
socket.on('error',err=>process.exit(['EACCES','EPERM','ETIMEDOUT'].includes(err.code)?79:78))
'@
  & $node -e $source $Address *> $null
  return $LASTEXITCODE
}

function Block-CourseWorkloadEgress {
  $probe=[Net.Dns]::GetHostAddresses('api.github.com') | Where-Object AddressFamily -eq 'InterNetwork' | Select-Object -First 1
  if (!$probe -or (Test-CourseExternalTCP $probe.IPAddressToString) -ne 0) { throw 'External TCP control failed before workload isolation.' }
  $script:courseProbe=$probe.IPAddressToString
  $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia/bin'
  $edge=@((Join-Path ${env:ProgramFiles(x86)} 'Microsoft/Edge/Application/msedge.exe'),(Join-Path $env:ProgramFiles 'Microsoft/Edge/Application/msedge.exe')) |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  if (!$edge -or !$NginxExe) { throw 'Native browser or proxy missing before workload isolation.' }
  $programs=@($node,$NginxExe,$edge,$winPs,(Join-Path $env:PGBIN 'postgres.exe'))
  $programs+=@('silo.exe','mcli.exe','ffprobe.exe') | ForEach-Object { Join-Path $state $_ }
  $remote=@('0.0.0.0-126.255.255.255','128.0.0.0-255.255.255.255','::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')
  $script:courseFirewallGroup='MetaSheet-Recovery-'+[guid]::NewGuid().ToString('N')
  foreach ($program in $programs) {
    New-NetFirewallRule -DisplayName ('Recovery outbound '+[IO.Path]::GetFileName($program)) -Group $script:courseFirewallGroup -Direction Outbound -Action Block -Profile Any -Program $program -RemoteAddress $remote -Enabled True -ErrorAction Stop | Out-Null
  }
  if (@(Get-NetFirewallRule -Group $script:courseFirewallGroup -PolicyStore ActiveStore -ErrorAction Stop |
        Where-Object { $_.Enabled -eq 'True' -and $_.Action -eq 'Block' }).Count -ne $programs.Count -or
      (Test-CourseExternalTCP $script:courseProbe) -ne 79) { throw 'Workload egress isolation was not enforced.' }
  $script:courseFirewallCount=$programs.Count
}

function Show-CourseStartupDiagnosis {
  # Read only process state and allowlisted error labels. Application paths,
  # connection details, account information and raw log lines stay in the VM.
  $names=@('ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EACCES','EADDRINUSE','ENOSPC','EPERM','28P01','42501','42P01','3D000','53300','SignatureDoesNotMatch')
  $found=@()
  $logs=Get-ChildItem -LiteralPath (Join-Path $AppRoot 'output/logs') -File -ErrorAction SilentlyContinue |
    Where-Object Name -match '^metasheet-backend\.(out|err)(-\d+)?\.log$'
  foreach($log in $logs){
    $tail=(Get-Content -LiteralPath $log.FullName -Tail 100 -ErrorAction SilentlyContinue) -join "`n"
    $found+=@($names | Where-Object { $tail.Contains($_) })
  }
  $listener=@(Get-NetTCPConnection -LocalPort $BackendPort -State Listen -ErrorAction SilentlyContinue).Count
  $raw=& $pm2.Source jlist 2>$null
  if ($LASTEXITCODE -eq 0) {
    $apps=@((($raw -join '') | ConvertFrom-Json -AsHashtable) | Where-Object { $_.name -ceq 'metasheet-backend' })
    if ($apps.Count -eq 1) {
      $state=$apps[0].pm2_env.status
      if ($state -notin @('launching','online','stopped','stopping','errored','one-launch-status','waiting restart')) { $state='unknown' }
      Write-Host ('QA startup state='+$state+' restarts='+[int]$apps[0].pm2_env.restart_time+' listeners='+$listener)
    }
  }
  foreach($code in @($found|Select-Object -Unique)){ Write-Host ('QA startup '+$code) }
}
