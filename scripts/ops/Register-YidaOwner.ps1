# Shows who may configure YiDa and push to it, or registers that one account. A registration can never be changed or
# undone. So the project owner names the account, a call without -Code only shows it and writes nothing, and the code
# that was shown then stands for exactly this account, organization and database.
[CmdletBinding()]
param([string]$RootDir, [string]$EnvFile, [string]$Login, [string]$Code)
$ErrorActionPreference = 'Stop'
if (!$RootDir -or !$EnvFile) { throw '需要 -RootDir 和 -EnvFile，请填站点实际使用的值。' }
$root = (Resolve-Path -LiteralPath $RootDir).ProviderPath.TrimEnd('\')
$config = (Resolve-Path -LiteralPath $EnvFile).ProviderPath
$core = Join-Path $root 'packages\core-backend'
$tool = Join-Path $core 'dist\scripts\bootstrap-yida-initialization-owner.js'
if (!(Test-Path -LiteralPath $tool)) { throw "安装目录里没有登记工具，请核对目录和版本：$root" }
# The database settings of the site, read like its own start script does, and none that this console may have.
$settings = @{ YIDA_OWNER_LOGIN = $Login }
foreach ($line in Get-Content -LiteralPath $config) {
  if ($line -match '^\s*(DATABASE_URL|PG\w+)\s*=\s*(.*?)\s*$') { $settings[$Matches[1]] = $Matches[2] -replace '^(["''])(.*)\1$', '$2' }
}
if (!$settings['DATABASE_URL']) { throw "配置文件里没有 DATABASE_URL：$config" }
$names = @($settings.Keys) + @(Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | ForEach-Object { $_.Name }) | Sort-Object -Unique

# Reads the registration and the account, and lets the server's own code check them in a transaction that never commits:
# for a registered owner the right to use YiDa, otherwise the whole registration. Text travels escaped, so the code page
# of the console does not matter.
function Read-Registration {
  $js = @'
const { createHash } = require("node:crypto");
const { Client } = require("pg");
const { provisionYidaInitializationAnchor } = require("./dist/src/integration/yida-initialization-bootstrap");
const { assertAutomationIntegrationActor } = require("./dist/src/integration/automation-live-authority");
(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000, query_timeout: 20000 });
  await db.connect();
  const rows = async (text, values) => (await db.query(text, values)).rows;
  const rehearse = async step => {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try { await step(); return ""; } catch (error) { return String(error.code || error.name); } finally { await db.query("ROLLBACK"); }
  };
  // The sign-in page accepts the same three.
  const login = (process.env.YIDA_OWNER_LOGIN || "").replace(/\s+/g, "").toLowerCase();
  const [place] = await rows("SELECT current_database() AS name, current_schema() AS schema");
  const database = db.host + ":" + db.port + "/" + place.name + " (" + place.schema + ")";
  const registered = await rows("SELECT a.owner_id AS id, a.tenant_id, u.name, COALESCE(u.email, u.username, u.mobile) AS login FROM integration_yida_initialization_anchor a LEFT JOIN users u ON u.id = a.owner_id");
  const accounts = login ? await rows("SELECT id, name, COALESCE(email, username, mobile) AS login FROM users WHERE lower(email) = $1 OR lower(username) = $1 OR regexp_replace(mobile, '\\s+', '', 'g') = $1", [login]) : [];
  const orgs = accounts.length === 1 ? (await rows("SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active", [accounts[0].id])).map(row => row.org_id) : [];
  const code = orgs.length === 1 ? createHash("sha256").update(JSON.stringify([database, accounts[0].id, orgs[0]])).digest("hex").slice(0, 12) : "";
  let refusal = "";
  if (registered.length) {
    refusal = await rehearse(() => assertAutomationIntegrationActor(db, { actorId: registered[0].id, tenantId: registered[0].tenant_id, workspaceId: null }));
  } else if (orgs.length === 1) {
    refusal = await rehearse(() => provisionYidaInitializationAnchor({ database: { transaction: work => work(db) } }, { ownerId: accounts[0].id, tenantId: orgs[0] }));
  }
  const text = JSON.stringify({ registered, accounts, orgs, database, code, refusal });
  process.stdout.write("\nYIDA_OWNER=" + text.replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) + "\n", () => process.exit(0));
})().catch(error => { console.error(error.code || error.name); process.exit(1); });
'@
  $out = @($js | node -)
  if ($LASTEXITCODE) { throw '读取数据库失败。请核对配置文件，确认数据库在运行，再执行一次不带 -Code 的命令，查看登记情况。' }
  return @($out | Where-Object { "$_".StartsWith('YIDA_OWNER=') })[-1].Substring(11) | ConvertFrom-Json
}
function Quote([string]$Text) { "'" + ($Text -replace "['\u2018-\u201b]", '$0$0') + "'" }

$saved = @{}
foreach ($name in $names) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
$manifest = ''
Push-Location -LiteralPath $core
try {
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $settings[$name]) }
  $found = Read-Registration
  $accounts = @($found.accounts)
  $new = !@($found.registered).Count
  if ($new) {
    if (!$Login) {
      if ($Code) { throw '登记需要用 -Login 指定账号。没有写入。' }
      Write-Host '还没有登记宜搭负责人。请由项目负责人指定一个账号，再加上 -Login 和它的登录名执行。'
      return
    }
    if ($accounts.Count -ne 1) { throw "登录名 $Login 对应 $($accounts.Count) 个账号，应当正好 1 个。没有写入。" }
    $orgs = @($found.orgs)
    if ($orgs.Count -ne 1) { throw "这个账号加入了 $($orgs.Count) 个组织，应当正好 1 个。没有写入。请先调整组织，或另选账号。" }
    if ($found.refusal -eq 'YIDA_INITIALIZATION_DENIED') { throw '这个账号不能登记。没有写入。它必须已启用，并且是平台管理员或集成管理员。' }
    if ($found.refusal) { throw "登记的预演没有通过。没有写入：$($found.refusal)" }
    if (!$Code) {
      Write-Host '将登记为宜搭负责人，现在还没有写入：'
      Write-Host "  姓名      $($accounts[0].name)"
      Write-Host "  登录名    $($accounts[0].login)"
      Write-Host "  账号 ID   $($accounts[0].id)"
      Write-Host "  组织      $($orgs[0])"
      Write-Host "  数据库    $($found.database)"
      Write-Host "`n登记后不能更换，也不能撤销，以后只有这个账号能配置宜搭和推送。"
      Write-Host '项目负责人确认是这个账号，数据库也已备份后，再整行复制执行：'
      Write-Host ("powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register-YidaOwner.ps1 -RootDir $(Quote $root)" +
        " -EnvFile $(Quote $config) -Login $(Quote $accounts[0].login) -Code $($found.code)")
      return
    }
  }
  if ($Code -and $Code -cne $found.code) { throw '账号、组织或数据库和查看时不一样了。没有写入。请去掉 -Code 重新查看并核对。' }
  if ($new) {
    $manifest = [IO.Path]::GetTempFileName()
    [IO.File]::WriteAllText($manifest, (@{ ownerId = $accounts[0].id; tenantId = $orgs[0] } | ConvertTo-Json -Compress))
    node $tool --input $manifest --apply
    $found = Read-Registration
    if (!@($found.registered).Count) { throw '没有查到登记结果。请保留上面的输出，稍后再执行一次不带 -Code 的命令核对。' }
  }
  $owner = @($found.registered)[0]
  $who = "$($owner.name)（$($owner.login)，账号 ID $($owner.id)）"
  if ($Login -and ($accounts.Count -ne 1 -or $accounts[0].id -cne $owner.id)) { throw "已经登记了另一个账号，不能更换：$who" }
  if ($found.refusal -eq 'AUTOMATION_ACTOR_AUTHORITY_DENIED') {
    throw "登记的账号现在不能使用宜搭：$who。请恢复它的启用状态、原来的组织，以及平台管理员或集成管理员权限。"
  }
  if ($found.refusal) { throw "没能核对登记账号的权限：$who。请稍后再执行一次。原因 $($found.refusal)" }
  Write-Host "已登记的宜搭负责人：$who"
  Write-Host '登记长期有效，不需要再做。请用这个账号登录，配置和推送宜搭。'
} finally {
  Pop-Location
  foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  if ($manifest) { Remove-Item -LiteralPath $manifest -Force }
}
