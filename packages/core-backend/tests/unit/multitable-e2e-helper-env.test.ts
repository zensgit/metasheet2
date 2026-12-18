import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { APIRequestContext, Page } from '@playwright/test'

const originalEnv = {
  SECOND_AUTH_TOKEN: process.env.SECOND_AUTH_TOKEN,
  AUTH_TOKEN: process.env.AUTH_TOKEN,
  API_BASE_URL: process.env.API_BASE_URL,
  FE_BASE_URL: process.env.FE_BASE_URL,
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

async function loadHelpers() {
  vi.resetModules()
  return import('../e2e/multitable-helpers')
}

describe('multitable E2E helper environment bootstrap', () => {
  afterEach(() => {
    restoreEnv()
    vi.resetModules()
  })

  it('defaults to local frontend and backend URLs', async () => {
    delete process.env.FE_BASE_URL
    delete process.env.API_BASE_URL

    const helpers = await loadHelpers()

    expect(helpers.FE_BASE_URL).toBe('http://127.0.0.1:8899')
    expect(helpers.API_BASE_URL).toBe('http://localhost:7778')
  })

  it('reads staging URLs from env and strips trailing slashes', async () => {
    process.env.FE_BASE_URL = 'http://127.0.0.1:18081///'
    process.env.API_BASE_URL = 'http://127.0.0.1:18990///'

    const helpers = await loadHelpers()

    expect(helpers.FE_BASE_URL).toBe('http://127.0.0.1:18081')
    expect(helpers.API_BASE_URL).toBe('http://127.0.0.1:18990')
  })

  it('uses AUTH_TOKEN before attempting phase0 login', async () => {
    process.env.AUTH_TOKEN = 'staging-token-from-file'
    const helpers = await loadHelpers()
    const request = {
      post: () => {
        throw new Error('phase0 login should not be called when AUTH_TOKEN is set')
      },
    } as unknown as APIRequestContext

    await expect(helpers.resolveE2EAuthToken(request)).resolves.toBe('staging-token-from-file')
  })

  it('trims SECOND_AUTH_TOKEN without requesting a dev token', async () => {
    process.env.SECOND_AUTH_TOKEN = '  second-test-token  '
    const helpers = await loadHelpers()
    const get = vi.fn()
    await expect(helpers.resolveSecondE2EAuthToken({ get } as unknown as APIRequestContext))
      .resolves.toBe('second-test-token')
    expect(get).not.toHaveBeenCalled()
  })

  it.each([undefined, '  '])('requests a separate development identity when SECOND_AUTH_TOKEN is %s', async (value) => {
    if (value === undefined) delete process.env.SECOND_AUTH_TOKEN
    else process.env.SECOND_AUTH_TOKEN = value
    const helpers = await loadHelpers()
    const get = vi.fn().mockResolvedValue({ ok: () => true, json: async () => ({ token: 'test-response' }) })
    await expect(helpers.resolveSecondE2EAuthToken({ get } as unknown as APIRequestContext))
      .resolves.toBe('test-response')
    expect(get).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledWith(`${helpers.API_BASE_URL}/api/auth/dev-token`, {
      params: { userId: expect.stringMatching(/^editing-user-\d+-\d+$/) },
    })
  })

  it('tracks writes to the same endpoint with query parameters or a trailing slash', async () => {
    const { API_BASE_URL, trackRequests } = await loadHelpers()
    const route = vi.fn()
    const tracker = await trackRequests({ route } as unknown as Page, '/api/multitable/patch', 'POST')
    const [matches, handle] = route.mock.calls[0]
    const proceed = vi.fn()
    for (const path of ['/patch', '/patch?retry=1', '/patch/']) {
      expect(matches(new URL(`/api/multitable${path}`, API_BASE_URL))).toBe(true)
      await handle({ request: () => ({ method: () => 'POST' }), continue: proceed })
    }
    expect(matches(new URL('/api/multitable/patch/other', API_BASE_URL))).toBe(false)
    expect(matches(new URL('/api/multitable/patches', API_BASE_URL))).toBe(false)
    await handle({ request: () => ({ method: () => 'GET' }), continue: proceed })
    expect(tracker.count()).toBe(3)
    expect(proceed).toHaveBeenCalledTimes(4)
  })

  it('injects tokens into current frontend auth storage keys and legacy smoke keys', async () => {
    const helpers = await loadHelpers()

    expect(helpers.AUTH_STORAGE_KEYS).toEqual([
      'auth_token',
      'jwt',
      'devToken',
      'metasheet_token',
      'token',
    ])
  })
})

function suites(projectName = 'chromium') {
  const groups = [
    ['grid-editing', 11], ['record-drawer', 8], ['attachments', 3], ['session-switch', 5],
    ['conflict-recovery', projectName === 'firefox' ? 9 : 7],
  ] as const
  return groups.map(([name, count]) => ({
    file: `multitable-${name}.e2e.spec.ts`,
    specs: Array.from({ length: count }, (_, i) => ({
      id: `${name}-${i + 1}`, ok: true, line: i + 1,
      tests: [{
        projectName, status: 'expected', expectedStatus: 'passed',
        results: [{ status: 'passed', retry: 0, errors: [], attachments: [] }],
      }],
    })),
  }))
}

type Rows = ReturnType<typeof suites>
type Report = { ok: boolean, browser: string | null, cases: { file: string, line: number, passed: boolean }[] }
type RunOptions = { browser?: string, projectName?: string, configName?: string }

function run(tune?: (rows: Rows) => void, code = '0', errors: string[] = [], options?: RunOptions) {
  const projectName = options?.projectName ?? 'chromium'
  const configName = options?.configName ?? projectName
  const dir = mkdtempSync(join(tmpdir(), 'editing-report-'))
  try {
    const rows = suites(projectName)
    tune?.(rows)
    writeFileSync(join(dir, 'results.json'), JSON.stringify({
      config: { workers: 1, projects: [{ name: configName, retries: 0 }], shard: null },
      errors, stats: { expected: rows.reduce((sum, row) => sum + row.specs.length, 0), unexpected: 0, skipped: 0, flaky: 0 }, suites: rows,
    }))
    mkdirSync(join(dir, 'evidence'))
    const args = ['tests/e2e/editing-report.mjs', dir, code]
    if (options && 'browser' in options) args.push(options.browser ?? '')
    const child = spawnSync(process.execPath, args)
    const report = JSON.parse(readFileSync(join(dir, 'evidence', 'report.json'), 'utf8')) as Report
    return { status: child.status, report }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('editing report', () => {
  it('accepts a complete synthetic control', () => {
    const got = run()
    expect(got.status).toBe(0)
    expect(got.report.ok).toBe(true)
    expect(got.report.browser).toBe('chromium')
    expect(got.report.cases).toHaveLength(34)
    expect(got.report.cases.every((item) => item.passed)).toBe(true)
  })

  it.each(['chromium', 'firefox', 'webkit'] as const)('accepts an explicit %s invocation', (browser) => {
    const got = run(undefined, '0', [], { browser, projectName: browser })
    expect(got.status).toBe(0)
    expect(got.report.ok).toBe(true)
    expect(got.report.browser).toBe(browser)
    expect(got.report.cases).toHaveLength(browser === 'firefox' ? 36 : 34)
    expect(got.report.cases.every((item) => item.passed)).toBe(true)
  })

  it('rejects a Firefox report missing its two cached recovery checks', () => {
    const got = run((rows) => { rows[4].specs.splice(7) }, '0', [], { browser: 'firefox', projectName: 'firefox' })
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
    expect(got.report.cases).toHaveLength(34)
  })

  it('rejects an unsupported project even when the results match it', () => {
    const got = run(undefined, '0', [], { browser: 'chrome', projectName: 'chrome' })
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
    expect(got.report.browser).toBeNull()
    expect(got.report.cases).toHaveLength(34)
    expect(got.report.cases.every((item) => item.passed)).toBe(true)
  })

  it('rejects an empty browser even when the results match it', () => {
    const got = run(undefined, '0', [], { browser: '', projectName: '' })
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
    expect(got.report.browser).toBeNull()
    expect(got.report.cases.every((item) => item.passed)).toBe(true)
  })

  it('rejects a config project that differs from the requested browser', () => {
    const got = run(undefined, '0', [], { browser: 'firefox', projectName: 'firefox', configName: 'webkit' })
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
    expect(got.report.browser).toBe('firefox')
    expect(got.report.cases.every((item) => item.passed)).toBe(true)
  })

  it('rejects a test project that differs from the requested browser', () => {
    const got = run((rows) => {
      rows[1].specs[0].tests[0].projectName = 'webkit'
    }, '0', [], { browser: 'firefox', projectName: 'firefox' })
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
    expect(got.report.browser).toBe('firefox')
    expect(got.report.cases.filter((item) => !item.passed)).toHaveLength(1)
  })

  it.each<[string, ((rows: Rows) => void) | undefined, string, string[]]>([
    ['skipped hidden behind green counts', (rows) => {
      const test = rows[0].specs[0].tests[0]
      test.status = 'skipped'
      test.expectedStatus = 'skipped'
      test.results[0].status = 'skipped'
    }, '0', []],
    ['expected failure hidden behind green counts', (rows) => {
      const test = rows[1].specs[0].tests[0]
      test.expectedStatus = 'failed'
      test.results[0].status = 'failed'
    }, '0', []],
    ['duplicate id', (rows) => { rows[0].specs[1].id = rows[0].specs[0].id }, '0', []],
    ['retry', (rows) => { rows[2].specs[0].tests[0].results[0].retry = 1 }, '0', []],
    ['missing recovery case', (rows) => { rows[4].specs.pop() }, '0', []],
    ['missing case', (rows) => { rows[3].specs.pop() }, '0', []],
    ['missing drawer case', (rows) => { rows[1].specs.pop() }, '0', []],
    ['runner error', undefined, '0', ['runner error']],
    ['nonzero playwright status', undefined, '1', []],
  ])('rejects %s', (_name, tune, code, errors) => {
    const got = run(tune, code, errors)
    expect(got.status).toBe(1)
    expect(got.report.ok).toBe(false)
  })
})
