#requires -Version 5.1
<#
.SYNOPSIS
  Provision the bundled Windows x64 loopback video store on a prepared test machine.
  Run elevated from the media-enabled release. StateRoot must be new on first use.
  Back up the entire state root, production app.env and PostgreSQL together.
  Supply -BackendIdentity when the active PM2 backend cannot be identified.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$AppRoot,
  [Parameter(Mandatory)][string]$PayloadRoot,
  [string]$StateRoot = (Join-Path $env:ProgramData 'MetaSheet\CloudClassroomMedia'),
  [ValidateRange(1024,65535)][int]$Port = 19443,
  [ValidatePattern('^[A-Za-z0-9_-]{1,80}$')][string]$TaskName = 'MetaSheet-Elearning-Silo',
  [string]$BackendIdentity,
  [string]$EnvFile,
  [switch]$SkipBackendRestart
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$adminSid = 'S-1-5-32-544'
$systemSid = 'S-1-5-18'
$localServiceSid = 'S-1-5-19'

function Set-PrivateAcl([string]$Path, [hashtable]$Grants, [switch]$Directory) {
  if ($Directory) {
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
  } else {
    $acl = New-Object System.Security.AccessControl.FileSecurity
  }
  $acl.SetAccessRuleProtection($true, $false)
  $all = @{}
  foreach ($sid in $Grants.Keys) { $all[$sid] = $Grants[$sid] }
  $all[$adminSid] = 'FullControl'
  $all[$systemSid] = 'FullControl'
  foreach ($sid in $all.Keys) {
    $identity = [System.Security.Principal.SecurityIdentifier]::new([string]$sid)
    $inherit = if ($Directory) { 'ContainerInherit,ObjectInherit' } else { 'None' }
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $identity, $all[$sid], $inherit, 'None', 'Allow'))
  }
  Set-Acl -LiteralPath $Path -AclObject $acl
}

function Write-PrivateText([string]$Path, [string]$Value, [hashtable]$Readers = @{}) {
  $tmp = Join-Path (Split-Path -Parent $Path) ([Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    [IO.File]::WriteAllText($tmp, '', $utf8)
    Set-PrivateAcl $tmp $Readers
    [IO.File]::WriteAllText($tmp, $Value, $utf8)
    [IO.File]::Move($tmp, $Path)
  } finally {
    if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
  }
}

function New-RandomHex([int]$Length) {
  $bytes = New-Object byte[] $Length
  $random = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $random.GetBytes($bytes) } finally { $random.Dispose() }
  return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
}

function Get-Pem([string]$Label, [byte[]]$Der) {
  return "-----BEGIN $Label-----`r`n" + [Convert]::ToBase64String($Der, 'InsertLineBreaks') + "`r`n-----END $Label-----`r`n"
}

function New-LoopbackTls([string]$Destination) {
  # Ephemeral CNG private keys. Export only the leaf; no CA signing key is kept.
  $rootKey = [Security.Cryptography.RSACng]::new(3072)
  $parameters = [Security.Cryptography.CngKeyCreationParameters]::new()
  $parameters.ExportPolicy = [Security.Cryptography.CngExportPolicies]::AllowPlaintextExport
  $parameters.Parameters.Add([Security.Cryptography.CngProperty]::new('Length',[BitConverter]::GetBytes([int]2048),'None'))
  $leafCng = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::Rsa,[System.Management.Automation.Language.NullString]::Value,$parameters)
  $leafKey = [Security.Cryptography.RSACng]::new($leafCng)
  $cert = $null
  $leaf = $null
  try {
    $algo = [Security.Cryptography.HashAlgorithmName]::SHA256
    $pad = [Security.Cryptography.RSASignaturePadding]::Pkcs1
    $rootReq = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=MetaSheet offline media CA', $rootKey, $algo, $pad)
    $rootReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$true,0,$true))
    $rootReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('KeyCertSign,CrlSign',$true))
    $start = [DateTimeOffset]::UtcNow.AddMinutes(-5)
    $cert = $rootReq.CreateSelfSigned($start, $start.AddYears(10))
    $leafReq = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost', $leafKey, $algo, $pad)
    $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddIpAddress([Net.IPAddress]::Loopback)
    $san.AddDnsName('localhost')
    $leafReq.CertificateExtensions.Add($san.Build())
    $eku = [Security.Cryptography.OidCollection]::new()
    [void]$eku.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $leafReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku,$true))
    $leafReq.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
    $serial = [Guid]::NewGuid().ToByteArray()
    $leaf = $leafReq.Create($cert, $start, $start.AddYears(5), $serial)
    # CNG only allows plaintext export if the key was created with that policy.
    $privateKey = $leafKey.Key.Export([Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob)
    $ca = Get-Pem 'CERTIFICATE' $cert.RawData
    [IO.File]::WriteAllText((Join-Path $Destination 'app-ca.pem'), $ca, $utf8)
    [IO.File]::WriteAllText((Join-Path $Destination 'mcli\certs\CAs\media-ca.crt'), $ca, $utf8)
    [IO.File]::WriteAllText((Join-Path $Destination 'certs\public.crt'), (Get-Pem 'CERTIFICATE' $leaf.RawData), $utf8)
    [IO.File]::WriteAllText((Join-Path $Destination 'certs\private.key'), (Get-Pem 'PRIVATE KEY' $privateKey), $utf8)
  } finally {
    if ($leaf) { $leaf.Dispose() }
    if ($cert) { $cert.Dispose() }
    $leafKey.Dispose()
    $leafCng.Dispose()
    $rootKey.Dispose()
  }
}

function Assert-NoReparsePath([string]$Path) {
  $part = [IO.Path]::GetFullPath($Path)
  while ($part) {
    if ((Test-Path -LiteralPath $part) -and ((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw 'A managed path crosses a reparse point. Choose a local physical path.'
    }
    $parent = [IO.Path]::GetDirectoryName($part)
    if (!$parent -or $parent -eq $part) { break }
    $part = $parent
  }
}

# Reject restored/pre-existing state that other local identities can modify.
function Assert-TrustedMediaPath([string]$Path, [string[]]$Writers) {
  Assert-NoReparsePath $Path
  $acl = Get-Acl -LiteralPath $Path
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -notin $Writers) { throw 'Managed media state has an unexpected owner. Correct its ACL before using it.' }
  $danger = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
  foreach ($entry in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($entry.AccessControlType -eq 'Allow' -and ($entry.FileSystemRights -band $danger) -and $entry.IdentityReference.Value -notin $Writers) {
      throw 'Managed media state grants write access to an unexpected identity. Correct its ACL before using it.'
    }
  }
}

function Test-NestedPath([string]$Path, [string]$Parent) {
  return $Path.Equals($Parent,'OrdinalIgnoreCase') -or $Path.StartsWith($Parent.TrimEnd('\') + '\','OrdinalIgnoreCase')
}

function Get-PayloadHashes([string]$Root) {
  $result = @{}
  foreach ($line in [IO.File]::ReadAllLines((Join-Path $Root 'SHA256SUMS'))) {
    if ($line -cmatch '^([a-f0-9]{64})  (silo\.exe|mcli\.exe|ffprobe\.exe)$') {
      if ($result.ContainsKey($Matches[2])) { throw 'Duplicate executable checksum.' }
      $result[$Matches[2]] = $Matches[1]
    }
  }
  foreach ($name in @('silo.exe','mcli.exe','ffprobe.exe')) {
    $file = Join-Path $Root $name
    Assert-NoReparsePath $file
    if (!$result.ContainsKey($name) -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $result[$name]) {
      throw "Missing or incorrect media payload checksum for $name."
    }
  }
  return $result
}

function Test-LocalServicePrincipal([string]$Account) {
  if ($Account -in @('LOCAL SERVICE','NT AUTHORITY\LOCAL SERVICE',$localServiceSid)) { return $true }
  try {
    return ([Security.Principal.NTAccount]::new($Account)).Translate([Security.Principal.SecurityIdentifier]).Value -eq $localServiceSid
  } catch { return $false }
}

function Read-Environment([string]$Text) {
  $map = @{}
  foreach ($line in ($Text -split '\r?\n')) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*?)\s*$') {
      $name = $Matches[1]
      $value = $Matches[2]
      if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1,$value.Length-2)
      }
      if ($map.ContainsKey($name) -and $name -match '^(ELEARNING_|NODE_ENV$)') { throw "Duplicate app.env key: $name." }
      $map[$name] = $value
    }
  }
  return $map
}

function Update-Environment([string]$Path,[string]$Original,[hashtable]$Settings,[string]$ServiceSid) {
  $lines = New-Object 'Collections.Generic.List[string]'
  $pending = $Settings.Clone()
  foreach ($line in ($Original.TrimEnd("`r","`n") -split '\r?\n')) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z_0-9]*)\s*=' -and $pending.ContainsKey($Matches[1])) {
      $key = $Matches[1]
      $lines.Add($key + '=' + $pending[$key])
      $pending.Remove($key)
    } else { $lines.Add($line) }
  }
  foreach ($key in ($pending.Keys | Sort-Object)) { $lines.Add($key + '=' + $pending[$key]) }
  $newText = ($lines -join "`r`n") + "`r`n"
  if ($Original -ceq $newText) { return }
  $temp = Join-Path (Split-Path -Parent $Path) ([Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    Write-PrivateText $temp $newText @{$ServiceSid='Read'}
    if ([IO.File]::ReadAllText($Path) -cne $Original) { throw 'app.env changed during provisioning; rerun.' }
    # Replace preserves the destination ACL. Protect it before any secrets arrive.
    Set-PrivateAcl $Path @{$ServiceSid='Read'}
    [IO.File]::Replace($temp,$Path,[System.Management.Automation.Language.NullString]::Value)
  } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
}

function Invoke-Mcli([string[]]$Arguments) {
  # Do not print mcli stdout/stderr (some user-admin commands echo the secret).
  $argsForMcli = @('--config-dir',(Join-Path $state 'mcli'),'--json') + $Arguments
  # Native stderr records under Windows PowerShell 5 must not terminate the readiness retry.
  $ErrorActionPreference = 'Continue'
  & $mcli @argsForMcli *> $null
  return ($LASTEXITCODE -eq 0)
}

# mcli reads exactly one line and includes the key it received in its JSON
# response. Write raw ASCII without a PowerShell pipe, BOM, or console encoding.
function Add-ScopedSiloUser([Diagnostics.ProcessStartInfo]$StartInfo,[string]$AccessKey,[string]$Secret) {
  $StartInfo.UseShellExecute = $false
  $StartInfo.CreateNoWindow = $true
  $StartInfo.RedirectStandardInput = $true
  $StartInfo.RedirectStandardOutput = $true
  $StartInfo.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($StartInfo)
  try {
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    $bytes = [Text.Encoding]::ASCII.GetBytes($Secret + "`n")
    $stdin = $child.StandardInput.BaseStream
    $stdin.Write($bytes,0,$bytes.Length)
    $stdin.Close()
    $child.WaitForExit()
    [void]$errors.GetAwaiter().GetResult()
    $json = $output.GetAwaiter().GetResult()
    if ($child.ExitCode -ne 0) { return $false }
    try { $reply = $json | ConvertFrom-Json -ErrorAction Stop } catch { return $false }
    return ($reply.status -ceq 'success' -and $reply.accessKey -ceq $AccessKey -and $reply.secretKey -ceq $Secret)
  } finally { $child.Dispose() }
}

# Use the installed production provider and pinned host CA, with the scoped backend
# credentials only. Feed the temporary configuration on stdin, never the command line.
function Test-AppStorage([string]$Provider,[hashtable]$Config) {
  $source = @'
const { randomUUID, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const { createElearningMediaS3Provider } = require(process.argv[1])
async function probe() {
  const env = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''))
  const store = createElearningMediaS3Provider(env)
  if (!store) throw new Error('no provider')
  const key = 'elearning-media/provision-probe-' + randomUUID() + '.mp4'
  const value = randomBytes(32)
  await store.uploadByKey(key, value, 'video/mp4')
  try {
    await store.listMediaBlobsPage(undefined, 1)
    if (!(await store.hasMediaBlob(key))) throw new Error('head')
    if (!(await store.downloadRangeByKey(key, 0, value.length - 1)).equals(value)) throw new Error('get')
  } finally {
    await store.deleteByKey(key)
  }
  if (await store.hasMediaBlob(key)) throw new Error('delete')
}
probe().catch(() => { process.exitCode = 1 })
'@
  $encodingWas = $OutputEncoding
  try {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    ($Config | ConvertTo-Json -Compress) | & $nodePath -e $source $Provider *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Scoped media identity failed its HTTPS write, list, head, read or delete check. Application settings were not applied.' }
  } finally { $OutputEncoding = $encodingWas }
}

function Wait-BackendHealthy([string]$Root,[int]$HttpPort,[string]$ExpectedSid) {
  for ($i=0; $i -lt 30; $i++) {
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$HttpPort/health") -TimeoutSec 2 -MaximumRedirection 0 -ErrorAction Stop
      if ($response.StatusCode -eq 200) {
        $process = Get-RunningBackend $Root $HttpPort $ExpectedSid
        if ($process) {
          $listener = @(Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction Stop | Where-Object { $_.OwningProcess -eq $process.AppPid })
          if ($listener.Count -gt 0) { return }
        }
      }
    } catch { }
    Start-Sleep -Seconds 1
  }
  throw 'The matching PM2 backend did not pass its direct health check. Storage and settings are preserved.'
}

function Test-Pm2BackendListing([string]$Json,[string]$ExpectedPath,[int]$ExpectedPid) {
  # PowerShell 5's ConvertFrom-Json rejects case-variant keys in an unrelated
  # PM2 environment (e.g. PATH and Path). Inspect only process identity fields
  # in Node, never writing the rest of jlist or its credentials to a log.
  $source = @'
const fs = require('node:fs')
try {
  const list = JSON.parse(fs.readFileSync(0, 'utf8').trim())
  const matches = list.filter(app => app.name === 'metasheet-backend')
  const app = matches[0]
  if (matches.length !== 1 || app.pid !== Number(process.argv[1]) ||
      app.pm2_env.status !== 'online' || typeof app.pm2_env.pm_exec_path !== 'string') process.exit(1)
  process.stdout.write(Buffer.from(app.pm2_env.pm_exec_path, 'utf8').toString('base64'))
} catch { process.exitCode = 1 }
'@
  $previous = $OutputEncoding
  try {
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    $encodedPath = $Json | & $nodePath -e $source $ExpectedPid 2>$null
    if ($LASTEXITCODE -ne 0 -or !$encodedPath) { return $false }
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encodedPath))
    return [string]::Equals($path,$ExpectedPath,'OrdinalIgnoreCase')
  } finally { $OutputEncoding = $previous }
}

function Get-RunningBackend([string]$Root,[int]$HttpPort,[string]$ExpectedSid) {
  # The native test installation can use either a regular PM2 daemon or a
  # scheduled pm2-runtime. Identify the live listener's actual host before a
  # CLI call: running pm2 jlist against an absent RPC pipe starts a stray daemon.
  $listenerPids = @(Get-NetTCPConnection -LocalPort $HttpPort -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique)
  if ($listenerPids.Count -ne 1) { return }
  $listener = Get-CimInstance Win32_Process -Filter "ProcessId=$($listenerPids[0])"
  if (!$listener -or $listener.Name -ne 'node.exe' -or !$listener.ParentProcessId) { return }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.ParentProcessId)"
  if (!$parent -or $parent.Name -ne 'node.exe' -or
      $parent.CommandLine -notmatch '[\\/]pm2[\\/](lib[\\/]Daemon\.js|bin[\\/]pm2-runtime)(?=["\s]|$)') { return }
  $identity = Invoke-CimMethod -InputObject $parent -MethodName GetOwnerSid
  if (!$identity.Sid -or ($ExpectedSid -and $identity.Sid -ne $ExpectedSid)) { return }
  $listenerIdentity = Invoke-CimMethod -InputObject $listener -MethodName GetOwnerSid
  if ($listenerIdentity.Sid -ne $identity.Sid) { return }
  try { if (![IO.Directory]::GetFiles('\\.\pipe\','rpc.sock').Length) { return } } catch { return }
  $pm2Path = Join-Path $Root 'node_modules\.bin\pm2.cmd'
  if (![IO.File]::Exists($pm2Path)) {
    $pm2 = Get-Command pm2.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$pm2) { return }
    $pm2Path = $pm2.Source
  }
  $previous = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $raw = & $pm2Path jlist 2>$null
    if ($LASTEXITCODE -ne 0) { return }
  } finally { [Console]::OutputEncoding = $previous }
  $expected = Join-Path $Root 'packages\core-backend\dist\src\index.js'
  if (!(Test-Pm2BackendListing ($raw -join '') $expected $listener.ProcessId)) { return }
  return @{ Command=$pm2Path; AppPid=[int]$listener.ProcessId; Sid=$identity.Sid }
}

function Resolve-BackendSid([string]$ConfiguredSid,$RunningBackend) {
  if ($RunningBackend.Sid) {
    if ($ConfiguredSid -and $RunningBackend.Sid -ne $ConfiguredSid) {
      throw 'BackendIdentity differs from the account running the installed backend.'
    }
    return $RunningBackend.Sid
  }
  if ($ConfiguredSid) { return $ConfiguredSid }
  throw 'Cannot identify the installed PM2 backend account. Supply -BackendIdentity in install-elearning-silo.ps1 before provisioning.'
}

if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  throw 'Use elevated 64-bit Windows PowerShell on Windows x64.'
}
$current = [Security.Principal.WindowsIdentity]::GetCurrent()
if (!([Security.Principal.WindowsPrincipal]::new($current)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'The Silo media installer needs an elevated administrator.'
}
$app = (Resolve-Path -LiteralPath $AppRoot).Path.TrimEnd('\')
$payload = (Resolve-Path -LiteralPath $PayloadRoot).Path.TrimEnd('\')
if (![IO.Path]::IsPathRooted($StateRoot) -or $StateRoot -notmatch '^[A-Za-z]:[\\/]') { throw 'StateRoot must be an absolute local drive path.' }
$state = [IO.Path]::GetFullPath($StateRoot).TrimEnd('\')
if ($state -notmatch '^[A-Za-z]:\\[^"]+' -or $state.Contains('"') -or (Test-NestedPath $state $app) -or (Test-NestedPath $app $state) -or (Test-NestedPath $state $payload) -or (Test-NestedPath $payload $state)) {
  throw 'Select a separate persistent state directory outside the application and payload.'
}
foreach ($p in @($app,$payload,$state)) { Assert-NoReparsePath $p }
$envChoices = @(@((Join-Path $app 'app.env'),(Join-Path $app 'docker\app.env')) | Where-Object { [IO.File]::Exists($_) })
if ($envChoices.Count -ne 1) { throw 'Exactly one effective app.env (root or docker) is required. Resolve ambiguous or absent files first.' }
$envPath = $envChoices[0]
if ($EnvFile -and [IO.Path]::GetFullPath($EnvFile) -ne $envPath) { throw 'EnvFile must be the file the installed PM2 backend actually loads.' }
Assert-NoReparsePath $envPath
$probeService = Join-Path $app 'packages\core-backend\dist\src\services\elearning-media-probe.js'
$s3Service = Join-Path $app 'packages\core-backend\dist\src\services\elearning-media-s3.js'
if (![IO.File]::Exists($s3Service) -or ![IO.File]::Exists($probeService)) { throw 'Install the matching media-enabled backend release first.' }
$s3Code = [IO.File]::ReadAllText($s3Service)
foreach ($key in @('ELEARNING_MEDIA_S3_CA_FILE','ELEARNING_MEDIA_S3_ACCESS_KEY_ID','ELEARNING_MEDIA_S3_SECRET_ACCESS_KEY')) {
  if (!$s3Code.Contains($key)) { throw 'Installed backend does not support the offline video profile. Upgrade the app first.' }
}
if (![IO.File]::ReadAllText($probeService).Contains('ELEARNING_MEDIA_FFPROBE_PATH')) { throw 'Installed backend does not support the bundled media probe.' }
$original = [IO.File]::ReadAllText($envPath)
$config = Read-Environment $original
if ($config.NODE_ENV -cne 'production') { throw 'The prepared test backend must run with NODE_ENV=production.' }
$backendPort = if ($config.PORT) { [int]$config.PORT } else { 8900 }
$backendSid = $null
if ($BackendIdentity) {
  $backendSid = if ($BackendIdentity -match '^S-1-') { [Security.Principal.SecurityIdentifier]::new($BackendIdentity).Value } else {
    ([Security.Principal.NTAccount]::new($BackendIdentity)).Translate([Security.Principal.SecurityIdentifier]).Value
  }
}
$node = Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$nodePath = $node.Source
$backendSid = Resolve-BackendSid $backendSid (Get-RunningBackend $app $backendPort)
$endpoint = 'https://127.0.0.1:' + $Port
$bucket = 'elearning-videos'
$manifest = Join-Path $state 'installation.json'
$isNew = ![IO.Directory]::Exists($state)
foreach ($quota in @('ELEARNING_MEDIA_MAX_OBJECT_BYTES','ELEARNING_MEDIA_ORG_QUOTA_BYTES')) {
  if ($config[$quota] -and (($config[$quota] -notmatch '^[1-9][0-9]{0,15}$') -or ([decimal]$config[$quota] -gt 9007199254740991))) {
    throw "Invalid existing $quota. Set a positive safe integer in bytes."
  }
}
if ($config.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET -and $config.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET.Length -lt 32) {
  throw 'Existing media playback signing secret is too short. Correct it before provisioning.'
}
if ($isNew -and ($config.Keys | Where-Object { $_ -like 'ELEARNING_MEDIA_S3_*' -and $config[$_] })) {
  throw 'Existing or partial e-learning S3 configuration found. Keep the external store or migrate it separately.'
}
if (!$isNew -and ![IO.File]::Exists($manifest)) { throw 'Existing unrecognized state directory. Select a new path or restore the complete installation.' }
$payloadHashes = Get-PayloadHashes $payload
$runner = Join-Path $PSScriptRoot 'start-elearning-silo.ps1'
if (![IO.File]::Exists($runner)) { throw 'Bundled server task runner is missing.' }
. $runner
$runnerPath = Join-Path $state 'bin\start-elearning-silo.ps1'
$runnerHash = (Get-FileHash -LiteralPath $runner -Algorithm SHA256).Hash
$powerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$actionArgs = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $runnerPath + '"'
$task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  $action = @($task.Actions)
  if ($isNew -or $action.Count -ne 1 -or $action[0].Execute -ne $powerShell -or $action[0].Arguments -cne $actionArgs -or !(Test-LocalServicePrincipal $task.Principal.UserId)) {
    throw 'Scheduled task name is already used by another configuration.'
  }
}
$managed = @{
  ELEARNING_MEDIA_S3_BUCKET = $bucket
  ELEARNING_MEDIA_S3_REGION = 'us-east-1'
  ELEARNING_MEDIA_S3_ENDPOINT = $endpoint
  ELEARNING_MEDIA_S3_FORCE_PATH_STYLE = 'true'
  ELEARNING_MEDIA_S3_CA_FILE = (Join-Path $state 'app-ca.pem')
  ELEARNING_MEDIA_FFPROBE_PATH = (Join-Path $state 'bin\ffprobe.exe')
}
$exclusive = [Threading.Mutex]::new($false, 'Global\MetaSheet-Elearning-Silo-Provision')
$locked = $false
$aliasWas = [Environment]::GetEnvironmentVariable('MC_HOST_elearnlocal','Process')
$insecureWas = [Environment]::GetEnvironmentVariable('MC_INSECURE','Process')
$pendingRoot = $null
try {
  try { $locked = $exclusive.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
  if (!$locked) { throw 'Another local media provisioning operation is running.' }
  if ($isNew) {
    if ([IO.Directory]::Exists($state)) { throw 'State was created by a competing install. Rerun.' }
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw 'Loopback media port is already in use.' }
    $parent = Split-Path -Parent $state
    [void][IO.Directory]::CreateDirectory($parent)
    $pendingRoot = Join-Path $parent ('.media-init-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($pendingRoot)
    $readers = @{$localServiceSid='ReadAndExecute'}
    $readers[$backendSid] = 'ReadAndExecute'
    # Only traverse the actual state root; permissions for child files are assigned below.
    Set-PrivateAcl $pendingRoot @{} -Directory
    foreach ($dir in @('bin','certs\CAs','mcli\certs\CAs','data')) {
      [void][IO.Directory]::CreateDirectory((Join-Path $pendingRoot $dir))
    }
    foreach ($name in $payloadHashes.Keys) {
      [IO.File]::Copy((Join-Path $payload $name),(Join-Path $pendingRoot ('bin\' + $name)))
    }
    [IO.File]::Copy($runner,(Join-Path $pendingRoot 'bin\start-elearning-silo.ps1'))
    Unblock-File -LiteralPath (Join-Path $pendingRoot 'bin\start-elearning-silo.ps1')
    New-LoopbackTls $pendingRoot
    $server = @{ user=('root' + (New-RandomHex 8)); password=(New-RandomHex 32); port=$Port }
    $appKeys = @{ access=('app' + (New-RandomHex 8)); secret=(New-RandomHex 32); signing=(New-RandomHex 32) }
    Write-PrivateText (Join-Path $pendingRoot 'server.json') ($server | ConvertTo-Json) @{$localServiceSid='Read'}
    Write-PrivateText (Join-Path $pendingRoot 'client.json') ($appKeys | ConvertTo-Json)
    $install = @{ schema=1; engine='pgsty/silo'; appRoot=$app; stateRoot=$state; port=$Port; task=$TaskName; backendSid=$backendSid; runnerHash=$runnerHash; exeHashes=$payloadHashes }
    Write-PrivateText (Join-Path $pendingRoot 'installation.json') ($install | ConvertTo-Json)
    Write-PrivateText (Join-Path $pendingRoot 'initializing') 'First install pending' @{$localServiceSid='Read'}
    # Protect sensitive children before granting root traversal.
    Set-PrivateAcl (Join-Path $pendingRoot 'mcli') @{} -Directory
    Set-PrivateAcl (Join-Path $pendingRoot 'bin') $readers -Directory
    Set-PrivateAcl (Join-Path $pendingRoot 'data') @{$localServiceSid='Modify'} -Directory
    Set-PrivateAcl (Join-Path $pendingRoot 'certs') @{$localServiceSid='ReadAndExecute'} -Directory
    Set-PrivateAcl (Join-Path $pendingRoot 'app-ca.pem') @{$backendSid='Read'}
    Set-PrivateAcl $pendingRoot $readers -Directory
    [IO.Directory]::Move($pendingRoot,$state)
    $pendingRoot = $null
  }
  $owners = @($adminSid,$systemSid,$current.User.Value)
  foreach ($path in @($state,$manifest,(Join-Path $state 'bin'))) { Assert-TrustedMediaPath $path $owners }
  $install = [IO.File]::ReadAllText($manifest) | ConvertFrom-Json
  if ($install.schema -ne 1 -or $install.engine -cne 'pgsty/silo' -or $install.appRoot -ne $app -or $install.stateRoot -ne $state -or $install.port -ne $Port -or $install.task -ne $TaskName -or $install.backendSid -ne $backendSid) {
    throw 'Existing media state belongs to a different backend, service identity, task, or endpoint.'
  }
  foreach ($name in $payloadHashes.Keys) {
    $installed = Join-Path $state ('bin\' + $name)
    Assert-TrustedMediaPath $installed $owners
    if ($install.exeHashes.$name -ne $payloadHashes[$name] -or (Get-FileHash -LiteralPath $installed -Algorithm SHA256).Hash -ne $payloadHashes[$name]) {
      throw 'A media payload version changed. Use a separate planned storage upgrade; existing videos were preserved.'
    }
  }
  Assert-TrustedMediaPath $runnerPath $owners
  if ($install.runnerHash -ne $runnerHash -or (Get-FileHash -LiteralPath $runnerPath -Algorithm SHA256).Hash -ne $runnerHash) { throw 'Installed media task runner differs; restore or upgrade the storage runtime separately.' }
  foreach ($required in @('client.json','server.json','certs\public.crt','certs\private.key','mcli\certs\CAs\media-ca.crt','app-ca.pem','data')) {
    $requiredPath = Join-Path $state $required
    Assert-NoReparsePath $requiredPath
    if (!(Test-Path -LiteralPath $requiredPath)) { throw 'Persistent media state is incomplete. Restore from backup before proceeding.' }
    if ($required -eq 'data') { Assert-TrustedMediaPath $requiredPath ($owners + $localServiceSid) }
    else { Assert-TrustedMediaPath $requiredPath $owners }
  }
  $completed = [IO.File]::Exists((Join-Path $state 'initialized'))
  Assert-SiloVolume $state
  $server = [IO.File]::ReadAllText((Join-Path $state 'server.json')) | ConvertFrom-Json
  $keys = [IO.File]::ReadAllText((Join-Path $state 'client.json')) | ConvertFrom-Json
  if ($server.user -cnotmatch '^root[a-f0-9]{16}$' -or $server.password -cnotmatch '^[a-f0-9]{64}$' -or $server.port -ne $Port -or
      $keys.access -cnotmatch '^app[a-f0-9]{16}$' -or $keys.secret -cnotmatch '^[a-f0-9]{64}$' -or $keys.signing -cnotmatch '^[a-f0-9]{64}$') {
    throw 'Stored media credentials are incomplete or malformed. Restore the original protected state.'
  }
  $managed.ELEARNING_MEDIA_S3_ACCESS_KEY_ID = $keys.access
  $managed.ELEARNING_MEDIA_S3_SECRET_ACCESS_KEY = $keys.secret
  foreach ($key in $managed.Keys) {
    if ($config[$key] -and $config[$key] -cne $managed[$key]) { throw "Existing $key points to another media configuration. No switch was performed." }
  }
  if (!$task) {
    if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { throw 'Media port is occupied before the owned task has started.' }
    $action = New-ScheduledTaskAction -Execute $powerShell -Argument $actionArgs -WorkingDirectory $state
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId $localServiceSid -LogonType ServiceAccount
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    Register-ScheduledTask -TaskPath '\' -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings | Out-Null
  }
  $task = Get-ScheduledTask -TaskPath '\' -TaskName $TaskName
  if ($task.State -ne 'Running') { Start-ScheduledTask -TaskPath '\' -TaskName $TaskName }
  $mcli = Join-Path $state 'bin\mcli.exe'
  $env:MC_INSECURE = 'false'
  $env:MC_HOST_elearnlocal = "https://$($server.user):$($server.password)@127.0.0.1:$Port"
  $ready = $false
  for ($attempt=0; $attempt -lt 120; $attempt++) {
    if (Invoke-Mcli -Arguments @('admin','info','elearnlocal')) { $ready = $true; break }
    Start-Sleep -Seconds 1
  }
  if (!$ready) { throw 'Local media service did not become ready with the stored identity and CA. Restore state or inspect the owned task.' }
  if ($completed) {
    if (!(Invoke-Mcli -Arguments @('stat',"elearnlocal/$bucket"))) { throw 'Expected video bucket is unavailable. Restore the existing bucket before continuing.' }
    if (!(Invoke-Mcli -Arguments @('admin','user','info','elearnlocal',$keys.access))) { throw 'Stored video application account is unavailable; restore it before continuing.' }
  } else {
    $arn = "arn:aws:s3:::${bucket}"
    $policy = @{ Version='2012-10-17'; Statement=@(
      @{Effect='Allow';Action=@('s3:GetBucketLocation');Resource=@($arn)},
      @{Effect='Allow';Action=@('s3:ListBucket');Resource=@($arn);Condition=@{StringLike=@{'s3:prefix'=@('elearning-media/*')}}},
      @{Effect='Allow';Action=@('s3:GetObject','s3:PutObject','s3:DeleteObject');Resource=@("$arn/elearning-media/*")}
    ) }
    $policyFile = Join-Path $state 'mcli\video-policy.json'
    [IO.File]::WriteAllText($policyFile, ($policy | ConvertTo-Json -Depth 8), $utf8)
    if (!(Invoke-Mcli -Arguments @('mb','--ignore-existing',"elearnlocal/$bucket"))) { throw 'Unable to initialize the private video bucket.' }
    if (!(Invoke-Mcli -Arguments @('admin','policy','create','elearnlocal','metasheet-video',$policyFile))) { throw 'Unable to create the scoped media policy.' }
    # Use the known state root as working directory so all CLI arguments other
    # than the validated hex account name are constant. No secret is in argv.
    $userCommand = [Diagnostics.ProcessStartInfo]::new($mcli,("--config-dir mcli --json admin user add elearnlocal " + $keys.access))
    $userCommand.WorkingDirectory = $state
    if (!(Add-ScopedSiloUser $userCommand $keys.access $keys.secret)) { throw 'Unable to provision and verify the scoped application credentials.' }
    if (!(Invoke-Mcli -Arguments @('admin','policy','attach','elearnlocal','metasheet-video','--user',$keys.access))) { throw 'Unable to grant the scoped media policy.' }
    $volume = Read-SiloVolumeIdentity $state
    Write-PrivateText (Join-Path $state 'initialized') ($volume | ConvertTo-Json) @{$localServiceSid='Read'}
  }
  # On a power loss between the receipt and removal, the receipt always wins.
  [IO.File]::Delete((Join-Path $state 'initializing'))
  # Never pass the temporary root alias to PM2 or the application process.
  [Environment]::SetEnvironmentVariable('MC_HOST_elearnlocal',$null,'Process')
  Test-AppStorage $s3Service $managed
  foreach ($key in @('ELEARNING_ENABLED','ELEARNING_CONTENT_ENABLED','ELEARNING_MEDIA_ENABLED','ELEARNING_ASSESSMENT_ENABLED','ELEARNING_ENROLLMENT_ENABLED','ELEARNING_WATCH_CHALLENGE_ENABLED')) { $managed[$key] = 'true' }
  if (!$config.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET) { $managed.ELEARNING_MEDIA_PLAYBACK_SIGNING_SECRET = $keys.signing }
  if (!$config.ELEARNING_MEDIA_MAX_OBJECT_BYTES) { $managed.ELEARNING_MEDIA_MAX_OBJECT_BYTES = '104857600' }
  if (!$config.ELEARNING_MEDIA_ORG_QUOTA_BYTES) { $managed.ELEARNING_MEDIA_ORG_QUOTA_BYTES = '5368709120' }
  Update-Environment $envPath $original $managed $backendSid
  if ($SkipBackendRestart) {
    Write-Host 'Video storage provisioned. Restart the test backend under its existing PM2 service identity to load app.env.'
  } else {
    $pm2 = Get-RunningBackend $app $backendPort $backendSid
    if (!$pm2) {
      Write-Host 'Video storage provisioned. Cannot verify the current PM2 daemon and app identity. Under the existing backend service account, reload the active app.env and restart metasheet-backend with --update-env.'
      exit 2
    }
    foreach ($key in (Read-Environment ([IO.File]::ReadAllText($envPath))).GetEnumerator()) { [Environment]::SetEnvironmentVariable($key.Key,$key.Value,'Process') }
    $pm2Command = $pm2.Command
    & $pm2Command restart metasheet-backend --update-env *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Storage is provisioned. Existing PM2 backend restart failed.' }
    Wait-BackendHealthy $app $backendPort $backendSid
    Write-Host 'Video storage provisioned and the existing test backend restarted. The organization administrator can now install or enable the classroom.'
  }
} finally {
  [Environment]::SetEnvironmentVariable('MC_HOST_elearnlocal',$aliasWas,'Process')
  [Environment]::SetEnvironmentVariable('MC_INSECURE',$insecureWas,'Process')
  # A failed staged first install may be discarded; a published state directory is never deleted.
  if ($pendingRoot -and [IO.Directory]::Exists($pendingRoot)) { [IO.Directory]::Delete($pendingRoot,$true) }
  if ($locked) { $exclusive.ReleaseMutex() }
  $exclusive.Dispose()
}
