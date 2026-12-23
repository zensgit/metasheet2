import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadOrgProfile,
  orgProfileClientIssues,
  orgProfileIssueText,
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

  it('reads the wrapped legacy profile, normalizes an absent logo to null, and does not add a query string', async () => {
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
        logo: null,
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

  it('checks trim, NFC, emptiness and code-point length', () => {
    const emoji = '😀'
    const pair = 'e\u0301'
    expect(orgProfileClientIssues(`  ${'北'.repeat(60)}  `, '   ')).toEqual([])
    expect(orgProfileClientIssues(`${'北'.repeat(61)}`, null)).toEqual([{ field: 'name', reason: 'too_long' }])
    expect(orgProfileClientIssues(emoji.repeat(60), null)).toEqual([])
    expect(orgProfileClientIssues(emoji.repeat(61), null)).toEqual([{ field: 'name', reason: 'too_long' }])
    expect(orgProfileClientIssues('   ', emoji.repeat(13))).toEqual([
      { field: 'name', reason: 'empty' },
      { field: 'shortName', reason: 'too_long' },
    ])
    expect(orgProfileClientIssues('示例精密', emoji.repeat(12))).toEqual([])
    expect(orgProfileClientIssues(pair.repeat(60), pair.repeat(12))).toEqual([])
    expect(orgProfileClientIssues(pair.repeat(61), null)).toEqual([{ field: 'name', reason: 'too_long' }])
    expect(orgProfileClientIssues('示例精密', pair.repeat(13))).toEqual([{ field: 'shortName', reason: 'too_long' }])
  })

  it('sends a write body with exactly name, shortName and expectedVersion', async () => {
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      expect(String(init?.method).toUpperCase()).toBe('PUT')
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '北料示例', shortName: '北', version: 4 },
      }))
    })

    const result = await saveOrgProfile({
      name: '  示例精密  ',
      shortName: '   ',
      expectedVersion: 3,
    })

    expect(result).toEqual({
      ok: true,
      saved: { orgId: 'org-acme', name: '北料示例', shortName: '北', version: 4 },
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

  it('sends NFC text and does not call the server when one more character is over the cap', async () => {
    const pair = 'e\u0301'
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '北料示例', shortName: '北', version: 2 },
      }))
    })

    const saved = await saveOrgProfile({
      name: `  ${pair.repeat(60)}  `,
      shortName: pair.repeat(12),
      expectedVersion: 1,
    })
    expect(saved.ok).toBe(true)
    const init = apiFetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toEqual({
      name: '\u00e9'.repeat(60),
      shortName: '\u00e9'.repeat(12),
      expectedVersion: 1,
    })

    apiFetchMock.mockClear()
    const rejected = await saveOrgProfile({
      name: pair.repeat(61),
      shortName: null,
      expectedVersion: 1,
    })
    expect(rejected).toEqual({ ok: false, failure: { kind: 'invalid', field: 'name', reason: 'too_long' } })
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it('rejects a success body whose version or names do not match the contract', async () => {
    const cases: unknown[] = [
      { orgId: 'org-acme', name: '示例精密', shortName: null, version: -1, suggestedName: null },
      { orgId: 'org-acme', name: '示例精密', shortName: null, version: 1.5, suggestedName: null },
      { orgId: 'org-acme', name: '示例精密', shortName: null, version: '1', suggestedName: null },
      { orgId: 'org-acme', name: '示例精密', shortName: null, version: 2147483648, suggestedName: null },
      { orgId: 'org-acme', name: '不该出现', shortName: null, version: 0, suggestedName: null },
      { orgId: 'org-acme', name: null, shortName: '简称', version: 0, suggestedName: null },
      { orgId: 'org-acme', name: null, shortName: null, version: 1, suggestedName: null },
      { orgId: 'org-acme', name: '', shortName: null, version: 1, suggestedName: null },
      { orgId: 'org-acme', name: '示例精密', shortName: '', version: 1, suggestedName: null },
    ]
    for (const data of cases) {
      apiFetchMock.mockImplementation((input: unknown) => {
        if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
        return Promise.resolve(jsonResponse({ ok: true, data }))
      })
      await expect(loadOrgProfile()).resolves.toEqual({ ok: false, failure: { kind: 'unavailable' } })
    }

    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '示例精密', shortName: null, version: 2147483647, suggestedName: null },
      }))
    })
    await expect(loadOrgProfile()).resolves.toMatchObject({
      ok: true,
      profile: { version: 2147483647, name: '示例精密' },
    })
  })

  it('treats a saved version of 0 as unavailable', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '不该替换', shortName: null, version: 0 },
      }))
    })
    await expect(saveOrgProfile({
      name: '示例精密',
      shortName: null,
      expectedVersion: 1,
    })).resolves.toEqual({ ok: false, failure: { kind: 'unavailable' } })
  })

  it('reads field reasons only from ORG_PROFILE_INVALID own properties', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNKNOWN_FIELDS', {
        field: 'name',
        reason: 'mixed_script',
      }), 400))
    })
    await expect(saveOrgProfile({
      name: '示例精密',
      shortName: null,
      expectedVersion: 1,
    })).resolves.toEqual({ ok: false, failure: { kind: 'invalid', field: '', reason: '' } })

    const inherited = Object.create({ field: 'name', reason: 'mixed_script' }) as { field?: string; reason?: string }
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: false,
        error: { code: 'ORG_PROFILE_INVALID', message: 'ORG_PROFILE_INVALID', details: inherited },
      }, 400))
    })
    await expect(saveOrgProfile({
      name: '示例精密',
      shortName: null,
      expectedVersion: 1,
    })).resolves.toEqual({ ok: false, failure: { kind: 'invalid', field: '', reason: '' } })

    expect(orgProfileIssueText('name', 'constructor', true)).toBe('未能保存，请修改后重试')
    expect(orgProfileIssueText('name', 'toString', true)).toBe('未能保存，请修改后重试')
  })
})
