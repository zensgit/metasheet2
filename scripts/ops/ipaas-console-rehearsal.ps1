# Temporary: on a disposable Windows machine, paste the command blocks of the rollout manual into real console windows, and
# type the passwords that are asked for. Synthetic data only.
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$utf8 = New-Object Text.UTF8Encoding($false); $utf8bom = New-Object Text.UTF8Encoding($true)
$src = $env:GITHUB_WORKSPACE; $root = 'C:\metasheet'; $work = 'C:\kit'; $pg = 'C:\Program Files\PostgreSQL\17'; $bin = "$pg\bin"
New-Item -ItemType Directory -Force $work, "$root\docker", "$root\scripts\ops", 'C:\数据' | Out-Null
Set-Location $work
function Step([string]$t) { Write-Host "`n################ $t" }
function Native([string]$what) { if ($LASTEXITCODE -ne 0) { throw "$what failed with $LASTEXITCODE" } }
function Hex([int]$n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); return -join ($b | ForEach-Object { $_.ToString('x2') }) }

# ---- the machine: the console of a Chinese Windows opens with code page 936
Step 'PostgreSQL 17 with the Chinese locale, a small database, the settings file'
Set-Culture zh-CN; $env:LANG = 'zh_CN'   # the programs of PostgreSQL speak Chinese, as on a Chinese Windows
# The old console, also where the new terminal is the default: the screen of that one cannot be read back.
if (!(Test-Path -LiteralPath 'HKCU:\Console\%%Startup')) { New-Item 'HKCU:\Console\%%Startup' -Force | Out-Null }
foreach ($name in 'DelegationConsole', 'DelegationTerminal') { New-ItemProperty -LiteralPath 'HKCU:\Console\%%Startup' -Name $name -Value '{B23D10C0-E52E-411E-9D5B-C09FDF709C7D}' -Force | Out-Null }
foreach ($key in 'HKCU:\Console', 'HKCU:\Console\%SystemRoot%_System32_WindowsPowerShell_v1.0_powershell.exe') {
  if (!(Test-Path -LiteralPath $key)) { New-Item $key | Out-Null }
  New-ItemProperty -LiteralPath $key -Name CodePage -PropertyType DWord -Value 936 -Force | Out-Null
  New-ItemProperty -LiteralPath $key -Name ScreenBufferSize -PropertyType DWord -Value ((9000 -shl 16) + 120) -Force | Out-Null
}
$typist = "$work\typist.exe"
Add-Type -TypeDefinition ([IO.File]::ReadAllText("$src\scripts\ops\ipaas-console-typist.cs")) -OutputAssembly $typist -OutputType ConsoleApplication
if (!(Test-Path $pg)) { New-Item -ItemType Directory -Force (Split-Path $pg) | Out-Null; New-Item -ItemType Junction -Path $pg -Target (Join-Path $env:MS_PG17_FIXTURE 'pgsql') | Out-Null }
# The code page of the system cannot change without a restart. Windows 11 and Server 2025 let a program have its own.
[IO.File]::WriteAllText("$work\china.manifest", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1"><application xmlns="urn:schemas-microsoft-com:asm.v3"><windowsSettings><activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">zh-CN</activeCodePage></windowsSettings></application></assembly>', $utf8)
$mt = @(Get-Item 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\mt.exe')[-1].FullName
foreach ($exe in Get-ChildItem "$bin\*.exe") {
  & $mt -nologo "-inputresource:$($exe.FullName);#1" -manifest "$work\china.manifest" "-outputresource:$($exe.FullName);#1" 2>&1 | Out-Null
  if ($LASTEXITCODE) { & $mt -nologo -manifest "$work\china.manifest" "-outputresource:$($exe.FullName);#1"; Native "the code page of $($exe.Name)" }
}
$adminPassword = 'Pg-' + (Hex 8); $appPassword = Hex 16; $readerPassword = 'Rd-' + (Hex 8)
foreach ($v in $adminPassword, $appPassword, $readerPassword) { Write-Host "::add-mask::$v" }
[IO.File]::WriteAllText("$work\pw", $adminPassword)
& "$bin\initdb.exe" -D C:\pgdata -U postgres --auth=scram-sha-256 "--pwfile=$work\pw" --locale-provider=libc '--locale=Chinese (Simplified)_China.936' --encoding=UTF8 | Select-Object -Last 2; Native 'initdb'
Start-Process "$bin\pg_ctl.exe" -ArgumentList '-D', 'C:\pgdata', '-l', 'C:\pgdata\server.log', '-o', '"-h localhost -p 5432"', 'start' -WindowStyle Hidden
foreach ($i in 1..60) { & "$bin\pg_isready.exe" -h 127.0.0.1 -p 5432 | Out-Null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 1 }; Native 'pg_isready'
$env:PGPASSWORD = $adminPassword; $env:PGCLIENTENCODING = 'UTF8'
& "$bin\psql.exe" -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE ms_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$appPassword'" -c "CREATE DATABASE metasheet OWNER ms_app TEMPLATE template0 ENCODING 'UTF8'"; Native 'the account and the database'
[IO.File]::WriteAllText("$work\small.sql", @"
ALTER SCHEMA public OWNER TO ms_app;
SET ROLE ms_app;
CREATE TABLE kysely_migration (name text PRIMARY KEY, timestamp text NOT NULL);
INSERT INTO kysely_migration SELECT 'm' || g, 't' FROM generate_series(1, 12) g;
CREATE TABLE users (id text PRIMARY KEY, email text, name text);
INSERT INTO users SELECT 'u' || g, 'u' || g || '@example.test', '用户 ' || g FROM generate_series(1, 500) g;
CREATE TABLE data_sources (id text PRIMARY KEY, owner_id text, type text);
INSERT INTO data_sources VALUES ('ds-1', 'u1', 'postgres');
CREATE TABLE integration_external_systems (id text PRIMARY KEY, name text, kind text, status text, config jsonb, tenant_id text, workspace_id text, role text, last_tested_at timestamptz);
CREATE TABLE integration_stock_prep_source_binding (external_system_id text);
CREATE TABLE integration_pipelines (id text, status text, mode text, source_object text, idempotency_key_fields jsonb, source_system_id text);
CREATE TABLE automation_rules (id text, enabled boolean, trigger_type text, trigger_config jsonb);
INSERT INTO integration_external_systems VALUES ('sys-1', '备料视图', 'data-source:sql-readonly', 'inactive', '{"dataSourceId":"ds-1"}');
"@, $utf8)
& "$bin\psql.exe" -X -q -U postgres -d metasheet -v ON_ERROR_STOP=1 -f "$work\small.sql"; Native 'the small database'
[IO.File]::WriteAllText("$root\docker\app.env", "# 设置`r`nDATABASE_URL=postgres://ms_app:$appPassword@127.0.0.1:5432/metasheet?sslmode=disable`r`nATTACHMENT_PATH=C:/数据`r`nMULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED=true`r`n", $utf8bom)
[IO.File]::WriteAllText('C:\数据\图纸.txt', '合成附件', $utf8)
Copy-Item "$src\scripts\ops\Restore-Backup.ps1", "$src\scripts\ops\ipaas-predeploy-checks.sql" "$root\scripts\ops\"
$fixture = 'plugins\plugin-integration-core\fixtures\stock-preparation-synthetic-sql-source'
New-Item -ItemType Directory -Force "$root\$fixture" | Out-Null; Copy-Item "$src\$fixture\*" "$root\$fixture" -Recurse
# From here on nobody helps the windows with a password.
foreach ($name in @(Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | ForEach-Object Name)) { Remove-Item "Env:$name" }

# ---- the manual
$blocks = New-Object Collections.ArrayList; $open = $null
foreach ($l in [IO.File]::ReadAllLines("$src\docs\development\takeover-beiliao-20260821\ipaas-rollout-runbook-20261225.md")) {
  if ($null -eq $open) { if ($l -match '^( *)```(powershell|sql)$') { $open = @{ Indent = $Matches[1].Length; Text = @() } } }
  elseif ($l -match '^ *```$') { [void]$blocks.Add($open.Text -join "`r`n"); $open = $null }
  else { $open.Text += $l.Substring([Math]::Min($open.Indent, $l.Length)) }
}
function Block([string]$has) { $b = @($blocks | Where-Object { $_.Contains($has) }); if ($b.Count -ne 1) { throw "expected one block with '$has', found $($b.Count)" }; return $b[0] }

# ---- a window
$script:console = $null; $script:seen = 0
function Screen {
  $text = & $typist screen $console.Id | Out-String -Width 4000
  if ($LASTEXITCODE) { throw "the screen cannot be read: $(Get-Content "$work\typist.log" -Tail 1)" }
  return $text -replace "`r", ''
}
function Paste([string]$text) { [IO.File]::WriteAllText("$work\typed.txt", $text, $utf8); & $typist paste $console.Id "$work\typed.txt"; if ($LASTEXITCODE) { throw "nothing can be pasted: $(Get-Content "$work\typist.log" -Tail 1)" } }
# Waits until the screen ends with what is expected and stands still. Returns what is new since the last time.
function Until([string]$end, [int]$seconds = 180) {
  $before = ''; $still = 0
  foreach ($i in 1..($seconds * 2)) {
    Start-Sleep -Milliseconds 500; $now = Screen
    if ($now -ceq $before) { $still++ } else { $still = 0; $before = $now }
    if ($still -ge 3 -and $now.TrimEnd() -match $end) { $new = $now.Substring([Math]::Min($script:seen, $now.Length)); $script:seen = $now.TrimEnd().Length; Write-Host $new; return $new }
  }
  Write-Host $before.Substring([Math]::Min($script:seen, $before.Length)); throw "after $seconds seconds the window does not end with $end"
}
$prompt = '(?m)^PS [A-Z]:\\[^>\n]*>$'
function Open-Window([string]$name) {
  Step "a new window: $name"
  $script:console = Start-Process powershell.exe -ArgumentList '-NoProfile' -PassThru; $script:seen = 0
  [void](Until $prompt); Write-Host "code page $(& $typist page $console.Id)"
}
# A person pastes a block and presses Enter.
function Enter([string]$text, [string]$end = $prompt, [int]$seconds = 180) { Paste ($text + "`r`n"); return Until $end $seconds }
function Check([string]$what, $ok) { if (!$ok) { throw "NOT AS THE MANUAL SAYS: $what" }; Write-Host "OK  $what" }
# The window breaks long lines, so a sentence is looked for without the breaks.
function Has([string]$text, [string]$sentence) { return ($text -replace "\n", '').Contains($sentence) }

$variables = Block '$pgbin   ='

# ---- how an error looks, in psql and out of a file: the database speaks Chinese too
[IO.File]::WriteAllText("$work\title.sql", "\encoding UTF8`n\echo '一段中文说明'`nSELECT name, 1 AS n FROM integration_external_systems;`nSELECT * FROM no_such_table;`n", $utf8)
Open-Window 'errors'
[void](Enter $variables); [void](Enter (Block 'ReadAllLines($envFile)'))
[void](Enter '& "$pgbin\psql.exe" -X -P pager=off -d $env:DATABASE_URL' 'metasheet=> ?$')
$said = Enter "\encoding`r`nSELECT name, 1 AS n FROM integration_external_systems;`r`nSELECT * FROM no_such_table;" 'metasheet=> ?$'; [void](Enter '\q')
Check 'psql takes the encoding of a Chinese Windows, and a name and an error can be read' ($said -match '(?m)^GBK$' -and (Has $said '备料视图') -and (Has $said '(1 row)') -and (Has $said '错误:  关系 "no_such_table" 不存在'))
$said = Enter ((Block 'ipaas-predeploy-checks.sql" 2>&1').Replace('$root\scripts\ops\ipaas-predeploy-checks.sql', "$work\title.sql"))
Check 'the same out of a file' ((Has $said '一段中文说明') -and (Has $said '备料视图') -and (Has $said '(1 row)') -and (Has $said '错误:  关系 "no_such_table" 不存在'))
Stop-Process -Id $console.Id

Open-Window 'to look and to back up'
[void](Enter $variables)
$said = Enter (Block 'ReadAllLines($envFile)'); Check 'the last thing is True' ($said -match '(?m)^True$')
Write-Host "code page $(& $typist page $console.Id)"
$said = Enter (Block 'ipaas-predeploy-checks.sql" 2>&1'); Check 'four parts with a Chinese title, and ROLLBACK last' ((Has $said '1. PostgreSQL / MySQL 数据源，以及谁在用') -and (Has $said '4. 用旧写法（expression）存的定时规则') -and $said -match '(?m)^ROLLBACK\s+PS ')
$said = Enter (Block 'pg_dump.exe" -Fc'); Check 'the backup is made and can be read' ((Has $said '备份做完了：D:\metasheet-backup\') -and $said -match '(?m)^备份从头到尾都能读$')
$said = Enter ((Block 'function Copy-All').Replace("'附件目录'", "'C:\数据'")); Check 'both directories are copied' ([regex]::Matches(($said -replace "\n", ''), '复制好了：D:\\metasheet-backup\\\d{8}-\d{6}\\(files|data)').Count -eq 2)

Step 'the trial restore: a wrong password first, then the right one'
$restore = Block 'Restore-Backup.ps1" -EnvFile $envFile'
[void](Enter $restore '请输入 postgres 的密码: ?$'); $said = Enter 'wrong'
Check 'a wrong password ends it, and nothing is changed' ((Has $said '没有做成') -and (Has $said '原来的数据库没有改动'))
[void](Enter $restore '请输入 postgres 的密码: ?$'); $said = Enter $adminPassword
Check 'the trial succeeds' (Has $said '试恢复成功，用了')
Check 'the password is not on the screen' (!(Has (Screen) $adminPassword))

Step 'a query in psql'
[void](Enter (@($blocks | Where-Object { $_ -ceq '& "$pgbin\psql.exe" -X -P pager=off -d $env:DATABASE_URL' })[0]) 'metasheet=> ?$')
$said = Enter 'SET default_transaction_read_only = on;' 'metasheet=> ?$'; Check 'it says SET' ($said -match '(?m)^SET$')
$said = Enter ((Block "WHERE s.id = '<编号>'").Replace('<编号>', 'sys-1')) 'metasheet=> ?$'; Check 'it shows the name and the owner' ((Has $said '备料视图') -and (Has $said 'u1@example.test') -and $said -match '\(1 row\)')
$said = Enter "UPDATE users SET name = 'x';" 'metasheet=> ?$'; Check 'it refuses to write' ($said -match '错误:.*UPDATE')
$env:PGPASSWORD = $adminPassword; Write-Host 'while psql is open, a rename says:'; & { $ErrorActionPreference = 'Continue'; & "$bin\psql.exe" -X -U postgres -d postgres -c 'ALTER DATABASE metasheet RENAME TO metasheet_upgraded' 2>&1 | ForEach-Object { "$_" } }; Remove-Item Env:PGPASSWORD
[void](Enter '\q'); Stop-Process -Id $console.Id

Open-Window 'to change a switch'
[void](Enter $variables)
$said = Enter (Block 'function Set-Switch'); Check 'the tool is taken without an error' ($said -notmatch 'ParserError|无法|Unexpected token')
[void](Enter (Block "Set-Switch 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED' 'true'"))
$said = Enter (Block 'Select-String -LiteralPath $envFile -Pattern ''^\s*(INTEGRATION_')
Check 'both lines are shown' ($said -match '(?m)^MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED=true$' -and $said -match '(?m)^INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED=true$')
Check 'the Chinese path in the file is as it was' ([IO.File]::ReadAllText("$root\docker\app.env", $utf8).Contains("ATTACHMENT_PATH=C:/数据`r`n"))
Stop-Process -Id $console.Id

Open-Window 'to make the practice database, one command after the other, the password typed each time'
[void](Enter $variables)
$asks = '[:：] ?$'   # the question for a password, in either language
foreach ($line in (Block 'createuser.exe" -U postgres -P ipaas_practice_reader') -split "`r`n") {
  if ($line -notmatch '-U postgres') { [void](Enter $line); continue }
  if ($line -match 'createuser') {
    [void](Enter $line $asks); [void](Enter $readerPassword $asks); [void](Enter $readerPassword $asks)
  } else { [void](Enter $line $asks) }
  $said = Enter $adminPassword; Check "no error: $($line.Substring(0, 30))" ($said -cnotmatch 'ERROR|error:|FATAL|错误')
  if ($line -match '01-schema') { Check 'seven tables' ([regex]::Matches($said, '(?m)^CREATE TABLE$').Count -eq 7) }
  if ($line -match '02-seed') { Check 'INSERT 0 7 is last' ($said -match '(?s)INSERT 0 7\s+PS [A-Z]:\\[^>]*>\s*$') }
  if ($line -match 'GRANT') { Check 'GRANT' ($said -match '(?m)^GRANT$') }
}
Check 'no password is on the screen' (!(Has (Screen) $adminPassword) -and !(Has (Screen) $readerPassword))
Stop-Process -Id $console.Id
$env:PGPASSWORD = $readerPassword
$rows = & "$bin\psql.exe" -X -At -h 127.0.0.1 -U ipaas_practice_reader -d ipaas_practice -c 'SELECT count(*) > 0 FROM public.dn_pdm_partlibraryinfo'; Native 'the new account'; Remove-Item Env:PGPASSWORD
Check 'the new account can log in and read' ($rows -eq 't')
Write-Host "`nTHE WINDOWS WORK AS WRITTEN on $($PSVersionTable.PSVersion), $([Environment]::OSVersion.Version)"
