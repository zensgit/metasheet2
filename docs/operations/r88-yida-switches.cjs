'use strict'
// R88 · YiDa formal-form push switches on a running PM2 backend (R-108: opened by hand after install,
// with owner approval). Shipped next to the R88 test package; see r88-test-install-and-verify.zh-CN.md §9.
//
//   node r88-yida-switches.cjs show        read-only: the seven switches, plus a digest of every other key
//   node r88-yida-switches.cjs apply on    restart metasheet-backend with ONLY the seven keys set to true
//   node r88-yida-switches.cjs apply off   the same with the seven keys set to false
//
// `apply` reads the instance's own application environment from PM2 (pm2_env.env), changes only the
// seven keys and restarts that instance with `pm2 restart <id> --update-env`, using exactly that
// environment for the PM2 command: nothing from this shell and nothing else from any app.env reaches the
// backend. It then requires a new process, online, with the seven keys as intended and every other key
// unchanged (same count, same digest); otherwise it exits 1. It prints no values other than the
// switches (other keys only as a count and a SHA-256 digest).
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

function pm2(args, env = process.env) {
  const options = { encoding: 'utf8', env, windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 120000 }
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/d', '/c', 'pm2 ' + args.join(' ')], options)
    : spawnSync('pm2', args, options)
  if (result.status !== 0) throw new Error('pm2 ' + args[0] + ' failed (exit ' + result.status + ')')
  return result.stdout
}

function instance() {
  const text = pm2(['jlist'])
  const list = JSON.parse(text.slice(text.indexOf('[')))
  const apps = list.filter(app => app && app.name === NAME)
  if (apps.length !== 1) throw new Error('expected exactly one PM2 instance named ' + NAME)
  const app = apps[0]
  if (!app.pm2_env || !app.pm2_env.env || typeof app.pm2_env.env !== 'object') throw new Error('PM2 does not report the application environment of ' + NAME)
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function main() {
  const [mode, value] = process.argv.slice(2)
  if (mode === 'show') {
    console.log(JSON.stringify(snapshot(instance()), null, 2))
    return 0
  }
  if (mode !== 'apply' || !['on', 'off'].includes(value)) throw new Error('usage: show | apply on | apply off')
  const app = instance()
  const before = snapshot(app)
  if (before.status !== 'online') throw new Error(NAME + ' is not online; nothing changed')
  const wanted = value === 'on' ? 'true' : 'false'
  const env = { ...envOf(app), ...Object.fromEntries(KEYS.map(key => [key, wanted])) }
  pm2(['restart', String(app.pm_id), '--update-env'], env)
  let after = null
  for (let attempt = 0; attempt < 30; attempt++) {
    await sleep(2000)
    const now = snapshot(instance())
    if (now.status === 'online' && now.pid && now.pid !== before.pid && now.restarts > before.restarts) {
      after = now
      break
    }
  }
  console.log(JSON.stringify({ before, after }, null, 2))
  if (!after) throw new Error('the restarted ' + NAME + ' did not come back online with a new process')
  const wrong = KEYS.filter(key => after.switches[key] !== wanted)
  if (wrong.length) throw new Error('switches not as intended: ' + wrong.join(', '))
  if (after.otherKeys !== before.otherKeys || after.otherKeysDigest !== before.otherKeysDigest) {
    throw new Error('other settings of the running backend changed: stop and report')
  }
  console.log('OK: only the seven YiDa switches changed (' + wanted + '); all ' + after.otherKeys + ' other keys unchanged')
  return 0
}

main().then(code => { process.exitCode = code }, error => {
  console.error('[r88-yida-switches] ' + error.message)
  process.exitCode = 1
})
