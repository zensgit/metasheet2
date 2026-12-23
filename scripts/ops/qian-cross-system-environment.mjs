import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export const isolatedWorkerFlag = '--qian-isolated-worker'

const osKeys = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'LOCALAPPDATA', '__CF_USER_TEXT_ENCODING']

export function cleanChildEnvironment(env = process.env) {
  const clean = Object.fromEntries(osKeys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]]))
  const browsersPath = env.PLAYWRIGHT_BROWSERS_PATH
  if (typeof browsersPath === 'string' && isAbsolute(browsersPath)) {
    try {
      const real = realpathSync(browsersPath)
      if (statSync(real).isDirectory()) clean.PLAYWRIGHT_BROWSERS_PATH = real
    } catch {
      // The installed browser registry falls back to Playwright's standard location.
    }
  }
  return clean
}

export function inCleanChild(env = process.env) {
  const isolated = cleanChildEnvironment(env)
  return Object.keys(env).every(key => Object.hasOwn(isolated, key) && isolated[key] === env[key])
}

export function runCleanChild(moduleUrl, argv) {
  const child = spawnSync(process.execPath, [fileURLToPath(moduleUrl), isolatedWorkerFlag, ...argv], {
    env: cleanChildEnvironment(),
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  return child.status
}
