import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { run, type CliDeps } from '../src/program.js'
import { handoff, pendingQueue, readiness } from './stock/helpers.js'

const user = { id: 'user-1', email: 'private@example.invalid', mobile: 'private-phone', must_change_password: false }
const loginData = { token: 'demo-token', user, passwordChangeRequired: false }
const switched = { token: 'new-token', user, currentOrgId: 'team-b' }
const membership = { currentOrgId: 'team-a', orgs: ['team-a', 'team-b'] }
const checks = { config: 'passed', session: 'passed', organization: 'passed', ledger: 'skipped' }
const readyChecks = { ...checks, ledger: 'passed' }
function readyLedger() {
  return Response.json({
    ok: true,
    data: {
      ready: true,
      present: true,
      mode: 'confirmation_decision_existing',
      evidence: { missingFieldCount: 0 },
    },
  })
}

function success(data: unknown) {
  return Response.json({ success: true, data })
}

function fixture(configDir: string) {
  const secrets = new Map<string, string>()
  const credentials = {
    get: vi.fn(async (key: string, _options?: { forWrite: boolean }) => secrets.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { secrets.set(key, value) }),
    delete: vi.fn(async (key: string) => { secrets.delete(key) }),
  }
  const responses: Response[] = []
  const requests: Array<{ path: string, search: string, method?: string, auth: string | null, body?: unknown, redirect?: string }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push({
      path: url.pathname,
      search: url.search,
      method: init?.method,
      auth: new Headers(init?.headers).get('authorization'),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      redirect: init?.redirect,
    })
    const response = responses.shift()
    if (!response) throw new Error('Unexpected request')
    return response
  }

  async function invoke(args: string[], overrides: Partial<CliDeps> = {}) {
    let stdout = ''
    let stderr = ''
    const code = await run(args, {
      configDir, credentials, fetch: fetchImpl, isTTY: true,
      prompt: async (_message, secret) => secret ? ' secret ' : '  demo-account  ',
      stdout: { write(chunk) { stdout += chunk } },
      stderr: { write(chunk) { stderr += chunk } },
      ...overrides,
    })
    expect(stdout + stderr).not.toMatch(/private|demo-account|secret|demo-token|new-token|one-use-token|\.invalid/)
    if (args.includes('--json')) {
      expect(stdout).toMatch(/^[^\n]+\n$/)
      expect(JSON.parse(stdout)).toMatchObject({ schemaVersion: 1, ok: code === 0 })
    }
    return { code, stdout, stderr }
  }

  async function json(...args: string[]) {
    const { stdout, code } = await invoke([...args, '--json'])
    return { code, result: JSON.parse(stdout) }
  }

  async function add(name: string, ...args: string[]) {
    return invoke(['config', 'add', name, ...args], { prompt: async () => 'https://cli.invalid' })
  }

  async function login(currentOrgId: string | null = 'team-a', orgs = membership.orgs) {
    responses.push(success(loginData), success({ user }), success({ currentOrgId, orgs }))
    const result = await invoke(['auth', 'login'])
    expect(result.code).toBe(0)
    return result
  }

  return {
    invoke, json, add, login, credentials, responses, requests,
    config: () => readFile(join(configDir, 'metasheet', 'profiles.json'), 'utf8'),
  }
}

let configDir: string
let cli: ReturnType<typeof fixture>

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'metasheet-cli-commands-'))
  cli = fixture(configDir)
  expect((await cli.add('demo')).code).toBe(0)
  expect((await cli.json('config', 'use', 'demo')).code).toBe(0)
})

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true })
})

describe('config and auth', () => {
  it('C03 separates aliases on the same instance and honors --profile', async () => {
    await cli.login()
    expect((await cli.add('other', '--org', 'team-b')).code).toBe(0)
    expect((await cli.add('demo')).code).toBe(2)
    await cli.json('config', 'use', 'other')
    expect((await cli.json('config', 'list')).result.data).toEqual({ activeProfile: 'other', profiles: ['demo', 'other'] })
    expect((await cli.json('auth', 'whoami')).code).toBe(3)
    expect(cli.requests).toHaveLength(3)
    cli.responses.push(success({ user }), success(membership))
    const { result } = await cli.json('--profile', 'demo', 'auth', 'whoami')
    expect(result.data).toEqual({ userId: user.id, currentOrgId: 'team-a', needsOrgSelection: false })
    expect(cli.credentials.set).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await cli.config()).profiles.other.expectedOrgId).toBe('team-b')
  })

  it('trims only the account, hides the password, and checks identity before storing a session', async () => {
    const prompt = vi.fn(async (_message: string, secret?: boolean) => secret ? ' secret ' : '  demo-account  ')
    cli.responses.push(success(loginData), success({ user }), success(membership))
    expect((await cli.invoke(['auth', 'login'], { prompt })).code).toBe(0)
    expect(prompt.mock.calls.map(([, secret]) => secret)).toEqual([false, true])
    expect(cli.requests).toEqual([
      { method: 'POST', path: '/api/auth/login', search: '', redirect: 'manual', auth: null,
        body: { identifier: 'demo-account', password: ' secret ' } },
      { method: 'GET', path: '/api/auth/me', search: '', redirect: 'manual', auth: 'Bearer demo-token' },
      { method: 'GET', path: '/api/auth/session-orgs', search: '', redirect: 'manual', auth: 'Bearer demo-token' },
    ])
    expect(await cli.config()).not.toMatch(/secret|demo-token|demo-account|user-1/)
    expect(JSON.parse(await cli.config()).profiles.demo.expectedOrgId).toBe('team-a')
    expect(cli.credentials.set).toHaveBeenCalledTimes(1)
  })

  it.each([['  ', 'demo'], ['a'.repeat(256), 'demo'], ['demo', '']])(
    'rejects invalid login input before sending a request (case %#)',
    async (account, password) => {
      const result = await cli.invoke(['auth', 'login'], { prompt: async (_, secret) => secret ? password : account })
      expect(result.code).toBe(2)
      expect(cli.requests).toHaveLength(0)
    },
  )

  it.each([
    { data: { ...loginData, passwordChangeRequired: true }, code: 3 },
    { data: { ...loginData, passwordChangeRequired: undefined }, code: 1 },
    { data: { ...loginData, token: 'mst_demo' }, code: 1 },
    { data: { ...loginData, user: {} }, code: 1 },
  ])('C04 rejects required changes and malformed login responses (case %#)', async ({ data, code }) => {
    cli.responses.push(success(data))
    expect((await cli.invoke(['auth', 'login'])).code).toBe(code)
    expect(cli.requests).toHaveLength(1)
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it.each([{ ...user, must_change_password: true }, { ...user, id: 'another-user' }])(
    'C04 stops before session-orgs if /me requires password change or identifies another user (case %#)',
    async (changed) => {
      cli.responses.push(success(loginData), success({ user: changed }))
      expect((await cli.invoke(['auth', 'login'])).code).toBe(3)
      expect(cli.requests).toHaveLength(2)
      expect(cli.credentials.set).not.toHaveBeenCalled()
    },
  )

  it('C04 reports retryAfter without replaying login', async () => {
    cli.responses.push(Response.json({ retryAfter: 37, error: 'private' }, { status: 429 }))
    const result = await cli.invoke(['auth', 'login'])
    expect(result.code).toBe(7)
    expect(result.stderr).toContain('37')
    expect(cli.requests).toHaveLength(1)
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it('rejects a business envelope on an auth endpoint', async () => {
    cli.responses.push(Response.json({ ok: true, data: loginData }))
    expect((await cli.invoke(['auth', 'login'])).code).toBe(1)
    expect(cli.requests).toHaveLength(1)
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it('requires the authentication success envelope, even on HTTP 200', async () => {
    cli.responses.push(Response.json({ ok: true, data: loginData }))
    expect((await cli.invoke(['auth', 'login'])).code).toBe(1)
    expect(cli.requests).toHaveLength(1)
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it.each([[401, 3], [403, 4]])('C04 stops on HTTP %i', async (status, code) => {
    await cli.login()
    cli.responses.push(Response.json({ error: 'private' }, { status }))
    expect((await cli.json('auth', 'whoami')).code).toBe(code)
    expect(cli.requests).toHaveLength(4)
    expect(cli.credentials.set).toHaveBeenCalledTimes(1)
  })

  it('C06 clears one local session and retains the second without a logout request', async () => {
    await cli.login()
    await cli.add('other')
    await cli.json('config', 'use', 'other')
    await cli.login()
    const { result } = await cli.json('auth', 'logout')
    expect(result.data).toEqual({ localCleared: true, remoteRevoked: false })
    expect((await cli.json('auth', 'whoami')).code).toBe(3)
    expect(cli.requests).toHaveLength(6)
    cli.responses.push(success({ user }), success(membership))
    expect((await cli.json('auth', 'whoami', '--profile', 'demo')).code).toBe(0)
    expect(cli.credentials.delete).toHaveBeenCalledTimes(1)
  })

  it('C06 reports failed local cleanup', async () => {
    await cli.login()
    cli.credentials.delete.mockRejectedValueOnce(new Error('private'))
    expect((await cli.json('auth', 'logout')).code).toBe(1)
    expect(cli.requests).toHaveLength(3)
  })

  it('reports a missing local session instead of a credential store failure on logout', async () => {
    const { code, result } = await cli.json('auth', 'logout')
    expect(code).toBe(3)
    expect(result.error.code).toBe('AUTH_REQUIRED')
    expect(cli.credentials.delete).not.toHaveBeenCalled()
    expect(cli.requests).toHaveLength(0)
  })

  it('C15 refuses login before prompting or requesting if the credential store is unavailable', async () => {
    const before = await cli.config()
    cli.credentials.get.mockRejectedValueOnce(new Error('private'))
    const prompt = vi.fn()
    const { code, stderr } = await cli.invoke(['auth', 'login'], { prompt })
    expect(code).toBe(1)
    expect(stderr).toContain('--token-stdin')
    expect(prompt).not.toHaveBeenCalled()
    expect(cli.requests).toHaveLength(0)
    expect(await cli.config()).toBe(before)
  })

  it('C15 refuses login if the system can read credentials but disallows persistence', async () => {
    cli.credentials.get.mockImplementation(async (_key, options) => {
      if (options?.forWrite) throw new Error('private')
      return null
    })
    const { code, stderr } = await cli.invoke(['auth', 'login'])
    expect(code).toBe(1)
    expect(stderr).toContain('--token-stdin')
    expect(cli.requests).toHaveLength(0)
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it('C15 leaves no plaintext fallback if the store fails after the login preflight', async () => {
    const before = await cli.config()
    cli.responses.push(success(loginData), success({ user }), success(membership))
    cli.credentials.set.mockRejectedValueOnce(new Error('private'))
    const { code, stderr } = await cli.invoke(['auth', 'login'])
    expect(code).toBe(1)
    expect(stderr).toContain('--token-stdin')
    expect(cli.requests).toHaveLength(3)
    expect(await cli.config()).toBe(before)
    expect(await readdir(join(configDir, 'metasheet'))).toEqual(['profiles.json'])
    expect((await cli.json('auth', 'whoami')).code).toBe(3)
  })
})

describe('C05 organization selection and doctor', () => {
  it.each([{ orgs: [] }, { orgs: membership.orgs }])('preserves a pending session with $orgs', async ({ orgs }) => {
    const { stdout } = await cli.login(null, orgs)
    expect(stdout).toContain(orgs.length ? 'org use' : '成员关系')
    const pending = { currentOrgId: null, orgs }
    for (let i = 0; i < 4; i++) cli.responses.push(success({ user }), success(pending))
    expect((await cli.json('auth', 'whoami')).result.data.needsOrgSelection).toBe(true)
    expect((await cli.json('org', 'list')).result.data).toEqual(pending)
    expect((await cli.invoke(['org', 'list', '--quiet'])).stdout).not.toMatch(/org use|成员关系/)
    const { code, result } = await cli.json('doctor')
    expect(code).toBe(4)
    expect(result.error).toMatchObject({ code: 'ORG_REQUIRED', checks: { ...checks, organization: 'failed' } })
    expect(cli.requests.every(({ path }) => path.startsWith('/api/auth/'))).toBe(true)
  })

  it('retains an explicitly configured expectation across a login to another organization', async () => {
    await cli.add('bound', '--org', 'team-b')
    await cli.json('config', 'use', 'bound')
    await cli.login()
    cli.responses.push(success({ user }), success(membership))
    expect((await cli.json('doctor')).code).toBe(4)
    expect(JSON.parse(await cli.config()).profiles.bound.expectedOrgId).toBe('team-b')
  })

  it.each([
    { orgs: ['team-b'], currentOrgId: 'team-a' },
    { orgs: ['team-b'], currentOrgId: null },
  ])('rejects a saved organization after membership removal (case %#)', async (membershipAfter) => {
    await cli.login()
    cli.responses.push(success({ user }), success(membershipAfter))
    expect((await cli.json('doctor')).code).toBe(4)
    expect(cli.requests).toHaveLength(5)
  })

  it('applies the requested organization only after revalidating the new token', async () => {
    await cli.login(null)
    cli.responses.push(success(switched), success({ user }), success({ ...membership, currentOrgId: 'team-b' }))
    expect((await cli.json('org', 'use', 'team-b')).code).toBe(0)
    expect(cli.requests.slice(3)).toMatchObject([
      { path: '/api/auth/session-org', method: 'POST', auth: 'Bearer demo-token', body: { orgId: 'team-b' } },
      { path: '/api/auth/me', method: 'GET', auth: 'Bearer new-token' },
      { path: '/api/auth/session-orgs', method: 'GET', auth: 'Bearer new-token' },
    ])
    expect(cli.requests[3].body).toEqual({ orgId: 'team-b' })
    expect(JSON.parse(await cli.config()).profiles.demo.expectedOrgId).toBe('team-b')
    cli.responses.push(success({ user }), success({ ...membership, currentOrgId: 'team-b' }), readyLedger())
    expect((await cli.json('doctor')).result.data.checks).toEqual(readyChecks)
    expect(cli.requests[6].auth).toBe('Bearer new-token')
  })

  it('rechecks an unchanged token when the server reissues it for the same organization', async () => {
    await cli.login()
    cli.responses.push(
      success({ ...switched, currentOrgId: 'team-a', token: loginData.token }),
      success({ user: { ...user, tenantId: 'team-a' } }),
      success(membership),
    )
    expect((await cli.json('org', 'use', 'team-a')).code).toBe(0)
    expect(cli.requests.slice(4).map(({ path }) => path)).toEqual(['/api/auth/me', '/api/auth/session-orgs'])
  })

  it.each([
    { responses: [Response.json({ code: 'authentication_changed' }, { status: 409 })], code: 3 },
    { responses: [success({ ...switched, currentOrgId: 'team-a' })], code: 4 },
    { responses: [success({ ...switched, user: { id: 'another' } })], code: 3 },
    { responses: [success(switched), success({ user: { id: 'another' } })], code: 3 },
    { responses: [success(switched), success({ user }), success(membership)], code: 4 },
    {
      responses: [success(switched), success({ user: { ...user, tenantId: 'team-a' } }),
        success({ ...membership, currentOrgId: 'team-b' })],
      code: 4,
    },
  ])('keeps the old binding on conflicting switch response (case %#)', async ({ responses, code }) => {
    await cli.login()
    cli.responses.push(...responses)
    expect((await cli.json('org', 'use', 'team-b')).code).toBe(code)
    expect(cli.requests).toHaveLength(3 + responses.length)
    expect(cli.credentials.set).toHaveBeenCalledTimes(1)
    expect(JSON.parse(await cli.config()).profiles.demo.expectedOrgId).toBe('team-a')
  })

  it.each([['auth', 'whoami'], ['org', 'list']])('uses only the piped session for %s', async (...args) => {
    cli.responses.push(success({ user }), success(membership))
    const result = await cli.invoke([...args, '--profile', 'demo', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\r\n']),
    })
    expect(result.code).toBe(0)
    expect(cli.requests.map(({ auth }) => auth)).toEqual(['Bearer one-use-token', 'Bearer one-use-token'])
    expect(cli.credentials.get).not.toHaveBeenCalled()
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it('does not read the ledger for a piped session until the profile names an organization', async () => {
    cli.responses.push(success({ user }), success(membership))
    const unbound = await cli.invoke(['doctor', '--profile', 'demo', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\r\n']),
    })
    expect(unbound.code).toBe(4)
    expect(JSON.parse(unbound.stdout).error.code).toBe('ORG_REQUIRED')
    expect(cli.requests.map(({ path }) => path)).toEqual(['/api/auth/me', '/api/auth/session-orgs'])

    expect((await cli.add('bound', '--org', 'team-a')).code).toBe(0)
    cli.responses.push(success({ user }), success(membership), readyLedger())
    const bound = await cli.invoke(['doctor', '--profile', 'bound', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\r\n']),
    })
    expect(bound.code).toBe(0)
    expect(cli.requests.map(({ path }) => path)).toEqual([
      '/api/auth/me', '/api/auth/session-orgs',
      '/api/auth/me', '/api/auth/session-orgs',
      '/api/integration/stock-preparation/confirmation-decisions/readiness',
    ])
  })

  it('uses one piped stock session only when the named profile already has an organization', async () => {
    const missingProfile = await cli.invoke(['stock', 'status', '--project-no', 'DEMO-01', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(missingProfile.code).toBe(2)
    expect(JSON.parse(missingProfile.stdout).error.code).toBe('PROFILE_REQUIRED')
    expect(cli.requests).toHaveLength(0)

    const unbound = await cli.invoke(['stock', 'status', '--project-no', 'DEMO-01', '--profile', 'demo', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(unbound.code).toBe(4)
    expect(JSON.parse(unbound.stdout).error.code).toBe('ORG_REQUIRED')
    expect(cli.requests).toHaveLength(0)
    expect(cli.credentials.get).not.toHaveBeenCalled()
    expect(cli.credentials.set).not.toHaveBeenCalled()

    expect((await cli.add('bound', '--org', 'team-a')).code).toBe(0)
    cli.responses.push(success({ user }), success({ currentOrgId: null, orgs: ['team-a'] }))
    const unselected = await cli.invoke(['stock', 'status', '--project-no', 'DEMO-01', '--profile', 'bound', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(unselected.code).toBe(4)
    expect(cli.requests.map(({ path }) => path)).toEqual(['/api/auth/me', '/api/auth/session-orgs'])

    cli.responses.push(success({ user }), success({ currentOrgId: 'team-b', orgs: ['team-a', 'team-b'] }))
    const mismatch = await cli.invoke(['stock', 'status', '--project-no', 'DEMO-01', '--profile', 'bound', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(mismatch.code).toBe(4)
    expect(cli.requests.slice(2).every(({ path }) => path.startsWith('/api/auth/'))).toBe(true)

    cli.responses.push(
      success({ user }),
      success({ currentOrgId: 'team-a', orgs: ['team-a', 'team-b'] }),
      Response.json(readiness().json),
      Response.json(pendingQueue().json),
      Response.json(handoff().json),
    )
    const accepted = await cli.invoke(['stock', 'status', '--project-no', 'DEMO-01', '--profile', 'bound', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(accepted.code).toBe(0)
    expect(JSON.parse(accepted.stdout).data).toMatchObject({
      pending: 2,
      parked: 1,
      handoff: { state: 'in_progress', currentStep: 'prep_entry', isCurrentHandler: true },
    })
    expect(cli.requests.filter(({ path }) => path === '/api/auth/me')).toHaveLength(3)
    expect(cli.requests.slice(4).map(({ path, auth }) => ({ path, auth }))).toEqual([
      { path: '/api/auth/me', auth: 'Bearer one-use-token' },
      { path: '/api/auth/session-orgs', auth: 'Bearer one-use-token' },
      { path: '/api/integration/stock-preparation/confirmation-decisions/readiness', auth: 'Bearer one-use-token' },
      { path: '/api/integration/stock-preparation/confirmation-decisions', auth: 'Bearer one-use-token' },
      { path: '/api/integration/stock-preparation/handoff', auth: 'Bearer one-use-token' },
    ])
    expect(cli.credentials.get).not.toHaveBeenCalled()
    expect(cli.credentials.set).not.toHaveBeenCalled()
  })

  it('reads one saved session for a snapshot list and sends only the project id', async () => {
    await cli.login()
    const before = cli.requests.length
    cli.responses.push(
      success({ user }),
      success(membership),
      Response.json({
        ok: true,
        data: { projectId: 'demo-project', batchCount: 0, batches: [] },
      }),
    )
    const listed = await cli.invoke(['stock', 'snapshot', 'list', '--project-id', 'demo-project', '--json'])
    expect(listed.code).toBe(0)
    const business = cli.requests.slice(before)
    expect(business.map(({ path }) => path)).toEqual([
      '/api/auth/me',
      '/api/auth/session-orgs',
      '/api/integration/stock-preparation/snapshot-batches',
    ])
    const snapshotUrl = cli.requests.at(-1)
    expect(snapshotUrl?.method).toBe('GET')
    expect(snapshotUrl?.search).toBe('?projectId=demo-project')
    expect(snapshotUrl?.search).not.toMatch(/[?&](?:tenantId|workspaceId)=/)
  })

  it('lists a project whose id contains the letters tenantId', async () => {
    await cli.login()
    const before = cli.requests.length
    cli.responses.push(
      success({ user }),
      success(membership),
      Response.json({ ok: true, data: { projectId: 'proj-tenantId-1', batchCount: 0, batches: [] } }),
    )
    const listed = await cli.invoke(['stock', 'snapshot', 'list', '--project-id', 'proj-tenantId-1', '--json'])
    expect(listed.code).toBe(0)
    expect(cli.requests.slice(before).at(-1)?.search).toBe('?projectId=proj-tenantId-1')
  })

  it('does not treat a version flag as a record filter', async () => {
    const result = await cli.invoke(['record', 'list', '--sheet', 'demo-sheet', '--filter', '-V', '--json'])
    expect(result.code).toBe(2)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } })
    expect(cli.requests).toHaveLength(0)
  })

  it('does not send a snapshot request when a short flag is used as an identifier', async () => {
    const listed = await cli.invoke(['stock', 'snapshot', 'list', '--project-id', '-h', '--json'])
    const diff = await cli.invoke(['stock', 'snapshot', 'diff', 'batch-002', '--base', '-h', '--json'])
    expect(listed.code).toBe(2)
    expect(diff.code).toBe(2)
    expect(cli.requests).toHaveLength(0)
  })

  it('reads one saved session for a sheet list', async () => {
    await cli.login()
    const before = cli.requests.length
    cli.responses.push(
      success({ user }),
      success(membership),
      Response.json({ ok: true, data: { sheets: [{ id: 'demo-sheet', baseId: 'demo-base', name: '演示表' }] } }),
    )
    expect((await cli.json('sheet', 'list')).code).toBe(0)
    expect(cli.requests.slice(before).map(({ path }) => path)).toEqual([
      '/api/auth/me',
      '/api/auth/session-orgs',
      '/api/multitable/sheets',
    ])
  })

  it('reads one saved session for a stock command', async () => {
    await cli.login()
    const before = cli.requests.length
    cli.responses.push(
      success({ user }),
      success(membership),
      Response.json(readiness().json),
      Response.json(pendingQueue().json),
      Response.json(handoff().json),
    )
    expect((await cli.json('stock', 'status', '--project-no', 'DEMO-01')).code).toBe(0)
    expect(cli.requests.slice(before).map(({ path }) => path)).toEqual([
      '/api/auth/me',
      '/api/auth/session-orgs',
      '/api/integration/stock-preparation/confirmation-decisions/readiness',
      '/api/integration/stock-preparation/confirmation-decisions',
      '/api/integration/stock-preparation/handoff',
    ])
  })

  it('does not fall back to a saved login after a piped session is rejected', async () => {
    await cli.login()
    cli.credentials.get.mockClear()
    cli.responses.push(Response.json({ success: false, error: 'private' }, { status: 401 }))
    const result = await cli.invoke(['auth', 'whoami', '--profile', 'demo', '--token-stdin', '--json'], {
      stdin: Readable.from(['one-use-token\n']),
    })
    expect(result.code).toBe(3)
    expect(cli.requests.slice(3).map(({ auth }) => auth)).toEqual(['Bearer one-use-token'])
    expect(cli.credentials.get).not.toHaveBeenCalled()
    expect(cli.credentials.set).toHaveBeenCalledTimes(1)
    expect(cli.credentials.delete).not.toHaveBeenCalled()
  })

  it('reports skipped checks when setup or session checks fail', async () => {
    const missingProfile = await cli.json('doctor', '--profile', 'missing')
    expect(missingProfile.result.error.checks).toEqual({
      config: 'failed', session: 'skipped', organization: 'skipped', ledger: 'skipped',
    })
    const missingSession = await cli.json('doctor')
    expect(missingSession.result.error.checks).toEqual({ ...checks, session: 'failed', organization: 'skipped' })
    expect(cli.requests).toHaveLength(0)
  })
})
