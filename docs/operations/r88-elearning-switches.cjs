'use strict'
// Standalone on-site companion for the R88 Windows package. The CLI backs up the effective file
// before changing ELEARNING_ENABLED. Only the PM2 engine below mirrors r88-yida-switches.cjs.
// node r88-elearning-switches.cjs show <installation-root>
// node r88-elearning-switches.cjs apply on|off <installation-root> [health-port]
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')

const KEYS = ['ELEARNING_ENABLED']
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

// The PID at the other end of one local TCP connection (installer: metasheet-r88-test-package.mjs).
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
  const query = spawnSync('ss', ['-Htnp', 'state', 'established', 'sport', '=', ':' + port, 'dport', '=', ':' + localPort], options)
  if (query.status !== 0) return null
  const rows = query.stdout.trim().split('\n')
  const pids = [...rows[0].matchAll(/\bpid=(\d+)\b/g)]
  const loopback = /(?:^|\s)(?:127\.0\.0\.1|\[(?:::ffff:)?127\.0\.0\.1\]):\d+(?=\s|$)/g
  return rows.length === 1 && rows[0].match(loopback)?.length === 2 && pids.length === 1 ? Number(pids[0][1]) : null
}

// GET /health over a connection whose server end belongs to expectedPid; the status code, or null
// when the answering process is another one (or nothing answers).
async function boundHealth(port, expectedPid) {
  const signal = AbortSignal.timeout(12000)
  const socket = net.createConnection({ host: '127.0.0.1', port, signal })
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
    if (healthPeerPid(port, socket.localPort) !== expectedPid) return null
    return await new Promise(resolve => {
      const request = http.get({ host: '127.0.0.1', port, path: '/health', signal, createConnection: () => socket }, response => {
        response.resume()
        resolve(response.statusCode)
      })
      request.on('error', () => resolve(null))
    })
  } catch {
    return null
  } finally {
    socket.destroy()
  }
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
  // The JSON array is the last line that parses as one; anything PM2 prints around it is ignored.
  let list = null
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith('[')) continue
    try {
      const parsed = JSON.parse(line.trim())
      if (Array.isArray(parsed)) { list = parsed; break }
    } catch { /* not the list */ }
  }
  if (!list) throw new Error('PM2 jlist returned no process list')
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

// On Windows a variable name is case-insensitive: another casing of the master switch is the same switch.
const isSwitch = (key, caseInsensitive) => KEYS.includes(key) || (caseInsensitive && KEYS.includes(key.toUpperCase()))

function snapshot(app, caseInsensitive = windows) {
  const env = envOf(app)
  const others = Object.keys(env).filter(key => !isSwitch(key, caseInsensitive)).sort()
  const variants = Object.keys(env).filter(key => !KEYS.includes(key) && isSwitch(key, caseInsensitive)).sort()
  return {
    pmId: app.pm_id,
    pid: app.pid,
    restarts: app.pm2_env.restart_time,
    status: app.pm2_env.status,
    switches: Object.fromEntries(KEYS.map(key => [key, Object.prototype.hasOwnProperty.call(env, key) ? env[key] : null])),
    otherKeys: others.length,
    otherKeysDigest: createHash('sha256').update(JSON.stringify(others.map(key => [key, env[key]]))).digest('hex').slice(0, 16),
    switchCaseVariants: Object.fromEntries(variants.map(key => [key, env[key]])),
  }
}

// Same order as Resolve-AppEnvFile in attendance-onprem-start-pm2.ps1, same parsing as Import-AppEnvFile
// (later lines win). Every line of ELEARNING_ENABLED is reported.
function effectiveFile(root) {
  const file = [path.join(root, 'app.env'), path.join(root, 'docker', 'app.env')].find(candidate => fs.existsSync(candidate))
  if (!file) throw new Error('neither app.env nor docker\\app.env exists under ' + root)
  const values = Object.fromEntries(KEYS.map(key => [key, []]))
  const conflicts = []
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1)
    if (KEYS.includes(key)) values[key].push(value)
    else if (KEYS.includes(key.toUpperCase())) conflicts.push(key)
  }
  return { file, values, conflicts }
}

async function run({ mode, value, root, port = 8900, pm2 = runPm2, health = boundHealth, caseInsensitive = windows, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 30, log = console.log }) {
  if (!root) throw new Error('usage: show <installation-root> | apply on|off <installation-root> [health-port]')
  root = path.resolve(root)
  if (mode === 'show') {
    const config = effectiveFile(root)
    log(JSON.stringify({ ...snapshot(instance(root, pm2), caseInsensitive), effectiveFile: config.file, fileSwitches: config.values, fileCaseConflicts: config.conflicts }, null, 2))
    return
  }
  if (mode !== 'apply' || !['on', 'off'].includes(value)) throw new Error('usage: show <installation-root> | apply on|off <installation-root> [health-port]')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid health port')
  const wanted = value === 'on' ? 'true' : 'false'
  const app = instance(root, pm2)
  const before = snapshot(app, caseInsensitive)
  // The file must already say what we apply, so a later start-script restart keeps it.
  const config = effectiveFile(root)
  if (config.conflicts.length) {
    throw new Error('the effective config file ' + config.file + ' has lines of ELEARNING_ENABLED in another letter case (on Windows the start script lets them override): ' +
      [...new Set(config.conflicts)].join(', ') + '; remove those lines first; nothing changed')
  }
  const fileWrong = KEYS.filter(key => config.values[key].length === 0 || config.values[key].some(found => found !== wanted))
  if (fileWrong.length) {
    throw new Error('the effective config file ' + config.file + ' must hold ELEARNING_ENABLED as ' + wanted + ' first; not yet: ' + fileWrong.join(', ') + '; nothing changed')
  }
  if (wanted === 'true' && before.status !== 'online') throw new Error(NAME + ' is not online; nothing changed')
  // Restart the instance with `env` as the PM2 CLI environment and wait for a new online process
  // that answers /health 200 itself and that PM2 still runs afterwards.
  async function restartAndWait(env, from) {
    pm2(['restart', String(from.pmId), '--update-env'], env)
    let after = null
    let healthy = false
    for (let attempt = 0; attempt < attempts; attempt++) {
      await sleep(2000)
      // While PM2 restarts the process a read can fail or be incomplete: read again next round.
      let now
      try {
        now = snapshot(instance(root, pm2), caseInsensitive)
      } catch {
        continue
      }
      after = now
      const restarted = now.status === 'online' && Number.isInteger(now.pid) && now.pid > 0 && now.pid !== from.pid &&
        (from.status !== 'online' || now.restarts > from.restarts)
      // The 200 must come from that process, and PM2 must still run it afterwards.
      if (restarted && await health(port, now.pid) === 200) {
        let still = null
        try { still = snapshot(instance(root, pm2), caseInsensitive) } catch { still = null }
        if (still && still.status === 'online' && still.pid === now.pid && still.restarts === now.restarts) {
          healthy = true
          break
        }
      }
    }
    // The verdict uses one more strict read of PM2: still the process that answered.
    if (after) {
      const confirmed = after
      after = snapshot(instance(root, pm2), caseInsensitive)
      if (healthy && (after.status !== 'online' || after.pid !== confirmed.pid || after.restarts !== confirmed.restarts)) healthy = false
    }
    return { after, healthy }
  }

  // 1. The master switch, spelled exactly. Other casings stay out of this CLI environment: on Windows a process
  //    environment holds one spelling per name, so with both present the exact one may not arrive.
  const own = envOf(app)
  const env1 = { ...Object.fromEntries(Object.entries(own).filter(([key]) => !isSwitch(key, caseInsensitive))),
    ...Object.fromEntries(KEYS.map(key => [key, wanted])) }
  let { after, healthy } = await restartAndWait(env1, before)
  // 2. On Windows, an old other casing still in the PM2 record (PM2 merges and cannot drop a key) is
  //    set to the wanted value by one more restart whose CLI environment carries that casing and not
  //    the exact name, so that this spelling is the one that arrives. The exact names already hold
  //    the wanted value in the record and are kept by the merge.
  //    One spelling per name per round (a name could have been left in more than one other casing).
  for (let round = 0; round < 4 && healthy && after; round++) {
    const stale = Object.keys(after.switchCaseVariants).filter(key => after.switchCaseVariants[key] !== wanted)
    if (!stale.length) break
    const pick = {}
    for (const key of stale) if (!pick[key.toUpperCase()]) pick[key.toUpperCase()] = key
    const current = envOf(instance(root, pm2))
    const env2 = { ...Object.fromEntries(Object.entries(current).filter(([key]) => !isSwitch(key, caseInsensitive))),
      ...Object.fromEntries(Object.values(pick).map(key => [key, wanted])) }
    ;({ after, healthy } = await restartAndWait(env2, after))
  }
  log(JSON.stringify({ before, after, healthy }, null, 2))
  const wrong = KEYS.filter(key => !after || after.switches[key] !== wanted)
  if (wrong.length) throw new Error('switches in the PM2 record not as intended: ' + wrong.join(', '))
  const variantWrong = Object.keys(after.switchCaseVariants).filter(key => after.switchCaseVariants[key] !== wanted)
  if (variantWrong.length) throw new Error('other casings of the switches in the PM2 record not as intended: ' + variantWrong.join(', '))
  if (after.otherKeys !== before.otherKeys || after.otherKeysDigest !== before.otherKeysDigest) {
    throw new Error('other settings of the running backend changed: stop and report')
  }
  if (!healthy) {
    throw new Error('ELEARNING_ENABLED is recorded as ' + wanted + ' in PM2, but ' + NAME + ' did not come back online with a new process answering /health 200 itself; check pm2 logs ' + NAME)
  }
  log('OK: only ELEARNING_ENABLED applied (' + wanted + '); all ' + after.otherKeys + ' other keys unchanged; /health 200 from process ' + after.pid)
}

// End of the v15 PM2 engine. Keep file preparation outside the restart logic.
// The R88 overlay includes the UI and backend but leaves the installed plugin alone.
// Check the files required by the full package verifier, without loading any plugin code.
function pluginFilesPresent(root) {
  const folder = path.join(root, 'plugins', 'plugin-elearning')
  return ['plugin.json', 'app.manifest.json', 'index.cjs', 'lib/feature-flags.cjs'].every(name => {
    const stat = fs.statSync(path.join(folder, name), { throwIfNoEntry: false })
    return stat?.isFile() && stat.size > 0
  })
}

function inspectFlags(app, source) {
  const runtime = envOf(app)
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  function flag(name) {
    const running = Object.keys(runtime).filter(key => key.toUpperCase() === name)
    const matching = lines.filter(line => {
      const eq = line.indexOf('=')
      return eq > 0 && line.slice(0, eq).trim().toUpperCase() === name
    })
    const configured = matching.map(line => line.slice(line.indexOf('=') + 1).trim().replace(/^(['"])(.*)\1$/, '$2'))
    return {
      running: runtime[name] === 'true' && running.every(key => runtime[key] === 'true'),
      configured: matching.length === 1 && matching[0].split('=')[0].trim() === name && configured[0] === 'true',
      anyOn: running.some(key => runtime[key] === 'true') || configured.includes('true'),
    }
  }
  const capabilities = ['ASSIGNMENT', 'ASSESSMENT', 'INCENTIVE', 'ANALYTICS', 'MEDIA', 'WATCH_CHALLENGE', 'ENROLLMENT', 'GRADE_SHARING']
  return {
    content: flag('ELEARNING_CONTENT_ENABLED'),
    notifications: flag('ELEARNING_NOTIFICATIONS_ENABLED'),
    otherEnabled: capabilities.filter(key => flag('ELEARNING_' + key + '_ENABLED').anyOn),
  }
}

function replaceMaster(source, wanted) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = source.slice(bom.length)
  const line = 'ELEARNING_ENABLED=' + wanted
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const parts = text.split(/(\r?\n)/)
  const index = parts.findIndex(part => /^\s*ELEARNING_ENABLED\s*=/.test(part))
  if (index >= 0) {
    parts[index] = line
    return bom + parts.join('')
  }
  return source + (text && !text.endsWith('\n') ? newline : '') + line + newline
}

async function configure(options) {
  const { mode, value, pm2 = runPm2, port = 8900, log = console.log, caseInsensitive = windows } = options
  if (!options.root || !(mode === 'show' || (mode === 'apply' && ['on', 'off'].includes(value)))) {
    throw new Error('usage: show <installation-root> | apply on|off <installation-root> [health-port]')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid health port')
  const root = fs.realpathSync.native(options.root)
  const app = instance(root, pm2)
  const before = snapshot(app, caseInsensitive)
  const { file, values, conflicts } = effectiveFile(root)
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || comparable(fs.realpathSync.native(file)) !== comparable(file)) {
    throw new Error('expected a regular app.env inside this installation')
  }
  const bytes = fs.readFileSync(file)
  const source = bytes.toString('utf8')
  if (!Buffer.from(source).equals(bytes) || /\0|\r(?!\n)/.test(source)) throw new Error('expected UTF-8 app.env with LF or CRLF')
  const flags = inspectFlags(app, source)
  if (mode === 'show') {
    log(JSON.stringify({ ...before, effectiveFile: file, fileSwitches: values, fileCaseConflicts: conflicts,
      pluginFilesPresent: pluginFilesPresent(root), ...flags }, null, 2))
    return
  }
  if (conflicts.length || values.ELEARNING_ENABLED.length > 1) {
    throw new Error('duplicate ELEARNING_ENABLED or another letter case in app.env; nothing changed')
  }
  if (value === 'on') {
    if (before.status !== 'online') throw new Error(NAME + ' is not online; nothing changed')
    if (flags.notifications.anyOn) throw new Error('learning notifications would be enabled; nothing changed')
    if (!pluginFilesPresent(root)) throw new Error('missing plugin-elearning files; nothing changed')
    if (!flags.content.running || !flags.content.configured) {
      throw new Error('Learner courses require ELEARNING_CONTENT_ENABLED=true in both app.env and PM2; nothing changed')
    }
  }

  const target = Buffer.from(replaceMaster(source, value === 'on' ? 'true' : 'false'))
  const backup = file + '.before-elearning-' + Date.now() + '-' + process.pid
  fs.writeFileSync(backup, bytes, { flag: 'wx', mode: 0o600 })
  if (!fs.readFileSync(backup).equals(bytes)) throw new Error('backup verification failed; nothing changed')
  log('Backup verified: ' + path.basename(backup))
  const unchanged = () => effectiveFile(root).file === file && fs.readFileSync(file).equals(bytes)
  const current = snapshot(instance(root, pm2), caseInsensitive)
  if (JSON.stringify(before) !== JSON.stringify(current) || !unchanged()) {
    throw new Error('PM2 or app.env changed during preparation; nothing applied')
  }
  // Retain the original file's access controls. The verified backup is never overwritten.
  if (!target.equals(bytes)) fs.writeFileSync(file, target)
  if (!fs.readFileSync(file).equals(target)) throw new Error('app.env verification failed; check the backup')
  let firstRestart = true
  const checkedPm2 = (args, env) => {
    if (args[0] === 'restart') {
      const now = snapshot(instance(root, pm2), caseInsensitive)
      if (String(before.pmId) !== args[1] || now.pmId !== before.pmId ||
          now.otherKeysDigest !== before.otherKeysDigest ||
          (firstRestart && JSON.stringify(now) !== JSON.stringify(before)) ||
          effectiveFile(root).file !== file || !fs.readFileSync(file).equals(target)) {
        throw new Error('PM2 or app.env changed before restart; check the backup')
      }
      firstRestart = false
    }
    return pm2(args, env)
  }
  await run({ ...options, root, pm2: checkedPm2 })
}

module.exports = { KEYS, run, configure }

if (require.main === module) {
  const [mode, ...rest] = process.argv.slice(2)
  const value = mode === 'apply' ? rest.shift() : undefined
  const [root, port, ...extra] = rest
  configure({ mode: extra.length || (mode === 'show' && port !== undefined) ? null : mode,
    value, root, port: port === undefined ? 8900 : Number(port) })
    .catch(error => {
      console.error('[r88-elearning-switches] ' + error.message)
      process.exitCode = 1
    })
}
