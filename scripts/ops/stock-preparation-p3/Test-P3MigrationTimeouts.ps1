param(
  [Parameter(Mandatory = $true)][string]$PackageRoot,
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [Parameter(Mandatory = $true)][ValidateRange(1, 2147483647)][int]$ApprovedWaitMs
)

$ErrorActionPreference = 'Stop'

try {
  $poolModule = (Resolve-Path -LiteralPath (Join-Path $PackageRoot 'packages\core-backend\dist\src\integration\db\connection-pool.js')).Path
  $install = (Resolve-Path -LiteralPath $InstallRoot).Path
  # Like apply-package.ps1, docker/app.env overrides the inherited launch environment.
  # This script is called in a child PowerShell so those overrides stay local.
  foreach ($rawLine in Get-Content -LiteralPath (Join-Path $install 'docker\app.env')) {
    $line = $rawLine.Trim()
    if (!$line -or $line.StartsWith('#')) { continue }
    $parts = $line -split '=', 2
    if ($parts.Length -ne 2 -or !$parts[0].Trim()) { continue }
    $value = $parts[1].Trim()
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or
        ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    Set-Item -Path ('Env:' + $parts[0].Trim()) -Value $value
  }
  if ([string]::IsNullOrWhiteSpace($env:DATABASE_URL)) { throw 'missing database URL' }
  Set-Location -LiteralPath $install

  $probe = @'
const [poolModule, approvedWait] = process.argv.slice(2)
const { poolManager } = require(poolModule)

async function check() {
  try {
    const pool = poolManager.get().getInternalPool()
    const { rows: [timeouts] } = await pool.query(`
      select max(setting::integer) filter (where name = 'statement_timeout') as statement_timeout,
             max(setting::integer) filter (where name = 'lock_timeout') as lock_timeout
      from pg_settings
      where name in ('statement_timeout', 'lock_timeout') and unit = 'ms'
    `)
    const bounded = (value) => Number.isInteger(value) && value > 0 && value <= Number(approvedWait)
    if (!bounded(timeouts.statement_timeout) || !bounded(pool.options.query_timeout) ||
        !Number.isInteger(timeouts.lock_timeout) || timeouts.lock_timeout < 0) {
      throw new Error('timeouts outside approved bounds')
    }
    const lock = timeouts.lock_timeout === 0 ? 'off' : 'on'
    console.log(`P3_MIGRATION_TIMEOUT status=pass statement=bounded query=bounded lock=${lock}`)
  } finally {
    await poolManager.close()
  }
}

check().catch(() => { process.exitCode = 2 })
'@
  $lines = @($probe | & node - $poolModule $ApprovedWaitMs 2>$null)
  $result = @($lines | Where-Object { $_ -cmatch '^P3_MIGRATION_TIMEOUT status=pass statement=bounded query=bounded lock=(off|on)$' })
  if ($LASTEXITCODE -ne 0 -or $result.Count -ne 1) { throw 'timeout probe did not pass' }
  $result[0]
  exit 0
} catch {
  'P3_MIGRATION_TIMEOUT status=STOP'
  exit 2
}
