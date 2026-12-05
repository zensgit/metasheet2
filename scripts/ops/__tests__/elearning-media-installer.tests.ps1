# Portable regression checks for the managed config and integrity contract.
# Run using pwsh -NoProfile -File scripts/ops/__tests__/elearning-media-installer.tests.ps1.
# Windows host provisioning is covered separately by elearning-offline-media.windows.tests.ps1.
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $scriptDir 'install-elearning-silo.ps1'
$errors = $null; $tokens = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($installer,[ref]$tokens,[ref]$errors)
if ($errors) { throw ($errors -join '; ') }
foreach ($file in @('start-elearning-silo.ps1')) {
  [void][Management.Automation.Language.Parser]::ParseFile((Join-Path $scriptDir $file),[ref]$tokens,[ref]$errors)
  if ($errors) { throw ($errors -join '; ') }
}
# Import function definitions only. The Windows installer entry point must never run in unit tests.
foreach ($function in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] },$false)) {
  . ([scriptblock]::Create($function.Extent.Text))
}
function Assert-That($Condition,[string]$Explanation) { if (!$Condition) { throw $Explanation } }
function Assert-Fails([scriptblock]$Action,[string]$Pattern) {
  try { & $Action; throw 'expected rejection' } catch { if ($_.Exception.Message -notmatch $Pattern) { throw } }
}
$utf8 = [Text.UTF8Encoding]::new($false)
$tempParent = if ([IO.Directory]::Exists('/private/tmp')) { '/private/tmp' } else { [IO.Path]::GetTempPath() }
$temp = Join-Path $tempParent ([Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temp)
try {
  . (Join-Path $scriptDir 'start-elearning-silo.ps1')
  $nodePath = (Get-Command node -CommandType Application | Select-Object -First 1).Source
  # Real PM2 environments can have both Path and PATH. Reject ambiguous or
  # stale process identities even when an unrelated app is in the same list.
  $expected = 'C:/app-' + [char]0xfc + '/index.js'
  $entry = '{"name":"metasheet-backend","pid":91,"pm2_env":{"Path":"a","PATH":"b","status":"online","pm_exec_path":"' + $expected + '"}}'
  $other = '{"name":"different","pid":92,"pm2_env":{}}'
  Assert-That (Test-Pm2BackendListing "[$other,$entry]" $expected.ToUpperInvariant() 91) 'Live PM2 process with a case-variant environment was rejected.'
  Assert-That (!(Test-Pm2BackendListing "[$entry,$entry]" $expected 91)) 'Ambiguous process identity passed.'
  Assert-That (!(Test-Pm2BackendListing "[$entry]" $expected 92)) 'Wrong process id passed.'
  Assert-That (!(Test-Pm2BackendListing "[$entry]" ($expected+'-other') 91)) 'Wrong application path passed.'
  Assert-That (!(Test-Pm2BackendListing ("[$entry]".Replace('online','stopped')) $expected 91)) 'Stopped process passed.'
  Assert-That (!(Test-Pm2BackendListing "[$other]" $expected 92)) 'Wrong application name passed.'
  Assert-That (!(Test-Pm2BackendListing 'malformed' $expected 91)) 'Malformed PM2 listing passed.'
  $onlineBackend = @{ Sid='S-1-5-19' }
  Assert-That ((Resolve-BackendSid '' $onlineBackend) -ceq 'S-1-5-19') 'Live PM2 identity lost.'
  Assert-That ((Resolve-BackendSid 'S-1-5-19' $null) -ceq 'S-1-5-19') 'Explicit PM2 identity lost.'
  Assert-Fails { Resolve-BackendSid 'S-1-5-18' $onlineBackend } 'BackendIdentity differs'
  Assert-Fails { Resolve-BackendSid '' $null } 'Cannot identify'
  $state = $temp
  $mcli = 'Invoke-McliFixture'
  function Invoke-McliFixture {
    Assert-That (($args -join '|') -ceq ($mcliArgs -join '|')) 'mcli did not receive its exact arguments.'
    $global:LASTEXITCODE = $mcliExit
  }
  $mcliExit = 0
  $mcliArgs = @('--config-dir',(Join-Path $state 'mcli'),'--json','admin','info','elearnlocal')
  Assert-That (Invoke-Mcli -Arguments @('admin','info','elearnlocal')) 'mcli readiness probe failed.'
  $mcliExit = 1
  Assert-That (!(Invoke-Mcli -Arguments @('admin','info','elearnlocal'))) 'mcli failure lost.'

  # Exercise a real native child's actual stdin bytes and the private response
  # check. Changing PowerShell's normal pipe encoding must not change the bytes.
  $childPath=Join-Path $temp 'fixture-mcli.cjs'
  [IO.File]::WriteAllText($childPath,@'
const fs = require('node:fs')
const assert = require('node:assert/strict')
const mode = process.argv[2]
const key = 'a'.repeat(64)
assert.deepEqual(fs.readFileSync(0), Buffer.from(key + '\n', 'ascii'))
assert.ok(!process.argv.some(arg => arg.includes(key)))
console.log(JSON.stringify({ status: 'success', accessKey: 'app123', secretKey: mode === 'wrong' ? 'invalid' : key }))
process.exitCode = mode === 'fail' ? 1 : 0
'@,$utf8)
  $wireEncodingWas = $OutputEncoding
  try {
    $OutputEncoding = [Text.Encoding]::Unicode
    foreach ($mode in @('ok','wrong','fail')) {
      $cmd = [Diagnostics.ProcessStartInfo]::new($nodePath,('fixture-mcli.cjs '+$mode))
      $cmd.WorkingDirectory = $temp
      $verified = Add-ScopedSiloUser $cmd 'app123' ('a' * 64)
      Assert-That ($verified -eq ($mode -ceq 'ok')) 'Native scoped credential transport or acknowledgement changed.'
    }
  } finally { $OutputEncoding = $wireEncodingWas }
  $volumeRoot = Join-Path $temp 'volume'
  [void][IO.Directory]::CreateDirectory((Join-Path $volumeRoot 'data/.minio.sys'))
  Assert-Fails { Assert-SiloVolume $volumeRoot } 'Missing media initialization receipt'
  $pending = Join-Path $volumeRoot 'initializing'
  [IO.File]::WriteAllText($pending,'First install')
  Assert-SiloVolume $volumeRoot
  $format = Join-Path $volumeRoot 'data/.minio.sys/format.json'
  $layout = @{id=[Guid]::NewGuid().ToString();xl=@{this=[Guid]::NewGuid().ToString()}}
  [IO.File]::WriteAllText($format,($layout | ConvertTo-Json))
  $receipt = Join-Path $volumeRoot 'initialized'
  [IO.File]::WriteAllText($receipt,((Read-SiloVolumeIdentity $volumeRoot) | ConvertTo-Json))
  Assert-SiloVolume $volumeRoot
  # A stale first-install marker can never override the committed receipt.
  $layout.xl.this = [Guid]::NewGuid().ToString()
  [IO.File]::WriteAllText($format,($layout | ConvertTo-Json))
  Assert-Fails { Assert-SiloVolume $volumeRoot } 'Unexpected Silo volume identity'
  [IO.File]::Delete($format)
  Assert-Fails { Assert-SiloVolume $volumeRoot } 'Expected Silo data volume is missing'
  [IO.File]::Delete($pending)
  [IO.File]::Delete($receipt)
  Assert-Fails { Assert-SiloVolume $volumeRoot } 'Missing media initialization receipt'
  $original = "# Keep this comment`r`nDATABASE_URL='synthetic=uri'`r`nELEARNING_ENABLED=false`r`n"
  $envFile = Join-Path $temp 'app.env'
  [IO.File]::WriteAllText($envFile,$original,$utf8)
  $parsed = Read-Environment $original
  Assert-That ($parsed.DATABASE_URL -ceq 'synthetic=uri') 'Unrelated value with equals was not preserved.'
  Assert-Fails { Read-Environment "NODE_ENV=production`nNODE_ENV=test" } 'Duplicate app.env'
  Assert-That (Test-NestedPath 'C:\app\dist' 'C:\app') 'Internal state should be refused.'
  Assert-That (!(Test-NestedPath 'C:\application-data' 'C:\app')) 'Sibling state should be accepted.'
  # Only the NTFS ACL is platform-dependent. Exercise real text writes and File.Replace.
  function Set-PrivateAcl([string]$Path,[hashtable]$Grants,[switch]$Directory) {}
  $settings = @{ELEARNING_ENABLED='true';ELEARNING_MEDIA_S3_BUCKET='video'}
  Update-Environment $envFile $original $settings 'fixture-sid'
  $edited = [IO.File]::ReadAllText($envFile)
  Assert-That ($edited.Contains("# Keep this comment`r`nDATABASE_URL='synthetic=uri'")) 'Unmanaged app.env settings changed.'
  Assert-That ((Read-Environment $edited).ELEARNING_ENABLED -ceq 'true') 'Flag not updated.'
  Assert-That ((Read-Environment $edited).ELEARNING_MEDIA_S3_BUCKET -ceq 'video') 'Bucket missing.'
  Update-Environment $envFile $edited $settings 'fixture-sid'
  Assert-That ($edited -ceq [IO.File]::ReadAllText($envFile)) 'Second install changed app.env.'
  Assert-Fails { Update-Environment $envFile $original @{ELEARNING_ENABLED='another'} 'fixture-sid' } 'changed during provisioning'
  Assert-That ($edited -ceq [IO.File]::ReadAllText($envFile)) 'Failed revision check overwrote settings.'
  $manifest = foreach ($name in @('silo.exe','mcli.exe','ffprobe.exe')) {
    $path = Join-Path $temp $name
    [IO.File]::WriteAllText($path,$name,$utf8)
    (Get-FileHash $path).Hash.ToLowerInvariant() + '  ' + $name
  }
  $sums = Join-Path $temp 'SHA256SUMS'
  [IO.File]::WriteAllLines($sums,[string[]]$manifest,$utf8)
  Assert-That ((Get-PayloadHashes $temp).Count -eq 3) 'Required executables missing.'
  [IO.File]::AppendAllText($sums,$manifest[0] + "`n",$utf8)
  Assert-Fails { Get-PayloadHashes $temp } 'Duplicate executable'
  [IO.File]::WriteAllLines($sums,[string[]]$manifest,$utf8)
  [IO.File]::WriteAllText((Join-Path $temp 'ffprobe.exe'),'changed',$utf8)
  Assert-Fails { Get-PayloadHashes $temp } 'incorrect media payload checksum'
  # Verify the actual stdin transport into Node works for non-ASCII paths and
  # that corrupt readback fails provisioning. The Windows gate uses real S3.
  $provider = Join-Path $temp 'fake-provider.cjs'
  [IO.File]::WriteAllText($provider,@'
const assert = require('node:assert/strict')
exports.createElearningMediaS3Provider = env => {
  assert.equal(env.ELEARNING_MEDIA_S3_CA_FILE, 'certificate-\u00fc')
  let expectedKey, stored
  return {
    async uploadByKey(key, bytes) { expectedKey = key; stored = Buffer.from(bytes) },
    async listMediaBlobsPage() { return [] },
    async hasMediaBlob(key) { assert.equal(key, expectedKey); return Boolean(stored) },
    async downloadRangeByKey(key, a, b) {
      assert.equal(key, expectedKey); return env.fail ? Buffer.alloc(b - a + 1) : stored.subarray(a, b + 1)
    },
    async deleteByKey(key) { assert.equal(key, expectedKey); stored = undefined },
  }
}
'@,$utf8)
  $probeConfig = @{ELEARNING_MEDIA_S3_CA_FILE=('certificate-' + [char]0xfc)}
  Test-AppStorage $provider $probeConfig
  $probeConfig.fail = 'corrupt'
  Assert-Fails { Test-AppStorage $provider $probeConfig } 'Scoped media identity failed'
  Write-Output 'PASS: first-start and restored-volume identity, syntax, settings, idempotence, stale writes, path and executable integrity, application probe transport and corrupted readback.'

} finally { [IO.Directory]::Delete($temp,$true) }
