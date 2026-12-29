import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RouteRecordRaw } from 'vue-router'

describe('featureFlags plm gating', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllEnvs()
  })

  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([true, false])('follows the session for legacy menus and deep links (strict = %s)', async (strict) => {
    localStorage.setItem('auth_token', 'session-token')
    localStorage.setItem('metasheet_features', JSON.stringify({ workflow: true, plm: true, multiOrgStrict: !strict }))
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)
      if (url.endsWith('/api/auth/me')) return Response.json({ success: true, data: {
        user: { id: 'admin', role: 'admin', permissions: ['integration:write'] },
        features: {
          attendance: true, attendanceAdmin: true, workflow: true, plm: true, mode: 'platform',
          ...(strict ? { multiOrgStrict: true } : {}),
        },
      } })
      if (url.endsWith('/api/plugins')) return Response.json([{ name: 'demo', status: 'active', contributes: {
        views: [
          { id: 'board', component: 'KanbanView', name: 'Board', location: 'main-nav' },
          { id: 'other', name: 'Other', location: 'main-nav' },
        ],
      } }])
      if (url.includes('/api/integration/hub/overview')) return Response.json({
        ok: true, data: { systems: [{
          id: 'demo', kind: 'plm:source', connection: {}, consumers: [], writeCapability: {}, technical: {},
        }] },
      })
      if (url.includes('/api/integration/external-systems?')) return Response.json({
        ok: true, data: [{
          id: 'bridge', name: 'Bridge', kind: 'data-source:sql-readonly', role: 'source',
          status: 'active', connectionId: 'sample-source',
        }],
      })
      return Response.json({ ok: true, data: [], list: [] })
    }))

    const { createApp, h } = await import('vue')
    const { createPinia } = await import('pinia')
    const { createMemoryHistory, createRouter } = await import('vue-router')
    const { appRoutes } = await import('../src/router/appRoutes')
    const { buildRouteGuardInput, resolveRouteGuardDecision } = await import('../src/router/guardPolicy')
    const { useFeatureFlags } = await import('../src/stores/featureFlags')
    const { usePlugins } = await import('../src/composables/usePlugins')
    const { default: App } = await import('../src/App.vue')
    const flags = useFeatureFlags()
    const plugins = usePlugins()
    await plugins.fetchPlugins()
    await flags.loadProductFeatures()
    const router = createRouter({
      history: createMemoryHistory(),
      routes: appRoutes.map(route => route.redirect || route.name === 'plugin-view'
        || route.path.startsWith('/integrations/workbench') || route.path === '/admin/plugins'
        ? route : { ...route, component: { render: () => null } }) as RouteRecordRaw[],
    })
    router.beforeEach(to => {
      if (to.meta.skipShellBootstrap) return true
      const decision = resolveRouteGuardDecision(buildRouteGuardInput(to), {
        hasFeature: flags.hasFeature, hasPermission: () => true, resolveHomePath: flags.resolveHomePath,
        attendanceFocused: false, plmWorkbenchFocused: flags.isPlmWorkbenchFocused(),
      })
      return decision.action === 'allow' || decision.target
    })
    await router.push('/home')
    const root = document.createElement('div')
    const app = createApp(App).use(createPinia()).use(router)
    for (const tag of ['ElIcon', 'ElButton', 'ElTooltip', 'ElStep', 'ElSteps']) {
      app.component(tag, { render: () => null })
    }
    app.component('ElCard', { setup: (_, { slots }) => () => h('div', slots.default?.()) })
    app.mount(root)
    try {
      expect.soft(flags.resolveHomePath()).toBe('/home')
      for (const path of ['/plm', '/plm/audit', '/workflows', '/attendance?tab=workflow', '/p/demo/board']) {
        expect.soft(Boolean(root.querySelector(`a[href="${path}"]`)), path).toBe(!strict)
      }
      expect.soft(root.querySelector('a[href="/p/demo/other"]')).not.toBeNull()
      expect.soft(plugins.views.value.some(view => view.id === 'board')).toBe(!strict)
      await router.push('/p/demo/other')
      expect(router.currentRoute.value.path).toBe('/p/demo/other')
      await router.push('/p/plugin-audit-logger/logs')
      expect.soft(router.currentRoute.value.path).toBe(strict ? '/home' : '/p/plugin-audit-logger/logs')
      for (const path of [
        '/kanban', '/calendar', '/gallery', '/form', '/spreadsheets', '/spreadsheets/1',
        '/plm', '/plm/audit', '/plm-embed/bom-review', '/workflows', '/workflows/designer/1',
        '/p/plugin-view-gantt/gantt', '/p/plugin-audit-logger/logs', '/p/demo/board',
      ]) {
        await router.push(path)
        expect.soft(router.currentRoute.value.path, path).toBe(strict ? '/home' : path)
      }
      await router.push('/integrations/workbench?connect=plm')
      await vi.waitFor(() => expect(root.querySelector('[data-testid="connector-card-demo"]')).not.toBeNull())
      expect.soft(Boolean(root.querySelector('.connector-card a[href="/plm"]'))).toBe(!strict)
      expect.soft(Boolean(root.querySelector('[data-testid="connector-wizard-plm-link"]'))).toBe(!strict)
      expect.soft(root.querySelector('[data-testid="connector-wizard-kind-plm"]')).toBeNull()
      await router.push('/integrations/workbench/advanced')
      await vi.waitFor(() => expect(root.querySelector<HTMLSelectElement>('[data-testid="source-system"]')?.value).toBe('bridge'))
      expect.soft(requests.some(url => url.includes('/api/plm-workbench/'))).toBe(!strict)
      await router.push('/admin/plugins')
      await vi.waitFor(() => expect(requests.some(url => url.endsWith('/api/admin/plugins'))).toBe(true))
      expect.soft(requests.some(url => url.endsWith('/api/federation/integration-status'))).toBe(!strict)
      localStorage.setItem('metasheet_product_mode', 'plm-workbench')
      await flags.loadProductFeatures(true)
      expect.soft(flags.resolveHomePath()).toBe(strict ? '/home' : '/plm')
      expect(requests.filter(url => url.endsWith('/api/auth/me'))).toHaveLength(1)
      expect(requests.filter(url => url.endsWith('/api/plugins'))).toHaveLength(1)
    } finally {
      app.unmount()
    }
  }, 60_000)

  it('honors explicit plm disable from backend and avoids plm home redirects', async () => {
    localStorage.setItem('auth_token', 'session-token')

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)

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
                  plm: false,
                  mode: 'platform',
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
    const features = await flags.loadProductFeatures(true)

    expect(features.plm).toBe(false)
    expect(features.mode).toBe('platform')
    // #5392: the platform-mode default landing is now the 我的应用 apps page, not attendance —
    // the assertion this replaces (`.toBe('/attendance')`) reds against the pre-fix store.
    expect(flags.resolveHomePath()).toBe('/home')
    expect(flags.isPlmWorkbenchFocused()).toBe(false)
  })
})
