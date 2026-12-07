# Cold, consistent backup and clean-host restore for the disposable Windows CI drill.
# Call the released installer after the restore to re-register its LOCAL SERVICE task.
. (Join-Path $PSScriptRoot '../start-elearning-silo.ps1')

function Set-CourseAcl([string]$Path,[hashtable]$Grants=@{},[switch]$Directory,[switch]$RootOnly) {
  $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
  $acl.SetAccessRuleProtection($true,$false)
  $all=$Grants.Clone()
  $all['S-1-5-18']='FullControl'
  $all['S-1-5-32-544']='FullControl'
  foreach ($id in $all.Keys) {
    $inherit = if ($Directory -and (!$RootOnly -or $id -in @('S-1-5-18','S-1-5-32-544'))) { 'ContainerInherit,ObjectInherit' } else { 'None' }
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($id),$all[$id],$inherit,'None','Allow'))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

function Read-CourseConfig([string]$Path) {
  $result=@{}
  foreach ($line in [IO.File]::ReadAllLines($Path)) {
    if ($line -match '^([A-Z][A-Z0-9_]*)=(.*)$') {
      if ($result.ContainsKey($Matches[1])) { throw 'Duplicate application configuration key.' }
      $result[$Matches[1]]=$Matches[2]
    }
  }
  return $result
}

function Invoke-CoursePg([string]$Program,[string[]]$Options,[string]$DbUrl) {
  # DATABASE_URL includes the password; keep it out of the process arguments and logs.
  $uri=[Uri]$DbUrl
  if ($uri.Host -ne '127.0.0.1' -or $uri.AbsolutePath -cnotmatch '^/course_[a-z0-9]+$') { throw 'Expected the disposable loopback database.' }
  $login=$uri.UserInfo.Split(':',2)
  if ($login.Count -ne 2 -or $uri.AbsolutePath.Substring(1) -cne $login[0]) { throw 'Unexpected test database login.' }
  $prev=$env:PGPASSWORD
  try {
    $env:PGPASSWORD=[uri]::UnescapeDataString($login[1])
    $executable=Join-Path $env:PGBIN ($Program+'.exe')
    $response=& $executable --no-password -h $uri.Host -p $uri.Port -U $login[0] -d $uri.AbsolutePath.Substring(1) @Options 2>$null
    if ($LASTEXITCODE -ne 0) { throw ('DR database operation failed: '+$Program) }
    return $response
  } finally { [Environment]::SetEnvironmentVariable('PGPASSWORD',$prev,'Process') }
}

function Get-CourseTableCount([string]$DbUrl) {
  $sql="SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')"
  return [int](Invoke-CoursePg psql @('-X','-A','-t','-v','ON_ERROR_STOP=1','-c',$sql) $DbUrl)
}

function Copy-CourseStateTree([string]$From,[string]$To) {
  # Restrict traversal to this physical, locally created Silo tree.
  if ((Get-Item -LiteralPath $From -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked media root.' }
  foreach ($item in (Get-ChildItem -LiteralPath $From -Force -Recurse)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked media item.' }
  }
  & robocopy.exe $From $To /E /COPY:DAT /DCOPY:DAT /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP *> $null
  if ($LASTEXITCODE -ge 8) { throw 'Cold media tree copy failed.' }
}

function Get-CourseInventory([string]$Dir) {
  $entries=[ordered]@{}
  foreach ($item in (Get-ChildItem -LiteralPath $Dir -File -Force -Recurse | Sort-Object FullName)) {
    $entries[[IO.Path]::GetRelativePath($Dir,$item.FullName)]=(Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
  }
  return $entries
}

function Assert-CourseInventory([string]$Dir,$Expected) {
  $found=Get-CourseInventory $Dir
  if ($found.Count -ne $Expected.Count) { throw 'Incomplete media backup inventory.' }
  foreach ($name in $found.Keys) {
    if ($found[$name] -cne $Expected[$name]) { throw 'Media backup bytes differ.' }
  }
}

function Get-CourseMachineId {
  $id=[guid](Get-CimInstance Win32_ComputerSystemProduct).UUID
  if ($id -eq [guid]::Empty) { throw 'Cannot identify the disposable Windows VM.' }
  return $id.ToString()
}

function Assert-CourseRunner {
  if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'This drill is restricted to disposable hosted Windows CI.'
  }
}

function Backup-CourseState([string]$AppRoot,[string]$FixtureRoot,[string]$BackupRoot) {
  Assert-CourseRunner
  $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
  $dest=Join-Path $BackupRoot 'installation'
  if (Test-Path -LiteralPath $dest) { throw 'Use an empty installation backup destination.' }
  [void][IO.Directory]::CreateDirectory($dest)
  Set-CourseAcl $dest -Directory
  $envPath=Join-Path $AppRoot 'docker/app.env'
  $cfg=Read-CourseConfig $envPath
  $meta=Get-Content -LiteralPath (Join-Path $state 'installation.json') -Raw | ConvertFrom-Json
  $server=Get-Content -LiteralPath (Join-Path $state 'server.json') -Raw | ConvertFrom-Json
  if ($meta.backendSid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -or
      $meta.task -ne 'MetaSheet-Elearning-Silo' -or $meta.port -ne 19443 -or $meta.stateRoot -ne $state -or $meta.appRoot -ne $AppRoot) {
    throw 'Source fixture does not match its installation receipt.'
  }
  if (!(Test-Path -LiteralPath (Join-Path $state 'initialized'))) { throw 'Source store has not completed provisioning.' }
  Assert-SiloVolume $state
  & pm2.cmd stop metasheet-backend *> $null
  if ($LASTEXITCODE -ne 0) { throw 'Could not quiesce the source application.' }
  if (Get-NetTCPConnection -LocalPort ([int]$cfg.PORT) -State Listen -ErrorAction SilentlyContinue) { throw 'Source application still accepts writes.' }
  $task=Get-ScheduledTask -TaskPath '\' -TaskName $meta.task -ErrorAction Stop
  # Disable automatic restart and gracefully flush Silo before copying its physical volume.
  Disable-ScheduledTask -InputObject $task | Out-Null
  $previous=$env:MC_HOST_elearnlocal
  try {
    $env:MC_HOST_elearnlocal="https://$($server.user):$($server.password)@127.0.0.1:$($meta.port)"
    & (Join-Path $state 'bin/mcli.exe') --config-dir (Join-Path $state 'mcli') --json admin service stop elearnlocal *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Silo could not acknowledge a graceful shutdown.' }
  } finally { [Environment]::SetEnvironmentVariable('MC_HOST_elearnlocal',$previous,'Process') }
  for ($i=0;$i -lt 40;$i++) {
    $listening=Get-NetTCPConnection -LocalPort ([int]$meta.port) -State Listen -ErrorAction SilentlyContinue
    $running=@(Get-Process -Name 'silo' -ErrorAction SilentlyContinue | Where-Object Path -eq (Join-Path $state 'bin/silo.exe'))
    if (!$listening -and !$running.Count) { break }
    Start-Sleep -Milliseconds 500
  }
  if ($listening -or $running.Count) { throw 'Source Silo process did not stop.' }
  $count=Get-CourseTableCount $cfg.DATABASE_URL
  if (!$count) { throw 'Empty source database.' }
  Invoke-CoursePg pg_dump @('--format=custom','--no-owner','--no-acl','--file',(Join-Path $dest 'database.dump')) $cfg.DATABASE_URL
  [IO.File]::Copy($envPath,(Join-Path $dest 'app.env'))
  $media=Join-Path $dest 'media'
  Copy-CourseStateTree $state $media
  $inventory=Get-CourseInventory $state
  Assert-CourseInventory $media $inventory
  $snapshot=@{
    machine=Get-CourseMachineId; backendSid=$meta.backendSid; media=$inventory; tableCount=$count
    release=(Get-FileHash -LiteralPath (Join-Path $AppRoot 'apps/web/dist/index.html')).Hash
    database=(Get-FileHash -LiteralPath (Join-Path $dest 'database.dump')).Hash
    envHash=(Get-FileHash -LiteralPath (Join-Path $dest 'app.env')).Hash
  }
  $snapshot | ConvertTo-Json -Depth 4 -Compress | Set-Content -LiteralPath (Join-Path $dest 'snapshot.json') -Encoding utf8NoBOM
}

function Restore-CourseState([string]$AppRoot,[string]$FixtureRoot,[string]$BackupRoot) {
  Assert-CourseRunner
  $src=Join-Path $BackupRoot 'installation'
  $source=Get-Content -LiteralPath (Join-Path $src 'snapshot.json') -Raw | ConvertFrom-Json -AsHashtable
  $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($source.machine -eq (Get-CourseMachineId)) { throw 'The recovery target must be a different Windows VM.' }
  if ($source.backendSid -eq $sid) { throw 'The target must exercise rebinding to a different backend SID.' }
  $state=Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
  if ((Test-Path -LiteralPath $state) -or (Get-ScheduledTask -TaskName 'MetaSheet-Elearning-Silo' -ErrorAction SilentlyContinue)) {
    throw 'Recovery target already has media state or service.'
  }
  $envPath=Join-Path $AppRoot 'docker/app.env'
  $fresh=Read-CourseConfig $envPath
  $appHash=(Get-FileHash -LiteralPath (Join-Path $AppRoot 'apps/web/dist/index.html')).Hash
  if ($appHash -ne $source.release -or (Get-CourseTableCount $fresh.DATABASE_URL) -ne 0) { throw 'Target must have the same release and empty database.' }
  $dump=Join-Path $src 'database.dump'
  $savedEnv=Join-Path $src 'app.env'
  if ((Get-FileHash -LiteralPath $dump).Hash -ne $source.database -or (Get-FileHash -LiteralPath $savedEnv).Hash -ne $source.envHash) {
    throw 'Database backup or protected environment integrity check failed.'
  }
  $media=Join-Path $src 'media'
  Assert-CourseInventory $media $source.media
  Assert-SiloVolume $media
  Invoke-CoursePg pg_restore @('--single-transaction','--exit-on-error','--no-owner','--no-acl',$dump) $fresh.DATABASE_URL
  $restoredCount=Get-CourseTableCount $fresh.DATABASE_URL
  if ($restoredCount -ne $source.tableCount) { throw 'Restored database table count differs from source.' }

  # Files inherit private destination ACLs. No source machine owner, group or scheduled task is imported.
  [void][IO.Directory]::CreateDirectory($state)
  Set-CourseAcl $state -Directory
  Copy-CourseStateTree $media $state
  Assert-CourseInventory $state $source.media
  $manifest=Join-Path $state 'installation.json'
  $install=Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
  if ($install.backendSid -ne $source.backendSid -or $install.stateRoot -ne $state -or $install.appRoot -ne $AppRoot) {
    throw 'Restored media identity is unexpected.'
  }
  $install.backendSid=$sid
  $install | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
  $local='S-1-5-19'
  $readers=@{$local='ReadAndExecute';$sid='ReadAndExecute'}
  Set-CourseAcl (Join-Path $state 'bin') $readers -Directory
  Set-CourseAcl (Join-Path $state 'data') @{$local='Modify'} -Directory
  Set-CourseAcl (Join-Path $state 'certs') @{$local='ReadAndExecute'} -Directory
  Set-CourseAcl (Join-Path $state 'mcli') -Directory
  foreach ($file in @('server.json','initialized')) { Set-CourseAcl (Join-Path $state $file) @{$local='Read'} }
  Set-CourseAcl (Join-Path $state 'app-ca.pem') @{$sid='Read'}
  Set-CourseAcl $state $readers -Directory -RootOnly
  Assert-SiloVolume $state

  $original=Read-CourseConfig $savedEnv
  $original.DATABASE_URL=$fresh.DATABASE_URL
  Set-CourseAcl $envPath @{$sid='Read'}
  [IO.File]::WriteAllLines($envPath,[string[]]@($original.GetEnumerator() | ForEach-Object { $_.Key+'='+$_.Value }),[Text.UTF8Encoding]::new($false))
  [ordered]@{
    differentWindowsVm=$true; freshDatabase=$true; freshMediaRoot=$true; sameApplicationRelease=$true
    sourceAppAndSiloStopped=$true; postgresDumpRestored=$true; tablesRestored=$restoredCount
    verifiedMediaFiles=$source.media.Count; originalVolumeIdentityPreserved=$true; windowsServiceAccountSidRebound=$true
    applicationConfigRestoredWithTargetDatabase=$true
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $FixtureRoot 'acceptance-restore.json') -Encoding utf8NoBOM
}
