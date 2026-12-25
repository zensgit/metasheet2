import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('featureFlags', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    localStorage.clear()
    document.head.querySelector('meta[name="metasheet-default-home"]')?.remove()
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllEnvs()
  })

  it('offers the stock-prep homepage only on configured sites and only to board operators', async () => {
    const { useFeatureFlags } = await import('../src/stores/featureFlags')
    const { resolveHomePath } = useFeatureFlags()
    localStorage.setItem('user_roles', JSON.stringify(['admin']))
    expect(resolveHomePath()).toBe('/home')
    const meta = document.createElement('meta')
    meta.name = 'metasheet-default-home'
    meta.content = '/untrusted-path'
    document.head.appendChild(meta)
    expect(resolveHomePath()).toBe('/home')
    meta.content = 'stock-prep'
    expect(resolveHomePath()).toBe('/stock-prep')
    localStorage.removeItem('user_roles')
    for (const permissions of [[], ['stock-prep:read'], ['stock-prep:operate'], ['*:*']]) {
      localStorage.setItem('user_permissions', JSON.stringify(permissions))
      expect(resolveHomePath()).toBe('/home')
    }
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:read', 'stock-prep:operate']))
    expect(resolveHomePath()).toBe('/stock-prep')
  })

  it.each([['attendance', '/attendance'], ['plm-workbench', '/plm']])(
    'preserves the %s focused home even if the site prefers stock prep',
    async (mode, expected) => {
      const meta = document.createElement('meta')
      meta.name = 'metasheet-default-home'
      meta.content = 'stock-prep'
      document.head.appendChild(meta)
      localStorage.setItem('user_roles', JSON.stringify(['admin']))
      localStorage.setItem('metasheet_product_mode', mode)
      localStorage.setItem('metasheet_features', JSON.stringify({ attendance: true, plm: true }))
      const { useFeatureFlags } = await import('../src/stores/featureFlags')
      const flags = useFeatureFlags()
      await flags.loadProductFeatures(true, { skipSessionProbe: true })
      expect(flags.resolveHomePath()).toBe(expected)
    },
  )

  it('skips auth bootstrap when feature loading is requested for a public route', async () => {
    localStorage.setItem('metasheet_features', JSON.stringify({
      attendance: true,
      attendanceAdmin: false,
      attendanceImport: false,
      workflow: false,
      mode: 'attendance',
    }))

    const fetchMock = vi.fn()

    vi.stubGlobal('fetch', fetchMock)

    const { useFeatureFlags } = await import('../src/stores/featureFlags')
    const flags = useFeatureFlags()
    const features = await flags.loadProductFeatures(true, { skipSessionProbe: true })

    expect(features.attendance).toBe(true)
    expect(features.mode).toBe('attendance')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refreshes with a session probe after an anonymous bootstrap', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)

      if (url.endsWith('/api/plugins')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: [
              { name: 'plugin-attendance', status: 'active' },
            ],
          }),
        }
      }

      if (url.endsWith('/api/auth/me')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              user: {
                role: 'admin',
                features: {
                  attendance: true,
                  attendance_admin: true,
                  attendance_import: true,
                  mode: 'attendance',
                },
              },
            },
          }),
        }
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    vi.stubGlobal('fetch', fetchMock)

    const { useFeatureFlags } = await import('../src/stores/featureFlags')
    const flags = useFeatureFlags()

    const anonymous = await flags.loadProductFeatures(true, { skipSessionProbe: true })
    expect(anonymous.attendance).toBe(false)
    expect(anonymous.attendanceAdmin).toBe(false)

    localStorage.setItem('auth_token', 'session-token')
    const authenticated = await flags.loadProductFeatures()
    expect(authenticated.attendanceAdmin).toBe(true)
    const urls = fetchMock.mock.calls.map((call) => String(call[0]))
    expect(urls.filter((url) => url.endsWith('/api/plugins'))).toHaveLength(1)
    expect(urls.filter((url) => url.endsWith('/api/auth/me'))).toHaveLength(1)
  })

  it('drops session-aware flags on public bootstrap after logout', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)

      if (url.endsWith('/api/plugins')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            list: [
              { name: 'plugin-attendance', status: 'active' },
            ],
          }),
        }
      }

      if (url.endsWith('/api/auth/me')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              user: {
                role: 'admin',
                features: {
                  attendance: true,
                  attendance_admin: true,
                  attendance_import: true,
                  mode: 'attendance',
                },
              },
            },
          }),
        }
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    vi.stubGlobal('fetch', fetchMock)

    const { useFeatureFlags } = await import('../src/stores/featureFlags')
    const flags = useFeatureFlags()

    localStorage.setItem('auth_token', 'session-token')
    const authenticated = await flags.loadProductFeatures(true)
    expect(authenticated.attendanceAdmin).toBe(true)

    localStorage.clear()
    const anonymous = await flags.loadProductFeatures(false, { skipSessionProbe: true })
    expect(anonymous.attendance).toBe(false)
    expect(anonymous.attendanceAdmin).toBe(false)

    const urls = fetchMock.mock.calls.map((call) => String(call[0]))
    expect(urls.filter((url) => url.endsWith('/api/plugins'))).toHaveLength(1)
    expect(urls.filter((url) => url.endsWith('/api/auth/me'))).toHaveLength(1)
  })
})
