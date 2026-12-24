// R90 read-only check for the existing Windows instance and its PM2 restart file.
// Parse JSON as UTF-8 inside Node. Never print the environment or the PM2 dump.
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const [phase, directory, config, portText] = process.argv.slice(2)
const prior = '__R90_BASELINE_COMMIT__'
const target = '__R90_TARGET_COMMIT__'
let step = 'arguments'
function requireOk(value) {
  if (!value) throw Error()
}
function pathKey(p) {
  requireOk(isAbsolute(p))
  const resolved = realpathSync.native(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}
function requireOff(values, flags) {
  for (const flag of flags) {
    const matching = Object.keys(values).filter(key => key.toUpperCase() === flag)
    requireOk(matching.length === 1 && values[matching[0]] === 'false')
  }
}
function json(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}
try {
  requireOk(['before', 'after'].includes(phase) && process.argv.length === 6)
  requireOk(isAbsolute(directory) && isAbsolute(config) && /^\d+$/.test(portText))
  const root = realpathSync.native(directory)
  const envFile = realpathSync.native(config)
  const port = Number(portText)
  requireOk(Number.isSafeInteger(port) && port > 0 && port <= 65535)
  step = 'release binding'
  const { applyPackage, readPm2Instance, YIDA_PUSH_FLAGS, FROZEN_COMMIT } =
    await import('./R90-YiDa/metasheet-r88-test-package.mjs')
  requireOk(/^[0-9a-f]{40}$/.test(prior) && /^[0-9a-f]{40}$/.test(target) && prior !== target)
  requireOk(FROZEN_COMMIT === target)
  requireOk(YIDA_PUSH_FLAGS.length === 7 && new Set(YIDA_PUSH_FLAGS).size === 7)
  const bundle = fileURLToPath(new URL('./R90-YiDa/', import.meta.url))
  step = 'application version'
  const stamp = json(join(root, 'BUILD_PROVENANCE.json'))
  requireOk(stamp.gitCommit === (phase === 'before' ? prior : target))
  step = 'PM2 instance and package'
  const result = await applyPackage({ mode: 'check', bundle, root, envFile, port, noYidaPush: true })
  requireOk(result.checked && result.pm2.online && result.frozenCommit === FROZEN_COMMIT)
  if (phase === 'after') requireOk(result.packagedIndex && result.currentIndex === result.packagedIndex)
  step = 'YiDa settings in app.env and running process'
  const y = result.yidaPush
  requireOk(pathKey(y.appEnv) === pathKey(envFile) && y.enabled === false)
  requireOk(Array.isArray(y.flags) && y.flags.length === 7 && YIDA_PUSH_FLAGS.every(flag => y.flags.includes(flag)) &&
    Array.isArray(y.willSet) && y.willSet.length === 0)
  requireOff(y.runningNow, YIDA_PUSH_FLAGS)
  const instance = readPm2Instance(root)
  requireOk(instance.online && instance.pid === result.pm2.pid)
  requireOk(pathKey(instance.processEnv.METASHEET_ONPREM_ENV_FILE) === pathKey(envFile))
  requireOff(instance.appEnv, YIDA_PUSH_FLAGS)
  requireOff(instance.processEnv, YIDA_PUSH_FLAGS)
  step = 'PM2 saved restart configuration'
  const home = instance.appEnv.PM2_HOME
  requireOk(isAbsolute(home))
  if (process.env.PM2_HOME) requireOk(pathKey(process.env.PM2_HOME) === pathKey(home))
  for (const name of ['dump.pm2', 'dump.pm2.bak']) {
    const file = join(home, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat && name === 'dump.pm2.bak') continue
    requireOk(stat?.isFile())
    const apps = json(file).filter(entry => entry.name === 'metasheet-backend')
    requireOk(apps.length === 1)
    const [saved] = apps
    requireOk(pathKey(saved.pm_cwd) === pathKey(root))
    requireOk(pathKey(saved.pm_exec_path) === pathKey(join(root, 'packages/core-backend/dist/src/index.js')))
    for (const view of [saved, saved.env]) {
      requireOk(pathKey(view.METASHEET_ONPREM_ENV_FILE) === pathKey(envFile))
      requireOff(view, YIDA_PUSH_FLAGS)
    }
  }
  console.log('R90 ' + phase + ' OK | YiDa 7/7 off in config, PM2 and saved restart')
} catch {
  console.error('R90 check rejected | ' + step + ' | stop and verify locally')
  process.exitCode = 1
}
