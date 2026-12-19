# Run in a disposable PowerShell process. No package registry or site required.
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('cache test ' + [guid]::NewGuid().ToString('N'))
$kit = Join-Path $fixture 'kit'
$root = Join-Path $fixture 'test site'
$offline = Join-Path $kit 'Offline'
$scriptPath = Join-Path $kit 'Prepare-Offline.ps1'
$tool = Join-Path $offline 'pnpm-9.15.9.tgz'
$store = Join-Path $offline 'pnpm-store-v3.tar.gz'
$cache = Join-Path $root '.pnpm-store'
function Expect-Failure([string]$Target, [string]$Pattern) {
    try {
        & $scriptPath -RootDir $Target
    } catch {
        if ($_.Exception.Message -notmatch $Pattern) { throw }
        return
    }
    throw "Expected failure matching $Pattern"
}
function Write-Checksum([string]$File) {
    $hash = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
    [IO.File]::WriteAllText($File + '.sha256', $hash + '  ' + [IO.Path]::GetFileName($File))
}
try {
    $bin = Join-Path $fixture 'nodejs'
    foreach ($dir in @($bin, $offline, $root, (Join-Path $fixture 'v3/files'))) {
        [void][IO.Directory]::CreateDirectory($dir)
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../Prepare-Offline.ps1') -Destination $scriptPath
    $env:COREPACK_HOME = Join-Path $offline 'corepack-cache'
    $env:COREPACK_ENABLE_AUTO_PIN = '0'
    $env:COREPACK_ENABLE_NETWORK = '1'
    $env:npm_config_offline = 'true'
    Expect-Failure $kit 'separate site'
    Expect-Failure $root 'offline settings'
    $env:COREPACK_ENABLE_NETWORK = '0'
    # Stub only Corepack, using the launcher's normal command lookup.
    if ($env:OS -eq 'Windows_NT') {
        $env:ProgramFiles = $fixture
        Set-Content -LiteralPath (Join-Path $bin 'corepack.cmd') -Encoding Ascii -Value @(
            '@echo off',
            'if "%1"=="install" if "%2"=="-g" if "%3"=="--cache-only" exit /b 0',
            'if "%1"=="prepare" if "%2"=="pnpm@9.15.9" if "%3"=="--activate" exit /b 0',
            'if "%1"=="pnpm@9.15.9" if "%2"=="--version" (echo 9.15.9& exit /b 0)',
            'exit /b 2'
        )
    } else {
        $stub = Join-Path $bin 'corepack'
        [IO.File]::WriteAllText($stub, ('#!/bin/sh','case "$1" in','install|prepare) exit 0;;','pnpm@9.15.9) echo 9.15.9;;','*) exit 2;;','esac','' -join "`n"))
        & chmod +x $stub
        $env:PATH = $bin + ':' + $env:PATH
    }
    [IO.File]::WriteAllText($tool, 'synthetic')
    [IO.File]::WriteAllText((Join-Path $fixture 'v3/files/example'), 'cached')
    & tar -czf $store -C $fixture v3
    if ($LASTEXITCODE) { throw 'Could not create fixture archive' }
    foreach ($file in @($tool, $store)) { Write-Checksum $file }
    foreach ($file in @($tool, $store)) {
        [IO.File]::WriteAllText($file + '.sha256', ('0' * 64))
        Expect-Failure $root 'SHA256 mismatch'
        if (Test-Path -LiteralPath $cache) { throw 'Unexpected change on a checksum failure' }
        Write-Checksum $file
    }
    & $scriptPath -RootDir $root
    $entry = Join-Path $cache 'v3/files/example'
    if ([IO.File]::ReadAllText($entry) -ne 'cached') { throw 'Missing entry' }
    [IO.File]::WriteAllText($entry, 'existing')
    & $scriptPath -RootDir $root
    if ([IO.File]::ReadAllText($entry) -ne 'existing') { throw 'Existing file overwritten' }
    if (@(Get-ChildItem -LiteralPath $root -Force).Count -ne 1) { throw 'Unexpected site files' }
    Write-Host 'Offline cache checks passed'
} finally {
    if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
