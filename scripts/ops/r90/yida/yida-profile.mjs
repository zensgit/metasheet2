import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

export const backend = 'packages/core-backend/dist/src/index.js'
const appName = 'metasheet-backend'
const send = 'INTEGRATION_YIDA_OWNER_SEND_ENABLED'
const setup = [
  'INTEGRATION_YIDA_MULTI_TARGET_ENABLED',
  'INTEGRATION_YIDA_CONNECTION_TEST_ENABLED',
  'INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED',
  'INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED',
  'INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED',
]
const keys = [send, 'INTEGRATION_YIDA_SHEET_SOURCE_ENABLED', ...setup]
const dbKeys = ['DATABASE_URL', 'SECRET_PROVIDER', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGOPTIONS']
const bindings = [...dbKeys, 'PM2_HOME', 'METASHEET_ONPREM_ENV_FILE', 'PORT']
const approval = Object.freeze({
  setup: 'APPROVE-R90-SETUP-NO-SEND',
  'manual-send': 'APPROVE-R90-MANUAL-SEND',
  off: 'APPROVE-R90-ALL-OFF',
})

export class Refusal extends Error {}
export function check(condition, code) {
  if (!condition) throw new Refusal(code)
}

export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digest = value => hash(JSON.stringify(value))
const otherSettings = env => digest(Object.keys(env).filter(k => !keys.includes(k)).sort().map(k => [k, env[k]]))
export const pathKey = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
export const samePath = (a, b) => typeof a === 'string' && path.isAbsolute(a) && pathKey(a) === pathKey(b)

function switches(mode) {
  check(Object.hasOwn(approval, mode), 'UNKNOWN_MODE')
  const enabled = new Set(mode === 'off' ? [] : setup)
  if (mode === 'manual-send') enabled.add(send)
  return Object.fromEntries(keys.map(k => [k, enabled.has(k) ? 'true' : 'false']))
}

function readMode(view) {
  check(view && typeof view === 'object' && !Array.isArray(view), 'INVALID_SETTINGS')
  for (const [name, value] of Object.entries(view)) {
    const upper = name.toUpperCase()
    if (keys.includes(upper) || bindings.includes(upper)) check(upper === name, 'AMBIGUOUS_NAME')
    if (/^INTEGRATION_YIDA_.*_ENABLED$/.test(upper) && !keys.includes(upper)) {
      check(value === 'false', 'UNMANAGED_YIDA_SWITCH')
    }
  }
  for (const mode of Object.keys(approval)) {
    const wanted = switches(mode)
    if (keys.every(k => Object.hasOwn(view, k) && view[k] === wanted[k])) return mode
  }
  throw new Refusal('UNKNOWN_PROFILE')
}

// Accept only an already normalized R90 file. Keep the BOM, comments, order,
// mixed line endings and every byte outside the seven designated values.
export function configuration(bytes, parseEnvText) {
  const text = bytes.toString('utf8')
  check(Buffer.from(text).equals(bytes) && !/\0|\r(?!\n)/.test(text), 'CONFIG_ENCODING')
  const env = parseEnvText(text)
  const mode = readMode(env)
  check(env.DATABASE_URL && (!env.SECRET_PROVIDER || env.SECRET_PROVIDER === 'env'), 'DATABASE_PROVIDER')
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const lines = text.slice(bom.length).split(/(\r?\n)/)
  const indices = new Map()
  const seen = new Set()
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i].trim()
    if (!line || line.startsWith('#')) continue
    const name = line.split('=', 1)[0].trim().toUpperCase()
    const key = name.replace(/^EXPORT\s+/, '')
    if (!bindings.includes(key) && !key.startsWith('INTEGRATION_YIDA_')) continue
    check(!seen.has(key) && key === name, 'DUPLICATE_OR_EXPORT')
    seen.add(key)
    if (keys.includes(key)) {
      check(lines[i] === key + '=' + env[key], 'NONCANONICAL_SWITCH')
      indices.set(key, i)
    }
  }
  check(indices.size === keys.length, 'MISSING_SWITCH')
  function render(target) {
    const wanted = switches(target)
    const result = lines.slice()
    for (const [key, i] of indices) result[i] = key + '=' + wanted[key]
    return Buffer.from(bom + result.join(''))
  }
  check(render(mode).equals(bytes), 'CONFIG_ROUNDTRIP')
  return { mode, env, bytes, render }
}

function checkView(view, ctx, cfg) {
  const mode = readMode(view)
  check(samePath(view.METASHEET_ONPREM_ENV_FILE, ctx.file) && samePath(view.PM2_HOME, ctx.home), 'PM2_BINDING')
  for (const key of dbKeys) check((view[key] ?? '') === (cfg.env[key] ?? ''), 'DATABASE_DRIFT')
  for (const port of [view.PORT, cfg.env.PORT]) {
    if (port !== undefined) check(port === String(ctx.port), 'PORT_DRIFT')
  }
  return mode
}

function pair(top, ctx, cfg) {
  check(samePath(top.pm_cwd, ctx.root) && samePath(top.pm_exec_path, path.join(ctx.root, backend)), 'PM2_TARGET')
  const mode = checkView(top, ctx, cfg)
  check(checkView(top.env, ctx, cfg) === mode, 'PM2_VIEWS')
  const seen = new Set()
  for (const [key, value] of Object.entries(top.env)) {
    const name = key.toUpperCase()
    check(typeof value === 'string' && key && !key.includes('=') && !seen.has(name), 'ENV_DRIFT')
    check(!Object.hasOwn(top, key) || top[key] === value, 'ENV_DRIFT')
    seen.add(name)
  }
  return { mode, kept: otherSettings(top.env) }
}

function singleApp(list) {
  // PM2 save is daemon-wide. Never resave unrelated apps or their changes.
  check(Array.isArray(list) && list.length === 1 && list[0]?.name === appName, 'SHARED_OR_UNKNOWN_PM2')
  return list[0]
}

function inspect(ctx, ops, io) {
  const cfg = configuration(io.read(ctx.file), ops.parseEnvText)
  const dump = io.read(path.join(ctx.home, 'dump.pm2'))
  const backup = io.backup()
  const savedPair = contents => pair(singleApp(JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, ''))), ctx, cfg)
  const saved = savedPair(dump)
  const raw = io.pm2('jlist')
  const current = pair(singleApp(JSON.parse(raw)).pm2_env, ctx, cfg)
  const live = ops.readPm2Instance(ctx.root, () => raw)
  check(live.online && Number.isSafeInteger(live.pid) && live.pid > 0 && live.processEnv && live.appEnv, 'NOT_ONLINE')
  check(checkView(live.processEnv, ctx, cfg) === current.mode, 'PROCESS_VIEW')
  check(current.kept === saved.kept && current.kept === otherSettings(live.appEnv), 'SAVED_ENV_DRIFT')
  let fallback = 'missing'
  if (backup) {
    fallback = 'invalid'
    try {
      const old = savedPair(backup)
      if (old.kept === current.kept) fallback = old.mode
    } catch {
      // Only a transition that disables sending can repair an untrusted fallback.
    }
  }
  const backupOff = fallback === 'off' || fallback === 'missing'
  const fallbackSafe = backupOff || fallback === 'setup'
  io.verifyPort(ctx.port, live.pid)
  const anchor = digest([ctx, live.id, io.daemon(), current.kept, hash(cfg.render('off')), io.cliHash()])
  const savedState = digest([hash(dump), backup ? hash(backup) : null])
  const state = digest([anchor, live.pid, live.restarts, current.mode, hash(cfg.bytes), savedState])
  return { ...current, cfg, live, anchor, state, savedState, savedMode: saved.mode, fallback, backupOff, fallbackSafe }
}

function sameTarget(before, after) {
  check(before.anchor === after.anchor, 'INSTANCE_OR_SETTINGS_CHANGED')
}

function targetAllowed(snapshot, action) {
  const { mode, cfg, savedMode, fallbackSafe } = snapshot
  const views = [mode, cfg.mode, savedMode]
  if (action === 'manual-send') {
    check(views.every(m => m === 'setup') && fallbackSafe, 'START_SETUP_REQUIRED')
  } else if (action === 'setup') {
    // Enable only from a clean all-off baseline. Recovery from sending never
    // re-enables a capability missing from one of the three views.
    check((views.every(m => m === 'off') && snapshot.backupOff) || views.every(m => m !== 'off'), 'RECOVER_OFF_FIRST')
  }
}

function confirm(action, state, ticket, phrase) {
  const now = Date.now()
  const make = issued => issued + '.' + digest(['r90-yida-mode-v1', action, state, issued])
  if (ticket === undefined && phrase === undefined) return make(now + '.' + randomUUID())
  check(typeof ticket === 'string' && /^\d{13}\.[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(ticket), 'INVALID_TICKET')
  const issued = ticket.slice(0, ticket.lastIndexOf('.'))
  const age = now - Number(issued.split('.')[0])
  check(age >= 0 && age <= 600000 && ticket === make(issued), 'STALE_PLAN')
  check(phrase === approval[action], 'EXPLICIT_APPROVAL')
}

async function change(ctx, ops, io, before, target) {
  const start = inspect(ctx, ops, io)
  check(start.state === before.state, 'CONCURRENT_CHANGE')
  const next = start.cfg.render(target)
  if (target === 'manual-send') {
    targetAllowed(start, target)
    const changed = configuration(next, ops.parseEnvText)
    check(changed.mode === target && changed.render('setup').equals(start.cfg.bytes) &&
      keys.every(k => k === send || start.cfg.env[k] === changed.env[k]), 'OWNER_SEND_ONLY')
  }
  const restart = ops.preparePm2Restart(ctx.root, ctx.port, {
    pm2: io.pm2,
    ...(io.health ? { health: io.health } : {}),
    ...(io.wait ? { wait: io.wait } : {}),
    verifyBinding: instance => {
      check(instance.id === start.live.id && instance.pid === start.live.pid && instance.restarts === start.live.restarts &&
        instance.online && otherSettings(instance.appEnv) === start.kept && readMode(instance.appEnv) === start.mode &&
        readMode(instance.processEnv) === start.mode, 'PID_OR_ENV_CHANGED')
      const now = inspect(ctx, ops, io)
      sameTarget(start, now)
      check(now.cfg.bytes.equals(next) && now.mode === start.mode && now.live.pid === instance.pid &&
        now.live.restarts === instance.restarts && now.savedState === start.savedState, 'RACE_AT_RESTART')
    },
  })
  io.verifyRelease()
  if (!start.cfg.bytes.equals(next)) io.replace(start.cfg.bytes, next)
  await restart({ env: { ...start.live.appEnv, ...switches(target) } })
  const after = inspect(ctx, ops, io)
  sameTarget(start, after)
  check(after.mode === target && after.cfg.bytes.equals(next) && after.live.pid !== start.live.pid &&
    after.live.restarts === start.live.restarts + 1 && after.savedState === start.savedState, 'RESTART_VERIFICATION')
  function save() {
    io.pm2('save')
    const result = inspect(ctx, ops, io)
    sameTarget(after, result)
    check(result.savedMode === target && result.mode === target && result.cfg.bytes.equals(next) &&
      result.live.pid === after.live.pid && result.live.restarts === after.live.restarts, 'SAVE_VERIFICATION')
    return result
  }
  let saved = save()
  // PM2 rotates the prior main dump into its fallback. Flush the sending
  // profile from both files, and all five setup flags as well for full off.
  if ((target === 'off' && !saved.backupOff) || (target === 'setup' && !saved.fallbackSafe)) saved = save()
  const fallbackOK = target === 'manual-send' ? saved.fallback === 'setup'
    : target === 'off' ? saved.fallback === 'off' : saved.fallbackSafe
  check(saved.fallback !== 'missing' && fallbackOK, 'FALLBACK_VERIFICATION')
  io.verifyRelease()
}

async function recover(ctx, ops, io, before, action) {
  const failed = inspect(ctx, ops, io)
  sameTarget(before, failed)
  check((failed.live.pid === before.live.pid && failed.live.restarts === before.live.restarts) ||
    (failed.live.pid !== before.live.pid && failed.live.restarts === before.live.restarts + 1), 'REPLACED_INSTANCE')
  const views = s => [s.mode, s.cfg.mode, s.savedMode]
  const safe = action === 'off' || views(before).includes('off') || views(failed).includes('off') ? 'off' : 'setup'
  const backupOK = state => safe === 'off' ? state.backupOff : state.fallbackSafe
  if (backupOK(failed) && failed.mode === safe && failed.savedMode === safe) {
    if (failed.cfg.mode !== safe) io.replace(failed.cfg.bytes, failed.cfg.render(safe))
  } else {
    await change(ctx, ops, io, failed, safe)
  }
  const recovered = inspect(ctx, ops, io)
  sameTarget(before, recovered)
  check(backupOK(recovered) && views(recovered).every(m => m === safe), 'RECOVERY_UNVERIFIED')
  return safe === 'off' ? 'OFF_CONFIRMED' : 'SETUP_CONFIRMED'
}

// Called under the same per-installation lock as the R90 installer. Tests
// supply an in-memory process manager and never invoke the platform adapter.
export async function transition(options, ctx, ops, io) {
  const { action, ticket, phrase } = options
  check(action === 'status' || Object.hasOwn(approval, action), 'UNKNOWN_MODE')
  const before = inspect(ctx, ops, io)
  const { mode, savedMode, cfg, fallback, fallbackSafe } = before
  const aligned = mode === savedMode && mode === cfg.mode
  if (action === 'status') {
    check(ticket === undefined && phrase === undefined, 'STATUS_ARGUMENTS')
    check(aligned, 'MIXED_PROFILE_USE_OFF')
    check(fallbackSafe && (mode !== 'off' || before.backupOff) &&
      (mode !== 'manual-send' || fallback === 'setup'), 'UNSAFE_FALLBACK_USE_OFF')
    return { result: 'CHECKED', profile: mode, send: mode === 'manual-send', fallback, fallbackSafe }
  }
  targetAllowed(before, action)
  const summary = { profile: action, send: action === 'manual-send' }
  if (aligned && action === mode && (action === 'off' ? before.backupOff : fallbackSafe)) {
    return { result: 'UNCHANGED', ...summary }
  }
  const plan = confirm(action, before.state, ticket, phrase)
  if (plan) return { result: 'PLAN_ONLY', ...summary, validMinutes: 10, ticket: plan }
  const approved = inspect(ctx, ops, io)
  check(before.state === approved.state, 'CONCURRENT_CHANGE')
  try {
    await change(ctx, ops, io, approved, action)
    return { result: 'VERIFIED', ...summary, restartSaved: true }
  } catch (error) {
    let outcome = 'MANUAL_RECOVERY_REQUIRED'
    try {
      outcome = await recover(ctx, ops, io, approved, action)
    } catch { /* Never overwrite an unverified replacement process or its configuration. */ }
    const reason = error instanceof Refusal ? error.message : 'IO_OR_RESTART'
    throw new Refusal(reason + '_' + outcome)
  }
}
