# Restores a backup made with pg_dump -Fc into a NEW database next to the live one. Only the trial database may be
# replaced, and only if it has our mark or is empty. One plain pg_restore is not enough:
# - Check constraints of some tables call functions that call other functions by bare name. pg_restore empties the search
#   path, and every row of these tables would be missing.
# - The extensions would belong to postgres, and the program would then refuse every change of permissions.
# Without -NewDatabase this is a trial: the copy is compared with the live database and deleted again.
# Exit code 0: done. 1: done, and something differs from the live database. 2: not done.
[CmdletBinding()]
param([string]$EnvFile, [string]$PgBin, [string]$Backup, [string]$NewDatabase, [switch]$DiskChecked)
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object Text.UTF8Encoding($false)
$trial = !$NewDatabase
$trialName = 'metasheet_restore_test'
$new = if ($trial) { $trialName } else { $NewDatabase }
$mark = 'trial of Restore-Backup.ps1'

function Read-Tool([scriptblock]$Do) {
  # The programs write UTF-8. Our own texts need the code page of the console, or a saved output is unreadable.
  try { $page = [Console]::OutputEncoding; [Console]::OutputEncoding = $OutputEncoding } catch { $page = $null }
  try { $answer = & $Do }
  finally { if ($page) { try { [Console]::OutputEncoding = $page } catch {} } }
  return $answer
}
function Psql([string]$Database, [string]$Sql) {
  $global:LASTEXITCODE = 99 # what stays when a program cannot be started
  $answer = Read-Tool { $Sql | & $tool.psql -X -w -q -At -F "`t" -v ON_ERROR_STOP=1 -U postgres -d $Database }
  if ($LASTEXITCODE) { throw '数据库没有给出回答，原因在上面。' }
  return $answer
}
function Step([string]$What, [scriptblock]$Do) {
  $script:step++
  Write-Host "[$step/6] $What"
  $global:LASTEXITCODE = 99
  Read-Tool $Do
  if ($LASTEXITCODE) { throw "停在「$What」，原因在上面。" }
}
function Read-Facts([string]$Database, [string]$Sql) {
  $facts = @{}
  foreach ($line in Psql $Database $Sql) { $name, $value = $line -split "`t", 2; $facts[$name] = $value }
  return $facts
}
# What a restored copy must share with the live database. Each table is counted by a statement of its own, so that only
# one at a time is locked.
$contentFacts = @'
SELECT format('SELECT %L, count(*) FROM %I.%I', format('%I.%I', schemaname, tablename), schemaname, tablename) FROM pg_tables WHERE schemaname !~ '^pg_' AND schemaname <> 'information_schema' \gexec
SELECT 'function ' || p.oid::regprocedure, concat_ws(' ', pg_get_userbyid(proowner), md5(pg_get_functiondef(p.oid))) FROM pg_proc p JOIN pg_namespace n ON n.oid = pronamespace WHERE prokind IN ('f', 'p') AND nspname !~ '^pg_' AND nspname <> 'information_schema';
'@
# What belongs to the database itself: pg_restore leaves it out, or gives it to postgres.
$databaseFacts = @'
SELECT 'database', concat_ws(' ', pg_encoding_to_char(encoding), datcollate, datctype, j ->> 'datlocprovider', j ->> 'daticulocale', j ->> 'datlocale', j ->> 'datcollversion', nullif(datconnlimit, -1), coalesce(datacl, acldefault('d', datdba))) FROM pg_database d, to_jsonb(d) j WHERE datname = current_database();
SELECT 'extension ' || extname, concat_ws(' ', extversion, pg_get_userbyid(extowner)) FROM pg_extension;
SELECT concat_ws(' ', 'setting', nullif(setrole, 0)::regrole, split_part(c, '=', 1)), substr(c, strpos(c, '=') + 1) FROM pg_db_role_setting, unnest(setconfig) c WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database());
'@
$migrations = @'
SELECT 'SELECT count(*) FROM public.kysely_migration' WHERE to_regclass('public.kysely_migration') IS NOT NULL \gexec
'@
# The functions get a search path of their own while the rows come in, and lose it again afterwards.
$pin = @'
SELECT format('ALTER FUNCTION %s SET search_path = pg_catalog, public, restore_backup', p.oid::regprocedure)
FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
WHERE p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
  AND p.prokind = 'f' AND l.lanname IN ('sql', 'plpgsql')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') \gexec
'@
$unpin = @'
SELECT format('ALTER FUNCTION %s RESET search_path', p.oid::regprocedure)
FROM pg_proc p WHERE EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%restore_backup') \gexec
'@

$code = 2; $step = 0; $made = $false; $tool = @{}; $settings = @{}
$watch = [Diagnostics.Stopwatch]::StartNew()
$saved = @{}
foreach ($one in Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' -or $_.Name -eq 'LC_ALL' }) { $saved[$one.Name] = $one.Value }
function Clear-Settings { foreach ($one in @(Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' -and $_.Name -ne 'PGPASSFILE' })) { Remove-Item -LiteralPath "Env:$($one.Name)" } }
try {
  if (($EnvFile, $PgBin, $Backup, $NewDatabase) -match '"') { throw '路径末尾不要写反斜杠。请去掉后再运行。' }
  if (!$EnvFile -or !$PgBin -or !$Backup) { throw '需要 -EnvFile、-PgBin 和 -Backup。' }
  foreach ($path in $EnvFile, $PgBin, $Backup) { if (!(Test-Path -LiteralPath $path)) { throw "找不到 $path" } }
  foreach ($name in 'psql', 'pg_restore', 'createdb') {
    $tool[$name] = @("$name.exe", $name | ForEach-Object { Join-Path $PgBin $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })[0]
    if (!$tool[$name]) { throw "$PgBin 里没有 $name，这不是 PostgreSQL 的 bin 目录。" }
  }
  if ($new -cnotmatch '^[a-z][a-z0-9_]{0,62}$') { throw "新数据库的名字只能用小写字母、数字和下划线，要以字母开头，最多 63 个字符：$new" }
  if (!$trial -and $new -eq $trialName) { throw "$new 是试恢复用的名字，这个数据库会被自动删掉。请换一个名字。" }

  # The settings of the site and none that this console may have.
  foreach ($line in [IO.File]::ReadAllLines((Resolve-Path -LiteralPath $EnvFile).ProviderPath)) {
    if ($line -match '^\s*(DATABASE_URL|PG\w+)\s*=\s*(.*?)\s*$') { $settings[$Matches[1]] = $Matches[2] -replace '^(["''])(.*)\1$', '$2' }
  }
  if (!$settings['DATABASE_URL']) { throw "配置文件里没有 DATABASE_URL：$EnvFile" }
  Clear-Settings
  foreach ($name in $settings.Keys) { if ($name -ne 'DATABASE_URL') { [Environment]::SetEnvironmentVariable($name, $settings[$name]) } }
  $env:PGCLIENTENCODING = 'UTF8'; $env:LC_ALL = 'C'
  # The login goes through the environment: others can see a command line, and psql refuses a % that the program accepts.
  $address = $settings['DATABASE_URL']
  if ($address -match ' |%[^a-f0-9]|%[a-f0-9][^a-f0-9]') { $address = [Uri]::EscapeUriString($address) -replace '%25(\d\d)', '%$1' }
  if ($address -match '^(\w+://)([^/?#:]*):?([^/?#]*)@(.*)$') {
    $address = $Matches[1] + $Matches[4]
    if ($Matches[2]) { $env:PGUSER = [Uri]::UnescapeDataString($Matches[2]) }
    if ($Matches[3]) { $env:PGPASSWORD = [Uri]::UnescapeDataString($Matches[3]) }
  }
  $address, $query = $address -split '\?', 2
  $keep = foreach ($part in $query -split '&') {
    $key, $value = $part -split '=', 2
    switch -CaseSensitive ([Net.WebUtility]::UrlDecode($key)) {
      'user' { if ($value) { $env:PGUSER = [Net.WebUtility]::UrlDecode($value) } }
      'password' { if ($value) { $env:PGPASSWORD = [Net.WebUtility]::UrlDecode($value) } }
      default { $part }
    }
  }
  if ($keep) { $address += '?' + ($keep -join '&') }
  $global:LASTEXITCODE = 99
  $server, $port, $live = "$(Read-Tool { & $tool.psql -X -w -d $address -c '\echo :HOST :PORT :DBNAME' })" -split ' ', 3
  if ($LASTEXITCODE -or !$live) { throw '连不上配置文件里写的那个数据库，原因在上面。' }

  # From here on as postgres on the same server. A password is only asked for when the server wants one.
  Clear-Settings
  foreach ($name in $settings.Keys) { if ($name -like 'PGSSL*') { [Environment]::SetEnvironmentVariable($name, $settings[$name]) } }
  $env:PGCLIENTENCODING = 'UTF8'; $env:PGHOST = $server; $env:PGPORT = $port; $env:PGOPTIONS = '-c search_path=public -c statement_timeout=0 -c lc_messages=C'
  & { $ErrorActionPreference = 'Continue'; $global:LASTEXITCODE = 99; & $tool.psql -X -w -U postgres -d $live -c 'SELECT 1' 2>$null | Out-Null }
  if ($LASTEXITCODE) {
    $noInput = '需要 postgres 的密码，但这个会话不能询问，所以没有改动任何数据库。请在普通 PowerShell 窗口重新运行；也可以让管理员创建 %APPDATA%\postgresql\pgpass.conf，写入一行 主机:端口:*:postgres:密码（主机、端口和密码换成实际值，星号照写，因为还要连新建的库），只允许运行恢复的这个 Windows 账户读取，用完后删除。'
    try {
      if ((Get-Command Read-Host).CommandType -eq 'Cmdlet' -and (-not ([Environment]::UserInteractive) -or ([Console]::IsInputRedirected))) { throw $noInput }
      $secret = Read-Host '请输入 postgres 的密码' -AsSecureString
    } catch { throw $noInput }
    $env:PGPASSWORD = [Net.NetworkCredential]::new('', $secret).Password
    & $tool.psql -X -w -U postgres -d $live -c 'SELECT 1' | Out-Null
    if ($LASTEXITCODE) { throw '用 postgres 登录失败，可能是密码不对。请重新运行命令。' }
  }
  $owner, $encoding, $collate, $ctype, $major, $size, $shown, $here, $data = "$(Psql $live "SELECT pg_get_userbyid(datdba), pg_encoding_to_char(encoding), datcollate, datctype, current_setting('server_version_num')::int / 10000, pg_database_size(oid), pg_size_pretty(pg_database_size(oid)), coalesce(inet_client_addr() = inet_server_addr(), true), current_setting('data_directory') FROM pg_database WHERE datname = current_database();")" -split "`t"
  Write-Host "现在的数据库：$live（$server 端口 $port，$shown）"

  if ($new -eq $live) { throw "$new 就是现在的数据库，请换一个名字。" }
  if ("$(Read-Tool { & $tool.pg_restore --version })" -notmatch "\) $major\D") { throw "数据库是 PostgreSQL $major，-PgBin 也要用 $major 的 bin 目录。" }
  $archive = (Resolve-Path -LiteralPath $Backup).ProviderPath
  $global:LASTEXITCODE = 99
  $contents = Read-Tool { & $tool.pg_restore -l $archive }
  if ($LASTEXITCODE) { throw '读不了这份备份，原因在上面。' }
  Write-Host "要恢复的备份：$archive（$(if ("$contents" -match 'created at (\d{4}-\d\d-\d\d \d\d:\d\d)') { $Matches[1] }) 做的）"
  $taken = "$(Psql $live "SELECT coalesce(shobj_description(oid, 'pg_database'), 'no mark') FROM pg_database WHERE datname = '$new';")"
  if ($taken) {
    # A trial that was cut off while it created the database has left it without the mark, and empty.
    $empty = 'SELECT NOT EXISTS (SELECT FROM pg_largeobject_metadata) AND NOT EXISTS (SELECT FROM (SELECT oid FROM pg_class UNION ALL SELECT oid FROM pg_proc UNION ALL SELECT oid FROM pg_type UNION ALL SELECT oid FROM pg_namespace) o WHERE oid >= 16384);'
    if (!$trial -or ($taken -cne $mark -and ($taken -cne 'no mark' -or (Psql $new $empty) -ne 't'))) { throw "已经有一个叫 $new 的数据库，没有动它。$(if ($trial) { '它不是这个脚本建的，请开发人员看一下。' } else { '请换一个名字。' })" }
    Psql $live "DROP DATABASE $new;" | Out-Null; Write-Host '上一次的试验没有做完，留下的数据库已经删掉。'
  }
  $need = [math]::Max([long]1GB, 3 * [long]$size) # without the first cast it is the Max for 32 bits
  $need = [math]::Max($need, 10 * (Get-Item -LiteralPath $archive).Length)
  if ($here -ne 't') { if (!$DiskChecked) { throw "数据库不在这台机器上，看不到它的硬盘。请先确认那边 $data 所在的盘至少空着 $([math]::Ceiling($need / 1GB)) GB，再在命令末尾加上 -DiskChecked 运行。" } }
  elseif (!$DiskChecked -and $data -match '^([A-Za-z]):') {
    $free = (Get-PSDrive -Name $Matches[1]).Free
    if ($free -lt $need) { throw ('{0} 盘的空间不够：还空着 {1:N1} GB，至少要 {2} GB。请先腾出空间；确认够用的话，在命令末尾加上 -DiskChecked 再运行。' -f $Matches[1], ($free / 1GB), [math]::Ceiling($need / 1GB)) }
  }

  $target = @($new)
  if ($trial) { $target += $mark }
  Step "新建数据库 $new" { & $tool.createdb -w -U postgres -O $owner -T template0 -E $encoding "--lc-collate=$collate" "--lc-ctype=$ctype" @target; if (!$LASTEXITCODE) { $script:made = $true } }
  # The extensions that the owner may create. pg_restore creates the others as postgres, and any that fails here.
  $extensions = @($contents | ForEach-Object { if ($_ -match '^\d+; \d+ \d+ EXTENSION - ([\w-]+)') { $Matches[1] } }) -join ','
  Psql $live "SELECT format('SET ROLE %I; CREATE EXTENSION %I SCHEMA public; RESET ROLE;', rolname, ext)
    FROM pg_database JOIN pg_roles r ON r.oid = datdba, unnest('{$extensions}'::text[]) ext WHERE datname = '$new' AND ext <> 'plpgsql'
    AND ext NOT IN (SELECT extname FROM pg_extension WHERE extnamespace <> 'public'::regnamespace)
    AND (rolsuper OR ext IN (SELECT name FROM pg_available_extension_versions v WHERE NOT superuser OR to_jsonb(v) ->> 'trusted' = 'true'));" | & $tool.psql -X -w -q -U postgres -d $new
  Step '恢复表结构' { & $tool.pg_restore -w -U postgres -d $new --exit-on-error --section=pre-data $archive }
  Step '临时调整函数的查找路径' { $pin | & $tool.psql -X -w -q -v ON_ERROR_STOP=1 -U postgres -d $new }
  Write-Host '数据多的时候，下一步要等很久。'
  Step '恢复数据和索引' { & $tool.pg_restore -w -U postgres -d $new --exit-on-error --section=data --section=post-data $archive }
  Step '更新统计信息' { 'ANALYZE;' | & $tool.psql -X -w -q -v ON_ERROR_STOP=1 -U postgres -d $new }
  Step '把函数的查找路径改回去' { $unpin | & $tool.psql -X -w -q -v ON_ERROR_STOP=1 -U postgres -d $new }
  if (Psql $new "SELECT 1 FROM pg_proc, unnest(proconfig) c WHERE c LIKE '%restore_backup%';") { throw '有函数的查找路径没有改回去。' }
  $upgrades = Psql $new $migrations
  if (![int]$upgrades) { throw '恢复出来的数据库里没有数据库升级的记录，这份备份不完整，或者不是这个程序的。' }
  $took = '{0} 分 {1} 秒' -f [math]::Floor($watch.Elapsed.TotalMinutes), $watch.Elapsed.Seconds

  $compared = if ($trial) { "$contentFacts`n$databaseFacts" } else { $databaseFacts }
  $now = Read-Facts $live $compared; $then = Read-Facts $new $compared
  $differ = @(@($now.Keys) + @($then.Keys) | Sort-Object -Unique | Where-Object {
    if ($_ -clike 'extension *' -and $then.ContainsKey($_)) {
      $version, $by = $then[$_] -split ' ', 2
      if ($by -ceq $owner -and (!$now.ContainsKey($_) -or $now[$_].StartsWith("$version "))) { return $false }
    }
    $now[$_] -cne $then[$_]
  })
  foreach ($name in $differ) { Write-Host ("  {0}：现在 {1}，恢复出来 {2}" -f $name, $(if ($now.ContainsKey($name)) { $now[$name] } else { '没有' }), $(if ($then.ContainsKey($name)) { $then[$name] } else { '没有' })) }
  $code = [int]($differ.Count -gt 0)
  if (!$trial) {
    if ($code) { Write-Host '上面这些要请开发人员在新的数据库上补好，再换过去用。' -ForegroundColor Yellow }
    Write-Host "恢复完成：$new，用了 $took。" -ForegroundColor Green
    Write-Host "它有 $upgrades 项数据库升级，现在的 $live 有 $(Psql $live $migrations) 项。"
    Write-Host '表里的内容没有和现在比较：做备份以后改过的数据，它那里没有。'
  }
  elseif ($code) { Write-Host "试恢复做完了，用了 $took。上面 $($differ.Count) 项和现在的数据库不一样。" -ForegroundColor Yellow }
  else { Write-Host "试恢复成功，用了 $took。每张表的行数、函数和数据库的设置都和现在一样，扩展也都在。" -ForegroundColor Green }
} catch {
  $code = 2
  Write-Host "没有做成：$($_.Exception.Message)" -ForegroundColor Red
  Write-Host '原来的数据库没有改动。'
} finally {
  if ($made -and !$trial -and $code -eq 2) { Write-Host "没做完的 $new 还留着，重来时请换一个名字。" }
  if ($made -and $trial) {
    try { Psql $live "DROP DATABASE $new;" | Out-Null; Write-Host '试验用的数据库已经删掉。' } catch { Write-Host "试验用的数据库 $new 没有删掉，下次运行时会先删它。" -ForegroundColor Yellow }
  }
  Clear-Settings
  Remove-Item Env:LC_ALL, Env:PGPASSFILE -ErrorAction SilentlyContinue
  foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
}
exit $code
