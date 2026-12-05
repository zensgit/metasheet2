#requires -Version 5.1
# This copy runs under LOCAL SERVICE from the protected state directory.
$ErrorActionPreference = 'Stop'
function Read-MinioVolumeIdentity([string]$Root) {
  $format = Join-Path $Root 'data/.minio.sys/format.json'
  if (![IO.File]::Exists($format)) { throw 'Expected MinIO data volume is missing; restore it before starting.' }
  $record = [IO.File]::ReadAllText($format) | ConvertFrom-Json
  $cluster = [Guid]::Empty; $disk = [Guid]::Empty
  if (![Guid]::TryParse([string]$record.id,[ref]$cluster) -or $cluster -eq [Guid]::Empty -or
      ![Guid]::TryParse([string]$record.xl.this,[ref]$disk) -or $disk -eq [Guid]::Empty) {
    throw 'Expected MinIO data format is invalid. Restore the original persistent volume.'
  }
  return (@{ deployment=$cluster.ToString(); disk=$disk.ToString() })
}

function Assert-MinioVolume([string]$Root) {
  $evidence = Join-Path $Root 'initialized'
  $pending = Join-Path $Root 'initializing'
  if ([IO.File]::Exists($evidence)) {
    $expected = [IO.File]::ReadAllText($evidence) | ConvertFrom-Json
    $actual = Read-MinioVolumeIdentity $Root
    if ($actual.deployment -ne $expected.deployment -or $actual.disk -ne $expected.disk) {
      throw 'Unexpected MinIO volume identity. Restore the original persistent volume before starting.'
    }
  } elseif (![IO.File]::Exists($pending)) {
    throw 'Missing media initialization receipt. Restore the complete persistent state before starting.'
  }
}

# The installer imports the checks without launching the server.
if ($MyInvocation.InvocationName -eq '.') { return }
$root = Split-Path -Parent $PSScriptRoot
Assert-MinioVolume $root
$settings = Get-Content -LiteralPath (Join-Path $root 'server.json') -Raw | ConvertFrom-Json
$env:MINIO_ROOT_USER = $settings.user
$env:MINIO_ROOT_PASSWORD = $settings.password
$env:MINIO_BROWSER = 'off'
$env:MINIO_REGION_NAME = 'us-east-1'
& (Join-Path $PSScriptRoot 'minio.exe') server --address ('127.0.0.1:' + $settings.port) --certs-dir (Join-Path $root 'certs') (Join-Path $root 'data')
exit $LASTEXITCODE
