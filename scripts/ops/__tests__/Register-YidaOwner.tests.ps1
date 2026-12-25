# Runs Register-YidaOwner.ps1 against a made-up site. The database driver, the server's rule and the tool are stand-ins.
$ErrorActionPreference = 'Stop'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('register test-' + [guid]::NewGuid().ToString('N'))
$site = Join-Path $fixture 'site'
$core = Join-Path $site 'packages\core-backend'
$config = Join-Path $fixture 'own config\app.env'
$data = Join-Path $fixture 'db.json'
$calls = Join-Path $fixture 'calls.log'
$script = Join-Path $PSScriptRoot '../Register-YidaOwner.ps1'

function Write-Text([string]$File, [string]$Text) {
  [void][IO.Directory]::CreateDirectory((Split-Path $File))
  [IO.File]::WriteAllText($File, $Text, (New-Object Text.UTF8Encoding($false)))
}
function Set-Database([string]$Registered, [string]$Orgs = '["o1"]', [string]$Refusal = '') {
  Write-Text $data "{`"registered`":[$Registered],`"orgs`":$Orgs,`"refusal`":`"$Refusal`",`"accounts`":[$ada,$bob]}"
}
function Get-Calls { if (Test-Path -LiteralPath $calls) { @(Get-Content -LiteralPath $calls) } else { @() } }
# The shell that a site uses, whatever shell runs this test. Chinese text may arrive as '?', so only ASCII is compared.
function Invoke-Script([string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $text = @(powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script @Arguments 2>&1 | ForEach-Object { "$_" }) -join "`n"
  return [pscustomobject]@{ Code = $LASTEXITCODE; Text = $text; Wrote = (Get-Calls).Count }
}
function Expect([string]$Name, [int]$Code, [int]$Writes, [string[]]$Arguments, [string]$Shows = '') {
  $result = Invoke-Script $Arguments
  if ([Math]::Min($result.Code, 1) -ne $Code -or $result.Wrote -ne $Writes -or !$result.Text.Contains($Shows)) {
    throw "$Name`: exit $($result.Code), $($result.Wrote) writes in total`n$($result.Text)"
  }
  Write-Host "ok - $Name"
  return $result.Text
}

try {
  $ada = '{"id":"u-1","name":"Ada \u5f20","login":"ada@example.test"}'
  $bob = '{"id":"u-2","name":"Bob","login":"bob@example.test"}'
  Write-Text $config "DATABASE_URL=postgres://old`r`n# DATABASE_URL=postgres://comment`r`nDATABASE_URL = `"postgres://site/ms?a=b`"`r`nPORT=8900`r`n"
  Write-Text (Join-Path $core 'node_modules\pg\index.js') @"
const read = () => JSON.parse(require('node:fs').readFileSync(process.env.TEST_DB, 'utf8'))
exports.Client = class {
  constructor(options) { this.url = options.connectionString; this.host = 'localhost'; this.port = 5432; this.database = 'ms' }
  async connect() { if (this.url !== 'postgres://site/ms?a=b') throw Object.assign(new Error('secret'), { code: 'ECONNREFUSED' }) }
  async query(text, values) {
    const db = read()
    if (text.includes('initialization_anchor')) return { rows: db.registered }
    if (text.includes('FROM users')) return { rows: db.accounts.filter(account => account.login === values[0]) }
    if (text.includes('FROM user_orgs')) return { rows: db.orgs.map(org_id => ({ org_id })) }
    this.log = [...(this.log || []), text]
    return { rows: [] }
  }
}
"@
  Write-Text (Join-Path $core 'dist\src\integration\yida-initialization-bootstrap.js') @"
exports.yidaInitializationErrorCode = error => error.own
exports.provisionYidaInitializationAnchor = ({ database }, { ownerId, tenantId }) => database.transaction(async db => {
  if (!ownerId || tenantId !== 'o1' || !/^BEGIN/.test(db.log.join())) throw new Error('unexpected rehearsal')
  const { refusal } = JSON.parse(require('node:fs').readFileSync(process.env.TEST_DB, 'utf8'))
  if (refusal) throw { own: refusal }
})
"@
  Write-Text (Join-Path $core 'dist\scripts\bootstrap-yida-initialization-owner.js') @"
const fs = require('node:fs'), [flag, file, apply] = process.argv.slice(2), db = JSON.parse(fs.readFileSync(process.env.TEST_DB, 'utf8'))
const { ownerId, tenantId, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'))
if (flag !== '--input' || apply !== '--apply' || tenantId !== 'o1' || Object.keys(rest).length || !/^postgres:..site/.test(process.env.DATABASE_URL)) process.exit(9)
fs.appendFileSync(process.env.TEST_CALLS, ownerId + '\n')
if (process.env.TEST_TOOL_FAILS) { console.log('{"ok":false,"status":"unconfirmed"}'); process.exit(1) }
fs.writeFileSync(process.env.TEST_DB, JSON.stringify({ ...db, registered: db.accounts.filter(account => account.id === ownerId) }))
console.log('{"ok":true,"status":"provisioned"}')
"@
  $env:TEST_DB = $data
  $env:TEST_CALLS = $calls
  $at = @('-RootDir', $site, '-EnvFile', $config)
  $me = $at + @('-Login', 'ADA@example.test')

  Set-Database ''
  [void](Expect 'a call without the site' 1 0 @('-Login', 'ada@example.test'))
  [void](Expect 'a folder that is not the site' 1 0 @('-RootDir', $fixture, '-EnvFile', $config))
  [void](Expect 'nobody is registered' 0 0 $at '-Login')
  [void](Expect 'a registration without an account' 1 0 ($at + '-Apply'))
  [void](Expect 'an unknown account' 1 0 ($at + @('-Login', 'nobody@example.test', '-Apply')) 'nobody@example.test')
  Set-Database '' '[]'
  [void](Expect 'an account without an organization' 1 0 ($me + '-Apply'))
  Set-Database '' '["o1","o2"]'
  [void](Expect 'an account in two organizations' 1 0 ($me + '-Apply'))
  Set-Database '' '["o1"]' 'YIDA_INITIALIZATION_DENIED'
  [void](Expect 'an account without the right' 1 0 ($me + '-Apply'))
  Set-Database '' '["o1"]' 'YIDA_INITIALIZATION_CONFLICT'
  [void](Expect 'another refusal of the server' 1 0 ($me + '-Apply') 'YIDA_INITIALIZATION_CONFLICT')

  Set-Database ''
  $keep = [IO.File]::ReadAllText($config)
  Write-Text $config 'PORT=8900'
  [void](Expect 'a configuration without a database' 1 0 $me)
  Write-Text $config 'DATABASE_URL=postgres://elsewhere'
  $text = Expect 'a database that does not answer' 1 0 $me 'ECONNREFUSED'
  if ($text -match 'elsewhere|secret') { throw 'the connection was shown' }
  Write-Text $config $keep

  $text = Expect 'a look at the account' 0 0 $me 'u-1'
  $next = @($text -split "`r?`n" | Where-Object { $_ -match '^powershell\.exe .* -Apply$' })
  $want = "-RootDir '$site' -EnvFile '$config' -Login 'ada@example.test' -Apply"
  if ($next.Count -ne 1 -or !$next[0].EndsWith($want)) { throw "the next command is not the expected one:`n$text" }
  $env:TEST_TOOL_FAILS = '1'
  [void](Expect 'a registration that did not work' 1 1 ($me + '-Apply') 'unconfirmed')
  $env:TEST_TOOL_FAILS = ''
  # The command exactly as it was shown, typed in the folder of the script.
  Push-Location (Split-Path $script)
  try { $done = @(Invoke-Expression $next[0]) -join "`n" } finally { Pop-Location }
  if ($LASTEXITCODE -or (Get-Calls).Count -ne 2 -or (Get-Calls)[-1] -ne 'u-1' -or !$done.Contains('u-1')) { throw "the registration failed:`n$done" }
  Write-Host 'ok - the command that was shown registers the account'
  [void](Expect 'the same registration again' 0 2 ($me + '-Apply') 'u-1')
  [void](Expect 'a look without an account' 0 2 $at 'u-1')
  [void](Expect 'a second account' 1 2 ($at + @('-Login', 'bob@example.test', '-Apply')) 'u-1')
  Write-Host 'All checks passed.'
} finally {
  foreach ($name in 'TEST_DB', 'TEST_CALLS', 'TEST_TOOL_FAILS') { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture -Recurse -Force }
}
