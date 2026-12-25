# Registers the one account that may configure YiDa and push to it. Without -Apply it only shows who is, or would be,
# registered. A registration cannot be changed or undone, so the project owner names the account first.
[CmdletBinding()]
param([string]$RootDir, [string]$EnvFile, [string]$Login, [switch]$Apply)
$ErrorActionPreference = 'Stop'
if (!$RootDir -or !$EnvFile) { throw '需要 -RootDir 和 -EnvFile，请填站点实际使用的值。' }
$root = (Resolve-Path -LiteralPath $RootDir).ProviderPath.TrimEnd('\')
$config = (Resolve-Path -LiteralPath $EnvFile).ProviderPath
$core = Join-Path $root 'packages\core-backend'
$tool = Join-Path $core 'dist\scripts\bootstrap-yida-initialization-owner.js'
if (!(Test-Path -LiteralPath $tool)) { throw "安装目录里没有登记工具，请核对目录和版本：$root" }
# As in the start script of the site: quotes around the value do not belong to it, and the last line counts.
$url = ''
foreach ($line in Get-Content -LiteralPath $config -Encoding UTF8) {
  if ($line -match '^\s*DATABASE_URL\s*=\s*(.*?)\s*$') { $url = $Matches[1] -replace '^(["''])(.*)\1$', '$2' }
}
if (!$url) { throw "配置文件里没有 DATABASE_URL：$config" }

# Reads the registration and the account. For an account that could be registered it also runs the real registration and
# rolls it back, so that all rules of the server are checked first. Text is escaped: the console's code page does not matter.
function Read-Registration {
  $js = @'
const { Client } = require("pg");
const { provisionYidaInitializationAnchor, yidaInitializationErrorCode } = require("./dist/src/integration/yida-initialization-bootstrap");
(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000, query_timeout: 20000 });
  await db.connect();
  const rows = async (text, values) => (await db.query(text, values)).rows;
  const login = (process.env.YIDA_OWNER_LOGIN || "").trim().toLowerCase();
  const found = { database: db.host + ":" + db.port + "/" + db.database, orgs: [], refusal: "",
    registered: await rows("SELECT a.owner_id AS id, u.name, COALESCE(u.email, u.username) AS login FROM integration_yida_initialization_anchor a LEFT JOIN users u ON u.id = a.owner_id"),
    accounts: login ? await rows("SELECT id, name, COALESCE(email, username) AS login FROM users WHERE lower(email) = $1 OR lower(username) = $1", [login]) : [] };
  if (found.accounts.length === 1) {
    const ownerId = found.accounts[0].id;
    found.orgs = (await rows("SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active ORDER BY org_id", [ownerId])).map(row => row.org_id);
    if (!found.registered.length && found.orgs.length === 1) {
      const transaction = async work => {
        await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        try { return await work(db); } finally { await db.query("ROLLBACK"); }
      };
      await provisionYidaInitializationAnchor({ database: { transaction } }, { ownerId, tenantId: found.orgs[0] })
        .catch(error => { found.refusal = yidaInitializationErrorCode(error) || "UNKNOWN"; });
    }
  }
  const text = JSON.stringify(found).replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  process.stdout.write("\nYIDA_OWNER=" + text + "\n", () => process.exit(0));
})().catch(error => { console.error(error.code || error.name); process.exit(1); });
'@
  $out = @($js | node -)
  if ($LASTEXITCODE) { throw '读取数据库失败，没有写入。请核对配置文件，并确认数据库在运行。' }
  return @($out | Where-Object { "$_".StartsWith('YIDA_OWNER=') })[-1].Substring(11) | ConvertFrom-Json
}
function Quote([string]$Text) { "'" + $Text.Replace("'", "''") + "'" }

$saved = $env:DATABASE_URL, $env:YIDA_OWNER_LOGIN
$manifest = [IO.Path]::GetTempFileName()
Push-Location -LiteralPath $core
try {
  $env:DATABASE_URL = $url
  $env:YIDA_OWNER_LOGIN = $Login
  $found = Read-Registration
  $accounts = @($found.accounts)
  if (!@($found.registered).Count) {
    if (!$Login) {
      if ($Apply) { throw '登记需要用 -Login 指定账号，没有写入。' }
      Write-Host '还没有登记宜搭负责人。请由项目负责人指定一个账号，再加上 -Login 和它的登录名执行。'
      return
    }
    if ($accounts.Count -ne 1) { throw "按这个登录名找到 $($accounts.Count) 个账号，应当正好 1 个，没有写入：$Login" }
    $orgs = @($found.orgs)
    if ($orgs.Count -ne 1) { throw "这个账号加入了 $($orgs.Count) 个组织，应当正好 1 个，没有写入。请先调整组织，或另选账号。" }
    if ($found.refusal -eq 'YIDA_INITIALIZATION_DENIED') { throw '这个账号不能登记，没有写入。它必须已启用，并且是平台管理员或集成管理员。' }
    if ($found.refusal) { throw "登记的预演没有通过，没有写入：$($found.refusal)" }
    if (!$Apply) {
      Write-Host '将登记为宜搭负责人，现在还没有写入：'
      Write-Host "  姓名      $($accounts[0].name)"
      Write-Host "  登录名    $($accounts[0].login)"
      Write-Host "  账号 ID   $($accounts[0].id)"
      Write-Host "  组织      $($orgs[0])"
      Write-Host "  数据库    $($found.database)"
      Write-Host "`n登记后不能更换，也不能撤销，以后只有这个账号能配置宜搭和推送。"
      Write-Host '项目负责人确认是这个账号、数据库也已备份后，再整行复制执行：'
      Write-Host ("powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register-YidaOwner.ps1 -RootDir $(Quote $root)" +
        " -EnvFile $(Quote $config) -Login $(Quote $accounts[0].login) -Apply")
      return
    }
    [IO.File]::WriteAllText($manifest, (@{ ownerId = $accounts[0].id; tenantId = $orgs[0] } | ConvertTo-Json -Compress))
    node $tool --input $manifest --apply
    $found = Read-Registration
    if (!@($found.registered).Count) { throw '登记没有成功，没有写入。请保留上面的结果，再执行一次不带 -Apply 的命令核对。' }
  }
  $owner = @($found.registered)[0]
  $who = "$($owner.name)（$($owner.login)，账号 ID $($owner.id)）"
  if ($Login -and ($accounts.Count -ne 1 -or $accounts[0].id -cne $owner.id)) { throw "已经登记了另一个账号，不能更换：$who" }
  Write-Host "已登记的宜搭负责人：$who"
  Write-Host '登记长期有效，不需要再做。请用这个账号登录，配置和推送宜搭。'
} finally {
  Pop-Location
  $env:DATABASE_URL, $env:YIDA_OWNER_LOGIN = $saved
  Remove-Item -LiteralPath $manifest -Force
}
