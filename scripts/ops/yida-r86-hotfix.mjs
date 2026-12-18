import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createConnection, createServer } from 'node:net'
import { get } from 'node:http'
import { once } from 'node:events'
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
// Manifest version 2 (R-107 revision, optional organization ID, #7081): applies on top of the installed form-compat
// release (its v1 and v2 packages carry identical payload files). Every file it replaces is pinned here.
export const optionalOrgBaseline = Object.freeze({
  [ownerRoute]: '582a1e1a2b24591424fee8929f5275221a9fb84217c09eb03023102f0d1ed877',
  'packages/core-backend/dist/src/integration/yida-initialization-runtime.js': '3264d66750825d8ca34ebb35cc7cde3ff4166f26778570382e980983b9a1c9da',
  'packages/core-backend/dist/src/integration/yida-send-approval-service.js': '370f8ca911b8d208236a697884c98887e3e49943617c39a68071e39bce1d7200',
  'plugins/plugin-integration-core/lib/yida-send-authority-primitives.mjs': 'ebd74bed276a438b93c539ab022bd6a6c0a4ac7e45101fa68e88feb2a0e2d2ad',
  'plugins/plugin-integration-core/lib/yida-initialization-producer.mjs': '347dbcbbfe40ced0d829ad157c02ae44b92faeaecb42b695ead878a42da08681',
  'plugins/plugin-integration-core/lib/yida-approved-target-store.mjs': 'ef570f20a0036b681564b8390d34d9b303165c78688d7c7bfeba1acf70f2dac3',
  [index]: '4190e95a062a499ddd2605fb72cc74c351a069ec3009467ef053a580d6c6630b',
})
// Any other manifest version is refused before a file is read.
export function releaseBaseline(version) {
  if (version === 1) return baseline
  if (version === 2) return optionalOrgBaseline
  throw new Error('Unknown hotfix version')
}
const backupPrefix = version => version === 1 ? 'r86-yida-7063-' : 'r86-yida-optional-org-'
const script = fileURLToPath(import.meta.url)
const windows = process.platform === 'win32'
const comparable = file => windows ? file.toLowerCase() : file
const healthHost = '127.0.0.1'
const backendName = 'metasheet-backend'
const backendEntry = 'packages/core-backend/dist/src/index.js'

function regularFile(file) {
  if (!fs.lstatSync(file).isFile() || comparable(fs.realpathSync.native(file)) !== comparable(path.resolve(file))) {
    throw new Error('Expected a regular file without a linked parent: ' + file)
  }
  return file
}

export function hashFile(file) {
  return createHash('sha256').update(fs.readFileSync(regularFile(file))).digest('hex')
}

function expectedHash(file, expected) {
  if (hashFile(file) !== expected) throw new Error('File hash mismatch: ' + file)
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

export function payloadFiles(root, version = 1) {
  const controls = Object.keys(releaseBaseline(version))
  const assets = assetFiles(root)
  if (!assets.length) throw new Error('Missing compiled web assets')
  return { paths: [...controls, ...assets], controls, assets }
}

export function copyNew(from, to) {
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

function readPackage(bundle) {
  const payload = path.join(bundle, 'payload')
  const { version, files } = JSON.parse(fs.readFileSync(regularFile(path.join(bundle, 'manifest.json')), 'utf8'))
  const { paths, controls, assets } = payloadFiles(payload, version)
  if (!files || Object.keys(files).length !== paths.length) throw new Error('Invalid patch manifest')
  for (const rel of paths) {
    if (!Object.hasOwn(files, rel) || !/^[0-9a-f]{64}$/.test(files[rel])) throw new Error('Invalid manifest entry: ' + rel)
    expectedHash(path.join(payload, rel), files[rel])
  }
  const html = fs.readFileSync(path.join(payload, index), 'utf8')
  const entry = /<script\b[^>]*\bsrc=["'](?:\.?\/)?assets\/([^"'?#]+)["']/i.exec(html)
  if (!entry || !assets.includes(dist + '/assets/' + entry[1])) throw new Error('Missing packaged entry script referenced by index.html')
  return { version, controls, files, payload, assets }
}

function runPm2(...args) {
  const options = { encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }
  const result = windows
    ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 ' + args.join(' ')], options)
    : spawnSync('pm2', args, options)
  if (result.status !== 0) throw new Error('PM2 ' + args[0] + ' failed for ' + backendName)
  return result.stdout
}

function matchesPath(actual, expected) {
  if (typeof actual !== 'string' || !path.isAbsolute(actual)) return false
  try {
    return comparable(fs.realpathSync.native(actual)) === comparable(expected)
  } catch {
    return false
  }
}

function readPm2Instance(root, pm2) {
  let apps
  try {
    apps = JSON.parse(pm2('jlist'))
  } catch {
    throw new Error('Unable to read PM2 process metadata')
  }
  if (!Array.isArray(apps)) throw new Error('Invalid PM2 process metadata')
  const matches = apps.filter(app => app?.name === backendName)
  const [app] = matches
  if (matches.length !== 1 || !Number.isInteger(app.pm_id) || app.pm_id < 0) {
    throw new Error('Expected exactly one PM2 ' + backendName + ' instance')
  }
  const env = app.pm2_env
  if (!matchesPath(env?.pm_cwd, root) || !matchesPath(env?.pm_exec_path, path.join(root, backendEntry))) {
    throw new Error('PM2 backend does not match the installation directory and entry script')
  }
  if (!Number.isSafeInteger(env.restart_time) || env.restart_time < 0) {
    throw new Error('Unable to verify the PM2 backend restart count')
  }
  return { id: app.pm_id, pid: app.pid, restarts: env.restart_time, online: env.status === 'online' }
}

function healthPeerPid(port, localPort) {
  const options = { encoding: 'utf8', timeout: 8000, windowsHide: true }
  if (windows) {
    const command = [
      "$ErrorActionPreference = 'Stop'",
      'function IsLoopback([string]$address) {',
      '  $ip = [Net.IPAddress]::Parse($address)',
      '  if ($ip.IsIPv4MappedToIPv6) { $ip = $ip.MapToIPv4() }',
      "  return $ip.Equals([Net.IPAddress]::Loopback)",
      '}',
      '$peers = @(Get-NetTCPConnection -State Established -LocalPort ' + port + ' -RemotePort ' + localPort + ' |',
      '  Where-Object { (IsLoopback $_.LocalAddress) -and (IsLoopback $_.RemoteAddress) })',
      'if ($peers.Count -eq 1) { $peers[0].OwningProcess }',
    ].join('\n')
    const query = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(command, 'utf16le').toString('base64')], options)
    return query.status === 0 && /^\d+$/.test(query.stdout.trim()) ? Number(query.stdout.trim()) : null
  }

  const query = spawnSync('ss', ['-Htnp', 'state', 'established', 'sport', '=', ':' + port,
    'dport', '=', ':' + localPort], options)
  if (query.status !== 0) return null
  const rows = query.stdout.trim().split('\n')
  const pids = [...rows[0].matchAll(/\bpid=(\d+)\b/g)]
  const loopback = /(?:^|\s)(?:127\.0\.0\.1|\[(?:::ffff:)?127\.0\.0\.1\]):\d+(?=\s|$)/g
  return rows.length === 1 && rows[0].match(loopback)?.length === 2 && pids.length === 1 ? Number(pids[0][1]) : null
}

async function boundHealth(port, expectedPid) {
  const signal = AbortSignal.timeout(12000)
  const socket = createConnection({ host: healthHost, port, signal })
  try {
    await once(socket, 'connect')
    // Identify the process at the other end of this exact connection before sending HTTP.
    if (healthPeerPid(port, socket.localPort) !== expectedPid) return false
    return await new Promise(resolve => {
      const request = get({ host: healthHost, port, path: '/health', signal, createConnection: () => socket }, response => {
        resolve(response.statusCode >= 200 && response.statusCode < 300)
        response.destroy()
      })
      request.on('error', () => resolve(false))
    })
  } catch {
    return false
  } finally {
    socket.destroy()
  }
}

export function preparePm2Restart(root, port, {
  pm2 = runPm2,
  health = boundHealth,
  wait = () => new Promise(resolve => setTimeout(resolve, 2000)),
} = {}) {
  const { id } = readPm2Instance(root, pm2)
  function current() {
    const app = readPm2Instance(root, pm2)
    if (app.id !== id) throw new Error('PM2 backend instance changed during the hotfix')
    return app
  }
  return async () => {
    const previous = current()
    pm2('restart', String(id))
    for (let attempt = 0; attempt < 30; attempt++) {
      const app = current()
      if (app.online && Number.isSafeInteger(app.pid) && app.pid > 0 &&
        app.pid !== previous.pid && app.restarts > previous.restarts && await health(port, app.pid)) {
        const after = current()
        if (after.online && after.pid === app.pid && after.restarts === app.restarts) return
      }
      if (attempt < 29) await wait()
    }
    throw new Error('Could not confirm /health from the restarted PM2 backend')
  }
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

export async function applyHotfix({ mode, bundle, root, port = 8900, dryRun = false, before, prepareRestart = preparePm2Restart }) {
  if (!['check', 'install', 'rollback'].includes(mode)) throw new Error('Unknown hotfix operation')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
  root = fs.realpathSync.native(root)
  const { version, controls, files, payload, assets } = readPackage(bundle)
  before ??= releaseBaseline(version)
  // A baseline pins exactly this version's control files: a version-1 baseline never checks a version-2 package.
  if (Object.keys(before).length !== controls.length || controls.some(rel => !/^[0-9a-f]{64}$/.test(before[rel] ?? ''))) {
    throw new Error('Baseline does not match the patch version')
  }
  const serverFiles = controls.filter(rel => rel !== index)
  const backups = path.join(root, 'output', 'hotfix-backup')
  const backup = path.join(backups, backupPrefix(version) + files[index].slice(0, 12))
  function guard(rollback) {
    if (rollback && !fs.existsSync(backup)) throw new Error('Missing hotfix backup: ' + backup)
    for (const rel of controls) {
      const active = hashFile(path.join(root, rel))
      if (active !== before[rel] && !(rollback && active === files[rel])) throw new Error('Unexpected live file, refusing replacement: ' + rel)
      if (rollback) expectedHash(path.join(backup, rel), before[rel])
    }
    if (!rollback) validateWebDist(path.join(payload, dist), path.join(root, dist))
  }
  guard(mode === 'rollback')
  if (dryRun || mode === 'check') return { checked: true, backup }
  const lock = await acquireLock(root)
  try {
    guard(mode === 'rollback')
    const restart = prepareRestart(root, port)
    fs.mkdirSync(backups, { recursive: true })
    if (comparable(fs.realpathSync.native(backups)) !== comparable(backups)) throw new Error('Linked backup directory refused')
    async function restore() {
      guard(true)
      for (const rel of controls) publish(path.join(backup, rel), path.join(root, rel), before[rel])
      await restart()
    }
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
        await restart()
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
    const dryRun = args.at(-1) === '--dry-run'
    if (dryRun) args.pop()
    if (!['install', 'check', 'rollback'].includes(mode) || args.length < 1 || args.length > 2) {
      throw new Error('Usage: check|install|rollback <installation> [health-port] [--dry-run]')
    }
    const result = await applyHotfix({ mode, root: args[0], port: Number(args[1] ?? 8900), dryRun, bundle: path.dirname(script) })
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error('[yida-r86-hotfix] ' + error.message)
    process.exitCode = 1
  }
}
