/**
 * Vue Application Entry Point
 */
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { installElearningAutomation } from './plugins/elearningAutomation'
import { createRouter, createWebHistory } from 'vue-router'
import { installTodoReturn } from './todo/todoReturn'
import { installTaskListReturn } from './tasks/taskListReturn'
import './styles/tasks-touch.css'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
// MetaSheet design tokens (single source of truth per the UI foundation
// design-lock). MUST come after the element-plus stylesheet so the
// `--el-color-*` overrides in tokens.css win the cascade.
import './styles/tokens.css'
// Shared border-left accent palette for effective-calendar chips. Imported
// here once so multitable Calendar view, attendance personal calendar, and
// holiday admin section all see the same `--calendar-source-accent` vars.
import './styles/calendar-source-palette.css'
// Shared form-layout utility classes (UF-6) — replaces the inline
// `style="width: …"` / `style="margin-…"` attributes purged from the
// approval/workflow surface set so the no-static-style= gate has a home.
import './styles/form-layout-utilities.css'
import './styles/employee-mobile.css'
import App from './App.vue'
import { probeDeleteTransport } from './utils/delete-fallback'
import { installPermissionSnapshotRefresh, useAuth } from './composables/useAuth'
import { readAuthSessionSignature } from './composables/authPrincipal'
import { refreshAdminAccessCapabilities } from './composables/adminAccessCapabilities'
import { resolveAdminRouteRedirect } from './router/adminAccess'
import { appRoutes } from './router/appRoutes'
import { buildRouteGuardContext, buildRouteGuardInput, resolveRouteGuardDecision } from './router/guardPolicy'
import { ROUTE_PATHS } from './router/types'
import { resolveLegacyWorkbenchBookmarkRedirect } from './views/integrationWorkbenchLanding'
import { resolveRouteDocumentTitle } from './router/routeTitles'
import { useFeatureFlags } from './stores/featureFlags'
import { accountLocaleEnabled, resolvePreferredLocale } from './utils/localePreference'
import { clearAccountLocale, ensureAccountLocale, installAccountLocaleSync } from './composables/useAccountLocale'
import { normalizePostLoginRedirect, normalizePreLoginRedirect, shouldSkipPreLoginRedirectQuery } from './utils/authRedirect'
import { apiFetch } from './utils/api'
import { installShellRecentRecorder } from './utils/shellRecentOpens'

/**
 * Once per page session, right after the first authenticated session bootstrap succeeds (login
 * lands here through the post-login redirect; a reload lands here on its first guarded route):
 * learn whether HTTP DELETE reaches the server, and — only if it does not — whether the POST+override
 * tunnel is actually honoured here (utils/delete-fallback.ts exercises BOTH legs). Fire-and-forget: the
 * probe never throws and navigation must not wait on it. `bypassDeleteFallback` keeps the probe's
 * native leg a literal DELETE (otherwise apiFetch's own fallback would mask the very failure being
 * measured); the tunnel leg is already a POST, which that flag does not touch.
 */
function scheduleDeleteTransportProbe(): void {
  void probeDeleteTransport((url, init) => apiFetch(url, { ...init, suppressUnauthorizedRedirect: true, bypassDeleteFallback: true }))
}

const router = createRouter({
  // Use the Vite base (import.meta.env.BASE_URL, set from `base` in vite.config) so router URLs
  // stay under a sub-path deploy (e.g. /metasheet/) — otherwise router-links resolve to root
  // (/attendance) and navigation/deep-links/refresh escape the sub-path. Defaults to '/'.
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: appRoutes,
})
installTodoReturn(router)
installTaskListReturn(router)

function requiresPasswordChange(user: unknown): boolean {
  if (!user || typeof user !== 'object') return false
  const record = user as Record<string, unknown>
  return record.must_change_password === true || record.mustChangePassword === true
}

function isFailClosedManagementRoute(to: {
  path?: unknown
  name?: unknown
  matched?: ReadonlyArray<{ name?: unknown }>
}): boolean {
  // Canonical paths cover harness objects that have no route name. The installed
  // router keeps a trailing slash or different case on to.path and puts the
  // identity on the matched record. Prefixes are not these routes.
  const path = typeof to.path === 'string' ? to.path : ''
  if (path === '/admin/role-delegation' || path === '/admin/permissions') return true
  const names: unknown[] = [to.name]
  if (Array.isArray(to.matched)) {
    for (const record of to.matched) names.push(record?.name)
  }
  return names.includes('role-delegation') || names.includes('permission-management')
}

// During initial navigation the current route may still be public. A storage event can
// clear the language while a view or capability is loading. Re-run the guards for the
// new account before showing the destination, without putting session data on the route.
const localeOwners = new WeakMap<object, string>()
if (accountLocaleEnabled()) {
  router.beforeResolve(to => {
    const owner = localeOwners.get(to)
    localeOwners.delete(to)
    if (owner !== undefined && owner !== readAuthSessionSignature()) return to.fullPath
  })
}

router.beforeEach(async (to, _from, next) => {
  const legacyWorkbench = resolveLegacyWorkbenchBookmarkRedirect(to)
  if (legacyWorkbench) {
    return next(legacyWorkbench)
  }

  const auth = useAuth()
  const token = auth.getToken()
  const isLoginRoute = to.path === ROUTE_PATHS.LOGIN
  const isForcePasswordChangeRoute = to.path === ROUTE_PATHS.FORCE_PASSWORD_CHANGE
  const requiresAuth = to.meta?.requiresAuth !== false
  const flags = useFeatureFlags()
  if (accountLocaleEnabled() && isLoginRoute) clearAccountLocale()
  const isZh = resolvePreferredLocale() === 'zh-CN'
  document.title = resolveRouteDocumentTitle(to.meta, isZh)

  if (isLoginRoute) {
    if (token) {
      const session = await auth.bootstrapSession()
      if (session.ok) {
        if (requiresPasswordChange(auth.getCurrentUser())) {
          return next(ROUTE_PATHS.FORCE_PASSWORD_CHANGE)
        }
        try {
          await flags.loadProductFeatures()
        } catch {
          // Fall back to shell redirect when feature probing is temporarily unavailable.
        }
        const redirect = normalizePostLoginRedirect(to.query?.redirect)
        return next(redirect || flags.resolveHomePath())
      }
    }
    return next()
  }

  if (requiresAuth) {
    const requestedPath = to.fullPath || ROUTE_PATHS.ATTENDANCE
    const redirect = normalizePreLoginRedirect(requestedPath)
    const ensuredToken = token || await auth.ensureToken()
    if (!ensuredToken) {
      return next(
        shouldSkipPreLoginRedirectQuery(requestedPath)
          ? { path: ROUTE_PATHS.LOGIN }
          : { path: ROUTE_PATHS.LOGIN, query: { redirect } }
      )
    }

    const session = await auth.bootstrapSession()
    if (!session.ok) {
      return next(
        shouldSkipPreLoginRedirectQuery(requestedPath)
          ? { path: ROUTE_PATHS.LOGIN }
          : { path: ROUTE_PATHS.LOGIN, query: { redirect } }
      )
    }
    scheduleDeleteTransportProbe()

    const currentUser = auth.getCurrentUser()
    const mustChangePassword = requiresPasswordChange(currentUser)
    if (mustChangePassword && !isForcePasswordChangeRoute) {
      return next(ROUTE_PATHS.FORCE_PASSWORD_CHANGE)
    }
    if (!mustChangePassword && isForcePasswordChangeRoute) {
      try {
        await flags.loadProductFeatures()
      } catch {
        // Ignore transient feature load failures and fall back to default home.
      }
      return next(flags.resolveHomePath())
    }

    if (accountLocaleEnabled() && !mustChangePassword) {
      localeOwners.set(to, readAuthSessionSignature())
      await ensureAccountLocale()
      document.title = resolveRouteDocumentTitle(to.meta, resolvePreferredLocale() === 'zh-CN')
    }
    const capabilities = await refreshAdminAccessCapabilities()
    const adminRedirect = await resolveAdminRouteRedirect(to, auth, flags, capabilities)
    if (adminRedirect) {
      return next(adminRedirect)
    }
  }

  try {
    if (to.meta?.skipShellBootstrap === true) {
      return next()
    }
    await flags.loadProductFeatures()

    // Feature / permission / focus-mode decisions live in the PURE policy module (round-12: pinned
    // by behavior tests + a thin structural delegation pin; do not re-inline decision logic here).
    const decision = resolveRouteGuardDecision(
      buildRouteGuardInput(to),
      buildRouteGuardContext({ auth, flags }),
    )
    if (decision.action === 'redirect') {
      return next(decision.target)
    }
  } catch {
    // These two checks live inside the policy call above. A throw from feature
    // load, context, or policy must not skip them. Match the resolved route
    // name so a trailing slash or different case cannot skip the catch.
    // Every other route keeps the offline fallback.
    if (isFailClosedManagementRoute(to)) {
      let target = '/home'
      try {
        const home = flags.resolveHomePath()
        if (typeof home === 'string' && home.length > 0 && home !== to.path) target = home
      } catch {
        // Home cannot be resolved. Still deny the management route.
      }
      return next(target)
    }
    // If guard fails (network/offline), don't block navigation.
  }

  next()
})

// 最近 / Recent (2026-12-05): every successful navigation to an app, a plugin page of 更多, PLM or
// 数据工厂 is recorded for the signed-in person (ids only, per user; utils/shellRecentOpens.ts holds
// the route allowlist). The router is the one place every way in passes through — the 更多 menu,
// 我的应用, the catalog, a bookmark, a reload. Not in the two focused modes: their bars have no
// 最近 menu, and PLM is an always-visible entry of the PLM-focused bar. Bases are recorded by the
// multitable workbench instead, once it knows which base a sheet link opened.
installShellRecentRecorder(router, () => {
  const flags = useFeatureFlags()
  return !flags.isAttendanceFocused() && !flags.isPlmWorkbenchFocused()
})

async function bootstrap(): Promise<void> {
  // Once per document, before the first view mounts: re-reads the user's permissions from the
  // server when the window regains focus (rate-limited to the server's own RBAC cache TTL), so a
  // tab left open picks up a newly granted permission without a reload. Deliberately here and not
  // in a component: a component can mount many times, and this must install exactly one listener.
  installPermissionSnapshotRefresh()
  if (accountLocaleEnabled()) {
    installAccountLocaleSync(() => {
      const current = router.currentRoute.value
      return current.matched.length > 0 && current.meta.requiresAuth !== false
        && !current.meta.requiresGuest && current.path !== ROUTE_PATHS.FORCE_PASSWORD_CHANGE
    })
  }
  const app = createApp(App)
  app.use(ElementPlus)
  app.use(createPinia())
  app.use(installElearningAutomation)
  app.use(router)

  await router.isReady()
  app.mount('#app')
}

if (import.meta.env.MODE !== 'test') {
  void bootstrap()
}
