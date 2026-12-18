import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createConnection, createServer } from 'node:net'
import { get } from 'node:http'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { validateWebDist } from './web-dist-retain-assets.mjs'

// App content is frozen at FROZEN_COMMIT (main on 2026-12-11). The installer ships
// beside that payload and only ever moves files inside an existing on-prem install.
export const FROZEN_COMMIT = 'b4e7855108d9dbdb431c9992d7c4c944d2da9d92'
// The R88 upgrade renderer supplies its own profile. The original v15 entry stays opt-in.
const allowYidaPush = true
const defaultYidaPush = false
// The installer never runs migrate.js. These are the migrations the frozen backend reads that the
// 222 baseline (396b65265) may not have applied yet; check and install print them so the operator
// compares them with kysely_migration before and after an approved migration run.
export const MIGRATIONS_NOT_RUN = [
  'zzzz20261205100000_allow_integration_yida_saved_connection_without_organization',
  'zzzz20261205140000_create_org_profiles',
  'zzzz20261122190000_create_meta_record_yjs_control',
  'zzzz20261122210000_create_yjs_instance_heartbeats',
  'zzzz20261209100000_multitable_base_creator',
  'zzzz20261209120000_directory_web_login',
  'zzzz20261210120000_directory_account_owner_reviews',
]
export const webDist = 'apps/web/dist'
export const index = webDist + '/index.html'
const assetsPrefix = webDist + '/assets/'
const backendName = 'metasheet-backend'
const backendEntry = 'packages/core-backend/dist/src/index.js'
// The install layout the package is allowed to touch. Anything else is left alone.
export const payloadRoots = [
  webDist,
  'packages/core-backend/dist',
  // SQL migrations the backend's provider reads next to its build: part of the migration set.
  'packages/core-backend/migrations',
  'packages/core-backend/src/db/migrations/20250925_create_view_tables.sql',
  'packages/core-backend/src/db/migrations/20250926_create_audit_tables.sql',
  'packages/openapi/dist-sdk/index.d.ts',
  'plugins/plugin-integration-core/index.cjs',
  'plugins/plugin-integration-core/package.json',
  'plugins/plugin-integration-core/plugin.json',
  'plugins/plugin-integration-core/app.manifest.json',
  'plugins/plugin-integration-core/lib',
  'plugins/plugin-attendance/index.cjs',
  'plugins/plugin-attendance/package.json',
  'plugins/plugin-attendance/plugin.json',
  'plugins/plugin-attendance/app.manifest.json',
  'plugins/plugin-attendance/lib',
  'scripts/ops/multitable-onprem-network-selfcheck.ps1',
  'scripts/ops/multitable-onprem-network-selfcheck.sh',
  'scripts/ops/multitable-onprem-delivery-bundle.mjs',
  'scripts/ops/global-history-flag-manifest.mjs',
  'scripts/ops/integration-guard-guarded-paths.mjs',
]
const script = fileURLToPath(import.meta.url)
const windows = process.platform === 'win32'
const comparable = file => windows ? file.toLowerCase() : file
const healthHost = '127.0.0.1'
const offline = 'PM2 backend is not online; install refused before any write'

export function regularFile(file) {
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

function collect(root, rel, out = []) {
  const absolute = path.join(root, rel)
  const info = fs.lstatSync(absolute)
  if (info.isSymbolicLink()) throw new Error('Symbolic link/reparse entry refused: ' + rel)
  if (info.isFile()) {
    regularFile(absolute)
    out.push(rel)
    return out
  }
  if (!info.isDirectory()) throw new Error('Non-regular payload entry: ' + rel)
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    collect(root, rel + '/' + entry.name, out)
  }
  return out
}

// Sorted so the manifest and the archive are reproducible from the same tree.
export function payloadPaths(root) {
  const paths = []
  for (const rel of payloadRoots) {
    try {
      collect(root, rel, paths)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      // An optional root that the frozen tree does not carry is simply skipped.
    }
  }
  return [...new Set(paths)].sort()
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
  const manifest = JSON.parse(fs.readFileSync(regularFile(path.join(bundle, 'manifest.json')), 'utf8'))
  const { version, frozenCommit, files } = manifest
  const { paths, assets } = payloadFiles(payload)
  if (version !== 1 || frozenCommit !== FROZEN_COMMIT) throw new Error('Invalid package manifest')
  if (!files || Object.keys(files).length !== paths.length) throw new Error('Package manifest does not match the payload')
  for (const rel of paths) {
    if (!Object.hasOwn(files, rel) || !/^[0-9a-f]{64}$/.test(files[rel])) throw new Error('Invalid manifest entry: ' + rel)
    expectedHash(path.join(payload, rel), files[rel])
  }
  if (!assets.length) throw new Error('Missing packaged web assets')
  if (!files[index]) throw new Error('Missing packaged index.html')
  const html = fs.readFileSync(path.join(payload, index), 'utf8')
  const entry = /<script\b[^>]*\bsrc=["'](?:\.?\/)?assets\/([^"'?#]+)["']/i.exec(html)
  if (!entry || !assets.includes(assetsPrefix + entry[1])) throw new Error('Missing packaged entry script referenced by index.html')
  return { files, payload, assets, id: createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12) }
}

export function payloadFiles(payload) {
  const paths = payloadPaths(payload)
  return {
    paths,
    assets: paths.filter(rel => rel.startsWith(assetsPrefix)),
  }
}

function runPm2(...args) {
  // An options object may close the argument list: { env } replaces the PM2 CLI environment
  // (used only with --update-env, carrying the instance's own environment plus the YiDa keys).
  const extra = args.length && typeof args.at(-1) === 'object' ? args.pop() : {}
  // PM2 can collect Windows process metrics several times during one restart.
  // Keep the deadline bounded without interrupting an otherwise healthy restart.
  const timeout = windows && args[0] === 'restart' ? 180000 : 60000
  const options = { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...(extra.env ? { env: extra.env } : {}) }
  // On Windows libuv copies LOGONSERVER from the caller even for a custom env
  // that omits it. Clear it in the child before PM2 merges the CLI environment.
  const clearLogonServer = windows && extra.env && !Object.keys(extra.env).some(key => key.toUpperCase() === 'LOGONSERVER')
  const result = windows
    ? spawnSync('cmd.exe', ['/d', '/c', (clearLogonServer ? 'set LOGONSERVER=&' : '') + 'pm2 ' + args.join(' ')], options)
    : spawnSync('pm2', args, options)
  if (result.error?.code === 'ETIMEDOUT') throw new Error('PM2 ' + args[0] + ' timed out for ' + backendName)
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

export function readPm2Instance(root, pm2 = runPm2) {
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
  const instance = { id: app.pm_id, pid: app.pid, restarts: env.restart_time, online: pm2Status(app) === 'online' }
  // Kept off the enumerable fields so no result object or log line ever carries its values.
  Object.defineProperty(instance, 'processEnv', { value: pm2ProcessEnv(env), enumerable: false })
  // The application environment PM2 keeps for this instance (pm2_env.env): what it was started or
  // last --update-env'ed with, PM2_HOME and PATH included. Only string values reach a process.
  const appEnv = env.env && typeof env.env === 'object'
    ? Object.fromEntries(Object.entries(env.env).filter(([, value]) => typeof value === 'string'))
    : null
  Object.defineProperty(instance, 'appEnv', { value: appEnv, enumerable: false })
  return instance
}

// PM2 starts the process with pm2_env (env keys merged in) and also keeps them under
// pm2_env.env. When the two disagree on a key we cannot tell which one the backend sees.
function pm2ProcessEnv(env) {
  const nested = env.env && typeof env.env === 'object' ? env.env : {}
  const out = {}
  for (const source of [nested, env]) {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== 'string') continue
      if (Object.hasOwn(out, key) && out[key] !== value) return null
      out[key] = value
    }
  }
  return out
}

// `pm2 jlist` reports the process state as pm2_env.status (what `pm2 describe` shows).
// Once pm2_env carries a status key it is authoritative: null, numbers or objects there
// read as not online. A top-level status is consulted only when that key is absent.
function pm2Status(app) {
  const env = app.pm2_env
  return Object.hasOwn(env, 'status') ? env.status : app.status
}

// The client opens an IPv4 loopback socket. Accept exactly one established
// server-side match for BOTH endpoints. Never infer ownership from a listener.
export function windowsHealthPeerPid(output, port, localPort) {
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([, local, remote]) => local === healthHost + ':' + port && remote === healthHost + ':' + localPort)
  if (rows.length !== 1) return null
  const [protocol, , , state, pid] = rows[0]
  if (rows[0].length !== 5 || protocol !== 'TCP' || state !== 'ESTABLISHED' || !/^[1-9]\d*$/.test(pid)) return null
  return Number.isSafeInteger(Number(pid)) ? Number(pid) : null
}

function healthPeerPid(port, localPort) {
  const options = { encoding: 'utf8', timeout: 8000, windowsHide: true }
  if (windows) {
    // Avoid starting a PowerShell/WMI query for every probe on slow hosts.
    // Do not search the installation directory or PATH for the system tool.
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !path.isAbsolute(systemRoot)) return null
    const query = spawnSync(path.join(systemRoot, 'System32', 'netstat.exe'), ['-ano', '-p', 'tcp'],
      { ...options, timeout: 20000, maxBuffer: 8 * 1024 * 1024 })
    return query.status === 0 ? windowsHealthPeerPid(query.stdout, port, localPort) : null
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
  const signal = AbortSignal.timeout(windows ? 30000 : 12000)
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
  verifyBinding,
  wait = () => new Promise(resolve => setTimeout(resolve, 2000)),
} = {}) {
  const { id } = readPm2Instance(root, pm2)
  function current() {
    const app = readPm2Instance(root, pm2)
    if (app.id !== id) throw new Error('PM2 backend instance changed during the update')
    return app
  }
  return async ({ env, expected } = {}) => {
    const previous = current()
    verifyBinding?.(previous, expected)
    if (env) pm2('restart', String(id), '--update-env', { env })
    else pm2('restart', String(id))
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
export async function acquireLock(root) {
  const name = 'metasheet-r88-' + createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name + '.sock')
  const server = createServer(socket => socket.destroy())
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(address, resolve)
  })
  return server
}

function readBackup(backup) {
  const file = path.join(backup, 'backup.json')
  const { version, id, files } = JSON.parse(fs.readFileSync(regularFile(file), 'utf8'))
  if (version !== 1 || typeof id !== 'string' || !files || typeof files !== 'object') {
    throw new Error('Invalid backup metadata: ' + file)
  }
  for (const [rel, hash] of Object.entries(files)) {
    if (hash === null) continue
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid backup entry: ' + rel)
    if (!fs.existsSync(path.join(backup, rel))) throw new Error('Missing backup file: ' + rel)
    expectedHash(path.join(backup, rel), hash)
  }
  return { id, files }
}

export function verifyPackage(bundle) {
  const { files, id } = readPackage(bundle)
  return { verified: true, frozenCommit: FROZEN_COMMIT, files: Object.keys(files).length, digest: id }
}

// R89 Windows installs default to these seven flags (2026-12-18). Issue-confirm
// write-back, reconciliation reads and the unbound test target list are separate.
export const YIDA_PUSH_FLAGS = [
  'INTEGRATION_YIDA_OWNER_SEND_ENABLED',
  'INTEGRATION_YIDA_MULTI_TARGET_ENABLED',
  'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED',
  'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED',
  'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED',
  'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED',
  'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED',
]
// The startup script binds the selected -EnvFile to the PM2 instance. Never
// infer the target from file order, PM2 alone, or a path in backup metadata.
function selectedConfig(root, envFile, instance) {
  if (!envFile || !path.isAbsolute(envFile)) throw new Error('Pass the absolute --env-file used for the full installation')
  const file = regularFile(path.resolve(envFile))
  switchEnv(instance, {})
  if (!instance.processEnv) throw new Error('Conflicting PM2 process and application environments; nothing changed')
  const bound = instance.appEnv.METASHEET_ONPREM_ENV_FILE
  if (!bound || !path.isAbsolute(bound) || comparable(path.resolve(bound)) !== comparable(file) ||
      instance.processEnv?.METASHEET_ONPREM_ENV_FILE !== bound) {
    throw new Error('Cannot confirm --env-file against the PM2 startup configuration; nothing changed')
  }
  for (const rel of ['app.env', 'docker/app.env']) {
    if (comparable(path.join(root, rel)) === comparable(file)) return rel
  }
  return file
}
const appEnvMarker = '# metasheet installer: YiDa formal-form push switches'

// Same reading as Import-AppEnvFile in attendance-onprem-start-pm2.ps1 / multitable-onprem-apply-package.ps1.
export function parseEnvText(text) {
  const env = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1)
    if (key) env[key] = value
  }
  return env
}

// Keep the BOM, comments, other settings and even mixed line endings byte-for-byte.
export function setEnvFlags(text, keys, enabled = true) {
  const value = enabled ? 'true' : 'false'
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.slice(bom.length).split(/(\r?\n)/)
  const seen = new Set()
  const changed = []
  for (let i = 0; i < lines.length; i += 2) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(lines[i])
    if (!match || !keys.includes(match[1])) continue
    seen.add(match[1])
    if (lines[i] !== match[1] + '=' + value) {
      lines[i] = match[1] + '=' + value
      if (!changed.includes(match[1])) changed.push(match[1])
    }
  }
  const missing = keys.filter(key => !seen.has(key))
  let next = lines.join('')
  if (missing.length) {
    if (next.length && !next.endsWith('\n')) next += eol
    next += [appEnvMarker, ...missing.map(key => key + '=' + value)].join(eol) + eol
    changed.push(...missing)
  }
  return { text: bom + next, changed }
}

export const sha256 = data => createHash('sha256').update(data).digest('hex')

// Written to a temporary file, flushed to disk, then renamed (or, createOnly, linked so an existing
// target is never replaced). A crash leaves either the old file or the complete new one.
export function writeDurable(file, data, { createOnly = false, mode = 0o600 } = {}) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    const fd = fs.openSync(tmp, 'wx', mode)
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (createOnly) fs.linkSync(tmp, file)
    else fs.renameSync(tmp, file)
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp)
  }
}

// On Windows a variable name is case-insensitive: another letter case of one of the seven (e.g. a
// lower-case integration_yida_owner_send_enabled) is the same switch, both for the start script that
// reads app.env and for the backend process. Same rule as the R88 switch tool r88-yida-switches.cjs.
const isSwitchKey = (key, caseInsensitive) => YIDA_PUSH_FLAGS.includes(key) || (caseInsensitive && YIDA_PUSH_FLAGS.includes(key.toUpperCase()))
const switchVariants = (env, caseInsensitive) => Object.keys(env).filter(key => !YIDA_PUSH_FLAGS.includes(key) && isSwitchKey(key, caseInsensitive)).sort()

// Capture the original PM2 spelling before switchEnv removes variants for the restart.
// An exact name wins. Without one, all Windows spellings must agree on the baseline.
function runningSwitches(env, caseInsensitive) {
  const variants = switchVariants(env, caseInsensitive)
  return Object.fromEntries(YIDA_PUSH_FLAGS.map(key => {
    if (Object.hasOwn(env, key)) return [key, env[key]]
    const values = variants.filter(name => name.toUpperCase() === key).map(name => env[name])
    if (new Set(values).size > 1) throw new Error('Conflicting PM2 switch spellings for ' + key + '; nothing changed')
    return [key, values[0] ?? null]
  }))
}

// Active lines of the config file whose key is one of the seven in another letter case. The start
// script imports the file line by line, so on Windows such a line later in the file overrides the
// exact one: the installer refuses it before any write, like the switch tool.
export function switchCaseConflicts(text) {
  const out = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!YIDA_PUSH_FLAGS.includes(key) && YIDA_PUSH_FLAGS.includes(key.toUpperCase()) && !out.includes(key)) out.push(key)
  }
  return out
}

// `pm2 restart --update-env` merges the PM2 CLI environment into the instance's. The CLI environment
// is therefore the instance's own application environment with only the YiDa keys set: nothing from
// the operator's shell and nothing else from the config file reaches the running backend. PM2 puts
// PM2_HOME into every application environment, so the CLI reaches the daemon that runs the instance.
// Other letter cases of the seven stay out of it: on Windows a process environment holds one spelling
// per name, so with both present the exact one might not be the one that arrives.
function switchEnv(instance, values, caseInsensitive = false) {
  const env = instance.appEnv
  if (!env || typeof env.PM2_HOME !== 'string' || !env.PM2_HOME) {
    throw new Error('PM2 does not report the backend application environment; the YiDa switches cannot be applied without touching other settings')
  }
  const variants = switchVariants(env, caseInsensitive)
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !variants.includes(key))), ...values }
}

// The keys of an application environment other than the seven (and, on Windows, their other letter
// cases), each as a SHA-256 of its value: what the backup record keeps to check a later rollback
// against, without keeping a second copy of values.
const otherKeysOf = (env, caseInsensitive = false) => Object.fromEntries(Object.entries(env).filter(([key]) => !isSwitchKey(key, caseInsensitive))
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => [key, sha256(value)]))
const differingKeys = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => a[key] !== b[key]).sort()
// A switch wanted as null (the instance did not have it) is off when it is absent or the literal false:
// PM2 cannot unset a key on restart, and these switches are on only at the literal true.
const switchAs = (value, wanted) => wanted === null ? value === undefined || value === 'false' : value === wanted
// What another letter case of a switch must hold: the same value as the exact name (false for a
// name wanted absent), so whichever spelling reaches the process, it gets the approved value.
const variantTarget = (key, wanted) => wanted[key.toUpperCase()] ?? 'false'
// Other letter cases of the seven, in PM2's record or in the started process, not holding their target.
function staleVariants(instance, wanted, caseInsensitive) {
  const stale = new Set()
  for (const env of [instance.appEnv ?? {}, instance.processEnv ?? {}]) {
    for (const key of switchVariants(env, caseInsensitive)) if (env[key] !== variantTarget(key, wanted)) stale.add(key)
  }
  return [...stale].sort()
}

// After the restart every other key must be exactly as before and the YiDa keys exactly as intended,
// in PM2's application environment and in the environment the process was started with (another
// letter case of a switch included). Only key names are reported, never values.
function expectSwitchEnv(before, instance, values, caseInsensitive = false) {
  const after = instance.appEnv
  if (!after) throw new Error('PM2 does not report the backend application environment after the restart')
  const expected = { ...before, ...values }
  const off = new Set([...Object.keys(expected), ...Object.keys(after)]
    .filter(key => !(isSwitchKey(key, caseInsensitive) && !YIDA_PUSH_FLAGS.includes(key)) && expected[key] !== after[key]))
  const started = instance.processEnv
  if (!started) off.add('(process environment unreadable)')
  else for (const key of YIDA_PUSH_FLAGS) if (started[key] !== expected[key]) off.add(key)
  for (const key of staleVariants(instance, expected, caseInsensitive)) off.add(key)
  if (off.size) throw new Error('The restarted backend environment differs from the approved change: ' + [...off].sort().join(', '))
}

export function planYidaEnv(file, enabled, label = file) {
  const raw = fs.readFileSync(regularFile(file))
  const before = raw.toString('utf8')
  if (!Buffer.from(before, 'utf8').equals(raw)) throw new Error(label + ' is not plain UTF-8; the YiDa push switches are not written into it')
  const conflicts = switchCaseConflicts(before)
  if (conflicts.length) {
    throw new Error(label + ' has lines of the seven YiDa switches in another letter case (on Windows the start script lets them override the approved value): ' +
      conflicts.join(', ') + '; remove those lines first; nothing changed')
  }
  return { raw, before, ...setEnvFlags(before, YIDA_PUSH_FLAGS, enabled), fileMode: fs.statSync(file).mode & 0o777 }
}

export async function applyPackage({
  mode, bundle, root, port = 8900, dryRun = false, yidaPush, noYidaPush = false, envFile,
  prepareRestart = preparePm2Restart, pm2 = runPm2, caseInsensitive = windows,
}) {
  if (!['check', 'install', 'rollback'].includes(mode)) throw new Error('Unknown package operation')
  if (yidaPush && !allowYidaPush) throw new Error('R88 upgrades do not support --enable-yida-push')
  if (noYidaPush && !defaultYidaPush) throw new Error('R88 upgrades do not support --no-yida-push')
  if (yidaPush && noYidaPush) throw new Error('Specify at most one YiDa switch option')
  if (mode === 'rollback' && (yidaPush || noYidaPush)) throw new Error('YiDa option applies to check and install only')
  const manageSwitches = mode !== 'rollback' && (defaultYidaPush || yidaPush || noYidaPush)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
  root = fs.realpathSync.native(root)
  for (const rel of [webDist, 'packages/core-backend/dist']) {
    if (!fs.statSync(path.join(root, rel)).isDirectory()) throw new Error('Not an on-prem installation root: ' + rel)
  }
  const { files, payload, assets, id } = readPackage(bundle)
  const backups = path.join(root, 'output', 'r88-test-backup')
  const backup = path.join(backups, id)
  const touched = [...Object.keys(files).filter(rel => !rel.startsWith(assetsPrefix))].sort()
  function liveHash(rel) {
    const file = path.join(root, rel)
    return fs.existsSync(file) ? hashFile(file) : null
  }

  function guard(rollback) {
    if (rollback) {
      if (!fs.existsSync(backup)) throw new Error('Missing backup for rollback: ' + backup)
      return readBackup(backup)
    }
    validateWebDist(path.join(payload, webDist), path.join(root, webDist))
    return null
  }

  const appEnvBackup = path.join(backup, 'app-env')
  const appEnvMeta = path.join(appEnvBackup, 'app-env.json')
  const appEnvCopy = path.join(appEnvBackup, 'app.env')
  const appEnv = envFile && path.resolve(envFile)
  const configName = instance => selectedConfig(root, envFile, instance)
  const needsConfig = manageSwitches || (mode === 'rollback' && allowYidaPush && fs.existsSync(appEnvMeta))
  if (envFile !== undefined && !needsConfig) throw new Error('--env-file requires a YiDa operation')

  // The record kept next to an exact copy of the config file as it was before the first install that
  // changed it: which file that is, the copy's hash, the hash of what the latest install writes, the
  // YiDa keys as the running instance had them before that first install (null = not set), and every
  // other key of that environment as a hash (the baseline a rollback is checked against).
  function readAppEnvBackup() {
    if (!allowYidaPush || !fs.existsSync(appEnvMeta)) return null
    const record = JSON.parse(fs.readFileSync(regularFile(appEnvMeta), 'utf8'))
    const running = record?.runningBefore
    const others = record?.otherKeysBefore
    if (record?.version !== 3 || typeof record.file !== 'string' || !record.file ||
      !/^[0-9a-f]{64}$/.test(record.before) || !/^[0-9a-f]{64}$/.test(record.after) ||
      (record.previous !== undefined && !/^[0-9a-f]{64}$/.test(record.previous)) ||
      !running || typeof running !== 'object' || Object.keys(running).length !== YIDA_PUSH_FLAGS.length ||
      YIDA_PUSH_FLAGS.some(key => !Object.hasOwn(running, key) || (running[key] !== null && typeof running[key] !== 'string')) ||
      !others || typeof others !== 'object' || Array.isArray(others) ||
      Object.entries(others).some(([key, hash]) => YIDA_PUSH_FLAGS.includes(key) || !/^[0-9a-f]{64}$/.test(hash))) {
      throw new Error('Invalid app.env backup metadata')
    }
    expectedHash(appEnvCopy, record.before)
    return record
  }
  // A backup made for one config file never restores or vouches for another.
  function sameConfigFile(record) {
    if (!appEnvRel || comparable(record.file) !== comparable(appEnvRel)) {
      throw new Error('The effective config file is now ' + (appEnvRel ?? 'missing') + ' but the installer backed up ' + record.file +
        ' (' + path.relative(root, appEnvBackup) + '); nothing changed')
    }
  }

  // Check before any write and again under the lock.
  function planSwitches(instance) {
    if (configName(instance) !== appEnvRel) throw new Error('Startup configuration changed during the install')
    const plan = planYidaEnv(appEnv, !noYidaPush, appEnvRel)
    const { raw } = plan
    const running = switchEnv(instance, {}, caseInsensitive)
    // On Windows a spelling can remain only in pm2_env, outside pm2_env.env.
    // Use the reconciled view for the seven original values, never as the CLI environment.
    const runningNow = runningSwitches(caseInsensitive ? instance.processEnv : instance.appEnv, caseInsensitive)
    const record = readAppEnvBackup()
    if (record) sameConfigFile(record)
    const hash = sha256(raw)
    if (record && hash !== record.before && hash !== record.after && hash !== record.previous) {
      throw new Error(appEnvRel + ' changed after the installer backed it up (' + path.relative(root, appEnvBackup) + '); check that backup and move it aside, then run again')
    }
    if (!record && fs.existsSync(appEnvCopy) && hashFile(appEnvCopy) !== hash) {
      throw new Error('An app.env backup copy without its record differs from ' + appEnvRel + '; check ' + path.relative(root, appEnvBackup) + ' and move it aside, then run again')
    }
    return { ...plan, record, baseline: running, runningNow }
  }

  function appEnvUnchangedSinceInstall(record, instance) {
    configName(instance)
    sameConfigFile(record)
    const current = fs.existsSync(appEnv) ? hashFile(appEnv) : null
    if (current !== record.after && current !== record.before && (!record.previous || current !== record.previous)) {
      throw new Error(appEnvRel + ' changed after this package wrote it; rollback refused before any write')
    }
  }

  const recorded = guard(mode === 'rollback')
  const instance = readPm2Instance(root, pm2)
  // Rollback must not overwrite anything changed after this package was installed.
  const appEnvRel = needsConfig ? configName(instance) : null
  const rollbackConfig = mode === 'rollback' ? readAppEnvBackup() : null
  if (mode === 'rollback') {
    unchangedSinceInstall(recorded)
    if (rollbackConfig) appEnvUnchangedSinceInstall(rollbackConfig, instance)
  }
  if (mode === 'install' && !instance.online) throw new Error(offline)
  const pushPlan = manageSwitches ? planSwitches(instance) : null
  if (dryRun || mode === 'check') {
    return {
      checked: true,
      root,
      backup,
      pm2: { id: instance.id, pid: instance.pid, online: instance.online },
      frozenCommit: FROZEN_COMMIT,
      files: Object.keys(files).length,
      serverFiles: touched.length,
      currentIndex: fs.existsSync(path.join(root, index)) ? hashFile(path.join(root, index)) : null,
      packagedIndex: files[index],
      previousBackup: fs.existsSync(backup),
      migrationsNotRunByInstaller: MIGRATIONS_NOT_RUN,
      ...(rollbackConfig ? { appEnv, appEnvFile: appEnvRel } : {}),
      ...(pushPlan ? { yidaPush: { appEnv, appEnvFile: appEnvRel, enabled: !noYidaPush, flags: YIDA_PUSH_FLAGS, willSet: pushPlan.changed,
        [noYidaPush ? 'alreadyFalse' : 'alreadyTrue']: YIDA_PUSH_FLAGS.filter(key => !pushPlan.changed.includes(key)), runningNow: pushPlan.runningNow } } : {}),
    }
  }

  // Each installed file must still be what this package published, or what the backup holds
  // when a failed install already restored it. Anything else is a later change: stop.
  function unchangedSinceInstall(snapshot) {
    for (const rel of Object.keys(snapshot.files)) {
      const current = liveHash(rel)
      if (current !== files[rel] && current !== snapshot.files[rel]) {
        throw new Error('Installed file changed after this package was installed; rollback refused before any write: ' + rel)
      }
    }
  }

  const lock = await acquireLock(root)
  try {
    // Re-read under the lock: the state seen before it may be stale.
    const locked = readPm2Instance(root, pm2)
    if (locked.id !== instance.id) throw new Error('PM2 backend instance changed during the update')
    if (mode === 'install' && !locked.online) throw new Error(offline)
    // The install lock does not serialize PM2 changes made by another operator.
    // Check the binding again on the very snapshot used to issue each restart.
    let restartAttempted = false
    let targetChanged = false
    function verifyBinding(live, expected) {
      // Latch a failed check, including a rejected or missing binding. Recovery
      // must not send the previous database or switches to a replacement.
      if (targetChanged) throw new Error('PM2 target changed during the update')
      targetChanged = true
      if (live.id !== instance.id || configName(live) !== appEnvRel ||
          (expected && (live.pid !== expected.pid || live.restarts !== expected.restarts ||
            live.online !== expected.online || differingKeys(live.appEnv, expected.appEnv).length))) {
        throw new Error('PM2 startup configuration or process changed during the update')
      }
      const changed = differingKeys(otherKeysOf(instance.appEnv, caseInsensitive), otherKeysOf(live.appEnv, caseInsensitive))
      for (const key of ['DATABASE_URL', 'SECRET_PROVIDER', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGOPTIONS']) {
        if (live.processEnv[key] !== instance.processEnv[key] && !changed.includes(key)) changed.push(key)
      }
      if (changed.length) throw new Error('PM2 configuration changed during the update: ' + changed.join(', '))
      targetChanged = false
    }
    if (needsConfig) verifyBinding(locked, instance)
    function switchInstance() {
      const live = readPm2Instance(root, pm2)
      verifyBinding(live, restartAttempted ? undefined : locked)
      return live
    }
    const restart = prepareRestart(root, port, needsConfig ? { verifyBinding, pm2 } : undefined)

    // Restarts the instance so that PM2's record and the new process hold the seven as wanted (null =
    // absent or false). On Windows give each other letter
    // case of a switch left in PM2's record the same value by one more restart whose CLI environment
    // carries that spelling and not the exact name (PM2 merges and cannot drop a key; this way that
    // spelling is the one that arrives). The exact names keep their value through the merge.
    async function applySwitches(wanted) {
      const live = switchInstance()
      const current = switchEnv(live, {}, caseInsensitive)
      const values = {}
      for (const key of YIDA_PUSH_FLAGS) if (!switchAs(current[key], wanted[key])) values[key] = wanted[key] ?? 'false'
      const stale = staleVariants(live, wanted, caseInsensitive)
      const env = Object.keys(values).length || stale.length ? switchEnv(live, values, caseInsensitive) : undefined
      restartAttempted = true
      await restart({ env, expected: live })
      // One spelling per name per round (a name could have been left in more than one other case).
      for (let round = 0; round < 4; round++) {
        const now = switchInstance()
        const left = staleVariants(now, wanted, caseInsensitive).filter(key => Object.hasOwn(now.appEnv ?? {}, key))
        if (!left.length) break
        const pick = {}
        for (const key of left) pick[key.toUpperCase()] ??= key
        const env = Object.fromEntries(Object.entries(switchEnv(now, {}, caseInsensitive)).filter(([key]) => !isSwitchKey(key, caseInsensitive)))
        await restart({ expected: now, env: { ...env, ...Object.fromEntries(Object.values(pick).map(key => [key, variantTarget(key, wanted)])) } })
      }
      return { before: live.appEnv, values }
    }

    // `rollback` (failed = null) takes everything back to before the first install of this package,
    // and checks every other key of the running backend against the environment recorded then.
    // A failed install (failed = what this run did) undoes only this run: the config file only when
    // this run wrote it and it still holds exactly that, the running environment back to how this run
    // found it, every key checked against that. Whatever cannot be put back is reported, never
    // reported as restored.
    async function restore(failed = null) {
      const snapshot = guard(true)
      const previousFiles = failed ? failed.previous : snapshot.files
      const incomplete = []
      for (const [rel, previous] of Object.entries(previousFiles)) {
        const live = path.join(root, rel)
        const current = liveHash(rel)
        if (current === previous) continue
        if (current !== files[rel] || (failed && rel === index)) continue
        if (previous === null) fs.unlinkSync(live)
        else {
          const source = previous === snapshot.files[rel] ? backup : failed.extra
          publish(path.join(source, rel), live, previous)
        }
      }
      function verifyRestored() {
        // A restart hook or concurrent edit can change the live tree again.
        const changed = Object.keys(previousFiles).filter(rel => liveHash(rel) !== previousFiles[rel])
        if (changed.length) incomplete.push(changed.join(', ') + ' changed during the update')
        if (incomplete.length) {
          const status = changed.length ? '' : 'program files are restored, but '
          throw new Error('Rollback incomplete: ' + status + incomplete.join('; ') + '. Check the backend before using it')
        }
      }
      const record = failed ? failed.switches?.record : rollbackConfig
      if (!record) {
        await restart()
        return verifyRestored()
      }
      if (!failed) {
        appEnvUnchangedSinceInstall(record, switchInstance())
        if (hashFile(appEnv) !== record.before) publish(appEnvCopy, appEnv, record.before)
      } else if (failed.wrote) {
        if (fs.existsSync(appEnv) && hashFile(appEnv) === failed.wrote) {
          writeDurable(appEnv, failed.switches.raw, { mode: failed.switches.fileMode })
          if (hashFile(appEnv) !== sha256(failed.switches.raw)) incomplete.push(appEnvRel + ' does not hold its previous content')
        } else {
          incomplete.push(appEnvRel + ' changed after the installer wrote it and was left as it is')
        }
      }
      // Do not replay an earlier environment over changes made before our
      // first restart. The restored program files only need a plain restart.
      if (failed && !restartAttempted) {
        await restart({ expected: switchInstance() })
        return verifyRestored()
      }
      const wanted = failed ? failed.switches.runningNow : record.runningBefore
      await applySwitches(wanted)
      const after = switchInstance()
      if (!after.appEnv) incomplete.push('PM2 does not report the backend application environment after the restart')
      else {
        const started = after.processEnv
        const off = YIDA_PUSH_FLAGS.filter(key => !switchAs(after.appEnv[key], wanted[key]) || !started || !switchAs(started[key], wanted[key]))
        off.push(...staleVariants(after, wanted, caseInsensitive))
        if (off.length) incomplete.push('the running backend does not have these YiDa switches as before: ' + off.join(', '))
        const baseline = failed ? otherKeysOf(failed.switches.baseline, caseInsensitive) : record.otherKeysBefore
        const others = differingKeys(baseline, otherKeysOf(after.appEnv, caseInsensitive))
        if (others.length) incomplete.push(others.length + ' other setting(s) of the running backend differ from before the install: ' + others.join(', '))
      }
      verifyRestored()
    }

    if (mode === 'rollback') {
      unchangedSinceInstall(readBackup(backup))
      const record = readAppEnvBackup()
      if (JSON.stringify(record) !== JSON.stringify(rollbackConfig)) throw new Error('Config backup changed before rollback')
      if (record) appEnvUnchangedSinceInstall(record, switchInstance())
      await restore()
      return { mode, backup, ...(record ? { appEnvRestored: record.file, yidaSwitchesRestored: true, otherSettingsAsBeforeInstall: true } : {}) }
    }

    const switches = manageSwitches ? planSwitches(locked) : null
    // Publish a complete backup before touching the live tree. Keep it across rollback/re-install.
    let original
    if (!fs.existsSync(backup)) {
      fs.mkdirSync(backups, { recursive: true })
      if (comparable(fs.realpathSync.native(backups)) !== comparable(backups)) throw new Error('Linked backup directory refused')
      const temp = backup + '.' + randomUUID()
      fs.mkdirSync(temp)
      const previous = {}
      for (const rel of touched) {
        const live = path.join(root, rel)
        if (fs.existsSync(live)) {
          copyNew(live, path.join(temp, rel))
          previous[rel] = hashFile(live)
          expectedHash(path.join(temp, rel), previous[rel])
        } else {
          previous[rel] = null
        }
      }
      fs.writeFileSync(path.join(temp, 'backup.json'), JSON.stringify({ version: 1, id, files: previous }, null, 2) + '\n')
      fs.renameSync(temp, backup)
      original = previous
    } else {
      const existing = readBackup(backup)
      if (existing.id !== id) throw new Error('Backup directory holds a different package digest')
      original = existing.files
    }

    // The app.env copy and its record are written, flushed and read back before
    // anything on site changes. If any of that fails, the install stops here with nothing touched.
    if (switches) {
      try {
        let record = switches.record
        if (!record) {
          fs.mkdirSync(appEnvBackup, { recursive: true })
          if (!fs.existsSync(appEnvCopy)) writeDurable(appEnvCopy, switches.raw, { createOnly: true })
          record = { version: 3, file: appEnvRel, before: sha256(switches.raw), runningBefore: switches.runningNow,
            otherKeysBefore: otherKeysOf(switches.baseline, caseInsensitive) }
        }
        // A failed change of direction restores this run's input. Keep it eligible
        // for retry/rollback even if we stop after publishing the next record.
        record = { ...record, previous: sha256(switches.raw), after: sha256(switches.text) }
        writeDurable(appEnvMeta, JSON.stringify(record, null, 2) + '\n', { mode: 0o644 })
        if (JSON.stringify(readAppEnvBackup()) !== JSON.stringify(record)) throw new Error('the record did not read back')
        switches.record = record
      } catch (error) {
        throw new Error('Could not record the ' + (appEnvRel ?? 'app.env') + ' backup; nothing on site was changed: ' + error.message)
      }
    }

    for (const rel of assets) {
      const to = path.join(root, rel)
      if (fs.existsSync(to)) {
        if (hashFile(to) !== files[rel]) throw new Error('Existing web asset collides with the package: ' + rel)
      } else {
        publish(path.join(payload, rel), to, files[rel], true)
      }
    }
    // What this run changed, for the automatic rollback: it undoes this run and nothing else.
    // The entry is published last. If a restart fails it must still be the original entry.
    const thisRun = { switches, wrote: null, previous: { [index]: liveHash(index) }, extra: null }
    function installFile(rel) {
      const live = path.join(root, rel)
      const before = liveHash(rel)
      thisRun.previous[rel] = before
      if (before === files[rel]) return
      // Reuse the permanent backup where possible. A local repair since the first
      // install needs a separate copy, without replacing the manual rollback point.
      if (before !== null && before !== original[rel]) {
        thisRun.extra ??= fs.mkdtempSync(backup + '.repair-')
        const copy = path.join(thisRun.extra, rel)
        copyNew(live, copy)
        expectedHash(copy, before)
      }
      publish(path.join(payload, rel), live, files[rel])
    }
    function discardRepairCopy() {
      if (!thisRun.extra) return
      try {
        fs.rmSync(thisRun.extra, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        console.warn('Could not remove the temporary program backup: ' + path.basename(thisRun.extra))
      }
    }
    try {
      // Everything except the web entry and the immutable assets; the entry moves after /health.
      for (const rel of Object.keys(files).filter(rel => rel !== index && !rel.startsWith(assetsPrefix))) {
        installFile(rel)
      }
      if (switches) {
        switchInstance()
        if (hashFile(appEnv) !== sha256(switches.raw)) throw new Error(appEnvRel + ' changed during the install')
        if (switches.text !== switches.before) {
          writeDurable(appEnv, switches.text, { mode: switches.fileMode })
          thisRun.wrote = switches.record.after
        }
        if (hashFile(appEnv) !== switches.record.after) throw new Error(appEnvRel + ' does not hold what the installer wrote')
        // Restart with only the seven keys changed (and, on Windows, any other letter case of them
        // left in PM2's record set to the same value), then check exactly that in the new process.
        const values = Object.fromEntries(YIDA_PUSH_FLAGS.map(key => [key, noYidaPush ? 'false' : 'true']))
        const applied = await applySwitches(values)
        expectSwitchEnv(applied.before, switchInstance(), values, caseInsensitive)
      } else {
        await restart()
      }
      // The frontend entry moves last, only after the restarted backend answers /health.
      expectedHash(path.join(payload, index), files[index])
      if (liveHash(index) !== thisRun.previous[index]) throw new Error('The web entry changed during the install')
      if (thisRun.previous[index] !== files[index]) publish(path.join(payload, index), path.join(root, index), files[index])
    } catch (error) {
      try { await restore(thisRun) } catch (recovery) { throw new Error(error.message + '; rollback needs attention: ' + recovery.message) }
      discardRepairCopy()
      throw new Error(error.message + '; restored the previous release')
    }
    discardRepairCopy()
    return { mode, backup, pm2: { id: instance.id }, migrationsNotRunByInstaller: MIGRATIONS_NOT_RUN,
      ...(switches ? { yidaPush: { appEnv, appEnvFile: appEnvRel, enabled: !noYidaPush, flags: YIDA_PUSH_FLAGS, set: switches.changed, verifiedInBackendProcess: true } } : {}) }
  } finally {
    await new Promise(resolve => lock.close(resolve))
  }
}

export const runnerFile = 'metasheet-r88-migration-runner.cjs'
const runnerPrefix = '@@metasheet-r88-migrations@@'
// The compiled backend code the runner connects and migrates through; it must be this package's.
const runnerDependencies = [
  'packages/core-backend/dist/src/db/db.js',
  'packages/core-backend/dist/src/db/migrate.js',
  'packages/core-backend/dist/src/db/migration-provider.js',
  'packages/core-backend/dist/src/integration/db/connection-pool.js',
  'packages/core-backend/dist/src/integration/db/connection-config.js',
  'packages/core-backend/dist/src/security/SecretManager.js',
]

// A receipt is trusted only when it is complete and well-formed; anything else is "unknown".
export function parseRunnerReceipt(stdout, status) {
  const line = String(stdout ?? '').split(/\r?\n/).reverse().find(text => text.startsWith(runnerPrefix))
  const unknown = reason => ({ ok: false, phase: 'receipt', committed: 'unknown', reason })
  // No receipt says nothing about the database: the runner may have died after its COMMIT.
  if (!line) return unknown('The migration runner returned no result (exit ' + status + ')')
  let receipt
  try {
    receipt = JSON.parse(line.slice(runnerPrefix.length))
  } catch {
    return unknown('The migration runner result is unreadable or truncated (exit ' + status + ')')
  }
  const names = value => Array.isArray(value) && value.every(name => typeof name === 'string')
  const valid = receipt && typeof receipt === 'object' && typeof receipt.ok === 'boolean' &&
    (receipt.committed === undefined || [true, false, 'unknown'].includes(receipt.committed)) &&
    (receipt.target === undefined || (typeof receipt.target === 'string' && /^[0-9a-f]{16}$/.test(receipt.target))) &&
    (receipt.pending === undefined || names(receipt.pending)) && (receipt.migrated === undefined || names(receipt.migrated)) &&
    (receipt.pendingAfter === undefined || names(receipt.pendingAfter)) &&
    (receipt.committed !== true || (typeof receipt.target === 'string' && names(receipt.migrated)))
  return valid ? receipt : unknown('The migration runner result is malformed (exit ' + status + ')')
}

const gatePrefix = '@@metasheet-r88-gate@@'

// list / confirm run synchronously. apply runs with a gate: right before COMMIT the runner prints a
// GATE line and waits; gate() answers (COMMIT only when it returns true, anything else rolls back).
export function runMigrationRunner(bundle, root, args, env, { gate } = {}) {
  const command = [path.join(bundle, runnerFile), ...args]
  if (!gate) {
    // stderr goes straight to the operator's console; only the prefixed stdout line is read.
    const result = spawnSync(process.execPath, command,
      { cwd: root, env, encoding: 'utf8', timeout: 15 * 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] })
    return parseRunnerReceipt(result.stdout, result.status)
  }
  return new Promise(resolve => {
    const child = spawn(process.execPath, command, { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
    let stdout = ''
    let answered = false
    const timer = setTimeout(() => child.kill(), 15 * 60000)
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
      if (!answered && stdout.split(/\r?\n/).some(line => line.startsWith(gatePrefix))) {
        answered = true
        let commit = false
        try {
          commit = gate() === true
        } catch {
          commit = false
        }
        child.stdin.end(commit ? 'COMMIT\n' : 'ABORT\n')
      }
    })
    child.on('close', status => {
      clearTimeout(timer)
      if (!answered) child.stdin.destroy()
      resolve(parseRunnerReceipt(stdout, status))
    })
  })
}

const sameNames = (a, b) => a.length === b.length && [...a].sort().every((name, i) => name === [...b].sort()[i])

export class MigrationsCommittedError extends Error {
  constructor(message, result) {
    super(message)
    this.result = result
  }
}

export class MigrationsUnknownError extends Error {
  constructor(message, result) {
    super(message)
    this.result = result
  }
}

// Migrations run against the database the running PM2 backend resolves (through its own compiled
// SecretManager and connection code, with that process's environment), only for an approved list
// bound to the target fingerprint of the read-only listing. Output carries names and the fingerprint only.
export async function migrations({ bundle, root, port = 8900, approved = null, target = null, preflight = false, pm2 = runPm2, runner = runMigrationRunner, prepareRestart = preparePm2Restart }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid local health port')
  root = fs.realpathSync.native(root)
  const { files, payload } = readPackage(bundle)
  // Every runner call uses this package's payload (backend build and SQL migrations), before and
  // after installing, so the migration set never depends on what an installation still carries.
  const modules = [path.join(root, 'packages', 'core-backend', 'node_modules'), path.join(root, 'node_modules')]
  const run = (args, env, extra) => runner(bundle, root, args, { ...env, METASHEET_R88_DIST_ROOT: path.resolve(payload),
    NODE_PATH: [...modules, env.NODE_PATH].filter(Boolean).join(path.delimiter) }, extra)
  if (preflight) {
    // Read-only, before installing, against the database the running backend uses.
    if (approved !== null) throw new Error('--preflight only lists')
    const instance = readPm2Instance(root, pm2)
    if (!instance.processEnv) throw new Error('PM2 reports conflicting environment values for the backend; the target database cannot be confirmed')
    if (!instance.online) throw new Error('The PM2 backend must be online so the database it uses can be confirmed; stopped')
    const seen = run(['list'], instance.processEnv)
    if (!seen.ok || !Array.isArray(seen.pending) || typeof seen.target !== 'string') throw new Error(seen.reason || 'Unable to list pending migrations')
    const outside = seen.pending.filter(name => !MIGRATIONS_NOT_RUN.includes(name))
    if (outside.length) throw new Error('Pending migrations outside this package scope; stopped: ' + outside.join(', '))
    const file = instance.processEnv.SECRET_PROVIDER === 'file' && instance.processEnv.SECRET_FILE_PATH
    // Read-only too: can the running backend process be tied to that database at this site? If not
    // (no process id, or a port forward / proxy between backend and database), --apply will refuse.
    let probe = { ok: false, reason: 'PM2 reports no process id for the backend' }
    if (Number.isSafeInteger(instance.pid) && instance.pid > 0) {
      let secret = null
      if (file) {
        try { secret = createHash('sha256').update(fs.readFileSync(path.resolve(root, instance.processEnv.SECRET_FILE_PATH))).digest('hex') } catch { secret = null }
      }
      probe = run(['confirm', seen.target, String(instance.pid), ...(secret ? [secret] : [])], instance.processEnv)
      if (probe.ok && probe.target !== seen.target) probe = { ok: false, reason: 'confirmation named another database' }
    }
    return { root, preflight: true, target: seen.target, secretSource: file ? 'file' : 'env', migrations: seen.migrations, pending: seen.pending, packageScope: MIGRATIONS_NOT_RUN,
      backendConnectionConfirmed: probe.ok === true, ...(probe.ok ? {} : { backendConnectionReason: probe.reason || 'confirmation failed' }) }
  }
  for (const rel of runnerDependencies) {
    const live = path.join(root, rel)
    if (!files[rel] || !fs.existsSync(live) || hashFile(live) !== files[rel]) {
      throw new Error('The installed backend is not the one from this package (' + rel + '); install the package first')
    }
  }
  // The runner resolves the database from the process environment of this running backend.
  function backend() {
    const instance = readPm2Instance(root, pm2)
    if (!instance.processEnv) throw new Error('PM2 reports conflicting environment values for the backend; the target database cannot be confirmed')
    if (!instance.online) throw new Error('The PM2 backend must be online so the database it uses can be confirmed; stopped')
    return instance
  }
  // Mirrors SecretManager#createProvider (path resolved against the backend's working directory).
  const secretFileOf = env => env.SECRET_PROVIDER === 'file' && env.SECRET_FILE_PATH ? path.resolve(root, env.SECRET_FILE_PATH) : null
  const secretHash = file => {
    try {
      return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    } catch {
      return null
    }
  }
  const list = () => {
    const instance = backend()
    return run(['list'], instance.processEnv)
  }
  const listed = list()
  if (!listed.ok || listed.committed !== false && listed.committed !== undefined || !Array.isArray(listed.pending) || typeof listed.target !== 'string') {
    throw new Error(listed.reason || 'Unable to list pending migrations')
  }
  const outside = listed.pending.filter(name => !MIGRATIONS_NOT_RUN.includes(name))
  if (outside.length) throw new Error('Pending migrations outside this package scope; stopped: ' + outside.join(', '))
  const secretFile = secretFileOf(backend().processEnv)
  // With a file secret the running backend may still hold what the file said at its start: apply
  // restarts it on the current file first (under the lock), so the listing alone binds nothing.
  const result = { root, target: listed.target, migrations: listed.migrations, pending: listed.pending, packageScope: MIGRATIONS_NOT_RUN,
    secretSource: secretFile ? 'file' : 'env', ...(secretFile ? { applyRestartsBackendFirst: true } : {}) }
  if (approved === null) return { ...result, listed: true }

  if (typeof target !== 'string' || !/^[0-9a-f]{16}$/.test(target)) throw new Error('--apply needs --target <target from the approved listing>')
  if (listed.target !== target) throw new Error('The backend now resolves a different database than the approved listing; stopped')
  if (!approved.length || !sameNames(listed.pending, approved)) {
    throw new Error('Pending migrations do not match the approved list; stopped. Pending: ' + (listed.pending.join(', ') || '(none)'))
  }
  const lock = await acquireLock(root)
  try {
    const restart = prepareRestart(root, port)
    let secretBytes = null
    // The same PM2 instance: same process id, same restart count, still online.
    const sameInstance = (a, b) => a.id === b.id && a.pid === b.pid && a.restarts === b.restarts && a.online && b.online
    // The backend process PM2 runs now must itself hold a connection that is a session of the approved
    // database (matched by the runner through the OS socket table of that PID). PM2 is read before and
    // after: a process replaced or restarted meanwhile is not the one that was confirmed.
    const confirm = secret => {
      const instance = backend()
      if (!Number.isSafeInteger(instance.pid) || instance.pid <= 0) return { ok: false, reason: 'PM2 reports no process id for the backend' }
      const seen = run(['confirm', target, String(instance.pid), ...(secret ? [secret] : [])], instance.processEnv)
      if (!seen.ok || seen.target !== target) return { ok: false, reason: seen.reason || 'confirmation failed' }
      if (!sameInstance(instance, readPm2Instance(root, pm2))) return { ok: false, reason: 'PM2 replaced or restarted the backend during the confirmation' }
      return { ...seen, instance }
    }
    if (secretFile) {
      // Bind the backend to the current secret file: the file must resolve the approved target and
      // list, then keep the same bytes across a confirmed restart of the backend and the run itself.
      const before = secretHash(secretFile)
      const again = list()
      if (!before || !again.ok || again.target !== target || !Array.isArray(again.pending) || !sameNames(again.pending, approved)) {
        throw new Error('The secret file no longer resolves the approved target and list; nothing was migrated; stopped')
      }
      if (secretHash(secretFile) !== before) throw new Error('The secret file changed during the check; nothing was migrated; stopped')
      try {
        await restart()
      } catch (error) {
        throw new Error('The backend restart before migrating failed; nothing was migrated: ' + error.message)
      }
      if (secretHash(secretFile) !== before) throw new Error('The secret file changed while the backend restarted; nothing was migrated; stopped')
      if (secretFileOf(backend().processEnv) !== secretFile) throw new Error('The backend secret configuration changed; nothing was migrated; stopped')
      secretBytes = before
    }
    // Before migrating (both secret sources): the running backend process is on the approved database.
    let seen = confirm(secretBytes)
    if (!seen.ok) throw new Error('The running backend is not confirmed on the approved database; nothing was migrated: ' + (seen.reason || 'unknown'))
    // Bound to that process: if PM2 replaced or restarted it since, confirm the new one once more.
    if (!sameInstance(seen.instance, readPm2Instance(root, pm2))) {
      seen = confirm(secretBytes)
      if (!seen.ok) throw new Error('The PM2 backend changed after it was confirmed and the new process is not confirmed; nothing was migrated: ' + (seen.reason || 'unknown'))
      if (!sameInstance(seen.instance, readPm2Instance(root, pm2))) throw new Error('The PM2 backend keeps changing; nothing was migrated; stopped')
    }
    // The runner re-checks target and list inside the database migration lock, runs nothing else, and
    // rolls back unless the confirmed process is still alive right before COMMIT.
    const args = ['apply', target, [...approved].sort().join(','), String(seen.instance.pid), ...(secretBytes ? [secretBytes] : [])]
    // Right before COMMIT (migration lock held) PM2 must still run exactly the confirmed instance.
    const gate = () => {
      try {
        return sameInstance(seen.instance, readPm2Instance(root, pm2))
      } catch {
        return false
      }
    }
    const ran = await run(args, seen.instance.processEnv, { gate })
    // A committed receipt must come from the approved target; otherwise its outcome is not ours to report.
    if (ran.committed === true && ran.target !== target) {
      ran.committed = 'unknown'
      ran.reason = 'The receipt names another database than the approved target'
    }
    if (ran.committed === 'unknown' || (ran.committed !== true && ran.committed !== false)) {
      // Never restart or re-run on an unknown outcome. Read the ledger (read-only) of the approved
      // target only, and report it.
      let ledger
      try {
        const now = list()
        if (!now.ok || !Array.isArray(now.pending) || typeof now.target !== 'string') ledger = { error: now.reason || 'ledger read failed' }
        else if (now.target !== target) ledger = { error: 'the backend now resolves another database than the approved target' }
        else ledger = { target: now.target, executed: approved.filter(name => !now.pending.includes(name)).sort(), notExecuted: approved.filter(name => now.pending.includes(name)).sort() }
      } catch (error) {
        ledger = { error: error.message }
      }
      const unknown = { ...result, committed: 'unknown', restarted: false, ledger }
      throw new MigrationsUnknownError('Commit state unknown: ' + (ran.reason || 'no receipt') + '. Read-only ledger check: ' +
        (ledger.error ? 'failed (' + ledger.error + ')' : 'executed ' + (ledger.executed.join(', ') || '(none)') + '; not executed ' + (ledger.notExecuted.join(', ') || '(none)')) +
        '. Do not restart or re-run; report this output', unknown)
    }
    if (!ran.committed) {
      throw new Error('Migrations not committed; the database is unchanged by this run: ' + (ran.reason || 'unknown') +
        (ran.failed?.length ? ' (failed: ' + ran.failed.join(', ') + ')' : ''))
    }
    const migrated = ran.migrated ?? []
    const committed = { ...result, committed: true, migrated, restarted: false }
    if (!ran.ok) {
      throw new MigrationsCommittedError('Migrations committed but did not match the approved list exactly; the database is NOT rolled back. Committed: ' +
        (migrated.join(', ') || '(none)') + '; pending after: ' + ((ran.pendingAfter ?? []).join(', ') || '(none)'), committed)
    }
    // From here on the migrations are committed: every failure keeps and reports the committed list.
    let restarted = false
    try {
      await restart()
      restarted = true
      // The restarted backend must be on the approved database, whatever its configuration says now.
      const after = secretBytes && secretHash(secretFile) !== secretBytes
        ? { ok: false, reason: 'the secret file changed after the migration started' }
        : confirm(secretBytes)
      if (!after.ok) throw new Error('The restarted backend is not confirmed on the approved database: ' + (after.reason || 'unknown'))
    } catch (error) {
      throw new MigrationsCommittedError('Migrations committed; the database is NOT rolled back. Committed: ' + migrated.join(', ') + '. ' +
        (restarted ? error.message + '. Check which database the backend uses before serving' : 'Backend restart failed: ' + error.message + '. Recover the backend service') +
        '; do not re-run or roll back the migrations', { ...committed, restarted, backendConfirmed: false })
    }
    return { ...committed, pendingAfter: 0, restarted: true, backendConfirmed: true }
  } finally {
    await new Promise(resolve => lock.close(resolve))
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  try {
    const [mode, ...args] = process.argv.slice(2)
    const flags = args.filter(arg => arg === '--enable-yida-push' || arg === '--no-yida-push')
    if (flags.length > 1) throw new Error('Specify at most one YiDa switch option')
    if (flags.length && !['install', 'check'].includes(mode)) throw new Error('YiDa option applies to check and install only')
    if (flags.length) args.splice(args.indexOf(flags[0]), 1)
    const noYidaPush = flags[0] === '--no-yida-push'
    const yidaPush = flags[0] === '--enable-yida-push'
    let envFile
    const at = args.indexOf('--env-file')
    if (at !== -1) {
      if (!allowYidaPush || !['install', 'check', 'rollback'].includes(mode)) throw new Error('Unexpected --env-file')
      envFile = args.splice(at, 2)[1]
      if (!envFile || !path.isAbsolute(envFile) || args.includes('--env-file')) throw new Error('Expected one absolute --env-file')
    }
    const dryRun = args.at(-1) === '--dry-run'
    if (dryRun) args.pop()
    if (mode === 'verify') {
      if (args.length !== 0) throw new Error('Usage: verify (no arguments)')
      console.log(JSON.stringify(verifyPackage(path.dirname(script))))
    } else if (mode === 'migrations') {
      if (dryRun) throw new Error('migrations lists by default; --dry-run is not used')
      const take = flag => {
        const at = args.indexOf(flag)
        if (at === -1) return undefined
        const [, value] = args.splice(at, 2)
        if (!value || value.startsWith('--')) throw new Error(flag + ' needs a value')
        return value
      }
      const preflight = args.includes('--preflight')
      if (preflight) args.splice(args.indexOf('--preflight'), 1)
      const apply = take('--apply')
      const target = take('--target')
      if (args.length < 1 || args.length > 2 || (target !== undefined && apply === undefined) || (preflight && apply !== undefined)) {
        throw new Error('Usage: migrations <installation> [health-port] [--preflight | --apply <name,name,...> --target <target>]')
      }
      const approved = apply === undefined ? null : apply.split(',').map(name => name.trim()).filter(Boolean)
      const result = await migrations({ bundle: path.dirname(script), root: args[0], port: Number(args[1] ?? 8900), approved, target: target ?? null, preflight })
      console.log(JSON.stringify(result))
    } else if (!['install', 'check', 'rollback'].includes(mode) || args.length < 1 || args.length > 2) {
      const option = defaultYidaPush ? ' [--enable-yida-push | --no-yida-push] --env-file <absolute-path>'
        : allowYidaPush ? ' [--enable-yida-push] [--env-file <absolute-path>]' : ''
      throw new Error('Usage: verify | check|install|rollback <installation> [health-port]' + option + ' [--dry-run] | migrations <installation> [health-port] [--apply <names> --target <target>]')
    } else {
      const result = await applyPackage({ mode, root: args[0], port: Number(args[1] ?? 8900), dryRun, yidaPush, noYidaPush, envFile, bundle: path.dirname(script) })
      console.log(JSON.stringify(result))
    }
  } catch (error) {
    console.error('[metasheet-r88-test-package] ' + error.message)
    if (error instanceof MigrationsCommittedError) {
      // Committed migrations are reported on stdout as well, with a distinct exit code.
      console.log(JSON.stringify(error.result))
      process.exitCode = 3
    } else if (error instanceof MigrationsUnknownError) {
      console.log(JSON.stringify(error.result))
      process.exitCode = 4
    } else {
      process.exitCode = 1
    }
  }
}
