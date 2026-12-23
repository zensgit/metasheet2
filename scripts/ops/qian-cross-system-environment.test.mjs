import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanChildEnvironment, inCleanChild } from './qian-cross-system-environment.mjs'

test('isolated Node worker receives OS paths and local Chromium location only', async () => {
  const localBrowsers = await mkdtemp(join(tmpdir(), 'qian-browser-env-'))
  try {
    const simulated = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PLAYWRIGHT_BROWSERS_PATH: localBrowsers,
      SELENIUM_REMOTE_URL: 'http://192.0.2.1:4444',
      PLAYWRIGHT_CDP_ENDPOINT: 'http://192.0.2.1:9222',
      PLAYWRIGHT_SERVICE_URL: 'https://example.invalid',
      NODE_OPTIONS: '--inspect=0',
      HTTP_PROXY: 'http://192.0.2.1:8888',
      DATABASE_URL: 'SYNTHETIC_SENTINEL',
      PGPASSWORD: 'SYNTHETIC_SENTINEL',
      DEBUG: 'pw:api',
      PWDEBUG: '1',
      SYNTHETIC_PARENT_ONLY: 'SYNTHETIC_SENTINEL',
    }
    assert.equal(inCleanChild(simulated), false)
    const clean = cleanChildEnvironment(simulated)
    assert.equal(clean.PLAYWRIGHT_BROWSERS_PATH, realpathSync(localBrowsers))
    const result = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
      env: clean,
      encoding: 'utf8',
    })
    assert.equal(result.status, 0)
    const actual = JSON.parse(result.stdout)
    assert.equal(inCleanChild(actual), true)
    assert.equal(actual.PLAYWRIGHT_BROWSERS_PATH, realpathSync(localBrowsers))
    for (const key of Object.keys(simulated).filter(key => !Object.hasOwn(clean, key))) {
      assert.equal(Object.hasOwn(actual, key), false)
    }
    assert.equal(cleanChildEnvironment({ PLAYWRIGHT_BROWSERS_PATH: 'https://example.invalid' }).PLAYWRIGHT_BROWSERS_PATH, undefined)
  } finally {
    await rm(localBrowsers, { recursive: true, force: true })
  }
})
