// Build only. Installations need Node and their existing v15 dependencies, no registry.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildBundle } from './metasheet-r88-test-build.mjs'
import { copyNew, hashFile, verifyPackage } from './metasheet-r88-test-package.mjs'
import { buildYidaAcceptance } from './r88-yida-acceptance-build.mjs'
import { checkBatchAuthorization, FROZEN_COMMIT, V15_MANIFEST_SHA256, V15_COMMIT } from './r88-yida-upgrade-contract.mjs'

const script = fileURLToPath(import.meta.url)
const ops = path.dirname(script)
const repo = path.resolve(ops, '../..')
const backend = 'packages/core-backend'
const installer = 'metasheet-r88-test-package.mjs'
const read = file => fs.readFileSync(file, 'utf8')
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
const required = [
  'ab1d46d9ccb25dd21ee5c595de6c8dc19d892df8',
  'dd0dc5936f5fd3710adbc10193472f1a48ce7bca',
  '5c586980f156f447ac39251440af0a12ca5c8602',
  '1a79398632d512848a5de49ebd7591912813848f', // #7282 batch authorization
]

function compile(temp) {
  for (const ref of [V15_COMMIT, ...required]) git('merge-base', '--is-ancestor', ref, FROZEN_COMMIT)
  git('diff', '--exit-code', '--quiet', FROZEN_COMMIT, '--', 'pnpm-lock.yaml', 'package.json',
    'apps/web/package.json', backend + '/package.json')
  const stage = path.join(temp, 'source')
  fs.mkdirSync(stage)
  const archive = path.join(temp, 'source.tar')
  git('archive', '--format=tar', '--output=' + archive, FROZEN_COMMIT, '--', 'apps/web', 'packages',
    'plugins/plugin-integration-core', 'plugins/plugin-attendance', 'scripts/ops', 'package.json',
    'tsconfig.json', 'tsconfig.base.json')
  execFileSync('tar', ['-xf', archive, '-C', stage])
  // Reuse locked dependencies, never an earlier dist or local app configuration.
  for (const sub of ['.', backend, 'apps/web']) {
    const modules = path.join(repo, sub, 'node_modules')
    fs.symlinkSync(modules, path.join(stage, sub, 'node_modules'), 'junction')
  }
  const home = path.join(temp, 'empty')
  fs.mkdirSync(home)
  const env = { PATH: process.env.PATH, HOME: home, CI: 'true', METASHEET_ENV_DIR: home,
    NODE_OPTIONS: '--max-old-space-size=6144' }
  for (const [sub, ...args] of [[backend, 'node_modules/typescript/bin/tsc'],
    ['apps/web', 'node_modules/vite/bin/vite.js', 'build']]) {
    execFileSync(process.execPath, args, { cwd: path.join(stage, sub), env, stdio: 'inherit' })
  }
  return stage
}

const jpeg = {
  'LICENSE': 'c0a8512eabe960492fefd4f287523eb3b5ca1518ca37ef0ec83344cd7f089cb8',
  'index.js': '404574b5cede8905627bff9b05975c0472d50425feb6906b0a55335e6743c4b4',
  'lib/decoder.js': 'a3f175fd6f62d142aad94d3bd90f3a30be4e076baf9b6a6fa31c8e84d9d4aa9f',
  'lib/encoder.js': '00bde8df2517eca556669ab6fc27b414e9ba3fc52a0a71e1e37ec7c5f19c3d34',
  'package.json': '8a0418edb81e7bdb69d1d78c4c1aeedeecc839deb58a8eeba6f25ae92ed14e62',
}

function addRuntime(stage) {
  const source = fs.realpathSync.native(path.join(repo, backend, 'node_modules/jpeg-js'))
  const dist = path.join(stage, backend, 'dist')
  const dest = path.join(dist, 'node_modules/jpeg-js')
  for (const [file, expected] of Object.entries(jpeg)) {
    const input = path.join(source, file)
    if (hashFile(input) !== expected) throw new Error('Expected locked jpeg-js 0.4.4: ' + file)
    copyNew(input, path.join(dest, file))
  }
  const resolve = createRequire(path.join(dist, 'src/org-profile/org-profile-logo.js')).resolve
  if (resolve('jpeg-js') !== path.join(dest, 'index.js')) throw new Error('Offline jpeg-js resolution failed')
}

// Keep the v15 tool and installer source intact. Only adapt the pinned template,
// including both the initial check and the second check under the install lock.
export function renderInstaller(template, manifestHash) {
  if (hashFile(template) !== '90302ca8aabc030d63908bec37504d08dd2c2983a43f8a97e0c2305480466663') {
    throw new Error('Unexpected installer template')
  }
  const source = read(template)
  const profile = [
    "import { FROZEN_COMMIT, MIGRATIONS_NOT_RUN, verifyBaseline } from './r88-yida-upgrade-contract.mjs'",
    'export { FROZEN_COMMIT, MIGRATIONS_NOT_RUN }',
    '',
  ].join('\n')
  const policy = [
    '  const baseline = mode => verifyBaseline({ mode, root, bundle, backup, files, id, hashFile, readBackup })',
    '  baseline(mode)',
    '',
  ].join('\n')
  return (source.slice(0, source.indexOf('// App content')) + profile + source.slice(source.indexOf('export const webDist')))
    .replace('  const manifest = JSON.parse', "  expectedHash(path.join(bundle, 'manifest.json'), '" + manifestHash + "')\n  const manifest = JSON.parse")
    .replace('function readBackup(backup)', 'function readBackup(backup, allowed)')
    .replace('    if (hash === null) continue', [
      "    if (allowed && !Object.hasOwn(allowed, rel)) throw new Error('Backup does not match the verified v15 baseline')",
      '    if (hash === null) continue',
    ].join('\n'))
    .replace('  function guard(rollback)', policy + '  function guard(rollback)')
    .replace('    const restart = prepareRestart(root, port)', [
      '    const state = baseline(mode)',
      "    if (mode === 'install' && state.installed) return { mode, backup, alreadyInstalled: true, migrationsNotRunByInstaller: MIGRATIONS_NOT_RUN }",
      '    const restart = prepareRestart(root, port)',
    ].join('\n'))
    .replace('      const snapshot = guard(true)', "      baseline('rollback')\n      const snapshot = guard(true)")
}

function inspect(files, payload, previous) {
  const names = Object.keys(files)
  const windows = new Set()
  for (const name of names) {
    const key = name.toLowerCase()
    if (windows.has(key) || /[\\:*?"<>|]|[ .](\/|$)|(^|\/)(\.env|\.git)(\.|\/|$)|\.(map|pem|key|pfx)$/i.test(name)) {
      throw new Error('Unsafe package path: ' + name)
    }
    windows.add(key)
  }
  for (const [name, hash] of Object.entries(previous)) {
    if (name.startsWith('apps/web/dist/assets/')) {
      if (files[name] && files[name] !== hash) throw new Error('Asset collision: ' + name)
    } else if (!files[name]) throw new Error('Unsupported v15 deletion: ' + name)
  }
  const js = names.filter(n => /^apps\/web\/dist\/assets\/.*\.js$/.test(n))
  const contains = (name, text) => Object.hasOwn(files, name) && read(path.join(payload, name)).includes(text)
  const marker = text => js.some(name => contains(name, text))
  if (!marker('sp-yida-reuse-save')) throw new Error('Missing web code: sp-yida-reuse-save')
  const { batchWeb, batchBackend } = checkBatchAuthorization(marker, contains)
  if (!batchWeb || !batchBackend) throw new Error('Missing batch authorization code (4c)')
  for (const [file, key] of [['routes/integration-yida-owner.js', '/connections/from-initialized'],
    ['integration/yida-target-settings.js', 'createYidaTargetSettings']]) {
    if (!contains(backend + '/dist/src/' + file, key)) throw new Error('Missing backend code: ' + key)
  }
}

async function build(v15, out) {
  const old = path.join(v15, 'manifest.json')
  if (hashFile(old) !== V15_MANIFEST_SHA256 || verifyPackage(v15).frozenCommit !== V15_COMMIT) {
    throw new Error('Expected the published v15 package')
  }
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'r88-build-')))
  try {
    const stage = compile(temp)
    addRuntime(stage)
    const { files } = buildBundle(stage, out, { frozenCommit: FROZEN_COMMIT })
    inspect(files, path.join(out, 'payload'), JSON.parse(read(old)).files)
    copyNew(old, path.join(out, 'v15-manifest.json'))
    for (const name of ['r88-v15-acceptance-readonly.mjs', 'r88-v15-acceptance-switches.mjs',
      'r88-v15-acceptance-db.cjs', 'r88-yida-upgrade-contract.mjs']) copyNew(path.join(ops, name), path.join(out, name))
    for (const name of ['r88-yida-switches.cjs', 'r88-v15-post-install-acceptance.md', 'r88-yida-upgrade.md']) {
      copyNew(path.join(repo, 'docs/operations', name), path.join(out, name))
    }
    // Later versions describe independent row selection, absent from this frozen application.
    const guide = 'yida-batch-confirmation.md'
    fs.writeFileSync(path.join(out, guide), git('show', FROZEN_COMMIT + ':docs/operations/' + guide), { flag: 'wx' })
    // CommonJS resolution must also work if the archive is extracted inside an ESM project.
    fs.writeFileSync(path.join(out, 'package.json'), '{"type":"commonjs"}\n', { flag: 'wx' })
    const entry = path.join(out, installer)
    fs.writeFileSync(entry, renderInstaller(entry, hashFile(path.join(out, 'manifest.json'))))
    buildYidaAcceptance(out)
    const pkg = await import(pathToFileURL(entry))
    console.log(JSON.stringify(pkg.verifyPackage(out)))
  } finally {
    fs.rmSync(temp, { force: true, recursive: true })
  }
}

if (process.argv[1] && fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(script)) {
  if (process.argv.length !== 4) throw new Error('Usage: <verified-v15-dir> <new-bundle-dir>')
  await build(fs.realpathSync.native(process.argv[2]), path.resolve(process.argv[3]))
}
