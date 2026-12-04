import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createServer } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateWebDist } from './web-dist-retain-assets.mjs'

// Byte hashes of R86 after its #7062 hotfix. A vanilla R86 install needs a different patch.
const dist = 'apps/web/dist'
const index = dist + '/index.html'
const probe = 'plugins/plugin-integration-core/lib/yida-connection-probe.cjs'
const runtime = 'packages/core-backend/dist/src/integration/yida-connection-test-runtime.js'
const ownerRoute = 'packages/core-backend/dist/src/routes/integration-yida-owner.js'
export const baseline = Object.freeze({
  [probe]: 'c3f83eedc0e9753277f2c803ef12b3fb3ac33168ab403c0ed85ff7e2c80f6bb1',
  [runtime]: 'f6930fd861fa63c5fd263d423aa3717fb95da0947a2d3558f6f20dd6f70a87b7',
  [ownerRoute]: 'ed8d58d756f94625dfaa02efef899ac4430d54a15865c6ce4d62e27746601705',
  [index]: 'fbab7ea0f22ee88a081753314c19ff570e1c2d7db5fd6f9f6b9e87c70afc117a',
})
// The second patch applies to the installed form-compat release. All replaced files are pinned.
export const optionalOrgBaseline = Object.freeze({
  [ownerRoute]: '582a1e1a2b24591424fee8929f5275221a9fb84217c09eb03023102f0d1ed877',
  'packages/core-backend/dist/src/integration/yida-initialization-runtime.js': '3264d66750825d8ca34ebb35cc7cde3ff4166f26778570382e980983b9a1c9da',
  'packages/core-backend/dist/src/integration/yida-send-approval-service.js': '370f8ca911b8d208236a697884c98887e3e49943617c39a68071e39bce1d7200',
  'plugins/plugin-integration-core/lib/yida-send-authority-primitives.mjs': 'ebd74bed276a438b93c539ab022bd6a6c0a4ac7e45101fa68e88feb2a0e2d2ad',
  'plugins/plugin-integration-core/lib/yida-initialization-producer.mjs': '347dbcbbfe40ced0d829ad157c02ae44b92faeaecb42b695ead878a42da08681',
  'plugins/plugin-integration-core/lib/yida-approved-target-store.mjs': 'ef570f20a0036b681564b8390d34d9b303165c78688d7c7bfeba1acf70f2dac3',
  [index]: '4190e95a062a499ddd2605fb72cc74c351a069ec3009467ef053a580d6c6630b',
})
function releaseBaseline(version) {
  if (version === 1) return baseline
  if (version === 2) return optionalOrgBaseline
  throw new Error('Unknown hotfix version')
}
const script = fileURLToPath(import.meta.url)
const helper = 'web-dist-retain-assets.mjs'
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function regularFile(file) {
  if (!fs.lstatSync(file).isFile() || fs.realpathSync.native(file).toLowerCase() !== path.resolve(file).toLowerCase()) {
    throw new Error('Expected a regular file without a linked parent: ' + file)
  }
  return file
}

function expectedHash(file, expected) {
  if (sha(regularFile(file)) !== expected) throw new Error('File hash mismatch: ' + file)
}

function assetFiles(root, dir = dist + '/assets') {
  const result = []
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name
    if (entry.isDirectory()) result.push(...assetFiles(root, rel))
    else if (entry.isFile()) {
      regularFile(path.join(root, rel))
      result.push(rel)
    } else throw new Error('Unexpected asset entry: ' + rel)
  }
  return result.sort()
}

function copyNew(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
}

// A crash cannot expose a partially copied file at a public or required Node path.
function publish(from, to, hash, createOnly = false) {
  const tmp = to + '.' + randomUUID() + '.tmp'
  fs.mkdirSync(path.dirname(to), { recursive: true })
  try {
    fs.copyFileSync(from, tmp, fs.constants.COPYFILE_EXCL)
    expectedHash(tmp, hash)
    if (createOnly) fs.linkSync(tmp, to)
    else fs.renameSync(tmp, to)
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
  }
}

export function buildBundle(staging, out, version = 1) {
  const controls = Object.keys(releaseBaseline(version))
  staging = fs.realpathSync.native(staging)
  out = path.resolve(out)
  if (out.toLowerCase().startsWith((path.join(staging, dist) + path.sep).toLowerCase())) throw new Error('Bundle directory must be outside the web dist')
  const assets = assetFiles(staging)
  if (!assets.length) throw new Error('Missing compiled web assets')
  const files = Object.fromEntries([...controls, ...assets].map(rel => [rel, sha(regularFile(path.join(staging, rel)))]))
  fs.mkdirSync(out) // Require a new, empty destination.
  for (const rel of Object.keys(files)) copyNew(path.join(staging, rel), path.join(out, 'payload', rel))
  copyNew(script, path.join(out, path.basename(script)))
  copyNew(path.join(path.dirname(script), helper), path.join(out, helper))
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ version, files }, null, 2) + '\n')
}

function readPackage(bundle) {
  const payload = path.join(bundle, 'payload')
  const { version, files } = JSON.parse(fs.readFileSync(regularFile(path.join(bundle, 'manifest.json')), 'utf8'))
  const controls = Object.keys(releaseBaseline(version))
  const assets = assetFiles(payload)
  const paths = [...controls, ...assets]
  if (!assets.length || !files || Object.keys(files).length !== paths.length) throw new Error('Invalid patch manifest')
  for (const rel of paths) {
    if (!Object.hasOwn(files, rel) || !/^[0-9a-f]{64}$/.test(files[rel])) throw new Error('Invalid manifest entry: ' + rel)
    expectedHash(path.join(payload, rel), files[rel])
  }
  const html = fs.readFileSync(path.join(payload, index), 'utf8')
  const entry = /<script\b[^>]*\bsrc=["'](?:\.?\/)?assets\/([^"'?#]+)["']/i.exec(html)
  if (!entry || !assets.includes(dist + '/assets/' + entry[1])) throw new Error('Missing packaged entry script referenced by index.html')
  return { version, controls, files, payload, assets }
}

async function restartAndCheck(port) {
  const pm2 = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 restart metasheet-backend'], { stdio: 'ignore', timeout: 60000 })
    : spawnSync('pm2', ['restart', 'metasheet-backend'], { stdio: 'ignore', timeout: 60000 })
  if (pm2.status !== 0) throw new Error('PM2 restart failed for metasheet-backend')
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(3000), redirect: 'error' })
      await response.body?.cancel()
      if (response.ok) return
    } catch { /* The API may still be starting. */ }
    if (attempt < 29) await new Promise(resolve => setTimeout(resolve, 2000))
  }
  throw new Error('MetaSheet /health did not recover')
}

// Windows releases the named pipe even if an interrupted installer never reaches its finally block.
async function acquireLock(root) {
  const name = 'metasheet-yida-r86-' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name + '.sock')
  const server = createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(address, resolve)
  })
  return server
}

export async function applyHotfix({ mode, bundle, root, port = 8900, dryRun = false, before, restart = restartAndCheck }) {
  if (!['check', 'install', 'rollback'].includes(mode)) throw new Error('Unknown hotfix operation')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
  root = fs.realpathSync.native(root)
  const { version, controls, files, payload, assets } = readPackage(bundle)
  before ??= releaseBaseline(version)
  const serverFiles = controls.filter(rel => rel !== index)
  const backups = path.join(root, 'output', 'hotfix-backup')
  const prefix = version === 1 ? 'r86-yida-7063-' : 'r86-yida-optional-org-'
  const backup = path.join(backups, prefix + files[index].slice(0, 12))
  function guard(rollback) {
    if (rollback && !fs.existsSync(backup)) throw new Error('Missing hotfix backup: ' + backup)
    for (const rel of controls) {
      const active = sha(regularFile(path.join(root, rel)))
      if (active !== before[rel] && !(rollback && active === files[rel])) throw new Error('Unexpected live file, refusing replacement: ' + rel)
      if (rollback) expectedHash(path.join(backup, rel), before[rel])
    }
    if (!rollback) validateWebDist(path.join(payload, dist), path.join(root, dist))
  }
  guard(mode === 'rollback')
  if (dryRun || mode === 'check') return { checked: true, backup }
  fs.mkdirSync(backups, { recursive: true })
  if (fs.realpathSync.native(backups).toLowerCase() !== backups.toLowerCase()) throw new Error('Linked backup directory refused')
  const lock = await acquireLock(root)
  async function restore() {
    guard(true)
    for (const rel of controls) publish(path.join(backup, rel), path.join(root, rel), before[rel])
    await restart(port)
  }
  try {
    guard(mode === 'rollback')
    if (mode === 'rollback') {
      await restore()
    } else {
      // Publish a complete backup before touching the live tree. Keep it across rollback/re-install.
      if (!fs.existsSync(backup)) {
        const temp = backup + '.' + randomUUID()
        fs.mkdirSync(temp)
        for (const rel of controls) {
          copyNew(path.join(root, rel), path.join(temp, rel))
          expectedHash(path.join(temp, rel), before[rel])
        }
        fs.renameSync(temp, backup)
      }
      for (const rel of controls) expectedHash(path.join(backup, rel), before[rel])
      for (const rel of assets) {
        const to = path.join(root, rel)
        if (fs.existsSync(to)) expectedHash(to, files[rel])
        else publish(path.join(payload, rel), to, files[rel], true)
      }
      try {
        for (const rel of serverFiles) {
          expectedHash(path.join(root, rel), before[rel])
          publish(path.join(payload, rel), path.join(root, rel), files[rel])
        }
        await restart(port)
        expectedHash(path.join(root, index), before[index])
        publish(path.join(payload, index), path.join(root, index), files[index])
      } catch (error) {
        try { await restore() } catch (recovery) { throw new Error(error.message + '; rollback needs attention: ' + recovery.message) }
        throw new Error(error.message + '; restored prior release')
      }
    }
    return { mode, backup }
  } finally {
    await new Promise(resolve => lock.close(resolve))
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  try {
    const [mode, ...args] = process.argv.slice(2)
    if (['build', 'build-optional-org'].includes(mode) && args.length === 2) {
      buildBundle(args[0], args[1], mode === 'build' ? 1 : 2)
      console.log('Patch bundle prepared: ' + path.resolve(args[1]))
    } else {
      const dryRun = args.at(-1) === '--dry-run'
      if (dryRun) args.pop()
      if (!['install', 'check', 'rollback'].includes(mode) || args.length < 1 || args.length > 2) {
        throw new Error('Usage: build <compiled-tree> <new-bundle-dir> | check|install|rollback <installation> [health-port] [--dry-run]')
      }
      const result = await applyHotfix({ mode, root: args[0], port: Number(args[1] ?? 8900), dryRun, bundle: path.dirname(script) })
      console.log(JSON.stringify(result))
    }
  } catch (error) {
    console.error('[yida-r86-hotfix] ' + error.message)
    process.exitCode = 1
  }
}
