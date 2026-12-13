'use strict'
// R88 · YiDa formal-form push switches on a running PM2 backend (R-108: opened by hand after install,
// with owner approval). Shipped next to the R88 test package; see r88-test-install-and-verify.zh-CN.md §9.
//
//   node r88-yida-switches.cjs show <installation-root>
//       read-only: the seven switches, the effective config file and its seven values, plus a count and
//       digest of every other key of the backend's PM2 environment (no values)
//   node r88-yida-switches.cjs apply on  <installation-root> [health-port]
//   node r88-yida-switches.cjs apply off <installation-root> [health-port]
//
// Target: exactly one PM2 instance named metasheet-backend whose working directory is <installation-root>
// and whose entry script is <installation-root>/packages/core-backend/dist/src/index.js. Any other
// instance (another installation registered under the same name) is refused before anything happens.
//
// apply: the effective config file (<root>/app.env, else <root>/docker/app.env, the order of
// attendance-onprem-start-pm2.ps1 Resolve-AppEnvFile) must already hold the seven keys with the wanted
// literal value - the file is what a later start-script restart reads. The tool then restarts that
// instance with `pm2 restart <id> --update-env`, using the instance's own application environment
// (pm2_env.env) with only the seven keys changed: nothing from this shell and nothing else from any
// app.env reaches the backend. It requires a new online process, the seven keys as wanted, every other
// key unchanged (count + SHA-256 digest) and a 200 from the local /health; otherwise it exits 1.
// `apply on` needs the backend online. `apply off` also works while the backend is stopped or crashing
// (the rollback path): it restarts the same instance with the seven keys set to false.
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const KEYS = [
  'INTEGRATION_YIDA_OWNER_SEND_ENABLED',
  'INTEGRATION_YIDA_MULTI_TARGET_ENABLED',
  'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED',
  'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED',
  'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED',
  'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED',
  'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED',
]
const NAME = 'metasheet-backend'
const ENTRY = path.join('packages', 'core-backend', 'dist', 'src', 'index.js')
const windows = process.platform === 'win32'
const comparable = file => windows ? file.toLowerCase() : file

function runPm2(args, env = process.env) {
  const options = { encoding: 'utf8', env, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 120000 }
  const result = windows
    ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 ' + args.join(' ')], options)
    : spawnSync('pm2', args, options)
  if (result.status !== 0) throw new Error('pm2 ' + args[0] + ' failed (exit ' + result.status + ')')
  return result.stdout
}

function localHealth(port) {
  return new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 5000 }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('timeout', () => request.destroy())
    request.on('error', () => resolve(null))
  })
}

function samePath(actual, expected) {
  if (typeof actual !== 'string' || !path.isAbsolute(actual)) return false
  try {
    return comparable(fs.realpathSync.native(actual)) === comparable(fs.realpathSync.native(expected))
  } catch {
    return false
  }
}

// The one PM2 instance of THIS installation, or an error before anything is changed.
function instance(root, pm2) {
  const text = pm2(['jlist'])
  const list = JSON.parse(text.slice(text.indexOf('[')))
  const apps = list.filter(app => app && app.name === NAME)
  if (apps.length !== 1) throw new Error('expected exactly one PM2 instance named ' + NAME + ', found ' + apps.length)
  const app = apps[0]
  const env = app.pm2_env || {}
  if (!samePath(env.pm_cwd, root) || !samePath(env.pm_exec_path, path.join(root, ENTRY))) {
    throw new Error('the PM2 ' + NAME + ' does not run from this installation (working directory and entry script must be ' + root + '); nothing changed')
  }
  if (!env.env || typeof env.env !== 'object') throw new Error('PM2 does not report the application environment of ' + NAME)
  if (!Number.isInteger(app.pm_id) || app.pm_id < 0) throw new Error('PM2 reports no id for ' + NAME)
  return app
}

const envOf = app => Object.fromEntries(Object.entries(app.pm2_env.env).filter(([, value]) => typeof value === 'string'))

function snapshot(app) {
  const env = envOf(app)
  const others = Object.keys(env).filter(key => !KEYS.includes(key)).sort()
  return {
    pmId: app.pm_id,
    pid: app.pid,
    restarts: app.pm2_env.restart_time,
    status: app.pm2_env.status,
    switches: Object.fromEntries(KEYS.map(key => [key, Object.prototype.hasOwnProperty.call(env, key) ? env[key] : null])),
    otherKeys: others.length,
    otherKeysDigest: createHash('sha256').update(JSON.stringify(others.map(key => [key, env[key]]))).digest('hex').slice(0, 16),
  }
}

// Same order as Resolve-AppEnvFile in attendance-onprem-start-pm2.ps1, same parsing as Import-AppEnvFile
// (later lines win). Every line of each of the seven keys is reported.
function effectiveFile(root) {
  const file = [path.join(root, 'app.env'), path.join(root, 'docker', 'app.env')].find(candidate => fs.existsSync(candidate))
  if (!file) throw new Error('neither app.env nor docker\\app.env exists under ' + root)
  const values = Object.fromEntries(KEYS.map(key => [key, []]))
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1)
    if (KEYS.includes(key)) values[key].push(value)
  }
  return { file, values }
}

async function run({ mode, value, root, port = 8900, pm2 = runPm2, health = localHealth, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 30, log = console.log }) {
  if (!root) throw new Error('usage: show <installation-root> | apply on|off <installation-root> [health-port]')
  root = path.resolve(root)
  if (mode === 'show') {
    const config = effectiveFile(root)
    log(JSON.stringify({ ...snapshot(instance(root, pm2)), effectiveFile: config.file, fileSwitches: config.values }, null, 2))
    return
  }
  if (mode !== 'apply' || !['on', 'off'].includes(value)) throw new Error('usage: show <installation-root> | apply on|off <installation-root> [health-port]')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid health port')
  const wanted = value === 'on' ? 'true' : 'false'
  const app = instance(root, pm2)
  const before = snapshot(app)
  // The file must already say what we apply, so a later start-script restart keeps it.
  const config = effectiveFile(root)
  const fileWrong = KEYS.filter(key => config.values[key].length === 0 || config.values[key].some(found => found !== wanted))
  if (fileWrong.length) {
    throw new Error('the effective config file ' + config.file + ' must hold each of the seven keys as ' + wanted + ' first; not yet: ' + fileWrong.join(', ') + '; nothing changed')
  }
  if (wanted === 'true' && before.status !== 'online') throw new Error(NAME + ' is not online; nothing changed')
  const env = { ...envOf(app), ...Object.fromEntries(KEYS.map(key => [key, wanted])) }
  pm2(['restart', String(app.pm_id), '--update-env'], env)
  let after = null
  let healthy = false
  for (let attempt = 0; attempt < attempts; attempt++) {
    await sleep(2000)
    const now = snapshot(instance(root, pm2))
    after = now
    const restarted = now.status === 'online' && Number.isInteger(now.pid) && now.pid > 0 && now.pid !== before.pid &&
      (before.status !== 'online' || now.restarts > before.restarts)
    if (restarted && await health(port) === 200) {
      healthy = true
      break
    }
  }
  log(JSON.stringify({ before, after, healthy }, null, 2))
  const wrong = KEYS.filter(key => !after || after.switches[key] !== wanted)
  if (wrong.length) throw new Error('switches in the PM2 record not as intended: ' + wrong.join(', '))
  if (after.otherKeys !== before.otherKeys || after.otherKeysDigest !== before.otherKeysDigest) {
    throw new Error('other settings of the running backend changed: stop and report')
  }
  if (!healthy) {
    throw new Error('the seven switches are recorded as ' + wanted + ' in PM2, but ' + NAME + ' did not come back online with a new process and a 200 from /health; check pm2 logs ' + NAME)
  }
  log('OK: only the seven YiDa switches changed (' + wanted + '); all ' + after.otherKeys + ' other keys unchanged; /health 200')
}

module.exports = { KEYS, run, snapshot, effectiveFile }

if (require.main === module) {
  const [mode, ...rest] = process.argv.slice(2)
  const value = mode === 'apply' ? rest.shift() : undefined
  const [root, port] = rest
  run({ mode, value, root, port: port === undefined ? 8900 : Number(port) })
    .then(() => { process.exitCode = 0 }, error => {
      console.error('[r88-yida-switches] ' + error.message)
      process.exitCode = 1
    })
}
