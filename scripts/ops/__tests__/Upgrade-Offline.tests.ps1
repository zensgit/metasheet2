# Runs Upgrade-Offline.ps1 against a made-up kit and site. The installer, the YiDa companion and the backend are stand-ins.
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('upgrade-test-' + [guid]::NewGuid().ToString('N'))
$kit = Join-Path $fixture 'kit'
$site = Join-Path $fixture 'site'
$config = Join-Path $fixture 'own config\app.env'
$calls = Join-Path $fixture 'calls.log'
$commit = 'c' * 40
$stem = 'metasheet-multitable-onprem-v0-test-' + $commit.Substring(0, 10)
$old = 'a' * 40
$port = 18900 + (Get-Random -Maximum 500)
$server = $null
$path = $env:PATH

function Write-Text([string]$File, [string]$Text) { [IO.File]::WriteAllText($File, $Text, (New-Object Text.UTF8Encoding($true))) }
function Write-Checksum([string]$File) {
  [IO.File]::WriteAllText($File + '.sha256', (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLower() + '  ' + [IO.Path]::GetFileName($File))
}
function Reset-Site([string]$Commit, [string[]]$Ledger) {
  Write-Text (Join-Path $site 'BUILD_PROVENANCE.json') "{`"gitCommit`":`"$Commit`"}"
  Write-Text (Join-Path $site 'ledger.json') (ConvertTo-Json @($Ledger))
  [IO.File]::WriteAllText((Join-Path $fixture 'installer-exit'), '0')
}
function Get-Calls { if (Test-Path -LiteralPath $calls) { @(Get-Content -LiteralPath $calls) } else { @() } }
# The shell that a site uses, whatever shell runs this test.
function Invoke-Step([string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $text = powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $kit 'Upgrade-Offline.ps1') @Arguments 2>&1 | Out-String
  return [pscustomobject]@{ Code = $LASTEXITCODE; Text = $text }
}
function Expect-Refusal([string]$Name, [string[]]$Arguments, [string]$NewCalls = '') {
  $before = (Get-Calls).Count
  $result = Invoke-Step $Arguments
  $made = @(Get-Calls | Select-Object -Skip $before | ForEach-Object { ($_ -split '\|')[0] }) -join ','
  if ($result.Code -eq 0 -or $made -ne $NewCalls) { throw "$Name was not refused as expected: exit $($result.Code), installer calls '$made'`n$($result.Text)" }
  Write-Host "ok - $Name"
}
function Expect-Success([string]$Name, [string[]]$Arguments) {
  $result = Invoke-Step $Arguments
  if ($result.Code -ne 0) { throw "$Name failed with exit $($result.Code)`n$($result.Text)" }
  Write-Host "ok - $Name"
  return $result.Text
}
function Get-State { Get-Content -LiteralPath (Join-Path $kit 'upgrade-state.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
function Get-Apply { return @('-Step', 'Apply', '-PlanId', (Get-State).id) }
# What PM2 lists: the process that answers on the port, started from the given site.
function Set-Pm2([string]$Root, [string]$Entry = 'packages\core-backend\dist\src\index.js', [string]$NodeVersion) {
  $backend = @{ status = 'online'; pm_exec_path = (Join-Path $Root $Entry) }
  if ($NodeVersion) { $backend.node_version = $NodeVersion }
  $apps = @(
    if ($NodeVersion) {
      # Same entry point, but this process does not own the port.
      @{ pid = $PID; name = 'metasheet-backend'; pm2_env = @{ status = 'online'; pm_exec_path = $backend.pm_exec_path; node_version = '22.9.0' } }
    }
    @{ pid = $server.Id; name = 'metasheet-backend'; pm2_env = $backend }
  )
  [IO.File]::WriteAllText((Join-Path $fixture 'bin\jlist.json'), (ConvertTo-Json -InputObject $apps -Depth 3 -Compress))
}
function New-Kit {
  if (Test-Path -LiteralPath $kit) { Remove-Item -LiteralPath $kit -Recurse -Force }
  Copy-Item -LiteralPath (Join-Path $fixture 'unpacked') -Destination $kit -Recurse
}

try {
  foreach ($dir in (Join-Path $kit 'R0-YiDa'), $site, (Split-Path $config), (Join-Path $fixture 'bin')) { [void][IO.Directory]::CreateDirectory($dir) }
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../Upgrade-Offline.ps1') -Destination $kit
  Write-Text $config "TEST=1`nREDIS_PORT=6379`nPORT=$port`n"
  $prepared = Join-Path $fixture 'prepared'
  Write-Text (Join-Path $kit 'Prepare-Offline.ps1') "param([string]`$RootDir) [IO.File]::WriteAllText('$prepared', '1'); if (`$env:npm_config_offline -ne 'true') { exit 3 }"
  Write-Text (Join-Path $kit 'R0-migrations.json') "{`"gitCommit`":`"$commit`",`"freshCount`":3,`"pendingFrom`":{`"aaaaaaaaaa`":[`"m2`",`"m3`"],`"bbbbbbbbbb`":[`"m3`"]},`"freshMigrations`":[`"m1`",`"m2`",`"m3`"]}"
  Write-Text (Join-Path $kit "$stem.zip") 'synthetic'
  Write-Text (Join-Path $fixture 'plan.cjs') @'
const fs = require('node:fs'), crypto = require('node:crypto')
const [ledgerFile, out] = process.argv.slice(2), target = 'd'.repeat(64), all = ['m1', 'm2', 'm3']
const have = [].concat(JSON.parse(fs.readFileSync(ledgerFile, 'utf8').replace(/^\uFEFF/, '')))
const hash = names => crypto.createHash('sha256').update(JSON.stringify([target, names.slice().sort()])).digest('hex')
fs.writeFileSync(out, JSON.stringify({ version: 1, direction: 'up', target, before: hash(have), after: hash(all), migrations: all.filter(name => !have.includes(name)) }))
'@
  Write-Text (Join-Path $kit "$stem-deploy-bootstrap.ps1") @"
param([string]`$RootDir, [string]`$PackageArchive, [string]`$EnvFile, [int]`$BackendPort, [string]`$MigrationPlan, [switch]`$PlanMigrations, [switch]`$NoYidaPush)
`$mode = if (`$PlanMigrations) { 'plan' } else { 'apply' }
Add-Content -LiteralPath '$calls' -Value (`$mode, `$RootDir, `$EnvFile, `$BackendPort, [bool]`$NoYidaPush -join '|')
`$ledger = Join-Path `$RootDir 'ledger.json'
if (`$PlanMigrations) { node '$fixture\plan.cjs' `$ledger `$MigrationPlan; exit `$LASTEXITCODE }
`$code = [int][IO.File]::ReadAllText('$fixture\installer-exit')
if (`$code -ne 1) { [IO.File]::WriteAllText(`$ledger, '["m1","m2","m3"]') }
if (Test-Path -LiteralPath '$fixture\slow') { Start-Sleep 5 }
exit `$code
"@
  Write-Text (Join-Path $kit 'R0-YiDa\metasheet-r88-test-package.mjs') @"
const args = process.argv.slice(2)
if (args[0] === 'verify') { console.log('{"ok":true}'); process.exit(0) }
const off = args.includes('--no-yida-push'), flags = [1, 2, 3, 4, 5, 6, 7].map(n => 'FLAG_' + n)
const runningNow = Object.fromEntries(flags.map(key => [key, off ? 'false' : 'true']))
if (process.env.TEST_ONE_SWITCH_DIFFERS) runningNow.FLAG_7 = off ? 'true' : 'false'
console.log(JSON.stringify({ frozenCommit: '$commit', packagedIndex: 'x', currentIndex: 'x', pm2: { online: true },
  yidaPush: { appEnv: args[args.indexOf('--env-file') + 1], flags, willSet: [], runningNow } }))
"@
  foreach ($name in 'R0-migrations.json', "$stem.zip", "$stem-deploy-bootstrap.ps1") { Write-Checksum (Join-Path $kit $name) }
  Copy-Item -LiteralPath $kit -Destination (Join-Path $fixture 'unpacked') -Recurse
  Write-Text (Join-Path $fixture 'server.cjs') "require('node:http').createServer((q, s) => s.end('ok')).listen($port, '127.0.0.1')"
  $server = Start-Process node -ArgumentList ('"' + (Join-Path $fixture 'server.cjs') + '"') -PassThru -WindowStyle Hidden
  $plan = @('-Step', 'Plan', '-RootDir', $site, '-EnvFile', $config)
  $exit = Join-Path $fixture 'installer-exit'
  [IO.File]::WriteAllText((Join-Path $fixture 'bin\pm2.cmd'), "@type `"%~dp0jlist.json`"`r`n")
  $env:PATH = (Join-Path $fixture 'bin') + ';' + $path
  Set-Pm2 $site
  foreach ($i in 1..50) { if (@(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue).Count) { break }; Start-Sleep -Milliseconds 200 }

  Reset-Site $old @('m1')
  $stub = Join-Path $fixture 'bin\node.cmd'
  [IO.File]::WriteAllText($stub, "@echo v24.14.0`r`n")
  $wrong = Invoke-Step $plan
  Remove-Item -LiteralPath $stub
  $message = $wrong.Text -replace '\s', ''
  if ($wrong.Code -eq 0 -or $message -notmatch 'v24\.14\.0' -or $message -notmatch 'Node\.js20' -or $message -notmatch 'PATH.*-StepPlan') {
    throw "missing Node version or recovery instructions: $($wrong.Text)"
  }
  if ((Test-Path -LiteralPath (Join-Path $kit 'upgrade.lock')) -or (Test-Path -LiteralPath $prepared) -or (Get-Calls).Count) {
    throw 'a wrong Node version must stop before locking, preparing or running the installer'
  }
  Expect-Refusal 'apply before a plan' @('-Step', 'Apply', '-PlanId', 'dddddddd')
  Expect-Refusal 'verify before a plan' @('-Step', 'Verify')
  Expect-Refusal 'a plan without the site' @('-Step', 'Plan')
  Reset-Site ('e' * 40) @('m1')
  Expect-Refusal 'an installed version this kit does not support' $plan
  Reset-Site ('b' * 40) @('m1')
  Expect-Refusal 'a ledger that is not the one of the installed version' $plan 'plan'
  Expect-Refusal 'apply after a refused plan' @('-Step', 'Apply', '-PlanId', 'dddddddd')
  Reset-Site $old @('m1')
  $keep = [IO.File]::ReadAllText($config)
  [IO.File]::WriteAllText($config, $keep.Replace("`nPORT=", "`nOTHER="))
  Expect-Refusal 'a configuration without its port' $plan
  [IO.File]::WriteAllText($config, $keep)
  Set-Pm2 (Join-Path $fixture 'other-site')
  Expect-Refusal 'a port on which another site answers' $plan
  Set-Pm2 $site 'tools\other.js'
  Expect-Refusal 'a port on which another program of this site answers' $plan
  Set-Pm2 $site -NodeVersion 'unknown'
  $text = Expect-Success 'plan with an unreadable PM2 Node version' $plan
  if ($text -match 'Node\.js|unknown') { throw "unexpected PM2 version: $text" }
  Set-Pm2 $site

  $text = Expect-Success 'plan' $plan
  if ($text -match 'Node\.js') { throw "PM2 did not supply a version for the listener: $text" }
  $first = Get-Apply
  [IO.File]::WriteAllText($stub, "@echo v20.19.0`r`n@exit /b 1`r`n")
  Expect-Refusal 'node version probe failed' $plan
  Remove-Item -LiteralPath $stub
  if ((Get-State).id -ne $first[3]) { throw 'the failed Node check discarded a previous plan' }
  if ($text -notmatch ('-Step Apply -PlanId ' + $first[3])) { throw 'plan does not show the next command' }
  if ((Get-Calls)[-1] -ne ('plan', $site, $config, $port, 'False' -join '|')) { throw "unexpected installer call: $((Get-Calls)[-1])" }
  Expect-Refusal 'apply without the id' @('-Step', 'Apply')
  Expect-Refusal 'apply for another site' ($first + @('-RootDir', $fixture))
  Expect-Refusal 'apply with another YiDa choice' ($first + '-NoYidaPush')
  Expect-Refusal 'verify before the apply' @('-Step', 'Verify')
  $file = (Get-State).plan
  $keep = [IO.File]::ReadAllText($file)
  [IO.File]::WriteAllText($file, $keep.Replace('"m3"', '"m4"'))
  Expect-Refusal 'apply with a changed plan' $first
  [IO.File]::WriteAllText($file, $keep)
  $package = Join-Path $kit "$stem.zip"
  Write-Text $package 'another package'; Write-Checksum $package
  Expect-Refusal 'apply with a package that was exchanged' $first
  Copy-Item -LiteralPath (Join-Path $fixture "unpacked\$stem.zip") -Destination $package -Force
  Expect-Refusal 'a plan with a damaged package' $plan
  Write-Checksum $package
  Expect-Refusal 'apply after a later plan was refused' $first
  [void](Expect-Success 'plan before a wrong command' $plan)
  $first = Get-Apply
  Expect-Refusal 'a plan with an id' ($plan + @('-PlanId', $first[3]))
  Expect-Refusal 'apply after that command' $first

  Set-Pm2 $site -NodeVersion '24.14.0'
  $text = (Expect-Success 'plan with the YiDa switches on and a Node 24 backend' $plan) -replace '\s', ''
  if ($text -notmatch '24\.14\.0' -or $text -notmatch 'Node\.js20' -or $text -match '22\.9\.0') { throw "expected a warning for the listener: $text" }
  $first = Get-Apply
  Set-Pm2 $site -NodeVersion 'v20.19.0'
  $text = (Expect-Success 'plan again with the YiDa switches off and a Node 20 backend' ($plan + '-NoYidaPush')) -replace '\s', ''
  if ($text -notmatch 'v20\.19\.0' -or $text -match 'Node\.js20|22\.9\.0') { throw "expected the listener version without a warning: $text" }
  Expect-Refusal 'apply of the plan that was replaced' $first
  [void](Expect-Success 'apply with the YiDa switches off' (Get-Apply))
  if ((Get-Calls)[-1] -ne ('apply', $site, $config, $port, 'True' -join '|')) { throw "the YiDa choice was lost: $((Get-Calls)[-1])" }
  Expect-Refusal 'the same plan twice' (Get-Apply)
  [void](Expect-Success 'verify with the YiDa switches off' @('-Step', 'Verify'))
  Expect-Refusal 'another upgrade from the same folder' $plan

  New-Kit; Reset-Site $old @('m1')
  [void](Expect-Success 'plan from a fresh folder' $plan)
  [void](Expect-Success 'apply' (Get-Apply))
  [void](Expect-Success 'verify' @('-Step', 'Verify'))
  Set-Pm2 (Join-Path $fixture 'other-site')
  Expect-Refusal 'verify when another site answers' @('-Step', 'Verify')
  Set-Pm2 $site
  $env:TEST_ONE_SWITCH_DIFFERS = '1'
  Expect-Refusal 'verify with one switch that differs' @('-Step', 'Verify')
  Remove-Item Env:TEST_ONE_SWITCH_DIFFERS

  New-Kit; Reset-Site $old @('m1')
  [void](Expect-Success 'plan before a failure' $plan)
  [IO.File]::WriteAllText($exit, '1')
  Expect-Refusal 'an installer that fails before the migrations' (Get-Apply) 'apply'
  Expect-Refusal 'the same plan after a failure' (Get-Apply)
  [void](Expect-Success 'a new plan after the failure' $plan)
  [IO.File]::WriteAllText($exit, '7')
  Expect-Refusal 'an installer that fails at its very end' (Get-Apply) 'apply'
  Expect-Refusal 'verify although the installer reported a failure' @('-Step', 'Verify') 'plan'

  New-Kit; Reset-Site $old @('m1')
  [void](Expect-Success 'plan before two applies' $plan)
  [IO.File]::WriteAllText((Join-Path $fixture 'slow'), '')
  $before = (Get-Calls).Count
  $line = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $kit 'Upgrade-Offline.ps1')) + (Get-Apply)
  # Started from pwsh, Windows PowerShell would inherit pwsh's module path and fail to load its own core modules.
  $modules = $env:PSModulePath; $env:PSModulePath = $null
  $two = @(1..2 | ForEach-Object { Start-Process powershell.exe -ArgumentList $line -PassThru -WindowStyle Hidden })
  $env:PSModulePath = $modules
  foreach ($one in $two) { [void]$one.Handle }
  foreach ($i in 1..150) { if ((Get-Calls).Count -gt $before) { break }; Start-Sleep -Milliseconds 200 }
  Expect-Refusal 'a plan while an apply is running' $plan
  $codes = @($two | ForEach-Object { $_.WaitForExit(); $_.ExitCode } | Sort-Object)
  if (((Get-Calls).Count - $before) -ne 1 -or $codes[0] -ne 0 -or $codes[1] -eq 0) { throw "two applies: $((Get-Calls).Count - $before) installer runs, exit codes $($codes -join ',')" }
  Write-Host 'ok - of two applies started together only one runs the installer'
  Write-Host 'Offline upgrade checks passed'
} finally {
  $env:PATH = $path
  if ($server) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue }
}
