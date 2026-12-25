$zip = (Get-Item -Path '.\metasheet-multitable-onprem-*.zip').FullName
$boot = (Get-Item -Path '.\metasheet-multitable-onprem-*-deploy-bootstrap.ps1').FullName
foreach ($file in @($zip, $boot)) {
  if (!$file -or $file -is [array]) { throw '必须唯一匹配同版文件' }
  $expected = (Get-Content -LiteralPath "$file.sha256" -Raw -ErrorAction Stop).Trim().Split(' ')[0]
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw '文件校验失败' }
}


$root = 'C:\ms89'
$env:COREPACK_HOME = Join-Path $PWD.Path 'Offline\corepack-cache'
$env:COREPACK_ENABLE_AUTO_PIN = '0'
$env:COREPACK_ENABLE_NETWORK = '0'
$env:npm_config_offline = 'true'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Prepare-Offline.ps1 -RootDir $root
if ($LASTEXITCODE) { throw '离线缓存准备失败，请停止' }


$root = 'C:\ms89'
$envFile = (Resolve-Path -LiteralPath "$root\docker\app.env").Path
$port = 8900
$plan = 'C:\R89\plan-01.json'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -PlanMigrations -MigrationPlan $plan
if ($LASTEXITCODE) { throw '预检失败，请停止' }
Get-Content -LiteralPath $plan -Raw | ConvertFrom-Json | Format-List


powershell.exe -NoProfile -ExecutionPolicy Bypass -File $boot -RootDir $root -PackageArchive $zip -EnvFile $envFile -BackendPort $port -MigrationPlan $plan
if ($LASTEXITCODE) { throw '安装失败，先核对迁移登记及日志' }


$tool = (Resolve-Path '.\R*-YiDa\metasheet-r88-test-package.mjs').Path
node $tool verify
if ($LASTEXITCODE) { throw '清单核验失败' }
node $tool check $root $port --env-file $envFile
if ($LASTEXITCODE) { throw '宜搭检查失败' }
node $tool install $root $port --env-file $envFile --dry-run
if ($LASTEXITCODE) { throw '宜搭预演失败' }


$id = Read-Host '本次全量安装的 YiDa rollback ID'
$start = Join-Path $root 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $start -RootDir $root -EnvFile $envFile -RollbackYidaPush $id -DryRun
if ($LASTEXITCODE) { throw '全量安装开关回退预演失败' }

