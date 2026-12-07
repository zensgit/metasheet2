import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadOrgProfile,
  orgProfileClientIssues,
  saveOrgProfile,
} from '../src/composables/orgProfileAdmin'

const apiFetchMock = vi.hoisted(() => vi.fn())

vi.mock('../src/utils/api', () => ({
  apiFetch: (path: string, init?: RequestInit) => apiFetchMock(path, init),
}))

const ORG_PROFILE_PATH = '/api/admin/org-profile'

function pathnameOf(input: unknown): string {
  return new URL(String(input), 'http://localhost').pathname
}

function isOrgProfilePath(input: unknown): boolean {
  return pathnameOf(input) === ORG_PROFILE_PATH
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

function errorBody(code: string, details?: { field: string; reason: string }) {
  return {
    ok: false,
    error: {
      code,
      message: code,
      ...(details ? { details } : {}),
    },
  }
}

describe('org profile admin API', () => {
  beforeEach(() => {
    apiFetchMock.mockReset()
  })

  it('reads the wrapped profile and does not add a query string', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: {
          orgId: 'org-acme',
          name: null,
          shortName: null,
          version: 0,
          suggestedName: '钉钉示例企业',
        },
      }))
    })

    const result = await loadOrgProfile()

    expect(result).toEqual({
      ok: true,
      profile: {
        orgId: 'org-acme',
        name: null,
        shortName: null,
        version: 0,
        suggestedName: '钉钉示例企业',
      },
    })
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(String(apiFetchMock.mock.calls[0]?.[0]), 'http://localhost')
    expect(url.pathname).toBe(ORG_PROFILE_PATH)
    expect(url.search).toBe('')
    expect(String(apiFetchMock.mock.calls[0]?.[0])).not.toContain('?')
  })

  it('rejects a profile that is not in the ok/data wrapper', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        orgId: 'org-acme',
        name: '示例精密',
        shortName: null,
        version: 1,
        suggestedName: null,
      }))
    })

    await expect(loadOrgProfile()).resolves.toEqual({ ok: false, failure: { kind: 'unavailable' } })
  })

  it('maps read failures by status and code', async () => {
    const cases: Array<{ status: number; code: string; failure: { kind: string } }> = [
      { status: 401, code: 'UNAUTHENTICATED', failure: { kind: 'unauthenticated' } },
      { status: 403, code: 'FORBIDDEN', failure: { kind: 'forbidden' } },
      { status: 403, code: 'SESSION_ORG_NOT_MEMBER', failure: { kind: 'forbidden' } },
      { status: 409, code: 'SESSION_ORG_REQUIRED', failure: { kind: 'session_org_required' } },
      { status: 503, code: 'ORG_PROFILE_UNAVAILABLE', failure: { kind: 'unavailable' } },
    ]

    for (const item of cases) {
      apiFetchMock.mockImplementation((input: unknown) => {
        if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
        return Promise.resolve(jsonResponse(errorBody(item.code), item.status))
      })
      await expect(loadOrgProfile()).resolves.toEqual({ ok: false, failure: item.failure })
    }
  })

  it('reports a transport failure as a network failure', async () => {
    apiFetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(loadOrgProfile()).resolves.toEqual({ ok: false, failure: { kind: 'network' } })
  })

  it('checks only trim, emptiness and code-point length', () => {
    const emoji = '😀'
    expect(emoji.length).toBe(2)
    expect(orgProfileClientIssues(`  ${'北'.repeat(60)}  `, '   ')).toEqual([])
    expect(orgProfileClientIssues(emoji.repeat(60), null)).toEqual([])
    expect(orgProfileClientIssues(emoji.repeat(61), null)).toEqual([{ field: 'name', reason: 'too_long' }])
    expect(orgProfileClientIssues('   ', emoji.repeat(13))).toEqual([
      { field: 'name', reason: 'empty' },
      { field: 'shortName', reason: 'too_long' },
    ])
    expect(orgProfileClientIssues('示例精密', emoji.repeat(12))).toEqual([])
  })

  it('sends a write body with exactly name, shortName and expectedVersion', async () => {
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      expect(String(init?.method).toUpperCase()).toBe('PUT')
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '示例精密', shortName: null, version: 4 },
      }))
    })

    const result = await saveOrgProfile({
      name: '  示例精密  ',
      shortName: '   ',
      expectedVersion: 3,
    })

    expect(result).toEqual({
      ok: true,
      saved: { orgId: 'org-acme', name: '示例精密', shortName: null, version: 4 },
    })
    const init = apiFetchMock.mock.calls[0]?.[1] as RequestInit
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['name', 'shortName', 'expectedVersion'])
    expect(body).toEqual({ name: '示例精密', shortName: null, expectedVersion: 3 })
    expect(body).not.toHaveProperty('orgId')
    expect(body).not.toHaveProperty('tenantId')
    const url = new URL(String(apiFetchMock.mock.calls[0]?.[0]), 'http://localhost')
    expect(url.pathname).toBe(ORG_PROFILE_PATH)
    expect(url.search).toBe('')
  })

  it('does not call the server when the light check fails', async () => {
    const result = await saveOrgProfile({ name: ' ', shortName: null, expectedVersion: 0 })
    expect(result).toEqual({ ok: false, failure: { kind: 'invalid', field: 'name', reason: 'empty' } })
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('returns a version conflict without a saved profile', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_VERSION_CONFLICT'), 409))
    })

    await expect(saveOrgProfile({
      name: '示例精密',
      shortName: '示例',
      expectedVersion: 2,
    })).resolves.toEqual({ ok: false, failure: { kind: 'version_conflict' } })
  })

  it('returns the field and reason from a 400 ORG_PROFILE_INVALID body', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_INVALID', {
        field: 'shortName',
        reason: 'mixed_script',
      }), 400))
    })

    await expect(saveOrgProfile({
      name: '示例精密',
      shortName: 'AcmeΩ',
      expectedVersion: 1,
    })).resolves.toEqual({
      ok: false,
      failure: { kind: 'invalid', field: 'shortName', reason: 'mixed_script' },
    })
  })
})
