import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component, type Ref } from 'vue'
import { setPlatformAppRuntimeInstallState, type PlatformAppSummary } from '../src/composables/usePlatformApps'

let currentAppId = 'after-sales'
const appsRef = ref<PlatformAppSummary[]>([])
const loadingRef = ref(false)
const errorRef = ref<string | null>(null)
const fetchAppByIdMock = vi.fn()
const apiGetMock = vi.fn()
const apiPostMock = vi.fn()
const pushMock = vi.fn()
const installationGetMock = vi.fn()

vi.mock('../src/services/elearningApp', () => ({
  getElearningAppInstallation: (...args: unknown[]) => installationGetMock(...args),
}))

vi.mock('vue-router', async () => {
  const vue = await import('vue')
  return {
    useRoute: () => ({
      params: {
        appId: currentAppId,
      },
    }),
    useRouter: () => ({
      push: pushMock,
    }),
    RouterLink: vue.defineComponent({
      props: {
        to: {
          type: [String, Object],
          required: false,
        },
      },
      setup(props, { slots }) {
        return () => vue.h('a', { href: typeof props.to === 'string' ? props.to : '#' }, slots.default ? slots.default() : [])
      },
    }),
  }
})

vi.mock('../src/composables/usePlatformApps', async () => {
  const actual = await vi.importActual<typeof import('../src/composables/usePlatformApps')>('../src/composables/usePlatformApps')
  return {
    ...actual,
    usePlatformApps: () => ({
      apps: appsRef as Ref<PlatformAppSummary[]>,
      loading: loadingRef as Ref<boolean>,
      error: errorRef as Ref<string | null>,
      fetchAppById: fetchAppByIdMock,
    }),
  }
})

vi.mock('../src/utils/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/api')>(),
  apiGet: (...args: unknown[]) => apiGetMock(...args),
  apiPost: (...args: unknown[]) => apiPostMock(...args),
}))

// The session's product features, as the router guard has already loaded them before any view
// renders (main.ts `loadProductFeatures`). Only `elearning` is steered; every other feature keeps the
// real store's answer, and `elearning` defaults to the real store's own default (off).
const productFeatures = vi.hoisted(() => ({ elearning: false }))
vi.mock('../src/stores/featureFlags', async () => {
  const actual = await vi.importActual<typeof import('../src/stores/featureFlags')>('../src/stores/featureFlags')
  return {
    ...actual,
    useFeatureFlags: () => {
      const real = actual.useFeatureFlags()
      return {
        ...real,
        hasFeature: (feature: Parameters<typeof real.hasFeature>[0]) =>
          feature === 'elearning' ? productFeatures.elearning : real.hasFeature(feature),
      }
    },
  }
})

function createInstanceApp(overrides: Partial<PlatformAppSummary> = {}): PlatformAppSummary {
  return {
    id: 'after-sales',
    pluginId: 'plugin-after-sales',
    pluginName: 'plugin-after-sales',
    pluginVersion: '1.0.0',
    pluginDisplayName: 'After Sales Plugin',
    pluginStatus: 'active',
    pluginError: undefined,
    displayName: 'After Sales',
    runtimeModel: 'instance',
    boundedContext: {
      code: 'after-sales',
      owner: 'customer-success',
      description: 'Support ops',
    },
    runtimeBindings: {
      currentPath: '/api/after-sales/projects/current',
      installPath: '/api/after-sales/projects/install',
      installPayload: {
        templateId: 'after-sales-default',
      },
    },
    platformDependencies: ['multitable'],
    navigation: [
      {
        id: 'after-sales-home',
        title: 'After Sales',
        path: '/p/plugin-after-sales/after-sales',
        location: 'main-nav',
      },
    ],
    permissions: [],
    featureFlags: ['afterSales'],
    objects: [],
    workflows: [],
    integrations: [],
    entryPath: '/p/plugin-after-sales/after-sales',
    instance: null,
    ...overrides,
  }
}

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('PlatformAppShellView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    currentAppId = 'after-sales'
    appsRef.value = []
    loadingRef.value = false
    errorRef.value = null
    setPlatformAppRuntimeInstallState('after-sales', null)
    fetchAppByIdMock.mockReset()
    apiGetMock.mockReset()
    apiPostMock.mockReset()
    pushMock.mockReset()
    installationGetMock.mockReset()
    localStorage.clear()
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    setPlatformAppRuntimeInstallState('after-sales', null)
  })

  it('mounts the optional installation section only for elearning', async () => {
    currentAppId = 'elearning'
    const target = createInstanceApp({ id: 'elearning', runtimeBindings: undefined })
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    installationGetMock.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: true })
    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)
    expect(container.querySelector('[aria-label="Cloud classroom installation"]')).not.toBeNull()
    expect(installationGetMock).toHaveBeenCalledTimes(1)
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('exposes the six DingTalk preferences in the cloud classroom shell for managers', async () => {
    currentAppId = 'elearning'
    const target = createInstanceApp({ id: 'elearning', runtimeBindings: undefined })
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    installationGetMock.mockResolvedValue({
      status: 'active', notificationsEnabled: true, canManage: true, configurationVersion: 'a'.repeat(64),
    })
    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)
    expect(container.querySelectorAll('[data-testid="elearning-installation"] input[name]')).toHaveLength(6)
    expect(container.textContent).toContain('DingTalk for new hire training')
    expect(container.textContent).toContain('regular assignments, enrollments and published results')
    expect(container.textContent).toContain('six options below apply only to new hire training')
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('keeps the original project frozen when an organization switch happens while the form is unmounted', async () => {
    currentAppId = 'elearning'
    const target = createInstanceApp({ id: 'elearning', runtimeBindings: undefined })
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    installationGetMock.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: true })
    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)
    expect(installationGetMock).toHaveBeenCalledTimes(1)
    loadingRef.value = true
    await flushUi()
    expect(container.querySelector('.elearning-installation')).toBeNull()
    // An app summary for the original session can finish loading after another tab switches.
    localStorage.setItem('tenantId', 'second-org')
    window.dispatchEvent(new StorageEvent('storage', { key: 'tenantId' }))
    loadingRef.value = false
    await flushUi(8)
    expect(container.querySelector('[data-testid="elearning-session-org-stale"]')).not.toBeNull()
    expect(container.querySelector('.elearning-installation')?.hasAttribute('inert')).toBe(true)
    expect(installationGetMock).toHaveBeenCalledTimes(1)
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('does not expose the generic mutation path to readonly elearning users', async () => {
    currentAppId = 'elearning'
    const target = createInstanceApp({ id: 'elearning' })
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    apiGetMock.mockResolvedValue({ status: 'not-installed' })
    installationGetMock.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: false })
    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).toContain('not-installed')
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('renders runtime diagnostics from the bound current endpoint', async () => {
    const failedApp = createInstanceApp({
      instance: {
        id: 'pai_1',
        tenantId: 'tenant_42',
        workspaceId: 'tenant_42',
        appId: 'after-sales',
        pluginId: 'plugin-after-sales',
        instanceKey: 'primary',
        projectId: 'tenant_42:after-sales',
        displayName: 'Acme Support',
        status: 'failed',
        config: {},
        metadata: {},
      },
    })
    appsRef.value = [failedApp]
    fetchAppByIdMock.mockResolvedValue(failedApp)
    apiGetMock.mockResolvedValue({
      ok: true,
      data: {
        status: 'failed',
        projectId: 'tenant_42:after-sales',
        reportRef: 'ledger_1',
        installResult: {
          status: 'failed',
          createdObjects: ['serviceTicket'],
          createdViews: ['ticket-board'],
          warnings: ['platform app instance registration failed'],
          reportRef: 'ledger_1',
        },
      },
    })

    const View = (await import('../src/views/PlatformAppShellView.vue')).default

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.mount(container)
    await flushUi()

    expect(apiGetMock).toHaveBeenCalledWith('/api/after-sales/projects/current', {
      suppressUnauthorizedRedirect: true,
    })
    expect(container.textContent).toContain('Runtime diagnostics')
    expect(container.textContent).toContain('ledger_1')
    expect(container.textContent).toContain('platform app instance registration failed')
  })

  it('runs install action and refreshes runtime diagnostics', async () => {
    const initialApp = createInstanceApp()
    const installedApp = createInstanceApp({
      instance: {
        id: 'pai_2',
        tenantId: 'tenant_42',
        workspaceId: 'tenant_42',
        appId: 'after-sales',
        pluginId: 'plugin-after-sales',
        instanceKey: 'primary',
        projectId: 'tenant_42:after-sales',
        displayName: 'Acme Support',
        status: 'active',
        config: {},
        metadata: {},
      },
    })

    appsRef.value = [initialApp]
    fetchAppByIdMock
      .mockImplementationOnce(async () => {
        appsRef.value = [initialApp]
        return initialApp
      })
      .mockImplementationOnce(async () => {
        appsRef.value = [installedApp]
        return installedApp
      })

    apiGetMock
      .mockResolvedValueOnce({
        ok: true,
        data: {
          status: 'not-installed',
          installResult: {
            status: 'failed',
            createdObjects: [],
            createdViews: [],
            warnings: [],
          },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          status: 'installed',
          projectId: 'tenant_42:after-sales',
          reportRef: 'ledger_2',
          installResult: {
            status: 'installed',
            createdObjects: ['serviceTicket'],
            createdViews: ['ticket-board'],
            warnings: [],
            reportRef: 'ledger_2',
          },
        },
      })

    apiPostMock.mockResolvedValue({
      ok: true,
      data: {
        projectId: 'tenant_42:after-sales',
      },
    })

    const View = (await import('../src/views/PlatformAppShellView.vue')).default

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.mount(container)
    await flushUi()

    const button = container.querySelector('.platform-app-shell__primary') as HTMLButtonElement | null
    expect(button?.textContent).toContain('Install app')
    button?.click()
    await flushUi(6)

    expect(apiPostMock).toHaveBeenCalledWith('/api/after-sales/projects/install', {
      templateId: 'after-sales-default',
    })
    expect(fetchAppByIdMock).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain('App install completed and runtime state has been refreshed.')
    expect(container.textContent).toContain('ledger_2')
  })

  it('treats partial runtime snapshots as degraded in the shell', async () => {
    const partialApp = createInstanceApp({
      instance: {
        id: 'pai_1',
        tenantId: 'tenant_42',
        workspaceId: 'tenant_42',
        appId: 'after-sales',
        pluginId: 'plugin-after-sales',
        instanceKey: 'primary',
        projectId: 'tenant_42:after-sales',
        displayName: 'Acme Support',
        status: 'active',
        config: {},
        metadata: {},
      },
    })

    appsRef.value = [partialApp]
    fetchAppByIdMock.mockResolvedValue(partialApp)
    apiGetMock.mockResolvedValue({
      ok: true,
      data: {
        status: 'partial',
        projectId: 'tenant_42:after-sales',
        reportRef: 'ledger_partial',
        installResult: {
          status: 'partial',
          createdObjects: ['serviceTicket'],
          createdViews: ['ticket-board'],
          warnings: ['runtime install is incomplete'],
          reportRef: 'ledger_partial',
        },
      },
    })

    const View = (await import('../src/views/PlatformAppShellView.vue')).default

    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.mount(container)
    await flushUi()

    const button = container.querySelector('.platform-app-shell__primary') as HTMLButtonElement | null
    expect(button?.textContent).toContain('Reinstall app')
    expect(container.textContent).toContain('partial')
    expect(container.textContent).toContain('runtime install is incomplete')
  })

  /**
   * G-7 (4), shell side. The detail route already 404s an app the caller may not see
   * (packages/core-backend/src/routes/platform-apps.ts `GET /:appId`); this pins the second line for
   * the case the server never sees -- a summary ALREADY in the shared `apps` ref. Drop
   * `isPlatformAppAccessible` from the view's `app` computed and this goes red.
   */
  it('refuses to render the shell for an app whose declared codes the caller holds none of', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['elearning:read']))
    const target = createInstanceApp({
      id: 'stock-preparation',
      displayName: 'Stock Preparation',
      runtimeBindings: undefined,
      permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin'],
    })
    currentAppId = 'stock-preparation'
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)

    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)

    // Same state an app that does not exist renders: no existence oracle in the browser either.
    expect(container.textContent).toContain('Platform app not found.')
    expect(container.textContent).not.toContain('Stock Preparation')
  })

  it('renders that same shell once the caller holds ONE of its declared codes', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:admin']))
    const target = createInstanceApp({
      id: 'stock-preparation',
      displayName: 'Stock Preparation',
      runtimeBindings: undefined,
      permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin'],
    })
    currentAppId = 'stock-preparation'
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)

    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)

    expect(container.textContent).toContain('Stock Preparation')
    expect(container.textContent).not.toContain('Platform app not found.')
  })

})

/**
 * /apps/elearning while the 云课堂 master switch is off. The server no longer lists or details the
 * app then (routes/platform-apps.ts), so a fresh visit already gets "not found"; this pins the
 * browser's second line for the summary the server never re-checks -- one ALREADY in the shared
 * `apps` ref (loaded before the switch changed, or served by an older backend). The app is gated on
 * the manifest's own `featureFlags: ['elearning']`, the same key the server's catalog gate reads.
 */
describe('PlatformAppShellView and the elearning master switch', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  function elearningSummary(): PlatformAppSummary {
    return createInstanceApp({
      id: 'elearning',
      pluginId: 'plugin-elearning',
      pluginName: 'plugin-elearning',
      displayName: '学习中心',
      boundedContext: { code: 'elearning', owner: 'learning', description: 'Enterprise learning named-pilot skeleton.' },
      runtimeBindings: undefined,
      navigation: [
        { id: 'elearning-learner', title: '学习中心', path: '/learn', location: 'main-nav' },
        { id: 'elearning-admin', title: '云课堂管理', path: '/admin/elearning', location: 'admin' },
      ],
      permissions: ['elearning:read', 'elearning:write', 'elearning:grade', 'elearning:stats', 'elearning:admin'],
      featureFlags: ['elearning'],
      entryPath: '/learn',
    })
  }

  async function mountAt(appId: string) {
    currentAppId = appId
    const component = (await import('../src/views/PlatformAppShellView.vue')).default
    container = document.createElement('div')
    app = createApp(component as Component)
    app.mount(container)
    await flushUi(8)
    return container
  }

  beforeEach(() => {
    appsRef.value = []
    loadingRef.value = false
    errorRef.value = null
    fetchAppByIdMock.mockReset()
    apiGetMock.mockReset()
    apiPostMock.mockReset()
    installationGetMock.mockReset()
    localStorage.clear()
    // A caller who may see the app on permissions alone, so only the switch decides.
    localStorage.setItem('user_permissions', JSON.stringify(['elearning:admin']))
    productFeatures.elearning = false
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    productFeatures.elearning = false
  })

  it('switch off: a cached elearning summary renders the ordinary "not found" state, with no installation section and no installation call', async () => {
    const target = elearningSummary()
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    installationGetMock.mockResolvedValue({ status: 'active', notificationsEnabled: false, canManage: true })

    const root = await mountAt('elearning')

    expect(root.textContent).toContain('Platform app not found.')
    expect(root.textContent).not.toContain('学习中心')
    expect(root.querySelector('[aria-label="Cloud classroom installation"]')).toBeNull()
    expect(installationGetMock).not.toHaveBeenCalled()
    expect(apiPostMock).not.toHaveBeenCalled()
  })

  it('switch off: other apps in the same list are unaffected', async () => {
    const afterSales = createInstanceApp({ runtimeBindings: undefined })
    appsRef.value = [elearningSummary(), afterSales]
    fetchAppByIdMock.mockResolvedValue(afterSales)

    const root = await mountAt('after-sales')

    expect(root.textContent).toContain('After Sales')
    expect(root.textContent).not.toContain('Platform app not found.')
  })

  it('switch on (positive control): the same summary renders the shell and its installation section', async () => {
    productFeatures.elearning = true
    const target = elearningSummary()
    appsRef.value = [target]
    fetchAppByIdMock.mockResolvedValue(target)
    installationGetMock.mockResolvedValue({ status: 'not-installed', notificationsEnabled: false, canManage: true })

    const root = await mountAt('elearning')

    expect(root.textContent).toContain('学习中心')
    expect(root.textContent).not.toContain('Platform app not found.')
    expect(root.querySelector('[aria-label="Cloud classroom installation"]')).not.toBeNull()
    expect(installationGetMock).toHaveBeenCalledTimes(1)
  })
})
