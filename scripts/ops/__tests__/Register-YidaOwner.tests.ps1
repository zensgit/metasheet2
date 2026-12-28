# Runs Register-YidaOwner.ps1 against a made-up site. The database driver, the server's rules and the tool are stand-ins.
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('register test-' + [guid]::NewGuid().ToString('N'))
$site = Join-Path $fixture 'site'
$core = Join-Path $site 'packages\core-backend'
$config = Join-Path $fixture "own config\it's app.env"
$data = Join-Path $fixture 'db.json'
$calls = Join-Path $fixture 'calls.log'
$script = Join-Path $PSScriptRoot '../Register-YidaOwner.ps1'
$encoding = [Console]::OutputEncoding
$before = @{}
foreach ($name in 'TEST_DB', 'TEST_CALLS', 'TEST_TOOL_FAILS', 'TEST_CONNECTION_LOST_LATER', 'PGHOST', 'INTEGRATION_YIDA_OWNER_ROLE_ENABLED') { $before[$name] = [Environment]::GetEnvironmentVariable($name) }

function Write-Text([string]$File, [string]$Text) {
  [void][IO.Directory]::CreateDirectory((Split-Path $File))
  [IO.File]::WriteAllText($File, $Text, (New-Object Text.UTF8Encoding($false)))
}
function Set-Database([string]$Registered, [string]$Orgs = '["o1"]', [string]$Refusal = '', [string]$Schema = 'site') {
  Write-Text $data "{`"registered`":[$Registered],`"orgs`":$Orgs,`"refusal`":`"$Refusal`",`"schema`":`"$Schema`",`"accounts`":[$ada,$bob]}"
}
# The account id of every run of the tool, and any transaction of the script itself that was not rolled back.
function Get-Writes { if (Test-Path -LiteralPath $calls) { @(Get-Content -LiteralPath $calls) -join ',' } else { '' } }
# The shell that a site uses, whatever shell runs this test.
function Invoke-Script([string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $lines = @(powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script @Arguments 2>&1 | ForEach-Object { "$_" })
  # Windows PowerShell breaks a long error message into lines.
  return [pscustomobject]@{ Code = $LASTEXITCODE; Lines = $lines; Text = ($lines -join '') -replace '\s', '' }
}
function Expect([string]$Name, [int]$Code, [string]$Says, [string[]]$Arguments, [string]$Writes = '') {
  $result = Invoke-Script $Arguments
  if ($result.Code -ne $Code -or !$result.Text.Contains(($Says -replace '\s', '')) -or (Get-Writes) -ne $Writes) {
    throw "${Name}: exit $($result.Code), writes '$(Get-Writes)'`n$($result.Lines -join "`n")"
  }
  Write-Host "ok - $Name"
  return $result
}

try {
  [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
  $ada = '{"id":"u-1","tenant_id":"o1","name":"Ada \u5f20","login":"ada@example.test"}'
  $bob = '{"id":"u-2","tenant_id":"o1","name":"Bob","login":"bob@example.test"}'
  Write-Text $config "DATABASE_URL=postgres://old`r`n# DATABASE_URL=postgres://comment`r`nDATABASE_URL = `"postgres://site/ms?a=b`"`r`nPGOPTIONS=-c search_path=site`r`nPORT=8900`r`n"
  Write-Text (Join-Path $core 'node_modules\pg\index.js') @"
const fs = require('node:fs')
exports.Client = class {
  constructor(options) { this.url = options.connectionString; this.host = 'localhost'; this.port = 5432 }
  async connect() {
    const { DATABASE_URL, PGOPTIONS, PGHOST } = process.env
    if (this.url !== 'postgres://site/ms?a=b' || DATABASE_URL !== this.url || PGOPTIONS !== '-c search_path=site' || PGHOST) throw Object.assign(new Error('secret'), { code: 'ECONNREFUSED' })
  }
  async query(text, values) {
    const db = JSON.parse(fs.readFileSync(process.env.TEST_DB, 'utf8'))
    if (text === 'BEGIN ISOLATION LEVEL READ COMMITTED') { this.open = true; process.once('exit', () => { if (this.open) fs.appendFileSync(process.env.TEST_CALLS, 'left open\n') }) }
    else if (text === 'ROLLBACK') this.open = false
    else if (text === 'STEP' && this.open) { if (db.refusal) throw Object.assign(new Error('refused'), { code: db.refusal }) }
    else if (!text.startsWith('SELECT ')) fs.appendFileSync(process.env.TEST_CALLS, 'unexpected ' + text + '\n')
    if (text.includes('current_schema()')) return { rows: [{ name: 'ms', schema: db.schema }] }
    if (text.includes('initialization_anchor')) return { rows: db.registered }
    if (text.includes('FROM users')) return { rows: db.accounts.filter(account => account.login === values[0]) }
    if (text.includes('FROM user_orgs')) return { rows: db.orgs.map(org_id => ({ org_id })) }
    return { rows: [] }
  }
}
"@
  Write-Text (Join-Path $core 'dist\src\integration\yida-initialization-bootstrap.js') @"
const { orgs } = JSON.parse(require('node:fs').readFileSync(process.env.TEST_DB, 'utf8'))
exports.provisionYidaInitializationAnchor = ({ database }, { ownerId, tenantId }) => database.transaction(db =>
  ownerId && tenantId === orgs[0] ? db.query('STEP') : Promise.reject(new Error('unexpected account')))
"@
  Write-Text (Join-Path $core 'dist\src\integration\automation-live-authority.js') @"
exports.assertAutomationIntegrationActor = (db, { actorId, tenantId, workspaceId }) =>
  actorId === 'u-1' && tenantId === 'o1' && workspaceId === null ? db.query('STEP') : Promise.reject(new Error('unexpected account'))
"@
  Write-Text (Join-Path $core 'dist\scripts\bootstrap-yida-initialization-owner.js') @"
const fs = require('node:fs'), [flag, file, apply] = process.argv.slice(2), db = JSON.parse(fs.readFileSync(process.env.TEST_DB, 'utf8'))
const manifest = fs.readFileSync(file, 'utf8'), { ownerId } = JSON.parse(manifest)
fs.appendFileSync(process.env.TEST_CALLS, ownerId + '\n')
if (flag !== '--input' || apply !== '--apply' || !['{"ownerId":"u-1","tenantId":"o1"}', '{"tenantId":"o1","ownerId":"u-1"}'].includes(manifest)
  || process.env.DATABASE_URL !== 'postgres://site/ms?a=b' || process.env.PGOPTIONS !== '-c search_path=site') { console.log('wrong input'); process.exit(9) }
if (process.env.TEST_TOOL_FAILS) { console.log('{"ok":false,"status":"unconfirmed"}'); process.exit(1) }
db.registered = db.accounts.filter(account => account.id === ownerId)
if (process.env.TEST_CONNECTION_LOST_LATER) fs.rmSync(process.env.TEST_DB)
else fs.writeFileSync(process.env.TEST_DB, JSON.stringify(db))
console.log('{"ok":true,"status":"provisioned"}')
"@
  $env:TEST_DB = $data
  $env:TEST_CALLS = $calls
  $env:PGHOST = 'console-host'
  $env:INTEGRATION_YIDA_OWNER_ROLE_ENABLED = 'true'
  $at = @('-RootDir', $site, '-EnvFile', $config)
  $me = $at + @('-Login', 'ADA@example.test')
  $go = $me + @('-Code', '000000000000')

  Set-Database ''
  [void](Expect 'a call without the site' 1 '需要 -RootDir 和 -EnvFile' @('-Login', 'ada@example.test'))
  [void](Expect 'a folder that is not the site' 1 '安装目录里没有登记工具' @('-RootDir', $fixture, '-EnvFile', $config))
  [void](Expect 'nobody is registered' 0 '宜搭还没有固定登记账号' $at)
  [void](Expect 'a registration without an account' 1 '登记需要用 -Login 指定账号' ($at + @('-Code', '000000000000')))
  [void](Expect 'an unknown account' 1 '登录名 nobody@example.test 对应 0 个账号' ($at + @('-Login', 'nobody@example.test', '-Code', '000000000000')))
  Set-Database '' '[]'
  [void](Expect 'an account without an organization' 1 '加入了 0 个组织' $go)
  Set-Database '' '["o1","o2"]'
  [void](Expect 'an account in two organizations' 1 '加入了 2 个组织' $go)
  Set-Database '' '["o1"]' 'YIDA_INITIALIZATION_DENIED'
  [void](Expect 'an account without the right' 1 '它必须已启用，并且是平台管理员或集成管理员' $go)
  Set-Database '' '["o1"]' 'YIDA_INITIALIZATION_CONFLICT'
  [void](Expect 'another refusal of the server' 1 '预演没有通过。没有写入：YIDA_INITIALIZATION_CONFLICT' $go)

  Set-Database ''
  $keep = [IO.File]::ReadAllText($config)
  Write-Text $config 'PORT=8900'
  [void](Expect 'a configuration without a database' 1 '配置文件里没有 DATABASE_URL' $me)
  Write-Text $config 'DATABASE_URL=postgres://elsewhere'
  $result = Expect 'a database that does not answer' 1 '读取数据库失败' $me
  if ($result.Text -notmatch 'ECONNREFUSED' -or $result.Text -match 'elsewhere|secret') { throw "not the expected reason:`n$($result.Lines -join "`n")" }
  Write-Text $config $keep

  $result = Expect 'a look at the account' 0 '姓名 Ada 张' $me
  $next = @($result.Lines | Where-Object { $_ -match '^powershell\.exe ' })
  $want = "-RootDir '$site' -EnvFile '$($config.Replace("'", "''"))' -Login 'ada@example.test' -Code "
  $code = [regex]::Match("$next", '[0-9a-f]{12}$').Value
  if ($next.Count -ne 1 -or !$code -or !$next[0].EndsWith($want + $code) -or !$result.Text.Contains('localhost:5432/ms(site)')) {
    throw "the next command is not the expected one:`n$($result.Lines -join "`n")"
  }
  if (!$result.Text.Contains('登记账号决定数据归属') -or !$result.Text.Contains('角色管理中任命或更换宜搭负责人')) { throw 'incorrect handover instructions' }
  [void](Expect 'a code that was not shown' 1 '和查看时不一样了' $go)
  $go = $me + @('-Code', $code)
  Set-Database '' '["o2"]'
  [void](Expect 'an account that moved to another organization' 1 '和查看时不一样了' $go)
  Set-Database '' '["o1"]' '' 'copy'
  [void](Expect 'another schema of the database' 1 '和查看时不一样了' $go)
  Set-Database ''
  $env:TEST_TOOL_FAILS = '1'
  [void](Expect 'a registration that did not work' 1 '没有查到登记结果' $go 'u-1')
  $env:TEST_TOOL_FAILS = ''
  $env:TEST_CONNECTION_LOST_LATER = '1'
  $result = Expect 'a database that is gone after the registration' 1 '查看登记情况' $go 'u-1,u-1'
  if ($result.Text.Contains('没有写入')) { throw 'said that nothing was written, although that is not known' }
  $env:TEST_CONNECTION_LOST_LATER = ''

  Set-Database ''
  # The command exactly as it was shown, typed in the folder of the script.
  Push-Location (Split-Path $script)
  try { $done = @(Invoke-Expression $next[0]) -join "`n" } finally { Pop-Location }
  if ($LASTEXITCODE -or (Get-Writes) -ne 'u-1,u-1,u-1' -or !$done.Contains('宜搭固定登记账号：Ada 张')) { throw "the registration failed:`n$done" }
  Write-Host 'ok - the command that was shown registers the account'
  $writes = Get-Writes
  [void](Expect 'the same registration again' 0 '宜搭固定登记账号：Ada 张（ada@example.test，账号 ID u-1）' $go $writes)
  [void](Expect 'a code of another account' 1 '和查看时不一样了' ($me + @('-Code', '000000000000')) $writes)
  [void](Expect 'a look without an account' 0 '宜搭固定登记账号：Ada 张' $at $writes)
  [void](Expect 'a second account' 1 '已有固定登记账号：Ada 张' ($at + @('-Login', 'bob@example.test')) $writes)
  Set-Database $ada '["o1"]' 'AUTOMATION_ACTOR_AUTHORITY_DENIED'
  [void](Expect 'a registered account that lost its right' 1 '登记的账号现在不能使用宜搭：Ada 张' $me $writes)
  Set-Database $ada '["o1"]' 'AUTOMATION_ACTOR_AUTHORITY_UNAVAILABLE'
  [void](Expect 'a right that could not be checked' 1 '没能核对登记账号的权限：Ada 张' $me $writes)
  Write-Text $config ($keep + "INTEGRATION_YIDA_OWNER_ROLE_ENABLED=TRUE`r`n")
  [void](Expect 'nonliteral switch keeps the fixed account check' 1 '没能核对登记账号的权限' $at $writes)
  Write-Text $config ($keep + "INTEGRATION_YIDA_OWNER_ROLE_ENABLED=true`r`n")
  [void](Expect 'registered account need not operate in role mode' 0 '成员用本人账号操作' $at $writes)
  [void](Expect 'role handover never re-registers' 1 '交接负责人请使用角色管理' ($at + @('-Login', 'bob@example.test')) $writes)
  Set-Database '' '["o1"]' 'YIDA_INITIALIZATION_DENIED'
  [void](Expect 'first registration needs an appointment' 1 '首次登记还须由平台管理员' $me $writes)
  Write-Host 'YiDa owner registration checks passed'
} finally {
  [Console]::OutputEncoding = $encoding
  foreach ($name in $before.Keys) { [Environment]::SetEnvironmentVariable($name, $before[$name]) }
  if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
