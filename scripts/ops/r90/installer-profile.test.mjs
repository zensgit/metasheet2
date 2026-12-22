import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { applyR90InstallerProfile, renderR90ReadOnlyCompanion } from './installer-profile.mjs'

const ops = fileURLToPath(new URL('../', import.meta.url))
const names = ['attendance-onprem-start-pm2.ps1', 'multitable-onprem-apply-package.ps1',
  'multitable-onprem-deploy-launcher.ps1', 'multitable-onprem-yida.mjs', 'metasheet-r88-test-package.mjs']
const hash = value => createHash('sha256').update(value).digest('hex')

async function stage(t) {
  // Windows runners may expose TEMP in 8.3 form. The real installer requires
  // a canonical configuration path and must keep rejecting linked parents.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'r90-profile-')))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const scripts = path.join(root, 'scripts', 'ops')
  await fs.mkdir(scripts, { recursive: true })
  await Promise.all(names.map(name => fs.copyFile(path.join(ops, name), path.join(scripts, name))))
  const metadata = path.join(root, 'PACKAGE-METADATA.json')
  await fs.writeFile(metadata, JSON.stringify({ artifactKind: 'deployable-onprem-app-package', tag: 'r90-test', windowsYidaPush: true }))
  return { root, scripts, metadata }
}

test('R90 profiles only the staging tree and remains stable on reapplication', async t => {
  const { root, scripts, metadata } = await stage(t)
  const before = await Promise.all(names.map(name => fs.readFile(path.join(ops, name))))
  const first = await applyR90InstallerProfile(root)
  assert.equal(first.changedFiles.length, 6)
  const meta = JSON.parse(await fs.readFile(metadata))
  assert.equal(meta.windowsYidaPush, false)
  assert.equal(meta.windowsYidaPolicy, 'force-off')
  assert.deepEqual(await applyR90InstallerProfile(root), { changedFiles: [] })
  assert.deepEqual(await Promise.all(names.map(name => fs.readFile(path.join(ops, name)))), before)
  const start = await fs.readFile(path.join(scripts, names[0]), 'utf8')
  assert.match(start, /foreach \(\$key in \$YidaSwitchKeys\) \{ Set-Item -LiteralPath "Env:\$key" -Value 'false' \}/)
  const apply = await fs.readFile(path.join(scripts, names[1]), 'utf8')
  assert.match(apply, /R90_YIDA_RESTART_REQUIRED/)
  assert.match(apply, /R90_YIDA_POLICY_MISMATCH/)
  assert.match(await fs.readFile(path.join(scripts, names[2]), 'utf8'), /\$envFileArguments\.NoYidaPush = \$true # R90/)
})

test('unexpected source or a different release is refused before publishing changes', async t => {
  const { root, scripts, metadata } = await stage(t)
  const actual = path.join(scripts, names[4])
  await fs.appendFile(actual, '\n// drift\n')
  const before = await Promise.all(names.map(name => fs.readFile(path.join(scripts, name))))
  await assert.rejects(applyR90InstallerProfile(root), /Unexpected installer source/)
  assert.deepEqual(await Promise.all(names.map(name => fs.readFile(path.join(scripts, name)))), before)
  assert.equal(JSON.parse(await fs.readFile(metadata)).windowsYidaPush, true)
  await fs.writeFile(metadata, JSON.stringify({ artifactKind: 'deployable-onprem-app-package', tag: 'r89-test' }))
  await assert.rejects(applyR90InstallerProfile(root), /Expected a staged R90/)
})

test('companion keeps the frozen inventory and refuses standalone writes before touching an installation', async t => {
  const { root, scripts } = await stage(t)
  const source = (await fs.readFile(path.join(scripts, names[4]), 'utf8'))
    .replace(/export const FROZEN_COMMIT = '[a-f0-9]+'/u, "export const FROZEN_COMMIT = '" + 'a'.repeat(40) + "'")
    .replace(/export const MIGRATIONS_NOT_RUN = \[[^\]]*\]/u, "export const MIGRATIONS_NOT_RUN = ['synthetic_migration']")
  const readOnly = renderR90ReadOnlyCompanion(source)
  assert.equal(renderR90ReadOnlyCompanion(readOnly), readOnly)
  await fs.writeFile(path.join(scripts, names[4]), readOnly)
  await fs.copyFile(path.join(ops, 'web-dist-retain-assets.mjs'), path.join(scripts, 'web-dist-retain-assets.mjs'))
  const companion = await import(pathToFileURL(path.join(scripts, names[4])))
  assert.equal(companion.FROZEN_COMMIT, 'a'.repeat(40))
  assert.deepEqual(companion.MIGRATIONS_NOT_RUN, ['synthetic_migration'])
  for (const mode of ['install', 'rollback']) {
    await assert.rejects(companion.applyPackage({ mode, root }), /R90_READ_ONLY/)
  }
  await assert.rejects(companion.applyPackage({ mode: 'check', yidaPush: true, root }), /R90_YIDA_ENABLE_REFUSED/)
  await assert.rejects(companion.migrations({ approved: ['synthetic_migration'] }), /R90_READ_ONLY/)
})

test('full installer and config restore retain the protected snapshot and keep all seven switches disabled', async t => {
  const { root, scripts } = await stage(t)
  await applyR90InstallerProfile(root)
  await fs.copyFile(path.join(ops, 'web-dist-retain-assets.mjs'), path.join(scripts, 'web-dist-retain-assets.mjs'))
  const { YIDA_PUSH_FLAGS, parseEnvText } = await import(pathToFileURL(path.join(scripts, names[4])))
  const config = path.join(root, 'app.env')
  const original = '\uFEFF# synthetic\r\nOTHER=preserved\r\n' + YIDA_PUSH_FLAGS.map(key => key + '=true\r\n').join('')
    + YIDA_PUSH_FLAGS[0].toLowerCase() + '=true\r\n'
  await fs.writeFile(config, original)
  async function invoke(mode, parameter) {
    const current = hash(await fs.readFile(config))
    return spawnSync(process.execPath, [path.join(scripts, names[3]), mode, root, config, current, parameter], { encoding: 'utf8' })
  }
  assert.notEqual((await invoke('install', 'true')).status, 0)
  assert.equal(await fs.readFile(config, 'utf8'), original)
  const installed = await invoke('install', 'false')
  assert.equal(installed.status, 0, installed.stderr)
  const { backup } = JSON.parse(installed.stdout)
  const snapshot = path.join(root, 'output', 'yida-backup', backup, 'app.env')
  assert.equal(await fs.readFile(snapshot, 'utf8'), original)
  for (const setting of Object.entries(parseEnvText(await fs.readFile(config, 'utf8')))) {
    assert.equal(setting[1], setting[0] === 'OTHER' ? 'preserved' : 'false')
  }
  await fs.writeFile(config, original)
  const restored = await invoke('rollback', backup)
  assert.equal(restored.status, 0, restored.stderr)
  const recovered = parseEnvText(await fs.readFile(config, 'utf8'))
  assert.deepEqual(Object.keys(recovered).sort(), ['OTHER', ...YIDA_PUSH_FLAGS].sort())
  assert.ok(YIDA_PUSH_FLAGS.every(key => recovered[key] === 'false'))
  assert.equal(await fs.readFile(snapshot, 'utf8'), original)
  await fs.appendFile(config, 'OTHER=drift\n')
  assert.notEqual((await invoke('rollback', backup)).status, 0)
})

test('Windows PowerShell reads native PM2 output as UTF-8 and restores the console encoding', {
  skip: process.platform !== 'win32',
}, async t => {
  const { root } = await stage(t)
  // Extract only the function being exercised. No PM2 daemon, environment file or actual installation is opened.
  const probe = path.join(root, 'probe.cjs')
  await fs.writeFile(probe, "process.stdout.write(JSON.stringify({label:'\\u5907\\u6599'}));process.exitCode=7")
  const driver = path.join(root, 'probe.ps1')
  await fs.writeFile(driver, [
    'param([string]$Source,[string]$Node,[string]$Probe)',
    "$ErrorActionPreference = 'Stop'",
    '$tokens = $null; $errors = $null',
    '$tree = [Management.Automation.Language.Parser]::ParseFile($Source,[ref]$tokens,[ref]$errors)',
    'if ($errors.Count) { exit 1 }',
    "$def = $tree.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Invoke-Pm2Inspection'},$true)",
    '. ([scriptblock]::Create($def.Extent.Text))',
    '[Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936)',
    '$r = Invoke-Pm2Inspection -Pm2Command $Node -Arguments @($Probe)',
    '$label = ($r.Output | ConvertFrom-Json).label',
    'if ($r.ExitCode -ne 7 -or $label -cne (-join ([char]0x5907,[char]0x6599)) -or [Console]::OutputEncoding.CodePage -ne 936) { exit 2 }',
  ].join('\r\n'))
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    driver, path.join(ops, names[0]), process.execPath, probe], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
})
