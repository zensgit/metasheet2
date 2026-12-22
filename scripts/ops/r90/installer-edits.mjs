// Release-specific changes to the five Windows tools shipped in R90.
// The profile checks source and result digests before publishing these edits.
export const installerEdits = {
  'attendance-onprem-start-pm2.ps1': {
    source: '132d6ed51b452ac534c59b7799781151cb699d57ac34409b917c0033690dc650',
    result: '2bbe7389b14e9eaa2bf0acfd93cf2e3b8966f5932f43075d80c526a6aafac1c8',
    legacySource: '1283cdfbc4c9a2f84aa1eed3c676f4c734a601ff0c7dc23d628c92f92f669aef',
    utf8: [`  $ErrorActionPreference = 'Continue'
  $output = & $command @Arguments 2>$null
  $exitCode = $LASTEXITCODE
`, `  # R90: PM2 writes UTF-8 JSON. On Chinese Windows a legacy console decoder
  # can alter paths, consume a backslash, or corrupt preserved app settings.
  $previousEncoding = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $ErrorActionPreference = 'Continue'
    $output = & $command @Arguments 2>$null
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = $previousEncoding
  }
`],
    edits: [
      [`# Override inherited/configured values only after resolving the actual startup file.
`, `# R90: leave read-only verification above unchanged. All real starts, including recovery, force off.
foreach ($key in $YidaSwitchKeys) { Set-Item -LiteralPath "Env:$key" -Value 'false' }
# Override inherited/configured values only after resolving the actual startup file.
`],
    ],
  },
  'multitable-onprem-apply-package.ps1': {
    source: '949164dd24bf73b5e3686ccc702fbe1d38b6a347392dfa1bce8bf391ed95c1a0',
    result: 'ab156dc3d5bb7ef2ac4bc1047e0ede17ca778376aef0c4bf954efa02c7176ee9',
    edits: [
      [`  $manageYida = $metadata.windowsYidaPush -is [bool] -and $metadata.windowsYidaPush
`, `  if ($metadata.windowsYidaPush -isnot [bool] -or $metadata.windowsYidaPush -or $metadata.windowsYidaPolicy -cne 'force-off') { throw 'R90_YIDA_POLICY_MISMATCH' }
  if (!$PlanMigrations -and $installedBackend -and $RestartService -eq '0') { throw 'R90_YIDA_RESTART_REQUIRED' }
  $manageYida = $true # R90 also disables switches inherited from older releases.
`],
      [`  if ($NoYidaPush -and !$manageYida) { throw 'This package does not support -NoYidaPush' }
`, ``],
      [`    $yidaValue = if ($NoYidaPush) { 'false' } else { 'true' }
`, `    $yidaValue = 'false' # -NoYidaPush remains accepted
`],
      [`      Write-Info 'Restored the pre-start YiDa configuration'
`, `      Write-Info 'Recovered the selected configuration with all seven YiDa switches off'
`],
    ],
  },
  'multitable-onprem-deploy-launcher.ps1': {
    source: '9da811e31f8ac227dc77a5b77b769a7983dd68320fd6c9f58081262684990ad9',
    result: '7a457045b15f015afd468def37cddd89ebd7655797300c75ea9781682d29aff4',
    edits: [
      [`  if ($NoYidaPush) { $envFileArguments.NoYidaPush = $true }
`, `  $envFileArguments.NoYidaPush = $true # R90: always request off, including older supported packages
`],
    ],
  },
  'multitable-onprem-yida.mjs': {
    source: '2537904d3ba89bb17e9dcc84d92f815f4cc7ad588e5e7a9a0b3c48a5202ad16a',
    result: 'd043c919997396662f12345cb9db2293214bbcda7446b39e11e317c4beb88288',
    edits: [
      [`    if (mode === 'rollback' && before !== record.before) {
`, `    // R90 retains the original snapshot. A restore can never replay enabled flags.
    const safe = planYidaEnv(path.join(directory, 'app.env'), false)
    if (sha256(safe.raw) !== record.before) throw new Error('PACKAGE_CONFIG_CHANGED')
    const recovered = sha256(safe.text)
    if (mode === 'rollback' && before !== recovered) {
`],
      [`      writeDurable(file, copy, { mode: fs.statSync(file).mode & 0o777 })
`, `      writeDurable(file, safe.text, { mode: fs.statSync(file).mode & 0o777 })
`],
      [`    return { hash: record.before, backup: option }
`, `    if (mode === 'rollback' && hashFile(file) !== recovered) throw new Error('PACKAGE_CONFIG_CHANGED')
    return { hash: recovered, backup: option }
`],
      [`  if (!['check', 'install'].includes(mode) || !['true', 'false'].includes(option)) {
`, `  if (!['check', 'install'].includes(mode) || option !== 'false') {
`],
      [`  const plan = planYidaEnv(file, option === 'true')
`, `  const plan = planYidaEnv(file, false)
`],
    ],
  },
  'metasheet-r88-test-package.mjs': {
    source: 'd5539b119cf9de1cca1090781ff9ae024ad5d1c35530082825c29074c02564fb',
    result: '11c81ecbf6b0e4f93cc36481c67435d047648d835654f270d4e813ea407b1532',
    edits: [
      [`export function setEnvFlags(text, keys, enabled = true) {
`, `export function setEnvFlags(text, keys, enabled = false) {
  if (enabled) throw new Error('R90_YIDA_ENABLE_REFUSED')
`],
      [`    if (!match || !keys.includes(match[1])) continue
`, `    if (!match || !keys.includes(match[1].toUpperCase())) continue
    match[1] = match[1].toUpperCase()
`],
      [`  const conflicts = switchCaseConflicts(before)
  if (conflicts.length) {
    throw new Error(label + ' has lines of the seven YiDa switches in another letter case (on Windows the start script lets them override the approved value): ' +
      conflicts.join(', ') + '; remove those lines first; nothing changed')
  }
`, String.raw`  if (/\r(?!\n)/.test(before) || before.includes('\0')) throw new Error('R90_INVALID_CONFIG_ENCODING')
`],
      [`  if (!['check', 'install', 'rollback'].includes(mode)) throw new Error('Unknown package operation')
  if (yidaPush && !allowYidaPush) throw new Error('R88 upgrades do not support --enable-yida-push')
  if (noYidaPush && !defaultYidaPush) throw new Error('R88 upgrades do not support --no-yida-push')
  if (yidaPush && noYidaPush) throw new Error('Specify at most one YiDa switch option')
  if (mode === 'rollback' && (yidaPush || noYidaPush)) throw new Error('YiDa option applies to check and install only')
  const manageSwitches = mode !== 'rollback' && (defaultYidaPush || yidaPush || noYidaPush)
`, `  if (mode !== 'check') throw new Error('R90_READ_ONLY: use the full Windows installer')
  if (yidaPush) throw new Error('R90_YIDA_ENABLE_REFUSED')
  noYidaPush = true
  const manageSwitches = true
`],
      { from: `  // Each installed file must still be what this package published, or what the backup holds
`, until: `}

export const runnerFile = 'metasheet-r88-migration-runner.cjs'
`, replacement: `  throw new Error('R90_READ_ONLY')
` },
      [`export async function migrations({ bundle, root, port = 8900, approved = null, target = null, preflight = false, pm2 = runPm2, runner = runMigrationRunner, prepareRestart = preparePm2Restart }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
`, `export async function migrations({ bundle, root, port = 8900, approved = null, target = null, preflight = false, pm2 = runPm2, runner = runMigrationRunner, prepareRestart = preparePm2Restart }) {
  if (approved !== null) throw new Error('R90_READ_ONLY: use the full Windows installer')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
`],
      [`      if (!allowYidaPush || !['install', 'check', 'rollback'].includes(mode)) throw new Error('Unexpected --env-file')
`, `      if (mode !== 'check') throw new Error('Unexpected --env-file')
`],
      [`        throw new Error('Usage: migrations <installation> [health-port] [--preflight | --apply <name,name,...> --target <target>]')
`, `        throw new Error('Usage: migrations <installation> [health-port] [--preflight]')
`],
      [`      const option = defaultYidaPush ? ' [--enable-yida-push | --no-yida-push] --env-file <absolute-path>'
        : allowYidaPush ? ' [--enable-yida-push] [--env-file <absolute-path>]' : ''
      throw new Error('Usage: verify | check|install|rollback <installation> [health-port]' + option + ' [--dry-run] | migrations <installation> [health-port] [--apply <names> --target <target>]')
`, `      throw new Error('Usage: verify | check <installation> [health-port] [--no-yida-push] --env-file <absolute-path> | migrations <installation> [health-port] [--preflight]')
`],
    ],
  },
}
