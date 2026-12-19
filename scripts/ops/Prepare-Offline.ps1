# Preload only pnpm's tool cache and content-addressed file store.
# No app overlay, database connection, PM2 command or YiDa operation.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$RootDir)
$ErrorActionPreference = 'Stop'
$offline = Join-Path $PSScriptRoot 'Offline'
function Confirm-TransferFile([string]$File) {
    $line = (Get-Content -LiteralPath ($File + '.sha256') -Raw).Trim()
    $digest = ($line -split '\s+')[0]
    if ($digest -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash -ne $digest) {
        throw ('SHA256 mismatch: ' + [IO.Path]::GetFileName($File))
    }
}
function Assert-PlainDirectory([string]$Dir) {
    $item = Get-Item -LiteralPath $Dir -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw ('Expected an ordinary directory: ' + $Dir)
    }
}
function Copy-MissingCache([string]$Source,[string]$Destination) {
    if (!(Test-Path -LiteralPath $Destination)) {
        [IO.Directory]::Move($Source, $Destination)
        return
    }
    Assert-PlainDirectory $Destination
    foreach ($dir in [IO.Directory]::GetDirectories($Source)) {
        Copy-MissingCache $dir (Join-Path $Destination ([IO.Path]::GetFileName($dir)))
    }
    foreach ($file in [IO.Directory]::GetFiles($Source)) {
        $dest = [IO.Path]::Combine($Destination, [IO.Path]::GetFileName($file))
        if (![IO.File]::Exists($dest)) { [IO.File]::Move($file, $dest) }
    }
}
if (![IO.Path]::IsPathRooted($RootDir)) { throw 'Use an absolute installation directory.' }
$root = (Resolve-Path -LiteralPath $RootDir).ProviderPath
Assert-PlainDirectory $root
$sep = [IO.Path]::DirectorySeparatorChar
$install = $root.TrimEnd($sep) + $sep
$kit = $PSScriptRoot.TrimEnd($sep) + $sep
if ($root -eq [IO.Path]::GetPathRoot($root) -or $kit.StartsWith($install, [StringComparison]::OrdinalIgnoreCase) -or
    $install.StartsWith($kit, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use a separate site directory outside the kit. Do not use a drive root.'
}
if ($env:COREPACK_HOME -ne (Join-Path $offline 'corepack-cache') -or $env:COREPACK_ENABLE_NETWORK -ne '0' -or
    $env:npm_config_offline -ne 'true' -or $env:COREPACK_ENABLE_AUTO_PIN -ne '0') {
    throw 'Use the offline settings in the R89 Windows guide before preparing the cache.'
}
$tool = Join-Path $offline 'pnpm-9.15.9.tgz'
$seed = Join-Path $offline 'pnpm-store-v3.tar.gz'
Assert-PlainDirectory $offline
if (Test-Path -LiteralPath $env:COREPACK_HOME) { Assert-PlainDirectory $env:COREPACK_HOME }
Confirm-TransferFile $tool
Confirm-TransferFile $seed
$version = & node -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or $version -ne '20') { throw 'Use Node.js 20 for this kit.' }
$tarCommand = if ($env:OS -eq 'Windows_NT') { 'tar.exe' } else { 'tar' }
$tarPath = (Get-Command $tarCommand -CommandType Application | Select-Object -First 1).Source
# Use the same Corepack preference as the application bootstrap.
function Get-WindowsToolPathCandidates {
  $candidates = @()
  $programFiles = [Environment]::GetEnvironmentVariable('ProgramFiles')
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')

  foreach ($base in @($programFiles, $programFilesX86, 'C:\Program Files', 'C:\Program Files (x86)')) {
    if (-not [string]::IsNullOrWhiteSpace($base)) {
      $candidates += (Join-Path $base 'nodejs')
    }
  }

  $npmBases = @($env:APPDATA, 'C:\Users\Administrator\AppData\Roaming')
  if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $npmBases += (Join-Path $env:USERPROFILE 'AppData\Roaming')
  }

  foreach ($base in $npmBases) {
    if (-not [string]::IsNullOrWhiteSpace($base)) {
      $candidates += (Join-Path $base 'npm')
    }
  }

  $systemRoot = if ([string]::IsNullOrWhiteSpace($env:SystemRoot)) { 'C:\Windows' } else { $env:SystemRoot }
  $candidates += @(
    (Join-Path $systemRoot 'System32'),
    $systemRoot
  )

  return $candidates | Select-Object -Unique
}

function Resolve-CorepackCommand {
  foreach ($dir in Get-WindowsToolPathCandidates) {
    foreach ($leaf in @('corepack.exe', 'corepack.cmd', 'corepack.ps1')) {
      $candidate = Join-Path $dir $leaf
      if (Test-Path -LiteralPath $candidate) {
        return $candidate
      }
    }
  }

  foreach ($name in @('corepack.cmd', 'corepack')) {
    $command = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command -and -not [string]::IsNullOrWhiteSpace($command.Source)) {
      return $command.Source
    }
  }

  return $null
}

$cp = if ($env:OS -eq 'Windows_NT') {
    Resolve-CorepackCommand
} else {
    (Get-Command corepack -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if ($cp) {
    & $cp install -g --cache-only $tool
    if ($LASTEXITCODE) { throw 'Could not seed the isolated Corepack cache.' }
    & $cp prepare pnpm@9.15.9 --activate
    if ($LASTEXITCODE) { throw 'Offline Corepack activation failed.' }
    $pn = & $cp pnpm@9.15.9 --version
} else {
    $pn = if ($env:OS -eq 'Windows_NT') { & pnpm.cmd --version } else { & pnpm --version }
}
if ($LASTEXITCODE -ne 0 -or $pn -ne '9.15.9') { throw 'Expected pnpm 9.15.9.' }
$stage = Join-Path $root ('.r89-cache-' + [Guid]::NewGuid().ToString('N'))
$store = Join-Path $root '.pnpm-store'
[void][IO.Directory]::CreateDirectory($stage)
try {
    & $tarPath -xzf $seed -C $stage
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath (Join-Path $stage 'v3/files') -PathType Container)) {
        throw 'Could not extract the dependency store.'
    }
    Copy-MissingCache $stage $store
} finally {
    if (Test-Path -LiteralPath $stage) { [IO.Directory]::Delete($stage, $true) }
}
Write-Host 'R89 offline cache ready. Keep these environment settings for the plan and the approved installation.'
