$id = '安装日志中的 YiDa rollback ID'
$start = Join-Path $root 'scripts\ops\attendance-onprem-start-pm2.ps1'
powershell.exe -NoProfile -ExecutionPolicy Bypass -File $start -RootDir $root -EnvFile $envFile -RollbackYidaPush $id -DryRun
if ($LASTEXITCODE) { throw '全量安装开关回退预演失败' }
