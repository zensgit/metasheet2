# Upgrades an existing Windows site from an offline kit, one step at a time: Plan, Apply, Verify.
# Each step stops at its first failed check. Apply needs the id that Plan printed, runs at most once for each plan,
# and reuses the site, configuration, kit files and YiDa choice of that plan. One kit folder upgrades one site.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('Plan', 'Apply', 'Verify')][string]$Step,
  [string]$RootDir,
  [string]$EnvFile,
  [switch]$NoYidaPush,
  [string]$PlanId
)
$ErrorActionPreference = 'Stop'
$kit = $PSScriptRoot
$stateFile = Join-Path $kit 'upgrade-state.json'
$self = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Upgrade-Offline.ps1'
$fileHashes = @()

function Read-JsonFile([string]$File) { Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json }

function Get-KitFile([string]$Name) {
  $found = @(Get-ChildItem -LiteralPath $kit -File | Where-Object { $_.Name -like $Name })
  if ($found.Count -ne 1) { throw "套件目录里应当只有一个 $Name，实际有 $($found.Count) 个。请重新解压到全新目录。" }
  $file = $found[0].FullName
  $sha = ((Get-Content -LiteralPath ($file + '.sha256') -Raw).Trim() -split '\s+')[0]
  if ($sha -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $sha) {
    throw "文件校验失败：$($found[0].Name)"
  }
  Write-Host "SHA256 OK  $($found[0].Name)"
  $script:fileHashes += $sha
  return $file
}

# The plan must hold exactly the migrations this kit expects for the installed version, and its fingerprints
# must be those of the expected ledgers. 'recheck' is the state after a finished upgrade: nothing left to run.
function Confirm-Plan([string]$File, [string]$Source) {
  $js = @'
const fs = require("node:fs"), crypto = require("node:crypto"), assert = require("node:assert/strict");
const read = file => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const [plan, source, manifest] = process.argv.slice(2);
const p = read(plan), m = read(manifest), all = m.freshMigrations;
assert.equal(all.length, m.freshCount); assert.equal(new Set(all).size, m.freshCount);
const pending = source === "recheck" ? [] : m.pendingFrom[source];
assert.ok(Array.isArray(pending) && pending.every(name => all.includes(name)));
assert.equal(p.version, 1); assert.equal(p.direction, "up"); assert.match(p.target, /^[0-9a-f]{64}$/);
assert.deepEqual(p.migrations.slice().sort(), pending.slice().sort());
const hash = names => crypto.createHash("sha256").update(JSON.stringify([p.target, names.slice().sort()])).digest("hex");
assert.equal(p.before, hash(all.filter(name => !pending.includes(name)))); assert.equal(p.after, hash(all));
console.log("Ledger OK: " + (all.length - pending.length) + " -> " + all.length + ", pending " + pending.length);
'@
  $js | node - $File $Source $manifestFile
  if ($LASTEXITCODE) { throw '数据库的迁移记录与本套件支持的原版不符。没有执行升级，请核实原版和数据库。' }
}

# Whatever listens on the port must be the backend that PM2 runs from this site. The configuration may name another port
# than the running backend uses, and a health check there would be answered by somebody else.
function Confirm-Port($State) {
  $js = @'
const { execSync } = require("node:child_process"), path = require("node:path");
const text = execSync("pm2 jlist", { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] });
const entry = path.join("packages", "core-backend", "dist", "src", "index.js");
for (const app of JSON.parse(text.slice(Math.max(0, text.indexOf("[{"))))) {
  const script = path.relative(process.argv[2], String(app.pm2_env.pm_exec_path)).toLowerCase();
  if (app.name === "metasheet-backend" && app.pm2_env.status === "online" && script === entry) {
    const version = app.pm2_env.node_version;
    const node = typeof version === "string" && /^v?\d+\.\d+\.\d+$/.test(version) ? version : "";
    console.log(JSON.stringify({ pid: String(app.pid), node }));
  }
}
'@
  $own = @($js | node - $State.root | ForEach-Object { $_ | ConvertFrom-Json })
  if ($LASTEXITCODE) { throw '读取 PM2 的进程列表失败。请使用原服务账户和原来的 PM2_HOME。' }
  $listening = @(Get-NetTCPConnection -State Listen -LocalPort $State.port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  if (!$listening.Count -or @($listening | Where-Object { $own.pid -notcontains "$_" }).Count) {
    throw "端口 $($State.port) 上运行的不是这个站点的后端。请核对配置文件里的 PORT 和 PM2 里正在运行的实例。"
  }
  Write-Host "OK  端口 $($State.port) 属于这个站点的后端"
  if ($Step -eq 'Plan') {
    $backend = @($own | Where-Object { $listening -contains $_.pid })
    if ($backend.Count -eq 1 -and $backend[0].node) {
      $message = "PM2 显示当前后端使用 Node.js $($backend[0].node)。"
      if ($backend[0].node -match '^v?20\.') { Write-Host $message }
      else { Write-Warning "$message 预检将继续。升级完成后，请确认后端使用 Node.js 20。" }
    }
  }
}

# The caller runs powershell.exe itself, without a pipe: a process that the installer leaves running must not hold one open.
function Get-BootstrapArguments($State, [string]$PlanFile) {
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $boot, '-RootDir', $State.root, '-PackageArchive', $zip,
    '-EnvFile', $State.envFile, '-BackendPort', "$($State.port)", '-MigrationPlan', $PlanFile)
  if ($State.noYidaPush) { $arguments += '-NoYidaPush' }
  return $arguments
}

function New-PlanFile { Join-Path $kit ('plan-' + [Guid]::NewGuid().ToString('N') + '.json') }

# Check before creating the lock or retiring an unused plan.
if ($Step -eq 'Plan') {
  try { $version = & node --version 2>$null } catch { $version = '' }
  if ($LASTEXITCODE -ne 0 -or "$version" -notmatch '^v?\d+\.\d+\.\d+$') { $version = '' }
  if ($version -notmatch '^v?20\.') {
    $found = if ($version) { "当前窗口使用的是 Node.js $version" } else { '无法读取当前窗口的 Node.js 版本' }
    throw "${found}。未做任何更改。请把 Node.js 20 所在目录放到当前窗口的 PATH 最前面，再执行 -Step Plan。"
  }
}

# One step at a time in this folder: a plan cannot change under an apply that is running.
try { $lock = [IO.File]::Open((Join-Path $kit 'upgrade.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) } catch {
  throw "这个目录里有另一个升级步骤正在运行，或目录不可写：$($_.Exception.Message)"
}
try {
  # Next to its plan file a plan has two marks: '.started' once an apply was begun, '.done' once the installer reported success.
  $state = if (Test-Path -LiteralPath $stateFile) { Read-JsonFile $stateFile } else { $null }
  if ($Step -eq 'Plan') {
    if ($state) {
      if (Test-Path -LiteralPath ($state.plan + '.done')) {
        throw '用这个目录已经完成过一次升级。核验请执行 -Step Verify。升级其他站点时，请把外包解压到另一个全新目录。'
      }
      # From here on an unused earlier plan cannot be applied, whatever becomes of this one. A used one cannot be applied
      # again anyway, and stays available to Verify until a new plan replaces it.
      if (!(Test-Path -LiteralPath ($state.plan + '.started'))) { Remove-Item -LiteralPath $stateFile }
    }
    if ($PlanId) { throw '预检不接受 -PlanId。' }
  } else {
    if ($RootDir -or $EnvFile -or $NoYidaPush) { throw '目录、配置和宜搭选择沿用预检时的值。需要修改时请重新预检。' }
    if (!$state) { throw '没有预检结果，请先执行 -Step Plan。' }
    $begun = Test-Path -LiteralPath ($state.plan + '.started')
    if ($Step -eq 'Verify' -and !$begun) { throw '还没有执行升级，不能核验。' }
    if ($Step -eq 'Apply' -and $PlanId -ne $state.id) { throw '编号与最近一次预检不符。请把预检最后显示的命令整行复制执行。' }
    if ($Step -eq 'Apply' -and $begun) { throw '这份预检已经用过一次。请先按 START-HERE.txt 第六节核对现场，需要再次执行时重新预检。' }
  }

  $manifestFile = Get-KitFile 'R*-migrations.json'
  $manifest = Read-JsonFile $manifestFile
  $short = $manifest.gitCommit.Substring(0, 10)
  $boot = Get-KitFile "metasheet-multitable-onprem-*-$short-deploy-bootstrap.ps1"
  $zip = Get-KitFile "metasheet-multitable-onprem-*-$short.zip"
  if ($state -and $Step -ne 'Plan' -and ($fileHashes -join ' ') -ne $state.files) { throw '套件文件在预检后被更换。请重新解压并重新预检。' }
  $env:COREPACK_HOME = Join-Path $kit 'Offline\corepack-cache'
  $env:COREPACK_ENABLE_AUTO_PIN = '0'
  $env:COREPACK_ENABLE_NETWORK = '0'
  $env:npm_config_offline = 'true'

  if ($Step -eq 'Plan') {
    if (!$RootDir -or !$EnvFile) { throw '预检需要 -RootDir 和 -EnvFile，请填站点实际使用的值。' }
    $root = (Resolve-Path -LiteralPath $RootDir).ProviderPath
    $config = (Resolve-Path -LiteralPath $EnvFile).ProviderPath
    if ($root -match '\s') { throw "安装目录的路径里有空格，安装程序不支持：$root" }
    # The backend listens on the port of its own configuration, so the site cannot be given another one's.
    $ports = @(Get-Content -LiteralPath $config -Encoding UTF8 | Where-Object { $_ -match '^\s*PORT\s*=' })
    if ($ports.Count -ne 1 -or !($ports[0] -match '^\s*PORT\s*=\s*["'']?(\d{1,5})["'']?\s*$')) { throw "配置文件里应当有且只有一行 PORT=端口号：$config" }
    $port = [int]$Matches[1]
    $provenance = Join-Path $root 'BUILD_PROVENANCE.json'
    if (!(Test-Path -LiteralPath $provenance)) { throw "安装目录里没有 BUILD_PROVENANCE.json，无法确认原版：$root" }
    $installed = "$((Read-JsonFile $provenance).gitCommit)"
    $from = @($manifest.pendingFrom.PSObject.Properties.Name | Where-Object { $installed.StartsWith($_) })
    if ($from.Count -ne 1) { throw "本套件不支持从这个原版升级：$installed" }
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $kit 'Prepare-Offline.ps1') -RootDir $root
    if ($LASTEXITCODE) { throw '离线依赖缓存准备失败，没有执行升级。原因在上面几行，不一定是红字。' }
    $planFile = New-PlanFile
    $state = [pscustomobject]@{ id = [IO.Path]::GetFileName($planFile).Substring(0, 13); root = $root; envFile = $config; port = $port
      noYidaPush = [bool]$NoYidaPush; from = $from[0]; files = ($fileHashes -join ' '); plan = $planFile; target = ''; after = '' }
    Confirm-Port $state
    $bootstrap = Get-BootstrapArguments $state $planFile
    powershell.exe @bootstrap -PlanMigrations
    if ($LASTEXITCODE) { throw '预检失败，没有执行升级。原因在上面几行，不一定是红字。' }
    Confirm-Plan $planFile $state.from
    $plan = Read-JsonFile $planFile
    $state.target = $plan.target
    $state.after = $plan.after
    $state | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding UTF8
    $pending = @($plan.migrations)
    Write-Host "`n待执行的迁移："
    $pending | ForEach-Object { Write-Host "  $_" }
    Write-Host "`n预检通过，程序和数据库都没有改动。请人工核对："
    Write-Host "  安装目录    $root"
    Write-Host "  配置文件    $config"
    Write-Host "  后端端口    $port"
    Write-Host "  版本        $($state.from) -> $short"
    Write-Host "  迁移数量    $($manifest.freshCount - $pending.Count) -> $($manifest.freshCount)，待执行 $($pending.Count) 项"
    Write-Host "  数据库指纹  $($plan.target)"
    Write-Host "  宜搭七项    $(if ($NoYidaPush) { '升级后全部关闭' } else { '升级后全部打开' })"
    Write-Host "`n以上都正确、备份可以恢复、业务写入已暂停后，再整行复制执行："
    Write-Host "$self -Step Apply -PlanId $($state.id)"
  } elseif ($Step -eq 'Apply') {
    Confirm-Plan $state.plan $state.from
    $plan = Read-JsonFile $state.plan
    if ($plan.target -ne $state.target -or $plan.after -ne $state.after) { throw '计划文件在预检后被改动，没有执行升级。请重新预检。' }
    Confirm-Port $state
    # Creating the mark uses the plan up, also when something fails from here on.
    [IO.File]::Open($state.plan + '.started', [IO.FileMode]::CreateNew).Dispose()
    $bootstrap = Get-BootstrapArguments $state $state.plan
    powershell.exe @bootstrap
    if ($LASTEXITCODE) { throw '升级失败。原因在上面几行，不一定是红字。窗口先不要关，把全部输出保存下来。请保持停写并保留现场，按 START-HERE.txt 第六节处理，不要重复执行。' }
    [IO.File]::WriteAllText($state.plan + '.done', '')
    Write-Host "`n升级命令已完成。请执行核验："
    Write-Host "$self -Step Verify"
  } else {
    Confirm-Port $state
    foreach ($path in '/health', '/api/plugins') {
      $response = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$($state.port)" + $path) -TimeoutSec 20
      if ($response.StatusCode -ne 200) { throw "服务异常：$path" }
      Write-Host "OK  $path 200"
    }
    $tools = @(Get-ChildItem -LiteralPath $kit -Directory | Where-Object { $_.Name -like 'R*-YiDa' })
    if ($tools.Count -ne 1) { throw '套件里应当只有一个宜搭配套目录。' }
    $tool = Join-Path $tools[0].FullName 'metasheet-r88-test-package.mjs'
    node $tool verify
    if ($LASTEXITCODE) { throw '配套文件校验失败。' }
    $check = @($tool, 'check', $state.root, "$($state.port)", '--env-file', $state.envFile)
    if ($state.noYidaPush) { $check += '--no-yida-push' }
    $raw = node @check
    if ($LASTEXITCODE) { throw '运行状态检查失败。' }
    $status = ($raw -join "`n") | ConvertFrom-Json
    if ($status.pm2.online -ne $true) { throw 'PM2 里的后端不在线。' }
    if (!$status.packagedIndex -or $status.currentIndex -ne $status.packagedIndex -or $status.frozenCommit -ne $manifest.gitCommit) {
      throw '站点上的页面文件不是本版本。'
    }
    $want = if ($state.noYidaPush) { 'false' } else { 'true' }
    $yida = $status.yidaPush
    if ($yida.appEnv -ne $state.envFile -or @($yida.flags).Count -ne 7 -or $null -eq $yida.willSet -or @($yida.willSet).Count -ne 0) {
      throw '宜搭开关的配置文件与运行状态不一致。'
    }
    foreach ($key in $yida.flags) { if ($yida.runningNow.$key -cne $want) { throw "宜搭开关不是预期的 ${want}：$key" } }
    Write-Host "OK  宜搭七项均为 $want"
    $again = New-PlanFile
    $bootstrap = Get-BootstrapArguments $state $again
    powershell.exe @bootstrap -PlanMigrations
    if ($LASTEXITCODE) { throw '迁移复检失败。原因在上面几行，不一定是红字。' }
    Confirm-Plan $again 'recheck'
    $recheck = Read-JsonFile $again
    if ($recheck.target -ne $state.target -or $recheck.before -ne $state.after) { throw '复检的数据库或迁移记录与升级时不一致。' }
    if (!(Test-Path -LiteralPath ($state.plan + '.done'))) { throw '各项检查没有发现问题，但升级命令当时没有成功结束，这次升级不能算完成。请按 START-HERE.txt 第六节查明原因。' }
    Write-Host "`n核验通过：版本 $short，迁移 $($manifest.freshCount) 项，没有待执行项。请按 ACCEPTANCE.txt 逐项验收。"
  }
} finally {
  $lock.Dispose()
}
