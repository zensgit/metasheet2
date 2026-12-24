# Internal Windows PowerShell 5.1 worker. Input is two SHA-256 digests (ASCII)
# followed by the proposed UTF-8 bytes on an anonymous pipe. Never echo input.
param([Parameter(Mandatory = $true)][string]$Target)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Measure-R90FileDigest([string]$FileName) {
  $hash = [Security.Cryptography.SHA256]::Create()
  $source = [IO.File]::OpenRead($FileName)
  try {
    return [BitConverter]::ToString($hash.ComputeHash($source)).Replace('-', '').ToLowerInvariant()
  } finally {
    $source.Dispose()
    $hash.Dispose()
  }
}

$draft = $null
try {
  $inputStream = [Console]::OpenStandardInput()
  $header = [byte[]]::new(128)
  $count = 0
  while ($count -lt $header.Length) {
    $n = $inputStream.Read($header, $count, $header.Length - $count)
    if ($n -eq 0) { throw 'missing input' }
    $count += $n
  }
  $text = [Text.Encoding]::ASCII.GetString($header)
  if ($text -cnotmatch '^[a-f0-9]{128}$') { throw 'bad input' }
  $expected = $text.Substring(0, 64)
  $replacement = $text.Substring(64)
  if (![IO.Path]::IsPathRooted($Target) -or (Measure-R90FileDigest $Target) -cne $expected) { throw 'changed' }
  $name = '.r90-' + [Guid]::NewGuid().ToString('N') + '.tmp'
  $candidate = [IO.Path]::Combine([IO.Path]::GetDirectoryName($Target), $name)
  $acl = [IO.File]::GetAccessControl($Target)
  $stream = [IO.FileStream]::new($candidate, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write,
    [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough, $acl)
  $draft = $candidate
  try {
    $inputStream.CopyTo($stream)
    $stream.Flush($true)
  } finally {
    $stream.Dispose()
  }
  if ((Measure-R90FileDigest $draft) -cne $replacement) { throw 'incomplete input' }
  if ((Measure-R90FileDigest $Target) -cne $expected) { throw 'changed' }
  [IO.File]::Replace($draft, $Target, [System.Management.Automation.Language.NullString]::Value)
  $draft = $null
  exit 0
} catch {
  exit 1
} finally {
  if ($draft -and [IO.File]::Exists($draft)) { [IO.File]::Delete($draft) }
}
