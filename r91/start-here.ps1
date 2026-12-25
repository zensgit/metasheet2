$ErrorActionPreference = 'Stop'
function Confirm-R91File([string]$file) {
    $sha = ((Get-Content -LiteralPath ($file + '.sha256') -Raw).Trim() -split '\s+')[0]
    if ($sha -notmatch '^[0-9a-f]{64}$' -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $sha) { throw "校验失败 $file" }
    Write-Host 'SHA256 OK' $file $sha
}
$outer = '.\MetaSheet-R91-Windows-Offline-d5f1ef8cac.zip'
Confirm-R91File $outer
Set-Location -LiteralPath 'C:\R91'
$root = (Resolve-Path -LiteralPath 'C:\ms89').ProviderPath
$envFile = (Resolve-Path -LiteralPath (Join-Path $root 'docker\app.env')).ProviderPath
$port = 8900
$from = (Read-Host '输入原版 10 位提交号').Trim()
if ($from -notin @('a933175fdd','87ab10e6ed','786ad0f144','4f4a0d1b8c')) { throw '请核实原版' }
$stem = 'metasheet-multitable-onprem-v2.5.0-r91-20261225-d5f1ef8cac'
$zip = (Resolve-Path -LiteralPath ($stem + '.zip')).ProviderPath
$boot = (Resolve-Path -LiteralPath ($stem + '-deploy-bootstrap.ps1')).ProviderPath
Confirm-R91File $zip
Confirm-R91File $boot
Confirm-R91File .\R91-migrations.json
$env:COREPACK_HOME = Join-Path $PWD.Path 'Offline\corepack-cache'
$env:COREPACK_ENABLE_AUTO_PIN = '0'
$env:COREPACK_ENABLE_NETWORK = '0'
$env:npm_config_offline = 'true'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Prepare-Offline.ps1 -RootDir $root
if ($LASTEXITCODE) { throw '缓存准备失败' }
function Confirm-R91Plan([string]$file,[string]$source) {
    $js = @'
const fs = require("node:fs"), crypto = require("node:crypto"), assert = require("node:assert/strict");
const read = file => JSON.parse(fs.readFileSync(file,"utf8").replace(/^\uFEFF/,""));
const p = read(process.argv[2]), source = process.argv[3], m = read("R91-migrations.json");
assert.equal(m.gitCommit,"d5f1ef8cac6cf0f40502af0fe1c345611eaf3848");
const all = m.freshMigrations;
assert.equal(m.freshCount,560); assert.equal(all.length,560); assert.equal(new Set(all).size,560);
const pending = source === "recheck" ? [] : m.pendingFrom[source];
assert.ok(Array.isArray(pending) && pending.every(n => all.includes(n)));
assert.equal(p.version,1); assert.equal(p.direction,"up"); assert.match(p.target,/^[0-9a-f]{64}$/);
assert.deepEqual(p.migrations.slice().sort(),pending.slice().sort());
const hash = names => crypto.createHash("sha256").update(JSON.stringify([p.target,names.slice().sort()])).digest("hex");
assert.equal(p.before,hash(all.filter(n => !pending.includes(n)))); assert.equal(p.after,hash(all));
console.log("Ledger OK:",all.length-pending.length,"->",all.length,"Pending:",pending.length);
'@
    $js | node - $file $source
    if ($LASTEXITCODE) { throw '目标版本、迁移清单或账本不符，停止' }
}
$plan = Join-Path $PWD.Path ('plan-' + [Guid]::NewGuid().ToString('N') + '.json')
$deployArgs = @('-NoProfile','-ExecutionPolicy','Bypass','-File',$boot,'-RootDir',$root,'-PackageArchive',$zip,'-EnvFile',$envFile,'-BackendPort',"$port",'-MigrationPlan',$plan)
powershell.exe @deployArgs -PlanMigrations
if ($LASTEXITCODE) { throw '预检失败' }
Confirm-R91Plan $plan $from
$preview = Get-Content -LiteralPath $plan -Raw -Encoding UTF8 | ConvertFrom-Json
$preview | Format-List target,direction,before,after,migrations
if (!$preview.target) { throw '预检缺失' }
Confirm-R91File $zip
Confirm-R91File $boot
Confirm-R91File .\R91-migrations.json
Confirm-R91Plan $plan $from
if ((Get-Content -LiteralPath $plan -Raw -Encoding UTF8 | ConvertFrom-Json).target -ne $preview.target) { throw '计划目标发生变化，请重新预检' }
powershell.exe @deployArgs
if ($LASTEXITCODE) { throw '升级失败，停写并保留现场' }
foreach ($path in @('/health','/api/plugins')) {
    $r = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:$port" + $path) -TimeoutSec 20
    if ($r.StatusCode -ne 200) { throw "服务异常 $path" }
    Write-Host $path $r.StatusCode
}
$tool = (Resolve-Path -LiteralPath '.\R91-YiDa\metasheet-r88-test-package.mjs').ProviderPath
node $tool verify
if ($LASTEXITCODE) { throw '配套文件校验失败' }
$raw = node $tool check $root $port --env-file $envFile
if ($LASTEXITCODE) { throw '运行开关检查失败' }
$status = ($raw -join [Environment]::NewLine) | ConvertFrom-Json
if ($status.pm2.online -ne $true -or !$status.packagedIndex -or $status.currentIndex -ne $status.packagedIndex -or $status.frozenCommit -ne 'd5f1ef8cac6cf0f40502af0fe1c345611eaf3848') { throw '请核对 PM2 与实际发布的前端版本' }
$y = $status.yidaPush
if ($y.appEnv -ne $envFile -or @($y.flags).Count -ne 7 -or $null -eq $y.willSet -or @($y.willSet).Count -ne 0) { throw '配置或待修改项异常' }
foreach ($key in $y.flags) {
    if ($y.runningNow.$key -cne 'true') { throw "开关未确认打开 $key" }
}
Write-Host '宜搭七项已打开，没有待修改项'
$again = Join-Path $PWD.Path ('recheck-' + [Guid]::NewGuid().ToString('N') + '.json')
$againArgs = @($deployArgs | ForEach-Object { if ($_ -eq $plan) { $again } else { $_ } })
powershell.exe @againArgs -PlanMigrations
if ($LASTEXITCODE) { throw '复检失败' }
Confirm-R91Plan $again 'recheck'
$after = Get-Content -LiteralPath $again -Raw -Encoding UTF8 | ConvertFrom-Json
if ($after.target -ne $preview.target -or $after.before -ne $preview.after) { throw '复检数据库或账本不一致' }
$id = Read-Host '本次全量安装的 YiDa rollback ID'
$start = Join-Path $root 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $start -RootDir $root -EnvFile $envFile -RollbackYidaPush $id -DryRun
if ($LASTEXITCODE) { throw '开关回退预演失败' }
