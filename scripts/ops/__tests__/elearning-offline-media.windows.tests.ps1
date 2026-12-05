#requires -Version 5.1
# Offline acceptance on a DISPOSABLE Windows x64 test VM, running as Administrator.
# Supply two different verified ZIPs with adjacent .sha256 files, an already prepared
# PM2/Node/PostgreSQL app and its normal local nginx maintenance/health gate,
# two synthetic accounts in that app's active learning tenant,
# and a real short MP4. Disconnect external network interfaces before running. The
# fixture JSON is {teacher:{email,password},learner:{email,password}}. The VM retains
# the state and rollback evidence. Revert its test snapshot after inspection.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$AppRoot,
  [Parameter(Mandatory=$true)][string]$PackageA,
  [Parameter(Mandatory=$true)][string]$PackageB,
  [Parameter(Mandatory=$true)][string]$AccountsJson,
  [Parameter(Mandatory=$true)][string]$Video,
  [Parameter(Mandatory=$true)][int]$BackendPort,
  [string]$WebOrigin = 'http://127.0.0.1',
  [string]$WitnessFile = 'apps/web/dist/index.html',
  [string]$EvidenceFile
)
$ErrorActionPreference = 'Stop'
# Emit only controlled phase names, numeric codes and exception types. The CI
# wrapper uses these even if a nested package or browser command fails.
trap {
  Write-Host ("SILO_UAT_EXCEPTION=" + $_.Exception.GetType().Name)
  Write-Host ("SILO_UAT_GATE_LINE=" + [int]$_.InvocationInfo.ScriptLineNumber)
  break
}
Write-Host 'SILO_UAT_CHECK_OFFLINE'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'A real Windows test VM is required.' }
if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Use an x64 Windows shell.' }
$admin = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Use an elevated test shell.' }
if ($BackendPort -lt 1 -or $BackendPort -gt 65535) { throw 'Invalid port.' }
if ($WitnessFile -notmatch '^(apps/web/dist|packages/core-backend/dist)/[A-Za-z0-9_./-]+$' -or
    $WitnessFile.Contains('..')) { throw 'Witness must be an installed application dist file.' }
if (@(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' }).Count -ne 0) {
  throw 'Disconnect test VM network adapters for the offline gate. Loopback must remain available.'
}
$AppRoot = (Resolve-Path -LiteralPath $AppRoot).ProviderPath
$AccountsJson = (Resolve-Path -LiteralPath $AccountsJson).ProviderPath
$Video = (Resolve-Path -LiteralPath $Video).ProviderPath
$candidates = @( (Join-Path $AppRoot 'app.env'), (Join-Path $AppRoot 'docker/app.env') )
$effective = @($candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
if ($effective.Count -ne 1) { throw 'Require exactly one installed app.env.' }
$envFile = $effective[0]
$origin = [uri]$WebOrigin
if ($origin.Scheme -notin @('http','https') -or $origin.Host -ne '127.0.0.1' -or $origin.AbsolutePath -ne '/' -or
    $origin.UserInfo -or $origin.Query -or $origin.Fragment -or $origin.Port -eq $BackendPort) {
  throw 'Use the loopback reverse proxy web origin, independently of the backend port.'
}
$publicHealth = $origin.GetLeftPart([UriPartial]::Authority) + '/api/health'
$backendHealth = "http://127.0.0.1:$BackendPort/health"
foreach ($endpoint in @($publicHealth,$backendHealth)) {
  if ((Invoke-WebRequest -UseBasicParsing -Uri $endpoint -TimeoutSec 5).StatusCode -ne 200) { throw 'Prepared public proxy and backend health checks are required.' }
}
$stateRoot = Join-Path $env:ProgramData 'MetaSheet/CloudClassroomMedia'
if ((Test-Path -LiteralPath $stateRoot) -or (Get-ScheduledTask -TaskName 'MetaSheet-Elearning-Silo' -ErrorAction SilentlyContinue)) {
  throw 'Use a fresh VM snapshot. Existing video state or task found.'
}
$run = Join-Path $env:LOCALAPPDATA ('ms-video-uat-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$null = New-Item -ItemType Directory -Path $run
$receipt = Join-Path $run 'course.json'
$driver = Join-Path $PSScriptRoot 'elearning-offline-media-http.mjs'

function Read-Package([string]$Zip, [string]$Slot) {
  $archive = (Resolve-Path -LiteralPath $Zip).ProviderPath
  $line = (Get-Content -Raw -LiteralPath "$archive.sha256").Trim()
  if ($line -notmatch '^([0-9a-fA-F]{64})(?:\s+\*?[^\r\n]+)?$') { throw 'Invalid release checksum.' }
  $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash
  if ($actualSha -ne $Matches[1]) { throw 'Package checksum mismatch.' }
  # Stock deployment uses .NET extraction. MSZipFile preserves exact bytes of Unix-authored archives.
  # Use short staging paths on Windows (the node distribution contains deeply nested paths).
  $stage = Join-Path $env:SystemDrive ('ms-v' + [guid]::NewGuid().ToString('N').Substring(0,8))
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($archive,$stage)
  $manifests = @(Get-ChildItem -LiteralPath $stage -Recurse -File -Filter 'BUILD_PROVENANCE.json')
  if ($manifests.Count -ne 1) { throw 'A single package provenance record is required.' }
  $pkgRoot = $manifests[0].Directory.FullName
  $source = (Get-Content -Raw -LiteralPath $manifests[0].FullName | ConvertFrom-Json).gitCommit
  if ($source -notmatch '^[0-9a-f]{40}$') { throw 'Package lacks a pinned source revision.' }
  return @{ Archive=$archive; SHA256=$actualSha; Root=$pkgRoot; Source=$source; Witness=(Get-FileHash -LiteralPath (Join-Path $pkgRoot $WitnessFile)).Hash }
}
function Assert-InstalledRelease($Package) {
  if ((Get-FileHash -LiteralPath (Join-Path $AppRoot $WitnessFile)).Hash -ne $Package.Witness) { throw 'Installed application witness differs from the package.' }
}
function Apply-Package($Package) {
  $upgrader = Join-Path $Package.Root 'scripts/ops/multitable-onprem-package-upgrade-inplace.ps1'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $upgrader -PackageArchive $Package.Archive -RootDir $AppRoot -EnvFile $envFile -HealthUrl $publicHealth -BackendHealthUrl $backendHealth
  if ($LASTEXITCODE -ne 0) { Write-Host ("SILO_UAT_CHILD_EXIT=" + $LASTEXITCODE); throw 'Normal package upgrade failed.' }
  Assert-InstalledRelease $Package
}
function Install-Media($Package) {
  & (Join-Path $Package.Root 'install-cloud-course-video.bat') $AppRoot
  if ($LASTEXITCODE -ne 0) { Write-Host ("SILO_UAT_CHILD_EXIT=" + $LASTEXITCODE); throw 'Offline media installation failed.' }
}
function Verify-Playback([string]$Phase) {
  & node $driver $Phase $origin.AbsoluteUri $AccountsJson $Video $receipt $AppRoot
  if ($LASTEXITCODE -ne 0) { Write-Host ("SILO_UAT_CHILD_EXIT=" + $LASTEXITCODE); throw "Protected course playback check failed ($Phase)." }
}

function Verify-Browser([string]$Phase) {
  $browserDriver = Join-Path $PSScriptRoot 'elearning-silo-windows-browser.mjs'
  $browserResult = Join-Path $run ("browser-$Phase.json")
  & node $browserDriver $AppRoot $origin.AbsoluteUri $AccountsJson $receipt $browserResult | Out-Host
  if ($LASTEXITCODE -ne 0) { Write-Host ("SILO_UAT_CHILD_EXIT=" + $LASTEXITCODE); throw "Browser could not play the original course ($Phase)." }
  return (Get-Content -LiteralPath $browserResult -Raw | ConvertFrom-Json)
}

Write-Host 'SILO_UAT_READ_A'
$a = Read-Package $PackageA 'A'
Write-Host 'SILO_UAT_READ_B'
$b = Read-Package $PackageB 'B'
if ($a.Source -eq $b.Source -or $a.Witness -eq $b.Witness) {
  throw 'Use different app revisions and a dist witness that changes across A and B.'
}
if (-not (Test-Path -LiteralPath (Join-Path $a.Root 'install-cloud-course-video.bat'))) { throw 'Package A must include the offline video payload.' }

# Use the documented single command for first installation, including the normal
# upgrade, its maintenance handling, independent nginx and backend health checks.
Write-Host 'SILO_UAT_INSTALL_A'
& (Join-Path $a.Root 'install-cloud-course-video.bat') $AppRoot $a.Archive
if ($LASTEXITCODE -ne 0) { Write-Host ("SILO_UAT_CHILD_EXIT=" + $LASTEXITCODE); throw 'Combined application and video storage installation failed.' }
Write-Host 'SILO_UAT_VERIFY_A'
Assert-InstalledRelease $a
Write-Host 'SILO_UAT_UPLOAD_AND_PLAY'
Verify-Playback 'before'
Write-Host 'SILO_UAT_EDGE_A'
$before = Verify-Browser 'before'
$caHash = (Get-FileHash -LiteralPath (Join-Path $stateRoot 'app-ca.pem')).Hash
Write-Host 'SILO_UAT_UPGRADE_B'
Apply-Package $b
# Prove playback directly after ordinary upgrade, before any repair or reinstall.
Write-Host 'SILO_UAT_PLAY_B'
Verify-Playback 'after'
Write-Host 'SILO_UAT_EDGE_B'
$after = Verify-Browser 'after'
Write-Host 'SILO_UAT_REINSTALL'
if (Test-Path -LiteralPath (Join-Path $b.Root 'install-cloud-course-video.bat')) { Install-Media $b } else { Install-Media $a }
Write-Host 'SILO_UAT_PLAY_B'
Verify-Playback 'after'
if ((Get-FileHash -LiteralPath (Join-Path $stateRoot 'app-ca.pem')).Hash -ne $caHash) { throw 'TLS trust identity changed unexpectedly.' }
if (@(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' }).Count -ne 0) { throw 'Offline gate lost network isolation.' }
if ($EvidenceFile) {
  $report = [ordered]@{
    platform='Windows x64'; result='pass'; network='Disconnected adapters verified before and after'
    releases=@{ A=@{commit=$a.Source;zipSHA256=$a.SHA256;installedDistSHA256=$a.Witness}; B=@{commit=$b.Source;zipSHA256=$b.SHA256;installedDistSHA256=$b.Witness} }
    firstInstall='combined documented upgrade and private media installer'
    originalLearnerEnrollment=$true; originalCourseAndMedia=$true; persistedObjectKeyAndCredentials=$true
    privateStoreAndProtectedRangeBytesMatch=$true; videoSHA256=$after.sha256; bytes=$after.bytes
    edgeBefore=$before; edgeAfter=$after; reinstallationVerified=$true
  }
  $report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $EvidenceFile -Encoding UTF8
}
Write-Host 'PASS: offline first install, protected playback, actual application upgrade, repeat install and persistent video bytes.'
