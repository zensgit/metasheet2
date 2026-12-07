import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'

// Attendance org isolation, slice AOI-0 (ADR census-and-adr v3.1 §2.1, §3.4): the shared session-org
// resolver, its two switches and the build-complete activation guard, in isolation (no database).
//
// Subject classes (ADR §0): a one membership + claim; b one membership, no claim; c no membership;
// d several memberships, no claim; e several memberships + claim (a 'default' claim is trusted too);
// f tenantless platform admin (no claim); g API token / no principal. The resolver never sees
// memberships — the claim was re-verified against them when the token was verified — so the classes
// differ here only in claim presence and principal. h (jobs) never reaches the resolver.

const require = createRequire(import.meta.url)
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
  SESSION_ORG_REQUIRED_CODE: string
  SESSION_ORG_REQUIRED_MESSAGE: string
  ENFORCEMENT_NOT_SEALED_MESSAGE: string
  readAttendanceSessionOrgEnforceFlagV1: () => boolean
  readAttendanceJobOrgFanoutFlagV1: () => boolean
  assertAttendanceSessionOrgEnforcementActivatableV1: (enforce: boolean, buildComplete: boolean) => void
  formatAttendanceSessionOrgStatusLineV1: (input: {
    shadowMode: string
    enforce: boolean
    buildComplete: boolean
    fanout: boolean
  }) => string
  readAttendanceSessionOrgSelectorsV1: (req: unknown) => { present: boolean; values: string[] }
  readAttendanceSessionOrgClaimV1: (req: unknown) => string | null
  createAttendanceSessionOrgResolverV1: (options: {
    enforce: boolean
    buildComplete: boolean
    legacyKinds: Record<string, (req: unknown, res: unknown) => unknown>
  }) => (req: unknown, res: unknown, kind: string) => unknown
}

const ORG = 'org-session-a'
const OTHER = 'org-other-b'

type FakeResponse = { statusCode: number | null; body: unknown; status: (code: number) => FakeResponse; json: (b: unknown) => FakeResponse }
function createResponse(): FakeResponse {
  return {
    statusCode: null,
    body: undefined,
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(body: unknown) {
      this.body = body
      return this
    },
  }
}

type Subject = { name: string; user: Record<string, unknown> | undefined; claim: string | undefined }
const SUBJECTS: Subject[] = [
  { name: 'a: one membership, claim', user: { id: 'user-a' }, claim: ORG },
  { name: 'b: one membership, no claim', user: { id: 'user-b' }, claim: undefined },
  { name: 'c: no membership (never has a claim)', user: { id: 'user-c' }, claim: undefined },
  { name: 'd: several memberships, no claim', user: { id: 'user-d' }, claim: undefined },
  { name: 'e: several memberships, claim', user: { id: 'user-e' }, claim: ORG },
  { name: "e': several memberships, claim 'default' (trusted)", user: { sub: 'user-e2' }, claim: 'default' },
  { name: 'f: tenantless platform admin', user: { id: 'user-f', role: 'admin', roles: ['admin'] }, claim: undefined },
]

type SelectorCase = {
  name: string
  // returns body/query/headers; `claim` is the subject's claim (selectors that should "equal" use it)
  build: (claim: string) => { body?: Record<string, unknown>; query?: Record<string, unknown>; headers?: Record<string, unknown> }
  // expected verdict when the subject HAS a claim
  withClaim: 'pass' | 'not_found'
}
const SELECTORS: SelectorCase[] = [
  { name: 'absent', build: () => ({}), withClaim: 'pass' },
  { name: 'equal in body', build: (claim) => ({ body: { orgId: claim } }), withClaim: 'pass' },
  { name: 'equal in query, with surrounding spaces (trimmed)', build: (claim) => ({ query: { orgId: `  ${claim} ` } }), withClaim: 'pass' },
  { name: 'equal in x-org-id', build: (claim) => ({ headers: { 'x-org-id': claim } }), withClaim: 'pass' },
  { name: 'mismatch in body', build: () => ({ body: { orgId: OTHER } }), withClaim: 'not_found' },
  { name: 'mismatch in query', build: () => ({ query: { orgId: OTHER } }), withClaim: 'not_found' },
  { name: 'mismatch in x-org-id', build: () => ({ headers: { 'x-org-id': OTHER } }), withClaim: 'not_found' },
  { name: 'equal in body, mismatch in header', build: (claim) => ({ body: { orgId: claim }, headers: { 'x-org-id': OTHER } }), withClaim: 'not_found' },
  { name: 'blank in body (absent)', build: () => ({ body: { orgId: '' } }), withClaim: 'pass' },
  { name: 'whitespace in query and header (absent)', build: () => ({ query: { orgId: '   ' }, headers: { 'x-org-id': ' ' } }), withClaim: 'pass' },
  { name: 'array, all equal', build: (claim) => ({ query: { orgId: [claim, ` ${claim}`] } }), withClaim: 'pass' },
  { name: 'array, blank and equal', build: (claim) => ({ headers: { 'x-org-id': ['', claim] } }), withClaim: 'pass' },
  { name: 'array, one mismatch', build: (claim) => ({ query: { orgId: [claim, OTHER] } }), withClaim: 'not_found' },
  { name: 'object selector (never a match)', build: () => ({ body: { orgId: { nested: 'x' } } }), withClaim: 'not_found' },
  {
    name: 'object selector whose toString throws (refused, not thrown)',
    build: () => ({ body: { orgId: { toString: 1 } } }),
    withClaim: 'not_found',
  },
]

// The session leg is unreachable while the build-complete constant is false; these cases build the
// resolver as the sealed build (AOI-10) will, by passing buildComplete: true.
function sessionResolver() {
  return sessionOrg.createAttendanceSessionOrgResolverV1({
    enforce: true,
    buildComplete: true,
    legacyKinds: { probe: () => { throw new Error('the legacy leg must not run when enforcement is on') } },
  })
}

describe('AOI-0 session leg: subject class x selector', () => {
  for (const subject of SUBJECTS) {
    for (const selector of SELECTORS) {
      it(`${subject.name} / ${selector.name}`, () => {
        const parts = selector.build(subject.claim ?? ORG)
        const req = {
          user: subject.user,
          authenticatedTenantId: subject.claim,
          body: parts.body ?? {},
          query: parts.query ?? {},
          headers: parts.headers ?? {},
        }
        const res = createResponse()
        const result = sessionResolver()(req, res, 'probe')
        if (subject.claim === undefined) {
          // D2-A: no claim is always 403, whatever the selector says and however many memberships exist.
          expect(result).toBeNull()
          expect(res.statusCode).toBe(403)
          expect(res.body).toEqual({
            ok: false,
            error: { code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required' },
          })
          return
        }
        const userId = String(subject.user?.id ?? subject.user?.sub)
        if (selector.withClaim === 'pass') {
          expect(res.statusCode).toBeNull()
          expect(result).toEqual({ userId, orgId: subject.claim, source: 'claim' })
        } else {
          expect(result).toBeNull()
          expect(res.statusCode).toBe(404)
          expect(res.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Organization not found' } })
          // values-free: neither the named org nor the session org appears in the answer
          expect(JSON.stringify(res.body)).not.toContain(OTHER)
          expect(JSON.stringify(res.body)).not.toContain(subject.claim)
        }
      })
    }
  }

  it('g: no authenticated principal is 401 with the session-bound routes\' body, before the claim is read', () => {
    for (const user of [undefined, {}, { id: '' }, { id: '   ' }, { id: Number.NaN }]) {
      const res = createResponse()
      const result = sessionResolver()({ user, authenticatedTenantId: ORG, body: {}, query: {}, headers: {} }, res, 'probe')
      expect(result).toBeNull()
      expect(res.statusCode).toBe(401)
      expect(res.body).toEqual({ ok: false, error: { code: 'UNAUTHORIZED', message: 'User ID not found' } })
    }
  })

  it('reads the principal only from req.user, never from the x-user-id header', () => {
    const res = createResponse()
    const result = sessionResolver()({ user: undefined, authenticatedTenantId: ORG, headers: { 'x-user-id': 'forged' } }, res, 'probe')
    expect(result).toBeNull()
    expect(res.statusCode).toBe(401)
  })

  it('ORG is the verified claim only: user.orgId, user.workspaceId, user.tenantId and x-tenant-id are never read', () => {
    const res = createResponse()
    const req = {
      user: { id: 'user-x', orgId: OTHER, workspaceId: OTHER, tenantId: OTHER },
      authenticatedTenantId: undefined,
      headers: { 'x-tenant-id': OTHER },
      body: {},
      query: {},
    }
    expect(sessionResolver()(req, res, 'probe')).toBeNull()
    expect(res.statusCode).toBe(403)
    const res2 = createResponse()
    expect(sessionResolver()({ ...req, authenticatedTenantId: ORG }, res2, 'probe')).toEqual({ userId: 'user-x', orgId: ORG, source: 'claim' })
  })

  it('a blank or non-string claim is no claim (403), and a claim is trimmed', () => {
    for (const claim of ['', '   ', 42, null, { id: ORG }]) {
      const res = createResponse()
      expect(sessionResolver()({ user: { id: 'u' }, authenticatedTenantId: claim, body: {}, query: {}, headers: {} }, res, 'probe')).toBeNull()
      expect(res.statusCode).toBe(403)
    }
    expect(sessionOrg.readAttendanceSessionOrgClaimV1({ authenticatedTenantId: `  ${ORG}  ` })).toBe(ORG)
  })

  it('selector reader keeps "absent" and "blank" apart (the shadow needs both)', () => {
    expect(sessionOrg.readAttendanceSessionOrgSelectorsV1({ body: {}, query: {}, headers: {} })).toEqual({ present: false, values: [] })
    expect(sessionOrg.readAttendanceSessionOrgSelectorsV1({ body: { orgId: ' ' } })).toEqual({ present: true, values: [] })
    expect(sessionOrg.readAttendanceSessionOrgSelectorsV1({ query: { orgId: [` ${ORG}`, ''] } })).toEqual({ present: true, values: [ORG] })
  })
})

describe('AOI-0 legacy leg (enforcement off)', () => {
  it('calls the value function registered for the kind and returns its result untouched, writing nothing', async () => {
    const res = createResponse()
    const calls: unknown[][] = []
    const legacyResult = { orgId: 'whatever-today-returns' }
    const asyncResult = Promise.resolve('async-today')
    const resolve = sessionOrg.createAttendanceSessionOrgResolverV1({
      enforce: false,
      buildComplete: false,
      legacyKinds: {
        sync: (req, response) => { calls.push([req, response]); return legacyResult },
        async: () => asyncResult,
        refusing: (_req, response) => { (response as FakeResponse).status(418).json({ legacy: true }); return null },
      },
    })
    const req = { user: undefined, authenticatedTenantId: undefined, body: { orgId: OTHER } }
    expect(resolve(req, res, 'sync')).toBe(legacyResult)
    expect(calls).toEqual([[req, res]])
    expect(resolve(req, res, 'async')).toBe(asyncResult)
    expect(await resolve(req, res, 'async')).toBe('async-today')
    // the session leg never ran: no 401 / 403 / 404 was written for a request it would have refused
    expect(res.statusCode).toBeNull()
    // a legacy function's own refusal passes through as it is today
    expect(resolve(req, res, 'refusing')).toBeNull()
    expect(res.statusCode).toBe(418)
    expect(res.body).toEqual({ legacy: true })
  })

  it('an unregistered kind is a programming error on both legs', () => {
    for (const enforce of [false, true]) {
      const resolve = sessionOrg.createAttendanceSessionOrgResolverV1({ enforce, buildComplete: true, legacyKinds: { known: () => 'x' } })
      expect(() => resolve({ user: { id: 'u' }, authenticatedTenantId: ORG }, createResponse(), 'unknown')).toThrow(
        'Attendance session-org kind is not registered',
      )
    }
  })

  it('refuses a non-boolean enforce or buildComplete and a kind without a function', () => {
    expect(() => sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: 'true' as unknown as boolean, buildComplete: false, legacyKinds: {} })).toThrow(TypeError)
    expect(() => sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: false, buildComplete: 'yes' as unknown as boolean, legacyKinds: {} })).toThrow(TypeError)
    expect(() => sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: false } as unknown as { enforce: boolean; buildComplete: boolean; legacyKinds: {} })).toThrow(TypeError)
    expect(() => sessionOrg.createAttendanceSessionOrgResolverV1({
      enforce: false,
      buildComplete: false,
      legacyKinds: { broken: 'getOrgId' as unknown as () => unknown },
    })).toThrow(TypeError)
  })

  it('the factory applies the activation guard itself: enforcement on with the build not sealed is refused, values-free', () => {
    process.env.AOI0_FACTORY_PROBE = 'org-must-not-leak'
    try {
      let thrown: unknown = null
      try {
        sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: true, buildComplete: false, legacyKinds: { probe: () => 'x' } })
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toBe(sessionOrg.ENFORCEMENT_NOT_SEALED_MESSAGE)
      expect((thrown as Error).message).not.toContain('org-must-not-leak')
      expect((thrown as Error).message).not.toContain(ORG)
      // the sealed build and the legacy leg are both buildable
      expect(typeof sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: true, buildComplete: true, legacyKinds: {} })).toBe('function')
      expect(typeof sessionOrg.createAttendanceSessionOrgResolverV1({ enforce: false, buildComplete: false, legacyKinds: {} })).toBe('function')
    } finally {
      delete process.env.AOI0_FACTORY_PROBE
    }
  })
})

describe('AOI-0 switches: exact literal true, no trim, no case folding', () => {
  const KEYS = ['ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'ATTENDANCE_JOB_ORG_FANOUT_V1'] as const
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))
  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it.each([
    ['ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'readAttendanceSessionOrgEnforceFlagV1'],
    ['ATTENDANCE_JOB_ORG_FANOUT_V1', 'readAttendanceJobOrgFanoutFlagV1'],
  ] as const)('%s via %s', (key, reader) => {
    const read = sessionOrg[reader] as () => boolean
    delete process.env[key]
    expect(read()).toBe(false)
    for (const value of ['TRUE', 'True', ' true', 'true ', '\ttrue', '1', 'yes', 'on', 'false', '']) {
      process.env[key] = value
      expect(read(), JSON.stringify(value)).toBe(false)
    }
    process.env[key] = 'true'
    expect(read()).toBe(true)
  })
})

describe('AOI-0 activation guard and status line', () => {
  it('the build-complete constant is false in this build', () => {
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
  })

  it('throws only when enforcement is on and the build is not sealed', () => {
    expect(() => sessionOrg.assertAttendanceSessionOrgEnforcementActivatableV1(false, false)).not.toThrow()
    expect(() => sessionOrg.assertAttendanceSessionOrgEnforcementActivatableV1(false, true)).not.toThrow()
    expect(() => sessionOrg.assertAttendanceSessionOrgEnforcementActivatableV1(true, true)).not.toThrow()
    expect(() => sessionOrg.assertAttendanceSessionOrgEnforcementActivatableV1(true, false)).toThrow(sessionOrg.ENFORCEMENT_NOT_SEALED_MESSAGE)
  })

  it('the guard message names the switch and never carries a value', () => {
    let message = ''
    try {
      sessionOrg.assertAttendanceSessionOrgEnforcementActivatableV1(true, false)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('ATTENDANCE_SESSION_ORG_ENFORCE_V1')
    expect(message).not.toMatch(/=\s*['"]?true/i)
    expect(message).not.toContain('"')
  })

  it('status line: closed words only', () => {
    expect(sessionOrg.formatAttendanceSessionOrgStatusLineV1({ shadowMode: 'off', enforce: false, buildComplete: false, fanout: false }))
      .toBe('Attendance session-org status: shadow=off enforce=off build-complete=no job-fanout=off')
    expect(sessionOrg.formatAttendanceSessionOrgStatusLineV1({ shadowMode: 'shadow', enforce: true, buildComplete: true, fanout: true }))
      .toBe('Attendance session-org status: shadow=shadow enforce=on build-complete=yes job-fanout=on')
    // anything that is not exactly the closed value reports the safe word
    expect(sessionOrg.formatAttendanceSessionOrgStatusLineV1({
      shadowMode: 'sentinel-value-zz9',
      enforce: 'true' as unknown as boolean,
      buildComplete: 1 as unknown as boolean,
      fanout: 'yes' as unknown as boolean,
    })).toBe('Attendance session-org status: shadow=off enforce=off build-complete=no job-fanout=off')
  })
})
