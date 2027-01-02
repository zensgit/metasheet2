import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h as vh, nextTick, ref, type App as VueApp, type Component, type FunctionalComponent } from 'vue'
import { createMemoryHistory, createRouter, routeLocationKey, routerKey, RouterView, type LocationQueryRaw, type Router } from 'vue-router'
import { readFileSync } from 'node:fs'
import {
  ATTENDANCE_FOCUS_ALLOWED_PATHS,
  PLM_WORKBENCH_ALLOWED_PREFIXES,
  buildRouteGuardContext,
  buildRouteGuardInput,
  buildStockPrepAwarePermissionProbe,
  resolveRouteGuardDecision,
} from '../src/router/guardPolicy'
import {
  STOCK_PREP_PERMISSION_CODES,
  STOCK_PREP_ROUTE_PERMISSION,
  canReachStockPrepWorkbench,
  satisfiesStockPrepAccess,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { join } from 'node:path'

// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md).
// Covers ONLY the new sp-fe-shell surface: the routed tabbed workspace shell, its route
// registration, the permission-gated App nav entry, and four readonly per-view service reads
// (project overview, snapshot-batch list/diff, material-mapping summary, unit-conversion summary —
// each wired into its own view). The prep-line and exception-queue summary stubs that used to live
// here were dead code (zero callers outside this spec; view 5/6 read the real W5a list endpoints
// instead) and were removed under the T6 FE cleanup (#3751 remaining-dev).
// (Unrelated apps/web specs are red on main from api mocks — this spec asserts only its own surface.)

// Shared mutable holder — vi.hoisted so the mock factories below can read it, and the test body can
// flip locale / permission BEFORE each mount (useLocale/useAuth are invoked fresh per mount).
const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  /**
   * O2 / R-11. Codes the acting principal holds. The default is the PLATFORM-ADMIN pair, because
   * every shell assertion below is about the legacy MVP tab strip, which is platform-admin-only
   * after this change — an operator-tier default would have quietly turned those tests into
   * assertions about an empty page. Tests that care about the operator tier set it explicitly.
   */
  permissions: ['integration:admin', 'stock-prep:read'] as string[],
  route: {
    path: '/multitable',
    fullPath: '/multitable',
    meta: {} as Record<string, unknown>,
    query: {} as Record<string, unknown>,
  },
  // Shared router double so tests can assert on replace (shell mirrors projectId into the query).
  router: { push: vi.fn(), replace: vi.fn() },
  apiFetch: vi.fn(),
  loadProductFeatures: vi.fn().mockResolvedValue(undefined),
  fetchPlugins: vi.fn().mockResolvedValue(undefined),
}))

function provideRouterDouble(app: VueApp<Element>): void {
  app.provide(routeLocationKey, h.route as never)
  app.provide(routerKey, h.router as never)
}

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({ navItems: ref([]), fetchPlugins: h.fetchPlugins }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    resolveHomePath: () => '/home', // App.vue brand link (#5700) reads it; the brand target itself is pinned in App.spec.ts
    loadProductFeatures: h.loadProductFeatures,
    isAttendanceFocused: () => false,
    isPlmWorkbenchFocused: () => false,
    hasFeature: () => false,
  }),
}))

// O2 / R-11: the auth double became a permission SET rather than one boolean. The shell now renders
// a different tab strip per tier (the six legacy MVP tabs are platform-admin only, the confirmation
// queue is the operator's), so a single `hasPerm` flag can no longer express the actors this spec
// needs. Exact-code matching only — the ladder lives in workbenchAccess.ts and is exercised by
// stockPrepPermissionMatrix.spec.ts, so reproducing it here would only let the two drift.
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    // `roles` / `permissions` are the shape `workbenchAccess.ts` decides on (it takes the SNAPSHOT,
    // never the expanding probe), so this double has to carry them or every stock-prep predicate
    // reads an empty principal.
    getAccessSnapshot: () => ({ isAdmin: false, email: '', roles: [], permissions: h.permissions }),
    hasPermission: (permission: string) => h.permissions.includes(permission),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return {
    ...actual,
    apiFetch: h.apiFetch,
    clearStoredAuthState: vi.fn(),
    getApiBase: () => 'https://api.example.com',
  }
})

import App from '../src/App.vue'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import { getStockPreparationWorkspaceOverview } from '../src/services/integration/stockPreparation/projectWorkspace'
import {
  getStockPreparationSnapshotDiff,
  listStockPreparationSnapshotBatches,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'
import { getStockPreparationMaterialMappingSummary } from '../src/services/integration/stockPreparation/materialMapping'
import { getStockPreparationUnitConversionSummary } from '../src/services/integration/stockPreparation/unitConversion'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

// Values-free forbidden-substring guard: rendered shell copy must never surface any of these.
const FORBIDDEN_SUBSTRINGS = [
  'password',
  'token',
  'authorityCode',
  'connection-string',
  'connectionString',
  'secret',
]

async function flushUi(cycles = 3): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

// Bounded polling wait (same idiom as waitForText in the AfterSalesView specs) for DOM that appears
// after a REAL Response body read: `new Response(...).json()` can take macrotask turns, so
// microtask-only flushUi cycles are timing-fragile on slower CI runners. Each cycle yields one
// macrotask + nextTick; throws on timeout so a missing element fails loudly, not as a null deref.
async function waitForSelector(container: HTMLElement, selector: string, cycles = 40): Promise<Element> {
  for (let i = 0; i < cycles; i += 1) {
    const el = container.querySelector(selector)
    if (el) return el
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
  throw new Error(`Timed out waiting for selector: ${selector}`)
}

// Legacy views stay platform-admin only. 旧「备料行」(prep-line) 与 旧「异常队列」
// (exception-queue) were retired on 2026-10-27 (owner: 「不用就去掉」), 「物料映射确认」(material-mapping) and
// 「单位换算确认」(unit-conversion) on 2026-12-24 — see RETIRED_LEGACY_VIEW_KEYS.
const LEGACY_MVP_VIEW_KEYS = [
  'project-workspace',
  'bom-snapshot-diff',
] as const
// 旧「仪表盘」(dashboard) went with them: it was the navigator of the pipeline those two tabs ended.
const RETIRED_LEGACY_VIEW_KEYS = ['dashboard', 'prep-line', 'exception-queue', 'material-mapping', 'unit-conversion'] as const
const VIEW_KEYS = ['confirmation-queue', ...LEGACY_MVP_VIEW_KEYS] as const

// Source-level drift pin (matching the repo idiom in approvalTemplateRouteGuard.spec.ts): importing
// appRoutes eagerly pulls every view + element-plus CSS into jsdom, so assert on the source text.
describe('Stock Preparation route registration (source drift pin)', () => {
  const SRC = readFileSync(join(__dirname, '../src/router/appRoutes.ts'), 'utf8')

  function routeBlockByPath(path: string): string | null {
    const i = SRC.indexOf(`path: '${path}'`)
    if (i === -1) return null
    const end = SRC.indexOf('\n  },', i)
    return end === -1 ? SRC.slice(i) : SRC.slice(i, end)
  }

  it('registers /stock-prep bound to a lazy shell component and the stock-prep:read gate (O2/R-11)', () => {
    const block = routeBlockByPath('/stock-prep')
    expect(block, 'route /stock-prep must exist in appRoutes.ts').toBeTruthy()
    expect(block).toContain('AppRouteNames.INTEGRATION_STOCK_PREPARATION')
    expect(block).toContain("import('../components/integration/stockPreparation/StockPreparationWorkspace.vue')")
    expect(block).toMatch(/requiresAuth:\s*true/)
    // O2 / R-11: the gate moved off the Data Factory's integration:write onto the workbench's own
    // code. BOTH halves are pinned — the new code present AND the old one gone — because a route
    // that kept both would still admit an integration:write holder the server refuses everywhere,
    // which is the misalignment this change exists to close.
    expect(block).toMatch(/permissions:\s*\[\s*'stock-prep:read'\s*\]/)
    expect(block).not.toMatch(/permissions:\s*\[[^\]]*'integration:write'/)
    expect(block).toContain("titleZh: '备料工作台'")
  })

  it('binds the route name constant to the string the router uses', () => {
    const TYPES = readFileSync(join(__dirname, '../src/router/types.ts'), 'utf8')
    expect(TYPES).toContain("INTEGRATION_STOCK_PREPARATION: 'integration-stock-preparation'")
  })

  // Round-12 terminal state (owner-prescribed): guard decision logic is a PURE, directly
  // executable function (src/router/guardPolicy.ts) pinned by BEHAVIOR — permission ordering,
  // focus semantics and redirect targets are exercised, not pattern-matched. main.ts keeps only a
  // thin delegation, pinned structurally below (direct statements of the guard's try block).
  describe('route guard policy (behavior)', () => {
    const ctx = (over: Partial<import('../src/router/guardPolicy').RouteGuardPolicyContext> = {}) => ({
      hasFeature: () => true,
      hasPermission: () => true,
      attendanceFocused: false,
      plmWorkbenchFocused: false,
      resolveHomePath: () => '/HOME',
      ...over,
    })
    const decide = (path: string, meta: unknown, over: Parameters<typeof ctx>[0] = {}) =>
      resolveRouteGuardDecision({ path, meta }, ctx(over))

    it('permission denial redirects home and WINS over a focus-mode allowlist match (ordering)', () => {
      expect(decide('/stock-prep', { permissions: ['integration:write'] }, { hasPermission: () => false, plmWorkbenchFocused: true }))
        .toEqual({ action: 'redirect', target: '/HOME' })
      expect(decide('/stock-prep', { permissions: ['integration:write'] }, { plmWorkbenchFocused: true }))
        .toEqual({ action: 'allow' })
    })

    it('plm-workbench focus: every allowlisted prefix (exact and subpath) is reachable — /stock-prep included', () => {
      for (const prefix of PLM_WORKBENCH_ALLOWED_PREFIXES) {
        expect(decide(prefix, {}, { plmWorkbenchFocused: true })).toEqual({ action: 'allow' })
        expect(decide(`${prefix}/deep/link`, {}, { plmWorkbenchFocused: true })).toEqual({ action: 'allow' })
      }
    })

    it('plm-workbench focus: anything else redirects to /plm (an empty/loose prefix would break this)', () => {
      for (const path of ['/multitable', '/apps', '/stock-preparation', '/x', '']) {
        expect(decide(path, {}, { plmWorkbenchFocused: true })).toEqual({ action: 'redirect', target: '/plm' })
      }
    })

    it('attendance focus: exact paths only — subpaths redirect to /attendance', () => {
      for (const path of ATTENDANCE_FOCUS_ALLOWED_PATHS) {
        expect(decide(path, {}, { attendanceFocused: true })).toEqual({ action: 'allow' })
      }
      expect(decide('/attendance/sub', {}, { attendanceFocused: true })).toEqual({ action: 'redirect', target: '/attendance' })
      expect(decide('/multitable', {}, { attendanceFocused: true })).toEqual({ action: 'redirect', target: '/attendance' })
    })

    it('required-feature gate redirects home before focus handling; unknown feature strings are ignored', () => {
      expect(decide('/plm', { requiredFeature: 'plm' }, { hasFeature: () => false, plmWorkbenchFocused: true }))
        .toEqual({ action: 'redirect', target: '/HOME' })
      expect(decide('/plm', { requiredFeature: 'nonsense' }, { hasFeature: () => false })).toEqual({ action: 'allow' })
    })

    it('required-feature gate denies and allows elearning', () => {
      expect(decide('/learn', { requiredFeature: 'elearning' }, { hasFeature: () => false }))
        .toEqual({ action: 'redirect', target: '/HOME' })
      expect(decide('/learn', { requiredFeature: 'elearning' }, { hasFeature: (feature) => feature === 'elearning' }))
        .toEqual({ action: 'allow' })
    })

    it('the plm allowlist is exactly the five workbench prefixes — all non-empty absolute strings', () => {
      expect([...PLM_WORKBENCH_ALLOWED_PREFIXES]).toEqual(['/plm', '/workflows', '/approvals', '/integrations', '/stock-prep'])
      expect(PLM_WORKBENCH_ALLOWED_PREFIXES.every((p) => typeof p === 'string' && p.startsWith('/') && p.length > 1)).toBe(true)
    })

    // Round-13: pairwise priority matrix — the declared ordering (feature → permission →
    // attendance → plm) is pinned as behavior, not prose. Swapping any two stages breaks a case.
    it('priority matrix: every earlier stage wins over every later stage', () => {
      // feature deny + plm focus (path not plm-allowed): feature wins → /HOME (not /plm).
      expect(decide('/x', { requiredFeature: 'plm' }, { hasFeature: () => false, plmWorkbenchFocused: true }))
        .toEqual({ action: 'redirect', target: '/HOME' })
      // permission deny + attendance focus: permission wins → /HOME (not /attendance).
      expect(decide('/x', { permissions: ['integration:write'] }, { hasPermission: () => false, attendanceFocused: true }))
        .toEqual({ action: 'redirect', target: '/HOME' })
      // attendance AND plm both on, path allowed by neither: attendance wins → /attendance (not /plm).
      expect(decide('/x', {}, { attendanceFocused: true, plmWorkbenchFocused: true }))
        .toEqual({ action: 'redirect', target: '/attendance' })
      // feature deny short-circuits: the permission probe must NOT be consulted (ordering contract).
      let permissionProbed = false
      expect(decide('/x', { requiredFeature: 'plm', permissions: ['integration:write'] }, {
        hasFeature: () => false,
        hasPermission: () => {
          permissionProbed = true
          return true
        },
      })).toEqual({ action: 'redirect', target: '/HOME' })
      expect(permissionProbed, 'feature denial must short-circuit before the permission probe').toBe(false)
    })

    // Round-13: the runtime adapter is executable and fake-injectable — its wiring is behavior.
    it('buildRouteGuardContext delegates hasPermission to auth.hasPermission and keeps the typeof tolerance', () => {
      const seen: string[] = []
      const deps = {
        auth: {
          hasPermission: (p: string) => { seen.push(p); return p === 'integration:write' },
          getAccessSnapshot: () => ({ roles: [], permissions: [] }),
        },
        flags: {
          hasFeature: () => true,
          isAttendanceFocused: () => false,
          isPlmWorkbenchFocused: () => true,
          resolveHomePath: () => '/HOME',
        },
      }
      const built = buildRouteGuardContext(deps)
      expect(built.hasPermission('integration:write')).toBe(true)
      expect(built.hasPermission('other:perm')).toBe(false)
      expect(seen).toEqual(['integration:write', 'other:perm'])
      expect(built.plmWorkbenchFocused).toBe(true)
      // typeof tolerance: absent / non-function isPlmWorkbenchFocused folds to false.
      expect(buildRouteGuardContext({ ...deps, flags: { ...deps.flags, isPlmWorkbenchFocused: undefined } }).plmWorkbenchFocused).toBe(false)
      expect(buildRouteGuardContext({ ...deps, flags: { ...deps.flags, isPlmWorkbenchFocused: 42 } }).plmWorkbenchFocused).toBe(false)
      // end-to-end: adapter-built context + real policy = real deny behavior.
      const denyDeps = { ...deps, auth: { ...deps.auth, hasPermission: () => false } }
      expect(resolveRouteGuardDecision({ path: '/stock-prep', meta: { permissions: ['integration:write'] } }, buildRouteGuardContext(denyDeps)))
        .toEqual({ action: 'redirect', target: '/HOME' })
    })

    // Round-14: the INPUT adapter is behavior-pinned too — meta must pass through IDENTICALLY
    // (an inline meta: {} bypassed every route's requiredFeature/permissions, M20).
    it('buildRouteGuardInput passes meta through identically and folds path to a string', () => {
      const meta = { permissions: ['integration:write'], requiredFeature: 'plm' }
      const input = buildRouteGuardInput({ path: '/stock-prep', meta })
      expect(input.meta).toBe(meta)
      expect(input.path).toBe('/stock-prep')
      expect(buildRouteGuardInput({ path: undefined, meta }).path).toBe('')
      expect(buildRouteGuardInput({ path: 123 as unknown as string, meta }).path).toBe('123')
      // end-to-end: real route meta flows through input adapter + ctx adapter into the policy.
      const deps = {
        auth: { hasPermission: () => false, getAccessSnapshot: () => ({ roles: [], permissions: [] }) },
        flags: {
          hasFeature: () => true,
          isAttendanceFocused: () => false,
          isPlmWorkbenchFocused: () => false,
          resolveHomePath: () => '/HOME',
        },
      }
      expect(resolveRouteGuardDecision(buildRouteGuardInput({ path: '/stock-prep', meta }), buildRouteGuardContext(deps)))
        .toEqual({ action: 'redirect', target: '/HOME' })
    })

    // Round-14: adapter fields item-by-item (M21 proved hasFeature was unpinned; attendanceFocused
    // and resolveHomePath get the same treatment).
    it('buildRouteGuardContext delegates hasFeature / attendanceFocused / resolveHomePath faithfully', () => {
      const featureSeen: string[] = []
      const deps = {
        auth: { hasPermission: () => true, getAccessSnapshot: () => ({ roles: [], permissions: [] }) },
        flags: {
          hasFeature: (f: string) => { featureSeen.push(f); return f === 'plm' },
          isAttendanceFocused: () => true,
          isPlmWorkbenchFocused: () => false,
          resolveHomePath: () => '/HOME-LAZY',
        },
      }
      const built = buildRouteGuardContext(deps)
      expect(built.hasFeature('plm' as never)).toBe(true)
      expect(built.hasFeature('workflow' as never)).toBe(false)
      expect(featureSeen).toEqual(['plm', 'workflow'])
      expect(built.attendanceFocused).toBe(true)
      expect(built.resolveHomePath()).toBe('/HOME-LAZY')
      // adapter+policy feature-deny discriminating leg: a real feature denial through the ADAPTER
      // must redirect home (an adapter hasFeature: () => true erases this).
      const denyFeature = { ...deps, flags: { ...deps.flags, hasFeature: () => false, isAttendanceFocused: () => false } }
      expect(resolveRouteGuardDecision({ path: '/plm', meta: { requiredFeature: 'plm' } }, buildRouteGuardContext(denyFeature)))
        .toEqual({ action: 'redirect', target: '/HOME-LAZY' })
    })
  })

  // ---------------------------------------------------------------------------
  // GATE ALIGNMENT PIN (2026-09-10) — nav predicate == route gate == workbench predicate.
  //
  // WHAT WENT WRONG BEFORE. Three surfaces answered the same question and only two of them agreed.
  // The nav link (`App.vue`) and the route guard both ran `useAuth().hasPermission`, which EXPANDS
  // (`stock-prep:*` and `*:*` satisfy `stock-prep:read`, `:write` implies `:read`, `users:write`
  // counts as admin); everything INSIDE the page ran `satisfiesStockPrepAccess`, which matches
  // LITERALLY, exactly as the server does. The gap was documented rather than closed
  // (`stockPrepPermissionMatrix.spec.ts` F-03 carried four annotated rows for it) and it failed both
  // ways at once: three principals reached a page whose every panel refused them, and a bare
  // `integration:admin` — a platform admin to the server AND to every predicate in
  // `workbenchAccess.ts` — was redirected away from a page it may use in full.
  //
  // WHAT THIS PINS. ONE verdict per principal, read three different ways: the nav predicate, the
  // REAL `/stock-prep` route meta driven through the REAL guard adapter, and the workbench-internal
  // predicate. They must be EQUAL, not merely each individually plausible. Reverting
  // `buildRouteGuardContext` to `deps.auth.hasPermission` reddens this.
  //
  // WHAT IT DOES *NOT* PIN, said plainly because an earlier draft of this comment claimed it did:
  // reverting `App.vue` to the expanding probe does NOT redden this block. Nothing here mounts the
  // shell — `canReachStockPrepWorkbench` is called directly — so a nav link wired to a different
  // predicate would still leave every assertion below green. The pin for THAT is F-07 in
  // `stockPrepPermissionMatrix.spec.ts`, which reads `App.vue`'s source, and it is where a mutation
  // probe of that revert actually lands.
  //
  // The app-wide probe handed to the adapter below is deliberately EXTREME — `() => true` in one
  // half, `() => false` in the other — because that is what makes the assertion mean anything: the
  // verdict has to come from the PRINCIPAL, not from the probe. A wrapper that quietly delegated
  // would answer 'allow' for everyone in the first half and 'redirect' for everyone in the second.
  // ---------------------------------------------------------------------------
  describe('gate alignment: nav, route and workbench answer with ONE predicate', () => {
    interface Subject {
      name: string
      roles: string[]
      permissions: string[]
      /** The single verdict all three surfaces must reach. */
      reachable: boolean
    }

    const SUBJECTS: Subject[] = [
      { name: 'plain read holder', roles: [], permissions: ['stock-prep:read'], reachable: true },
      { name: 'operator (read + operate)', roles: [], permissions: ['stock-prep:read', 'stock-prep:operate'], reachable: true },
      // `stock-prep:admin` WITHOUT an explicit `:read`. The server's ladder answers read from it, so
      // all three surfaces must — this row is why the nav gate cannot be a literal `includes`.
      { name: 'workbench admin only (stock-prep:admin, no explicit read)', roles: [], permissions: ['stock-prep:admin'], reachable: true },
      { name: 'platform admin (admin role + integration:admin)', roles: ['admin'], permissions: ['integration:admin'], reachable: true },
      // THE ROW THAT WAS BROKEN IN THE DANGEROUS DIRECTION: permitted everywhere inside, hidden by
      // the shell. `integration:admin` is half of PLATFORM_ADMIN_PERMISSIONS, and `hasPermission`
      // derives nothing at all from it.
      { name: 'bare integration:admin (no admin role)', roles: [], permissions: ['integration:admin'], reachable: true },
      { name: 'no codes at all', roles: [], permissions: [], reachable: false },
      // THE THREE EXPANSION ROWS, now strictly narrower. Each was admitted by the shell and refused
      // by the server, so each used to land on a page with nothing on it.
      { name: 'stock-prep:* wildcard', roles: [], permissions: ['stock-prep:*'], reachable: false },
      { name: '*:* without the admin role', roles: [], permissions: ['*:*'], reachable: false },
      { name: 'stock-prep:write holder', roles: [], permissions: ['stock-prep:write'], reachable: false },
      // `users:write` is what makes `useAuth().getAccessSnapshot().isAdmin` true, and isAdmin
      // short-circuits `hasPermission` to true for EVERY code. The server has no such rule.
      { name: 'users:write (isAdmin to the shell, nobody to the server)', roles: [], permissions: ['users:write'], reachable: false },
      { name: 'integration:write holder (the pre-O2 gate)', roles: [], permissions: ['integration:write'], reachable: false },
    ]

    /** The permission list the REAL route declares, read out of appRoutes.ts source (see above). */
    function declaredRoutePermissions(): string[] {
      const block = routeBlockByPath('/stock-prep')
      expect(block, '/stock-prep must be registered').toBeTruthy()
      const match = /permissions:\s*\[([^\]]*)\]/.exec(block as string)
      expect(match, '/stock-prep must declare meta.permissions').toBeTruthy()
      return Array.from((match as RegExpExecArray)[1].matchAll(/'([^']+)'/g)).map((m) => m[1])
    }

    function guardAllows(subject: Subject, appWideProbe: (permission: string) => boolean): boolean {
      const decision = resolveRouteGuardDecision(
        buildRouteGuardInput({ path: '/stock-prep', meta: { requiresAuth: true, permissions: declaredRoutePermissions() } }),
        buildRouteGuardContext({
          auth: {
            hasPermission: appWideProbe,
            getAccessSnapshot: () => ({ roles: subject.roles, permissions: subject.permissions }),
          },
          flags: {
            hasFeature: () => true,
            isAttendanceFocused: () => false,
            isPlmWorkbenchFocused: () => false,
            resolveHomePath: () => '/HOME',
          },
        }),
      )
      return decision.action === 'allow'
    }

    it('the route meta still declares exactly the workbench read code', () => {
      expect(declaredRoutePermissions()).toEqual([STOCK_PREP_ROUTE_PERMISSION])
      expect(STOCK_PREP_ROUTE_PERMISSION).toBe('stock-prep:read')
    })

    it('nav predicate, route gate and workbench predicate give ONE answer per principal', () => {
      for (const subject of SUBJECTS) {
        const snapshot = { roles: subject.roles, permissions: subject.permissions }

        const nav = canReachStockPrepWorkbench(snapshot)
        const workbench = satisfiesStockPrepAccess(snapshot, STOCK_PREP_ROUTE_PERMISSION)
        const routeUnderPermissiveProbe = guardAllows(subject, () => true)
        const routeUnderDenyingProbe = guardAllows(subject, () => false)

        expect(nav, `${subject.name}: nav predicate`).toBe(subject.reachable)
        expect(workbench, `${subject.name}: workbench predicate`).toBe(subject.reachable)
        expect(routeUnderPermissiveProbe, `${subject.name}: route gate (permissive app-wide probe)`).toBe(subject.reachable)
        expect(routeUnderDenyingProbe, `${subject.name}: route gate (denying app-wide probe)`).toBe(subject.reachable)
        // Stated as an equality as well: "all three happen to be right" and "all three are the same
        // predicate" are different properties, and only the second one cannot drift.
        expect(
          [nav, workbench, routeUnderPermissiveProbe, routeUnderDenyingProbe],
          `${subject.name}: one verdict, three surfaces`,
        ).toEqual([subject.reachable, subject.reachable, subject.reachable, subject.reachable])
      }
    })

    it('the probe answers the three stock-prep codes from the principal and delegates everything else', () => {
      const held = { roles: [] as string[], permissions: ['stock-prep:read'] }
      const empty = { roles: [] as string[], permissions: [] as string[] }

      // A probe that says yes to everything cannot grant a stock-prep code...
      const yesProbe = buildStockPrepAwarePermissionProbe(() => true, () => empty)
      for (const code of STOCK_PREP_PERMISSION_CODES) {
        expect(yesProbe(code), `${code} must not come from the app-wide probe`).toBe(false)
      }
      // ...and a probe that says no to everything cannot withhold one.
      const noProbe = buildStockPrepAwarePermissionProbe(() => false, () => held)
      expect(noProbe(STOCK_PREP_ROUTE_PERMISSION)).toBe(true)

      // Everything that is NOT a stock-prep code still goes to the app-wide probe, unchanged.
      const seen: string[] = []
      const delegating = buildStockPrepAwarePermissionProbe(
        (permission) => { seen.push(permission); return permission === 'integration:write' },
        () => empty,
      )
      expect(delegating('integration:write')).toBe(true)
      expect(delegating('approvals:read')).toBe(false)
      expect(seen).toEqual(['integration:write', 'approvals:read'])
      expect(seen.some((permission) => STOCK_PREP_PERMISSION_CODES.includes(permission))).toBe(false)
    })

    it('a snapshot that cannot be read fails CLOSED — it never falls back to the wider probe', () => {
      const probe = buildStockPrepAwarePermissionProbe(() => true, () => { throw new Error('no principal') })
      for (const code of STOCK_PREP_PERMISSION_CODES) {
        expect(probe(code)).toBe(false)
      }
      // The non-stock-prep half is untouched by the throwing snapshot getter.
      expect(probe('integration:write')).toBe(true)
    })
  })

  // Thin delegation pin: main.ts must DELEGATE to the policy as DIRECT statements of the guard's
  // try block — `const decision = resolveRouteGuardDecision(...)` followed by the redirect
  // if-statement whose branch is exactly `return next(decision.target)`. Decision logic must not be
  // re-inlined (negative token pins). Dead-branch wrapping breaks the direct-statement requirement.
  it('main.ts delegates guard decisions to guardPolicy (direct statements; no inlined decision logic)', async () => {
    const ts = (await import('typescript')).default
    type TsNode = import('typescript').Node
    const MAIN = readFileSync(join(__dirname, '../src/main.ts'), 'utf8')
    expect(MAIN).not.toContain('allowedPrefixes')
    expect(MAIN).not.toContain('isRoutePermitted(')
    expect(MAIN).not.toContain('hasPermission:')
    expect(MAIN).toContain("import { buildRouteGuardContext, buildRouteGuardInput, resolveRouteGuardDecision } from './router/guardPolicy'")

    const source = ts.createSourceFile('main.ts', MAIN, ts.ScriptTarget.ES2022, true)
    let guardBody: import('typescript').Block | null = null
    const findGuard = (node: TsNode): void => {
      if (
        guardBody === null &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'beforeEach' &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'router' &&
        node.arguments.length >= 1 &&
        ts.isArrowFunction(node.arguments[0]) &&
        ts.isBlock((node.arguments[0] as import('typescript').ArrowFunction).body)
      ) {
        guardBody = (node.arguments[0] as import('typescript').ArrowFunction).body as import('typescript').Block
        return
      }
      ts.forEachChild(node, findGuard)
    }
    findGuard(source)
    expect(guardBody, 'router.beforeEach(arrow with block body) must exist').not.toBeNull()

    // The try statement is a DIRECT statement of the guard body; the delegation pair must be DIRECT
    // statements of its try block.
    const tryStmt = guardBody!.statements.find((st) => ts.isTryStatement(st)) as
      | import('typescript').TryStatement
      | undefined
    expect(tryStmt, 'the guard must contain its try/catch as a direct statement').toBeTruthy()
    const stmts = tryStmt!.tryBlock.statements

    const declIdx = stmts.findIndex(
      (st) =>
        ts.isVariableStatement(st) &&
        st.declarationList.declarations.some(
          (d) =>
            ts.isIdentifier(d.name) &&
            d.name.text === 'decision' &&
            !!d.initializer &&
            ts.isCallExpression(d.initializer) &&
            ts.isIdentifier(d.initializer.expression) &&
            d.initializer.expression.text === 'resolveRouteGuardDecision' &&
            // Round-13/14: BOTH arguments must be executable adapter calls — inline objects (where
            // hasPermission: () => true or meta: {} could hide) are not accepted shapes.
            d.initializer.arguments.length === 2 &&
            ts.isCallExpression(d.initializer.arguments[0]) &&
            ts.isIdentifier((d.initializer.arguments[0] as import('typescript').CallExpression).expression) &&
            ((d.initializer.arguments[0] as import('typescript').CallExpression).expression as import('typescript').Identifier).text === 'buildRouteGuardInput' &&
            // Round-15 (M22): the input adapter must receive EXACTLY the identifier `to` — a
            // synthesized object ({ path: to.path, meta: {} }) is not an accepted argument.
            (d.initializer.arguments[0] as import('typescript').CallExpression).arguments.length === 1 &&
            ts.isIdentifier((d.initializer.arguments[0] as import('typescript').CallExpression).arguments[0]) &&
            ((d.initializer.arguments[0] as import('typescript').CallExpression).arguments[0] as import('typescript').Identifier).text === 'to' &&
            ts.isCallExpression(d.initializer.arguments[1]) &&
            ts.isIdentifier((d.initializer.arguments[1] as import('typescript').CallExpression).expression) &&
            ((d.initializer.arguments[1] as import('typescript').CallExpression).expression as import('typescript').Identifier).text === 'buildRouteGuardContext' &&
            // Round-15 (M23): the ctx adapter must receive EXACTLY { auth, flags } — two shorthand
            // properties, no spread, no extras, no substitute expressions (where an overriding
            // flags object with hasFeature: () => true could hide).
            (() => {
              const ctxArgs = (d.initializer!.arguments[1] as import('typescript').CallExpression).arguments
              if (ctxArgs.length !== 1 || !ts.isObjectLiteralExpression(ctxArgs[0])) return false
              const props = (ctxArgs[0] as import('typescript').ObjectLiteralExpression).properties
              return (
                props.length === 2 &&
                props.every((pr) => ts.isShorthandPropertyAssignment(pr)) &&
                (props[0] as import('typescript').ShorthandPropertyAssignment).name.text === 'auth' &&
                (props[1] as import('typescript').ShorthandPropertyAssignment).name.text === 'flags'
              )
            })(),
        ),
    )
    expect(declIdx, 'const decision = resolveRouteGuardDecision(...) must be a DIRECT try-block statement').toBeGreaterThan(-1)

    const redirectIdx = stmts.findIndex((st) => {
      if (!ts.isIfStatement(st)) return false
      // Round-13: the CONDITION must be exactly decision.action === 'redirect' — if (false) around
      // the same branch body previously passed.
      const cond = st.expression
      const condOk =
        ts.isBinaryExpression(cond) &&
        cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(cond.left) &&
        cond.left.name.text === 'action' &&
        ts.isIdentifier(cond.left.expression) &&
        cond.left.expression.text === 'decision' &&
        ts.isStringLiteral(cond.right) &&
        cond.right.text === 'redirect'
      if (!condOk) return false
      const thenSt = st.thenStatement
      const single = ts.isBlock(thenSt)
        ? thenSt.statements.length === 1
          ? thenSt.statements[0]
          : null
        : thenSt
      return (
        !!single &&
        ts.isReturnStatement(single) &&
        !!single.expression &&
        ts.isCallExpression(single.expression) &&
        ts.isIdentifier(single.expression.expression) &&
        single.expression.expression.text === 'next' &&
        single.expression.arguments.length === 1 &&
        ts.isPropertyAccessExpression(single.expression.arguments[0]) &&
        single.expression.arguments[0].name.text === 'target' &&
        ts.isIdentifier(single.expression.arguments[0].expression) &&
        single.expression.arguments[0].expression.text === 'decision'
      )
    })
    expect(redirectIdx, 'if (…) { return next(decision.target) } must be a DIRECT try-block statement').toBeGreaterThan(declIdx)
  })

})

describe('StockPreparationWorkspace shell', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    // Restored per test: the operator-tier case below narrows it, and a leaked narrow actor would
    // silently turn every later legacy-tab assertion into an assertion about an empty page.
    h.permissions = ['integration:admin', 'stock-prep:read']
    h.route = { path: '/stock-prep', fullPath: '/stock-prep', meta: {}, query: {} }
    localStorage.removeItem('tenantId')
    localStorage.removeItem('workspaceId')
    h.apiFetch.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    localStorage.removeItem('tenantId')
    localStorage.removeItem('workspaceId')
    h.apiFetch.mockReset()
    vi.clearAllMocks()
  })

  async function mountShell(): Promise<HTMLDivElement> {
    app = createApp(StockPreparationWorkspace as Component)
    provideRouterDouble(app)
    app.mount(container!)
    await flushUi()
    return container!
  }

  async function mountRouted(query: LocationQueryRaw, previous?: LocationQueryRaw) {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/stock-prep', component: StockPreparationWorkspace },
        { path: '/elsewhere', component: { render: () => null } },
      ],
    })
    if (previous) await router.push({ path: '/stock-prep', query: previous })
    await router.push({ path: '/stock-prep', query })
    vi.spyOn(router, 'replace')
    app = createApp(RouterView).use(router)
    app.mount(container!)
    await flushUi()
    return { root: container!, router }
  }

  async function historyStep(router: Router, direction: 'back' | 'forward') {
    await new Promise<void>((resolve) => {
      const stop = router.afterEach(() => {
        stop()
        resolve()
      })
      router[direction]()
    })
    await nextTick()
  }

  describe('物料变更规则 under 部署与接入', () => {
    const tab = '[data-testid="stock-prep-tab-material-rules"]'
    const usage = '[data-testid="stock-prep-material-change-rules-usage"]'
    const opener = '[data-testid="stock-prep-material-rules-open"]'
    const switcher = '[data-testid="stock-prep-material-rules-switch"]'
    const unavailable = '[data-testid="stock-prep-material-rules-unavailable"]'
    const registration = { projectNo: 'SYN/101', sheetId: 'sheet-one', status: 'active' }
    const target = { ...registration, may: { create: false, archive: false, restore: false } }
    const ok = (data: unknown) => Response.json({ ok: true, data })
    const targetPath = '/projects/SYN%2F101/target'
    const rulesPath = targetPath + '/material-change-rules'
    const usagePath = '/material-change-rules/usage'
    const plansPath = '/material-change-rules/plans'
    const used = { projectNo: registration.projectNo, sheetId: registration.sheetId, status: 'active', shared: false,
      readable: true, version: 0, plan: { name: '标准设备', preset: 'std', adjusted: false }, copies: [] as string[] }
    const usageRows = (root: HTMLElement) => [...root.querySelectorAll('[data-testid="stock-prep-material-rules-row"]')]
      .map(row => [...row.children].map(cell => [...cell.childNodes].filter(node => node.nodeType !== Node.COMMENT_NODE).map(node => node.textContent?.trim()).filter(Boolean).join('|')))
    const directory = (items: Array<{ projectNo: string; sheetId: string | null; status: string }> = [registration]) =>
      ok({ items, count: items.length, limit: 200 })
    let reads: string[]
    let maySet: boolean
    let listed: unknown[]
    const sharedPlan = { id: 'srp_00000000-0000-4000-8000-000000000001', version: 1, status: 'active',
      plan: { ...defaultPlan('custom'), name: '公共检修规则' }, updatedAt: null }
    beforeEach(() => {
      reads = []
      maySet = false
      listed = [used]
      h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
      h.route.query = { tab: 'material-rules', projectNo: registration.projectNo }
      h.apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
        const path = url.split('?')[0].replace('/api/integration/stock-preparation', '')
        reads.push((options?.method ?? 'GET') + ' ' + path)
        if (path === '/project-targets') return directory()
        if (path === targetPath) return ok(target)
        if (path === usagePath) return ok({ count: listed.length, items: listed })
        if (path === plansPath) return ok({ count: 1, limit: 100, items: [sharedPlan], may: { set: maySet } })
        if (path === rulesPath) return ok({ ...registration, targetId: 'registration-one', version: 2,
          may: { set: maySet }, rules: { active: defaultPlan('std'), saved: [] } })
        return Response.json({ ok: false }, { status: 404 })
      })
    })

    it('restores an exact project link, verifies its reverse binding and observes read-only rules', async () => {
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-rail-group-deploy"]')?.querySelector(tab)?.textContent).toContain('物料变更规则')
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('material-rules')
      await vi.dynamicImportSettled()
      await vi.waitFor(() => expect(root.textContent).toContain('订单方案 v2'))
      expect(root.querySelector('[data-testid="stock-prep-project-material-change-rules-set"]')).toBeNull()
      expect(reads).toEqual(['GET ' + targetPath, 'GET /project-targets', 'GET ' + rulesPath])
    })

    it('uses the project whose summary is open on the list instead of a stale board number, and clears old filters', async () => {
      h.route.query = { tab: 'project-query', sel: registration.projectNo, q: 'syn', projectNo: 'OLD', projectId: 'old-handle' }
      const root = await mountShell()
      root.querySelector<HTMLButtonElement>(tab)!.click()
      await vi.waitFor(() => expect(root.textContent).toContain('订单方案 v2'))
      expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'material-rules', projectNo: registration.projectNo } })
      expect(reads.filter(call => call.endsWith('/material-change-rules'))).toEqual(['GET ' + rulesPath])
    })

    it('opens the list, not one project’s editor, from the menu while a project is open', async () => {
      h.route.query = { projectNo: registration.projectNo }
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('project-board')
      root.querySelector<HTMLButtonElement>(tab)!.click()
      await waitForSelector(root, usage)
      expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'material-rules' } })
      expect(reads).not.toContain('GET ' + rulesPath)
    })

    it('lists which plan each sheet uses and offers the editor only for its own active registration', async () => {
      maySet = true
      h.permissions = ['stock-prep:admin']
      h.route.query = { tab: 'material-rules', projectNo: ['OLD', 'OTHER'] }
      const workshop = { ...used, version: 3, plan: { name: '车间规则', preset: 'custom', adjusted: false } }
      listed = [used,
        { ...workshop, projectNo: 'SYN-COPY', sheetId: 'copy', copies: ['车间规则', '检修规则'] },
        { ...used, projectNo: 'ARCHIVE', sheetId: 'archive', status: 'archived', version: 1 },
        { ...workshop, projectNo: 'SHARED', sheetId: 'duplicate', shared: true },
        { ...used, projectNo: 'DAMAGED', sheetId: 'damaged', readable: false, version: null, plan: null },
        { ...used, projectNo: 'EMPTY', sheetId: null },
        { ...used, projectNo: 'CHANGED', sheetId: 'changed', version: 4, plan: { ...used.plan, adjusted: true } },
        { ...workshop, projectNo: 'CHANGED-COPY', sheetId: 'changed-copy', plan: { ...workshop.plan, adjusted: true } },
      ]
      const root = await mountShell()
      const list = await waitForSelector(root, usage)
      expect(list.textContent).toContain('每张备料表各存一份规则')
      expect(usageRows(root)).toEqual([
        [registration.projectNo, '标准设备（默认）', '本表自有方案', '使用中', '修改规则'],
        ['SYN-COPY', '车间规则|基于非标设备|本表另存的方案 · 检修规则', '本表自有方案', '使用中', '修改规则'],
        ['ARCHIVE', '标准设备', '本表自有方案', '已归档', '已归档，只读'],
        ['SHARED', '车间规则|基于非标设备', '本表自有方案', '使用中', '多个项目登记了同一张表，不能按项目修改'],
        ['DAMAGED', '无法读取', '未知', '使用中', '规则内容无法读取，不能修改'],
        ['EMPTY', '标准设备（默认）', '本表自有方案', '使用中', '项目登记不完整，不能修改'],
        ['CHANGED', '标准设备（已调整）', '本表自有方案', '使用中', '修改规则'],
        ['CHANGED-COPY', '车间规则|基于非标设备（已调整）', '本表自有方案', '使用中', '修改规则'],
      ])
      expect(root.querySelectorAll(opener)).toHaveLength(4)
      expect(reads.filter(call => /project-targets|material-change-rules/.test(call))).toEqual(['GET ' + usagePath, 'GET ' + plansPath])

      const search = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-material-rules-search"]')!
      const plan = root.querySelector<HTMLSelectElement>('[data-testid="stock-prep-material-rules-plan"]')!
      expect([...plan.options].map(option => option.text)).toEqual(['全部方案', '标准设备', '车间规则'])
      const filter = async (text: string, name: string) => {
        search.value = text
        search.dispatchEvent(new Event('input'))
        plan.value = name
        plan.dispatchEvent(new Event('change'))
        await nextTick()
        return usageRows(root).map(row => row[0])
      }
      expect(await filter(' syn', '')).toEqual([registration.projectNo, 'SYN-COPY'])
      expect(await filter('', '车间规则')).toEqual(['SYN-COPY', 'SHARED', 'CHANGED-COPY'])
      expect(await filter('archive', '车间规则')).toEqual([])
      expect(root.textContent).toContain('没有符合条件的备料表')
      await filter('', '')

      root.querySelector<HTMLButtonElement>(opener)!.click()
      await vi.waitFor(() => expect(root.textContent).toContain('订单方案 v2'))
      expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'material-rules', projectNo: registration.projectNo } })
      root.querySelector<HTMLButtonElement>(switcher)!.click()
      await waitForSelector(root, usage)
      expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'material-rules' } })
      expect(reads.slice(-2)).toEqual(['GET ' + usagePath, 'GET ' + plansPath])
    })

    it('offers someone without the administrator tier a view, not an edit, and says when the list cannot be read', async () => {
      h.route.query = { tab: 'material-rules' }
      h.apiFetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 503 }))
      const root = await mountShell()
      const notice = await waitForSelector(root, unavailable)
      expect(notice.textContent).toContain('暂时无法读取规则清单')
      notice.querySelector('button')!.click()
      await waitForSelector(root, usage)
      expect(usageRows(root).map(row => row.at(-1))).toEqual(['查看规则'])
    })

    it.each([{ status: 'archived' }, { status: 'absent' }, { sheetId: null }, { projectNo: 'OTHER' }])(
      'fails closed before reading rules for a mismatched target %j', async override => {
        h.apiFetch.mockResolvedValueOnce(ok({ ...target, ...override }))
        const root = await mountShell()
        await waitForSelector(root, unavailable)
        expect(h.apiFetch).toHaveBeenCalledOnce()
        expect(root.querySelector('[data-testid="material-rules-settings"]')).toBeNull()
      })

    it('does not follow a changed registration after selection', async () => {
      h.route.query = { tab: 'material-rules' }
      const root = await mountShell()
      const open = await waitForSelector(root, opener) as HTMLButtonElement
      h.apiFetch.mockResolvedValueOnce(ok({ ...target, sheetId: 'replacement' }))
      open.click()
      await waitForSelector(root, unavailable)
      // The two lists, then the target. The rules are never read.
      expect(h.apiFetch).toHaveBeenCalledTimes(3)
    })

    it('keeps unsaved edits on cancelled project or tab switches', async () => {
      maySet = true
      const root = await mountShell()
      const quantity = '[data-testid="stock-prep-rule-quantity_increase"]'
      const input = await waitForSelector(root, quantity) as HTMLSelectElement
      expect(input.value).not.toBe('choose')
      input.value = 'choose'
      input.dispatchEvent(new Event('change'))
      await nextTick()
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        root.querySelector<HTMLButtonElement>(switcher)!.click()
        root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-refresh-queue"]')!.click()
        await nextTick()
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(root.querySelector<HTMLSelectElement>(quantity)?.value).toBe('choose')
        expect(h.router.replace).not.toHaveBeenCalled()
        confirm.mockReturnValue(true)
        root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-help"]')!.click()
        await nextTick()
        expect(h.router.replace).toHaveBeenLastCalledWith({ query: { projectNo: registration.projectNo, tab: 'help' } })
        expect(root.querySelector('[data-testid="material-rules-settings"]')).toBeNull()
      } finally { confirm.mockRestore() }
    })

    it('guards the application link and restores the project rules on Back', async () => {
      maySet = true
      const query = { tab: 'material-rules', projectNo: registration.projectNo }
      const { root, router } = await mountRouted(query)
      const quantity = '[data-testid="stock-prep-rule-quantity_increase"]'
      const input = await waitForSelector(root, quantity) as HTMLSelectElement
      input.value = 'choose'
      input.dispatchEvent(new Event('change'))
      await nextTick()
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        await router.push('/stock-prep')
        expect(router.currentRoute.value.query).toEqual(query)
        expect(root.querySelector(quantity)).toBe(input)
        expect(input.value).toBe('choose')
        confirm.mockReturnValue(true)
        await router.push('/stock-prep')
        expect(router.currentRoute.value.fullPath).toBe('/stock-prep')
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
        expect(root.querySelector('[data-testid="stock-prep-tab-project-board"]')).toBeNull()
        expect(router.replace).not.toHaveBeenCalled()
        await historyStep(router, 'back')
        expect(router.currentRoute.value.query).toEqual(query)
        expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('material-rules')
        expect((await waitForSelector(root, quantity) as HTMLSelectElement).value).not.toBe('choose')
        await historyStep(router, 'forward')
        expect(router.currentRoute.value.fullPath).toBe('/stock-prep')
        expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
        expect(confirm).toHaveBeenCalledTimes(2)
      } finally { confirm.mockRestore() }
    })

    it('asks once before a menu click or an opened sheet drops an unsaved shared plan', async () => {
      maySet = true
      h.permissions = ['stock-prep:admin']
      h.route.query = { tab: 'material-rules' }
      const root = await mountShell()
      const name = '[data-testid="stock-prep-rule-plan-name"]'
      ;(await waitForSelector(root, '[data-testid="stock-prep-rule-plan-edit"]') as HTMLButtonElement).click()
      const input = await waitForSelector(root, name) as HTMLInputElement
      input.value = '公共检修规则二'
      input.dispatchEvent(new Event('input'))
      await waitForSelector(root, opener)
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-refresh-queue"]')!.click()
        root.querySelector<HTMLButtonElement>(opener)!.click()
        await nextTick()
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(root.querySelector(name)).toBe(input)
        expect(input.value).toBe('公共检修规则二')
        expect(h.router.replace).not.toHaveBeenCalled()
        confirm.mockReturnValue(true)
        root.querySelector<HTMLButtonElement>(opener)!.click()
        await flushUi()
        expect(confirm).toHaveBeenCalledTimes(3)
        expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'material-rules', projectNo: registration.projectNo } })
        expect(root.querySelector(name)).toBeNull()
        expect(reads.some(call => call.startsWith('POST'))).toBe(false)
      } finally { confirm.mockRestore() }
    })

    describe('opened inside the project page', () => {
      const quantity = '[data-testid="stock-prep-rule-quantity_increase"]'
      const active = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')

      beforeEach(() => {
        maySet = true
        h.route.query = { projectNo: registration.projectNo }
      })

      async function editInProject(root: HTMLElement): Promise<void> {
        ;(await waitForSelector(root, '[data-testid="stock-prep-project-material-rules-toggle"]') as HTMLButtonElement).click()
        const input = await waitForSelector(root, quantity) as HTMLSelectElement
        input.value = 'choose'
        input.dispatchEvent(new Event('change'))
        await nextTick()
      }

      it('asks once before a menu click drops unsaved rules, and stays when declined', async () => {
        const root = await mountShell()
        await editInProject(root)
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
        try {
          root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-refresh-queue"]')!.click()
          root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-home"]')!.click()
          await nextTick()
          expect(confirm).toHaveBeenCalledTimes(2)
          expect(active(root)).toBe('project-board')
          expect(root.querySelector<HTMLSelectElement>(quantity)?.value).toBe('choose')
          expect(h.router.replace).not.toHaveBeenCalled()
          confirm.mockReturnValue(true)
          root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-home"]')!.click()
          await flushUi()
          expect(confirm).toHaveBeenCalledTimes(3)
          expect(active(root)).toBe('home')
          expect(root.querySelector(quantity)).toBeNull()
        } finally { confirm.mockRestore() }
      })

      it('holds browser Back and the page leave the same way, and follows an agreed Back to the other project', async () => {
        const { root, router } = await mountRouted({ projectNo: registration.projectNo }, { projectNo: 'SYN-OTHER' })
        await editInProject(root)
        const input = root.querySelector(quantity)
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
        try {
          const query = { projectNo: registration.projectNo, tab: 'project-board' }
          await router.replace({ query })
          expect(router.currentRoute.value.query).toEqual(query)
          expect(confirm).not.toHaveBeenCalled()
          await historyStep(router, 'back')
          await router.push('/stock-prep')
          await router.push({ query: { bomReview: 'syn-review' } })
          await router.push('/elsewhere')
          expect(confirm).toHaveBeenCalledTimes(4)
          expect(router.currentRoute.value.query).toEqual(query)
          expect(root.querySelector(quantity)).toBe(input)
          confirm.mockReturnValue(true)
          await historyStep(router, 'back')
          expect(router.currentRoute.value.query).toEqual({ projectNo: 'SYN-OTHER' })
          expect(confirm).toHaveBeenCalledTimes(5)
          expect(root.querySelector(quantity)).toBeNull()
          await vi.waitFor(() => expect(reads).toContain('GET /projects/SYN-OTHER/board'))
        } finally { confirm.mockRestore() }
      })
    })

    it('withdraws an in-flight rule lookup when the workspace changes', async () => {
      let finish!: (response: Response) => void
      h.apiFetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      const root = await mountShell()
      localStorage.setItem('workspaceId', 'different-workspace')
      window.dispatchEvent(new Event('storage'))
      finish(ok(target))
      await flushUi()
      expect(root.querySelector('[data-testid="stock-prep-material-rules-view"]')).toBeNull()
      expect(h.apiFetch).toHaveBeenCalledOnce()
    })

    it('refuses a deep link without the pull tier', async () => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      h.route.query = { tab: 'material-rules' }
      const root = await mountShell()
      expect(root.querySelector(tab)).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-material-rules-view"]')).toBeNull()
      expect(reads.some(path => path.includes('/material-change-rules'))).toBe(false)
    })
  })

  async function mountShellOnTheQueue(): Promise<HTMLDivElement> {
    const root = await mountShell()
    const tab = root.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]') as HTMLButtonElement | null
    expect(tab, '数据冲突确认 must still be a tab this actor can open').not.toBeNull()
    tab!.click()
    await flushUi()
    return root
  }

  it('renders the tablist with the confirmation queue plus every legacy MVP tab (platform admin)', async () => {
    const root = await mountShell()
    const tablist = root.querySelector('[data-testid="stock-prep-tabs"]')
    expect(tablist).not.toBeNull()
    expect(tablist!.getAttribute('role')).toBe('tablist')
    for (const key of VIEW_KEYS) {
      expect(root.querySelector(`[data-testid="stock-prep-tab-${key}"]`)).not.toBeNull()
    }
    expect(root.querySelector('[data-testid="stock-prep-tab-project-board"]'), 'no project is open').toBeNull()
    // P1-1 (设计稿 §2.2, D3=A): 8 -> 9 -> 14 -> 15. 14 was PR #5555's alignment, not a new tab:
    // this actor holds a bare `integration:admin`, which the SERVER has always counted as a platform
    // admin (`PLATFORM_ADMIN_PERMISSIONS`) while the browser's `hasPermission` did not.
    // `workbenchAccess.ts` now uses the server's own literal ladder over the auth SNAPSHOT, so this
    // principal is a platform admin here too and sees the whole rail. 14 -> 15 IS a new tab: P2-1's
    // 项目查询, in 【工作】 after 项目备料 — 4 【工作】 + 3 【部署与接入】 + 7 深度工具 (folded, still
    // rendered) + 1 【帮助】. 15 -> 16 is 备料分批拉取第一期 step 4 PR-7's 物料变更确认 (R-62 ①), the last item of
    // 【工作】: PULL tier, which a platform admin satisfies through the ladder. 16 -> 13 is the owner's
    // 2026-10-27 ruling 「不用就去掉」: 旧「仪表盘」, 旧「备料行」 and 旧「异常队列」 left 深度工具.
    // 14 -> 13: 项目备料 is listed only while a project is open.
    // 13 -> 12: 项目查询 was merged into 项目列表 (2026-12-25).
    // 12 -> 10: 「物料映射确认」 and 「单位换算确认」 were retired on 2026-12-24.
    expect(root.querySelectorAll('[data-testid^="stock-prep-tab-"]').length).toBe(11)
  })

  // O2 / R-11: the operator tier. The tab strip is itself a control surface, so a tab whose panel
  // would 403 on every action must not be there — otherwise the page hands a customer operator seven
  // tabs of dead controls, which is the "visible but not actionable" failure in its purest form.
  it('shows a read-only operator the queue, shortage and help while hiding every legacy MVP tab', async () => {
    h.permissions = ['stock-prep:read']
    const root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-tab-shortage"]')).not.toBeNull()
    for (const key of LEGACY_MVP_VIEW_KEYS) {
      expect(root.querySelector(`[data-testid="stock-prep-tab-${key}"]`), `${key} must be hidden`).toBeNull()
    }
    // The read holder keeps the queue and 【帮助】, and can open 物料缺口. It is still refused
    // 今天要处理 / 项目备料 (operate tier) and the whole 【部署与接入】 group.
    expect(root.querySelector('[data-testid="stock-prep-tab-home"]'), '项目列表 is operate-tier').toBeNull()
    expect(root.querySelectorAll('[data-testid^="stock-prep-tab-"]').length).toBe(3)
    expect(root.querySelector('[data-testid="stock-prep-tab-help"]')).not.toBeNull()
    // ...and the panel really is the confirmation queue, not a legacy panel wearing its title.
    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('confirmation-queue')
    expect(root.querySelector('[data-testid="stock-prep-confirmation-queue"]')).not.toBeNull()
  })

  // §14 (multitable-application-model-20260830.md) — the INSTALL tab. Gated on `stock-prep:admin`,
  // the workbench-scoped ceiling, because everything the PANEL reads (the app-catalog manifest and
  // the read-tier preflight) is answerable to that holder. The run control INSIDE it is
  // platform-admin and does its own gating (StockPreparationInstallView.spec.ts V-05).
  it('hides the install tab from an operator and shows it to a workbench admin', async () => {
    h.permissions = ['stock-prep:read']
    const operatorRoot = await mountShell()
    expect(operatorRoot.querySelector('[data-testid="stock-prep-tab-install"]')).toBeNull()

    if (app) app.unmount()
    app = null
    container!.innerHTML = ''

    h.permissions = ['stock-prep:read', 'stock-prep:admin']
    const adminRoot = await mountShell()
    expect(adminRoot.querySelector('[data-testid="stock-prep-tab-install"]')).not.toBeNull()
    // P1-1: 2 -> 5 -> 7. The workbench-admin code opens the WHOLE 【部署与接入】 group, not just the
    // install page: 部署 (the wizard, promoted off the install page's first screen) and
    // 记录与排查 (the ops panel, which shipped mounted-but-unreachable) ride exactly the same
    // `canOpenStockPrepInstallView` gate the install tab always did. Plus 数据冲突确认 and 【帮助】.
    // 5 -> 7 is PR #5555: `stock-prep:admin` satisfies read AND operate on the server's ladder, and
    // the workbench now uses that ladder rather than this file's exact-code double — so 今天要处理
    // and 项目备料 come with the code, which is what StockPreparationRail.spec.ts's own
    // `stock-prep:admin` actor (already on the real ladder) always expected.
    // The seven legacy MVP tabs stay platform-admin and did NOT come along with this code.
    // 7 -> 8 is P2-1's 项目查询: same operate tier as 今天要处理 / 项目备料, which this code satisfies.
    // 8 -> 9 is PR-7's 物料变更确认 (R-62 ①): PULL tier, which `stock-prep:admin` satisfies on the server's ladder.
    // 10 -> 9: 项目备料 is listed only while a project is open.
    // 9 -> 8: 项目查询 was merged into 项目列表 (2026-12-25).
    expect(adminRoot.querySelectorAll('[data-testid^="stock-prep-tab-"]').length).toBe(9)
    for (const key of ['home', 'shortage', 'refresh-queue', 'getting-started', 'install', 'ops', 'material-rules', 'confirmation-queue', 'help']) {
      expect(adminRoot.querySelector(`[data-testid="stock-prep-tab-${key}"]`), `${key} must be visible`).not.toBeNull()
    }
    for (const key of LEGACY_MVP_VIEW_KEYS) {
      expect(adminRoot.querySelector(`[data-testid="stock-prep-tab-${key}"]`), `${key} must stay hidden`).toBeNull()
    }
    const panel = adminRoot.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('home')
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/preflight'))).toBe(false)
  })

  it('restores the snapshot deep link and its project id on Back', async () => {
    mockStockPrepReads()
    const query = { tab: 'bom-snapshot-diff', projectId: 'proj-alpha' }
    const { root, router } = await mountRouted(query)
    const checkSnapshot = async () => {
      await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('bom-snapshot-diff')
      expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('projectId=proj-alpha'))).toBe(true)
      expect(router.currentRoute.value.query).toEqual(query)
      expect(router.replace).not.toHaveBeenCalled()
    }
    await checkSnapshot()
    await router.push('/stock-prep')
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    h.apiFetch.mockClear()
    await historyStep(router, 'back')
    await checkSnapshot()
  })

  it.each([
    { tab: 'getting-started', permissions: ['stock-prep:admin'], landing: 'home' },
    { tab: 'help', permissions: ['stock-prep:read'], landing: 'confirmation-queue' },
  ])('returns from $tab to the permitted landing and follows Back and Forward', async ({ tab, permissions, landing }) => {
    h.permissions = permissions
    answerListReads()
    const { root, router } = await mountRouted({ tab })
    const active = () => root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')
    expect(active()).toBe(tab)
    await router.push('/stock-prep')
    expect(active()).toBe(landing)
    await historyStep(router, 'back')
    expect(router.currentRoute.value.query).toEqual({ tab })
    expect(active()).toBe(tab)
    await historyStep(router, 'forward')
    expect(router.currentRoute.value.fullPath).toBe('/stock-prep')
    expect(active()).toBe(landing)
  })

  it.each([{ bomReview: 'syn-review' }, { tab: 'project-board', bomReview: 'syn-review' }])(
    'renders a BOM review instead of the project list for %j', async query => {
      h.route.query = query
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-occurrence-review"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
      expect(h.router.replace).not.toHaveBeenCalled()
    })

  describe('site default for /stock-prep', () => {
    let meta: HTMLMetaElement

    beforeEach(() => {
      meta = document.createElement('meta')
      meta.name = 'metasheet-default-home'
      meta.content = 'stock-prep'
      document.head.appendChild(meta)
      resetStockPreparationOperatorHomeDirectoryThrottle()
      answerQueueReads()
    })

    afterEach(() => {
      meta.remove()
      resetStockPreparationOperatorHomeDirectoryThrottle()
    })

    it.each([
      { actor: 'platform admin', permissions: ['integration:admin'] },
      { actor: 'workbench admin', permissions: ['stock-prep:admin'] },
      { actor: 'operator', permissions: ['stock-prep:read', 'stock-prep:operate'] },
    ])('opens the project list for the $actor without deployment preflight', async ({ permissions }) => {
      h.permissions = permissions
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
      expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
      expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/operator/projects'))).toBe(true)
      expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/preflight'))).toBe(false)
    })

    it.each([
      { query: { tab: 'confirmation-queue' }, panel: 'confirmation-queue' },
      { query: { projectNo: 'SYN-OPEN' }, panel: 'project-board' },
    ])('preserves an explicit $panel deep link for an admin', async ({ query, panel }) => {
      h.route.query = query
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe(panel)
      expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    })

    it('reloads the opened project even when the original workbench link explicitly named the list', async () => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate']
      h.route.query = { tab: 'home', keep: 'context' }
      h.apiFetch.mockImplementation((url: string) => {
        const data = url.includes('/operator/projects') ? {
          tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: 1, pendingProjectCount: 0,
          projects: [{ projectNo: 'SYN-RELOAD', projectStatus: 'active', pendingDecisionCount: 0 }],
        } : {}
        return new Response(JSON.stringify({ ok: true, data }))
      })
      resetStockPreparationOperatorHomeDirectoryThrottle()
      const root = await mountShell()
      const settings = await waitForSelector(root, '[data-project-no="SYN-RELOAD"] [data-testid="stock-prep-operator-home-card-open"]') as HTMLButtonElement
      settings.click()
      await flushUi()
      const nextRoute = h.router.replace.mock.calls.at(-1)?.[0]
      expect(nextRoute).toEqual({ query: { projectNo: 'SYN-RELOAD', keep: 'context' } })
      app?.unmount()
      h.route.query = nextRoute.query
      const refreshed = await mountShell()
      expect(refreshed.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('project-board')
      expect(refreshed.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    })

    it('keeps a read-only queue watcher out of the project directory', async () => {
      h.permissions = ['stock-prep:read']
      const root = await mountShell()
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('confirmation-queue')
      expect(root.querySelector('[data-testid="stock-prep-tab-home"]')).toBeNull()
      expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/operator/projects'))).toBe(false)
    })
  })

  it('opens the install tab and badges it as a manifest read plus an idempotent ensure', async () => {
    h.permissions = ['integration:admin', 'stock-prep:read', 'stock-prep:admin']
    // 批次标识 BI-7 (R-65): the install tab's pull-batch settings read answers the realistic switch-off 404 (C6).
    h.apiFetch.mockImplementation(async (url: string) => (String(url).includes('/pull-batch/settings')
      ? new Response(JSON.stringify({ ok: false, error: { code: 'STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED' } }), { status: 404 })
      : new Response(JSON.stringify({
        id: 'stock-preparation',
        displayName: 'BOM备料',
        permissions: [],
        objects: [],
      }), { status: 200 })))

    const root = await mountShell()
    // P1-1: 9 -> 12. The queue, the whole 【部署与接入】 group (部署 / 数据来源与体检 / 记录与排查),
    // 【帮助】, and the seven legacy MVP tabs — now folded into 深度工具 ▾ but still rendered, so
    // still counted. This actor holds no `stock-prep:operate`, so 今天要处理 and 项目备料 stay hidden.
    // 12 -> 14 (PR #5555): this actor holds `stock-prep:admin` AND a bare `integration:admin`, and
    // both satisfy operate on the server's ladder — the ladder the workbench now uses — so 今天要处理
    // and 项目备料 join the twelve. 14 -> 15 (P2-1): 项目查询 rides that same operate tier.
    // 15 -> 16 (PR-7, R-62 ①): 物料变更确认 rides the PULL tier, which both codes satisfy on the server's ladder.
    // 16 -> 13 (owner 2026-10-27, 「不用就去掉」): 旧「仪表盘」, 旧「备料行」 and 旧「异常队列」 were retired from 深度工具.
    // 14 -> 13: 项目备料 is listed only while a project is open.
    // 13 -> 12: 项目查询 was merged into 项目列表 (2026-12-25).
    // 12 -> 10: 「物料映射确认」 and 「单位换算确认」 were retired on 2026-12-24.
    expect(root.querySelectorAll('[data-testid^="stock-prep-tab-"]').length).toBe(11)
    ;(root.querySelector('[data-testid="stock-prep-tab-install"]') as HTMLButtonElement).click()
    await flushUi()

    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('install')
    expect(root.querySelector('[data-testid="stock-prep-install"]')).not.toBeNull()

    // The badge must not claim "readonly · GET": the panel's admin-only run calls the existing
    // idempotent ensure / customer-pack routes.
    const endpoint = root.querySelector('[data-testid="stock-prep-panel-endpoint"]') as HTMLElement
    expect(endpoint.textContent).toContain('/api/platform/apps/stock-preparation')
    expect(endpoint.textContent).toContain('幂等建表')
    expect(endpoint.textContent).not.toMatch(/· GET/)
  })

  it('lets the home own its title and keeps instructions and boundaries in named help', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const root = await mountShell()
    const panel = root.querySelector('[data-testid="stock-prep-panel"]')!
    expect(panel.getAttribute('data-active')).toBe('home')
    const header = root.querySelector('[data-testid="stock-prep-workbench-header"]')!
    expect(header.querySelector('h1, h2')).toBeNull()
    expect(header.querySelector('[data-testid="stock-prep-standalone-brand"]')?.textContent).toContain('MetaSheet')
    expect(header.querySelector('[data-testid="stock-prep-navigation-toggle"]')?.textContent?.trim()).toBe('项目列表')
    expect(header.querySelector('[data-testid="stock-prep-project-context"]')).toBeNull()
    expect(panel.querySelector('.stock-prep__panel-title')).toBeNull()
    expect(panel.querySelector('.stock-prep__panel-desc')).toBeNull()
    const trigger = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-workbench-help"]')!
    const dialog = root.querySelector<HTMLDialogElement>('[data-testid="stock-prep-workbench-help-dialog"]')!
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')
    expect(trigger.getAttribute('aria-controls')).toBe(dialog.id)
    expect(dialog.open).toBe(false)
    expect(dialog.querySelector('#' + dialog.getAttribute('aria-labelledby'))?.textContent).toBe('备料帮助')
    expect(dialog.querySelector('[data-testid="stock-prep-desc-home"]')?.textContent).toContain('项目号或名称')
    expect(dialog.querySelector('[data-testid="stock-prep-panel-endpoint-tech"]')?.textContent).toContain('/operator/projects')
    const boundary = dialog.querySelector('[data-testid="stock-prep-boundary"]')!
    expect(boundary.textContent).toContain('PLM 和 ERP/K3 只读')
    expect(boundary.textContent).toContain('不会自动创建 ERP 物料')
    expect(boundary.textContent).toContain('打开项目或预览不会发送数据到宜搭')
    expect(boundary.textContent).toContain('SQL')
    expect(boundary.querySelector('[data-testid="stock-prep-boundary-tech"]')?.textContent).toContain('K3 Save / Submit / Audit')
  })

  it.each([
    ['getting-started', '部署', '正式验收由随版本发布的脚本判定'],
    ['install', '数据来源与体检', '可以在多维表里改成贵司习惯的叫法'],
  ])('%s titles itself once, and its longer explanations are in the help drawer', async (tab, title, moved) => {
    h.permissions = ['stock-prep:read', 'stock-prep:admin']
    h.route.query = { tab }
    const root = await mountShell()
    const panel = root.querySelector('[data-testid="stock-prep-panel"]')!
    expect(panel.getAttribute('data-active')).toBe(tab)
    expect(Array.from(panel.querySelectorAll('h1, h2, h3')).filter((node) => node.textContent?.trim() === title)).toHaveLength(1)
    expect(panel.querySelector('.stock-prep__panel-desc')).toBeNull()
    const dialog = root.querySelector('[data-testid="stock-prep-workbench-help-dialog"]')!
    expect(dialog.querySelector('h3')?.textContent).toBe(title)
    expect(dialog.querySelector(`[data-testid="stock-prep-desc-${tab}"]`)).not.toBeNull()
    expect(dialog.querySelector('[data-testid="stock-prep-help-notes"]')?.textContent).toContain(moved)
  })

  it('looking up an error code, or moving between the two setup pages, keeps the result on screen', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:admin', 'integration:admin']
    h.route.query = { tab: 'install' }
    const checks: string[] = []
    h.apiFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('/stock-preparation/preflight')) {
        checks.push(String(url))
        return Response.json({ ok: true, data: { ready: false, blockerCount: 1, blockers: [{ code: 'SYN_MISSING', what: 'x', fix: { kind: 'env', run: 'X=1' } }] } })
      }
      return new Response('{}', { status: 500 })
    })
    const root = await mountShell()
    const dialog = root.querySelector<HTMLDialogElement>('[data-testid="stock-prep-workbench-help-dialog"]')!
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => {
      dialog.open = false
      dialog.dispatchEvent(new Event('close'))
    }
    // Nothing is pressed: the page runs the deployment check itself, once.
    const blocker = await waitForSelector(root, '[data-testid="stock-prep-install-blocker"]')

    const pointer = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-install-code-pointer-go"]')!
    pointer.focus()
    pointer.click()
    await flushUi()
    expect(dialog.open).toBe(true)
    const tables = root.querySelectorAll<HTMLDetailsElement>('[data-testid="stock-prep-code-help"]')
    expect(tables).toHaveLength(1)
    expect(dialog.contains(tables[0])).toBe(true)
    expect(tables[0].open).toBe(true)
    expect(document.activeElement).toBe(tables[0].querySelector('input'))
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('install')
    dialog.close()
    expect(document.activeElement).toBe(pointer)
    expect(root.querySelector('[data-testid="stock-prep-install-blocker"]')).toBe(blocker)

    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-getting-started"]')!.click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-getting-started-blocker"]')?.textContent).toContain('SYN_MISSING')
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-install"]')!.click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-install-blocker"]')?.textContent).toContain('SYN_MISSING')
    expect(checks).toHaveLength(1)

    // The help page carries the same table itself, so the drawer must not add a second one there.
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-help"]')!.click()
    await flushUi()
    expect(root.querySelectorAll('[data-testid="stock-prep-code-help"]')).toHaveLength(1)
  })

  it('carries the verified project label into its queue and clears it when returning home', async () => {
    h.route.query = { projectNo: 'SYN-OPEN' }
    h.apiFetch.mockImplementation(async (url: string) => {
      const path = String(url)
      const data = path.includes('/projects/SYN-OPEN/board')
        ? { tenantId: 'default', projectNo: 'SYN-OPEN', projectName: '合成测试项目', pulledRowCount: 0, activePulledRowCount: 0 }
        : path.includes('/operator/projects')
          ? { tenantId: 'default', projects: [], directoryReady: true, ledgerReady: true }
          : {}
      return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
    })
    const root = await mountShell()
    const context = () => root.querySelector('[data-testid="stock-prep-project-context"]')
    await waitForSelector(root, '[data-testid="stock-prep-project-context"] small')
    expect(context()?.querySelector('strong')?.textContent).toBe('合成测试项目')
    expect(context()?.querySelector('small')?.textContent).toBe('SYN-OPEN')
    const navigate = async (key: string) => {
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-navigation-toggle"]')!.click()
      await nextTick()
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-tab-${key}"]`)!.click()
      await flushUi()
    }
    await navigate('refresh-queue')
    expect(context()?.textContent).toContain('合成测试项目')
    await navigate('home')
    expect(context()).toBeNull()
  })

  it('returns focus after Escape, native cancellation and close without navigating or reloading the project', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.route.query = { projectNo: 'SAMPLE', projectName: 'UNTRUSTED' }
    const root = await mountShell()
    const context = root.querySelector('[data-testid="stock-prep-project-context"]')!
    expect(context.textContent).toContain('SAMPLE')
    expect(context.textContent).not.toContain('UNTRUSTED')
    const trigger = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-workbench-help"]')!
    const dialog = root.querySelector<HTMLDialogElement>('[data-testid="stock-prep-workbench-help-dialog"]')!
    const close = dialog.querySelector<HTMLButtonElement>('[data-testid="stock-prep-workbench-help-close"]')!
    // jsdom exposes the dialog element without a browser's top-layer implementation.
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => {
      dialog.open = false
      dialog.dispatchEvent(new Event('close'))
    }
    const board = root.querySelector('[data-testid="stock-prep-project-board"]')
    expect(board).not.toBeNull()
    expect(dialog.querySelector('[data-testid="stock-prep-desc-project-board"]')).not.toBeNull()
    const calls = h.apiFetch.mock.calls.length
    const replaces = h.router.replace.mock.calls.length
    for (const dismiss of [
      () => close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
      () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })),
      () => close.click(),
    ]) {
      trigger.focus()
      trigger.click()
      expect(dialog.open).toBe(true)
      expect(document.activeElement).toBe(close)
      dismiss()
      expect(dialog.open).toBe(false)
      expect(document.activeElement).toBe(trigger)
    }
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-project-board"]')).toBe(board)
    expect(h.router.replace).toHaveBeenCalledTimes(replaces)
    expect(h.router.push).not.toHaveBeenCalled()
    expect(h.apiFetch).toHaveBeenCalledTimes(calls)
  })

  it('renders Chinese labels + the readonly-boundary copy when locale is zh-CN', async () => {
    h.locale = 'zh-CN'
    const root = await mountShell()
    // THE WHOLE RAIL, not just `[data-testid="stock-prep-tabs"]` (hardening wave, 2026-09-08): 深度工具
    // moved outside the tablist witness element (R-05 in StockPreparationRail.spec.ts has the full
    // reasoning), so the seven legacy labels these three lines check now live in a NAV-level sibling of
    // it, `.sp-rail__advanced`. `.sp-rail` is the outer container both live inside, unaffected by that
    // internal move.
    const rail = root.querySelector('.sp-rail') as HTMLElement
    expect(rail.textContent).toContain('项目工作台')
    // NAMING: snapshot uses 快照批次 / batch vocabulary (collision-avoidance requirement).
    expect(rail.textContent).toContain('BOM 快照批次与差异')
    // 旧「异常队列」 was retired (owner 2026-10-27); its label must not come back into the rail.
    expect(rail.textContent).not.toContain('异常队列')
    expect(rail.textContent).not.toContain('物料映射确认')
    expect(rail.textContent).not.toContain('单位换算确认')
    const boundary = root.querySelector('[data-testid="stock-prep-boundary"]') as HTMLElement
    expect(boundary.textContent).toContain('只读')
    expect(boundary.textContent).toMatch(/K3 Save/)
  })

  it('renders English labels when locale is not zh-CN', async () => {
    h.locale = 'en'
    const root = await mountShell()
    // See the zh-CN case above for why `.sp-rail` rather than the tablist testid.
    const rail = root.querySelector('.sp-rail') as HTMLElement
    expect(rail.textContent).toContain('Project Workspace')
    expect(rail.textContent).toContain('BOM Snapshot Batch & Diff')
    // 旧「异常队列」 was retired (owner 2026-10-27); its English label must not come back either.
    expect(rail.textContent).not.toContain('Exception Queue')
    expect(rail.textContent).not.toContain('Material Mapping')
    expect(rail.textContent).not.toContain('Unit Conversion')
    const boundary = root.querySelector('[data-testid="stock-prep-boundary"]') as HTMLElement
    expect(boundary.textContent).toContain('PLM and ERP/K3 access is read-only')
  })

  it('opens the project list for a platform admin, with the queue one click away', async () => {
    const root = await mountShell()
    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('home')
    const queueTab = root.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]') as HTMLButtonElement
    expect(queueTab).not.toBeNull()
    queueTab.click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('confirmation-queue')
    expect(root.querySelector('[data-testid="stock-prep-confirmation-queue"]')).not.toBeNull()
  })

  it('lands on the confirmation queue for the read-only tier (O1\': the page this workbench was adopted to be)', async () => {
    h.permissions = ['stock-prep:read']
    const root = await mountShell()
    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('confirmation-queue')
    expect(root.querySelector('[data-testid="stock-prep-confirmation-queue"]')).not.toBeNull()
  })

  // The two dashboard-tab cases that stood here (opens with no endpoint badge; passes the integration
  // scope to its read) went with the tab: 旧「仪表盘」 was retired on 2026-10-27 (owner: 「不用就去掉」),
  // and the retirement contract below now covers `?tab=dashboard`. StockPreparationDashboardView.spec.ts
  // still covers the unwired component itself.

  it.each([
    ['zh-CN', '归档快照数', '拉取成功也可能没有新快照'],
    ['en', 'archived snapshots', 'A successful pull may leave the archive unchanged'],
  ])('distinguishes project archives from successful pulls in %s', async (locale, count, archive) => {
    h.locale = locale
    const root = await mountShell()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-project-workspace"]')!.click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-desc-project-workspace"]')?.textContent).toContain(count)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-bom-snapshot-diff"]')!.click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-desc-bom-snapshot-diff"]')?.textContent).toContain(archive)
  })

  it('shows a concrete view panel as a readonly GET placeholder and switches on tab click', async () => {
    const root = await mountShell()
    const projectTab = root.querySelector('[data-testid="stock-prep-tab-project-workspace"]') as HTMLButtonElement
    projectTab.click()
    await flushUi()
    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('project-workspace')
    const endpoint = root.querySelector('[data-testid="stock-prep-panel-endpoint"]') as HTMLElement
    expect(endpoint.textContent).toMatch(/GET/)
    expect(endpoint.textContent).toContain('/api/integration/stock-preparation/projects')

    // Retargeted from the retired 「单位换算确认」 (2026-12-24) to the last legacy tab still in 深度工具.
    const snapshotTab = root.querySelector('[data-testid="stock-prep-tab-bom-snapshot-diff"]') as HTMLButtonElement
    snapshotTab.click()
    await flushUi()
    const panelAfter = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panelAfter.getAttribute('data-active')).toBe('bom-snapshot-diff')
    expect(panelAfter.querySelector('[data-testid="stock-prep-desc-bom-snapshot-diff"]')).not.toBeNull()
  })

  // Shared project context (view 1 → view 2): values-free fixtures behind the REAL service modules
  // (only apiFetch is mocked), so the projectId hand-off is asserted across the actual wiring.
  function mockStockPrepReads(): void {
    h.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/integration/stock-preparation/projects')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectCount: 1,
              statusCounts: { active: 1 },
              projects: [
                {
                  projectId: 'proj-alpha',
                  projectStatus: 'active',
                  lastSyncRunId: 'sync-run-alpha',
                  snapshotBatchCount: 1,
                  openExceptionCount: 0,
                  readyLineCount: 0,
                  heldLineCount: 0,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/api/integration/stock-preparation/snapshot-batches')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              projectId: 'proj-alpha',
              batchCount: 2,
              batches: [
                {
                  snapshotBatchId: 'batch-alpha',
                  snapshotVersion: 2,
                  snapshotStatus: 'active',
                  syncRunId: 'sync-run-alpha',
                  lineCount: 3,
                  createdAtPresent: true,
                  incomplete: false,
                },
                {
                  // incomplete:true through the REAL wire (#4002: zero lines / run row absent), so
                  // the badge + disabled-diff rendering is proven end-to-end (apiFetch →
                  // parseIntegrationResponse → real service module → view), not only via the
                  // mocked-service view spec.
                  snapshotBatchId: 'batch-beta',
                  snapshotVersion: 1,
                  snapshotStatus: 'superseded',
                  syncRunId: null,
                  lineCount: 0,
                  createdAtPresent: true,
                  incomplete: true,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      // Views 5/6 W5a list reads (values-free minimal fixtures). The bare /exceptions fragment is
      // checked LAST among stock-prep URLs so it can never shadow a more specific path.
      if (url.includes('/api/integration/stock-preparation/prep-lines')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              rowCount: 1,
              byPrepStatus: { draft: 1, held: 0 },
              byMappingStatus: { matched: 1, pending_confirm: 0, multi_candidate: 0, not_found: 0, version_conflict: 0 },
              byUnitStatus: { converted: 1, missing_rule: 0, conflict: 0 },
              rows: [
                {
                  stockPrepLineId: 'line-handle-alpha',
                  prepStatus: 'draft',
                  mappingStatus: 'matched',
                  unitStatus: 'converted',
                  exceptionCount: 0,
                  hasIssueQty: true,
                  hasErpTarget: true,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/api/integration/stock-preparation/exceptions')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              rowCount: 1,
              unresolvedBlockingCount: 1,
              byType: { missing_mapping: 1, multi_candidate: 0, version_conflict: 0, erp_item_missing: 0, unit_missing: 0, unit_conflict: 0, invalid_qty: 0, missing_child_bom: 0 },
              byStatus: { open: 1, resolved: 0, ignored: 0, deferred: 0 },
              bySeverity: { info: 0, warning: 0, blocking: 1 },
              rows: [
                {
                  exceptionId: 'exc-handle-alpha',
                  exceptionType: 'missing_mapping',
                  severity: 'blocking',
                  status: 'open',
                  resolved: false,
                  resolvedByPresent: false,
                },
              ],
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })
  }

  // ---- 打开备料多维表 on 项目工作台 (this PR) ---------------------------------------------------
  //
  // The legacy tab's 到多维表 buttons had no sheet to name, so the shell could only ever open the
  // multitable chooser. The operator directory now returns the tenant-gated handle, and the SHELL
  // fetches it — lazily, once, and only for the tab that has a button for it, because the read it
  // rides (`?includePullTargets=1`) is the scan the owner ruled may not be charged on every open.
  it('打开备料多维表: the shell asks for the handle ONLY once 项目工作台 is on screen', async () => {
    resetStockPreparationOperatorHomeDirectoryThrottle()
    h.apiFetch.mockImplementation(async (url: string) => {
      if (String(url).includes('/operator/projects')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            tenantId: 'tenant-a',
            directoryReady: true,
            ledgerReady: true,
            projectCount: 0,
            pendingProjectCount: 0,
            projects: [],
            fillTarget: { sheetId: 'sheet_x', viewId: 'view_x' },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })
    const directoryCalls = (): string[] => h.apiFetch.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((url: string) => url.includes('/operator/projects'))

    // Start on a view without its own directory read, so this isolates the shell's lazy lookup.
    h.route.query = { tab: 'help' }
    const root = await mountShell()
    expect(directoryCalls()).toHaveLength(0)

    ;(root.querySelector('[data-testid="stock-prep-tab-project-workspace"]') as HTMLButtonElement).click()
    await flushUi()
    const asked = directoryCalls()
    expect(asked.length).toBe(1)
    expect(asked[0]).toContain('includePullTargets=1')

    // ONCE PER MOUNT: leaving the tab and coming back must not re-run the scan.
    ;(root.querySelector('[data-testid="stock-prep-tab-bom-snapshot-diff"]') as HTMLButtonElement).click()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-tab-project-workspace"]') as HTMLButtonElement).click()
    await flushUi()
    expect(directoryCalls().length).toBe(1)
  })

  // ---- 打开备料多维表 on 项目工作台: THE DEEP LINK, END TO END -----------------------------------
  //
  // WHY THE COST ASSERTION ABOVE IS NOT ENOUGH. The button is three hops away from a route: the SHELL
  // fetches the handle, `StockPreparationProjectWorkspaceView` hands it back UP on the emit, and the
  // shell composes the path. Drop the emit's payload (`emit('open-multitable', props.fillTarget ?? null)`
  // -> `emit('open-multitable')`) or stop passing `:fill-target` down, and the button still renders
  // and still says 「打开备料多维表」 — it just lands on the table chooser again, which is the exact
  // bug this PR exists to remove. Only a click that ends in a ROUTE can catch that, so these two
  // drive a real run and assert on `router.push`, the same shape 项目备料页's own spec asserts.
  const SYNC_ACTION_BASE = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1'

  /** Directory (the handle) + the two sync calls a PLAN_READY -> IMPORTED run makes. Values-free. */
  function mockWorkspaceSyncReads(fillTarget: { sheetId: string; viewId: string } | null, tenantId = 'default'): void {
    h.apiFetch.mockImplementation(async (url: string) => {
      const target = String(url)
      if (target.includes('/operator/projects')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            tenantId,
            directoryReady: true,
            ledgerReady: true,
            projectCount: 0,
            pendingProjectCount: 0,
            projects: [],
            fillTarget,
          },
        }), { status: 200 })
      }
      // R67 ④: the dry run is enqueued (POST, no projectNo in the query) and polled (GET …?projectNo=).
      if (target.includes(`${SYNC_ACTION_BASE}/dry-run-jobs`) && !target.includes('projectNo=')) {
        return new Response(JSON.stringify({ ok: true, data: { jobId: 'job_ws', status: 'running', elapsedMs: 0 } }), { status: 202 })
      }
      if (target.includes(`${SYNC_ACTION_BASE}/dry-run-jobs`)) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            jobId: 'job_ws',
            status: 'succeeded',
            elapsedMs: 0,
            result: {
              status: 'ready',
              canApply: true,
              dryRunToken: 'tok_ws',
              counts: { add: 1, update: 0, skip: 0, inactive: 0, manualConfirm: 0 },
            },
          },
        }), { status: 200 })
      }
      if (target.includes(`${SYNC_ACTION_BASE}/apply`)) {
        return new Response(JSON.stringify({
          ok: true,
          data: { status: 'succeeded', apply: { counts: { created: 1 } } },
        }), { status: 200 })
      }
      // 一个项目一张备料表 (S2): this fixture is a deployment with the project-sheets switch OFF, and
      // that is what the real server answers on the project-target route. Since S2 fix round 1 the
      // pull panel STOPS on any other answer to it (an unreadable sheet state is never guessed past),
      // so the catch-all below must not stand in for it.
      if (target.includes('/stock-preparation/projects/') && target.includes('/target')) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED', message: 'disabled' },
        }), { status: 404 })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })
  }

  /** 项目工作台 -> type a number -> 同步 -> the link the run puts on screen. */
  async function openMultitableLinkOnProjectWorkspace(root: HTMLDivElement): Promise<HTMLButtonElement> {
    ;(root.querySelector('[data-testid="stock-prep-tab-project-workspace"]') as HTMLButtonElement).click()
    await flushUi()
    const input = (await waitForSelector(root, '[data-testid="stock-prep-project-sync-project-no"]')) as HTMLInputElement
    input.value = 'PRJ-WS-1'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    ;(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).click()
    return (await waitForSelector(root, '[data-testid="stock-prep-project-sync-open-multitable"]')) as HTMLButtonElement
  }

  it('打开备料多维表: 项目工作台 routes the click to the BOUND 备料主表, not the chooser', async () => {
    resetStockPreparationOperatorHomeDirectoryThrottle()
    mockWorkspaceSyncReads({ sheetId: 'sheet_x', viewId: 'view_x' })
    const root = await mountShell()

    const link = await openMultitableLinkOnProjectWorkspace(root)
    expect(link.getAttribute('data-fill-target')).toBe('bound')
    expect(link.textContent).toContain('打开备料多维表')

    link.click()
    await flushUi()
    // THE ASSERTION THIS PR IS ABOUT: the same route shape 项目备料页's board button produces.
    expect(h.router.push).toHaveBeenCalledWith({ path: '/multitable/sheet_x/view_x' })
    expect(h.router.push).not.toHaveBeenCalledWith({ path: '/multitable' })
    // R67 ④: 项目工作台's 试算 went through the background job lane — enqueued once, polled — and
    // never through the synchronous route a 60 s gateway timeout cuts off.
    const dryRunCalls = h.apiFetch.mock.calls
      .map((call: unknown[]) => ({ url: String(call[0]), method: (call[1] as RequestInit | undefined)?.method ?? 'GET' }))
      .filter((call: { url: string }) => call.url.includes(`${SYNC_ACTION_BASE}/dry-run`))
    expect(dryRunCalls.filter((call: { url: string; method: string }) => call.method === 'POST' && call.url.includes('/dry-run-jobs'))).toHaveLength(1)
    expect(dryRunCalls.some((call: { url: string; method: string }) => call.method === 'GET' && call.url.includes('/dry-run-jobs?') && call.url.includes('projectNo=PRJ-WS-1'))).toBe(true)
    expect(dryRunCalls.some((call: { url: string }) => /\/dry-run(\?|$)/.test(call.url))).toBe(false)
  })

  it('打开备料多维表: with NO handle 项目工作台 keeps the old destination, and the label says so', async () => {
    resetStockPreparationOperatorHomeDirectoryThrottle()
    mockWorkspaceSyncReads(null)
    const root = await mountShell()

    const link = await openMultitableLinkOnProjectWorkspace(root)
    expect(link.getAttribute('data-fill-target')).toBe('none')
    expect(link.textContent).toContain('打开多维表首页')

    link.click()
    await flushUi()
    expect(h.router.push).toHaveBeenCalledWith({ path: '/multitable' })
    // No handle must never be turned into a fabricated deep link.
    const pushed = h.router.push.mock.calls.map((call: unknown[]) => String((call[0] as { path?: string })?.path ?? ''))
    expect(pushed.some((path: string) => path.startsWith('/multitable/'))).toBe(false)
  })
  it('does not reuse a fill target returned for a different tenant', async () => {
    resetStockPreparationOperatorHomeDirectoryThrottle()
    mockWorkspaceSyncReads({ sheetId: 'other_sheet', viewId: 'other_view' }, 'other-tenant')
    const link = await openMultitableLinkOnProjectWorkspace(await mountShell())
    expect(link.getAttribute('data-fill-target')).toBe('none')
    link.click()
    await flushUi()
    expect(h.router.push).toHaveBeenCalledWith({ path: '/multitable' })
  })

  it('shares the projectId selected in view 1 with view 2 — no re-select needed', async () => {
    mockStockPrepReads()
    const root = await mountShell()

    // The dashboard (H1) is now the default tab — switch to view 1 explicitly before its row mounts.
    ;(root.querySelector('[data-testid="stock-prep-tab-project-workspace"]') as HTMLButtonElement).click()
    await flushUi()

    // Pick a project in view 1 (its row renders after the REAL projects Response settles — poll).
    const selectButton = (await waitForSelector(
      root,
      '[data-testid="stock-prep-project-select"]',
    )) as HTMLButtonElement
    selectButton.click()

    // The shell jumps to view 2 already scoped: no select-a-project state, batch list GET issued
    // with the SAME internal handle view 1 emitted. Wait for the settled data view, not a fixed
    // number of flushes (real Response.json() timing differs between local and CI).
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
    const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
    expect(panel.getAttribute('data-active')).toBe('bom-snapshot-diff')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-no-project"]')).toBeNull()
    const batchListCalls = h.apiFetch.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes('/snapshot-batches'))
    expect(batchListCalls.length).toBe(1)
    expect(batchListCalls[0]).toContain('projectId=proj-alpha')

    // NIT-1: close the incomplete wire→render loop — the REAL apiFetch fixture carries an
    // incomplete:true batch, and exactly that row materializes the badge + disabled diff entry.
    const incompleteBadges = root.querySelectorAll('[data-testid="stock-prep-snapshot-incomplete-badge"]')
    expect(incompleteBadges.length).toBe(1)
    expect(incompleteBadges[0].textContent).toContain('不完整')
    const diffButtons = root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')
    expect(diffButtons.length).toBe(2)
    expect((diffButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((diffButtons[1] as HTMLButtonElement).disabled).toBe(true)

    // The handle is mirrored into the route query (replace, not push) for reload/deep-link parity…
    expect(h.router.replace).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ projectId: 'proj-alpha' }) }),
    )
    // …but stays values-free in the DOM: the internal handle is never rendered.
    expect(root.textContent || '').not.toContain('proj-alpha')
  })

  it.each([
    { locale: 'zh-CN', notice: '旧版页面', back: '返回项目列表' },
    { locale: 'en', notice: 'older page', back: 'Back to projects' },
  ])('marks every legacy page as an older version with a way back to the project list ($locale)', async ({ locale, notice, back }) => {
    mockStockPrepReads()
    h.locale = locale
    const root = await mountShell()
    const active = () => root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')
    const note = () => root.querySelector<HTMLElement>('[data-testid="stock-prep-legacy-note"]')
    for (const key of LEGACY_MVP_VIEW_KEYS) {
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-tab-${key}"]`)!.click()
      await flushUi()
      expect(active()).toBe(key)
      expect(note()?.textContent, key).toContain(notice)
      expect(root.querySelector('[data-testid="stock-prep-panel"]')?.firstElementChild, `${key}: first line of the page`).toBe(note())
      const button = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-legacy-back"]')!
      expect(button.textContent?.trim()).toBe(back)
      button.click()
      await flushUi()
      expect(active()).toBe('home')
      expect(note()).toBeNull()
    }
    for (const key of ['confirmation-queue', 'install', 'ops', 'help']) {
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-tab-${key}"]`)!.click()
      await flushUi()
      expect(active()).toBe(key)
      expect(note(), key).toBeNull()
    }
  })

  it('stays on the page when a panel names one this account cannot see', async () => {
    h.permissions = ['stock-prep:read']
    h.route.query = { tab: 'help' }
    const root = await mountShell()
    const active = () => root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')
    const card = root.querySelector('[data-testid="stock-prep-help-card"]') as HTMLElement & {
      __vueParentComponent: { emit: (event: string, ...args: unknown[]) => void }
    }
    // The card itself offers no such link; the event is raised directly to reach the shell's own check.
    expect(card.querySelector('button')).toBeNull()
    const { emit } = card.__vueParentComponent
    for (const args of [['ops'], ['bom-snapshot-diff'], ['project-board', 'SYN-HIDDEN'], ['dashboard'], ['material-mapping'], ['unit-conversion']]) {
      emit('navigate-stage', ...args)
      await flushUi()
      expect(active(), args.join(' ')).toBe('help')
    }
    expect(h.router.replace).not.toHaveBeenCalled()
    emit('navigate-stage', 'confirmation-queue')
    await flushUi()
    expect(active(), 'a visible page still opens').toBe('confirmation-queue')
  })

  it('drops the snapshot handle when the operator opens a different project by number', async () => {
    mockStockPrepReads()
    const read = h.apiFetch.getMockImplementation()!
    h.apiFetch.mockImplementation((url: string) => url.includes('/operator/projects')
      ? new Response(JSON.stringify({ ok: true, data: {
        tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: 1, pendingProjectCount: 0,
        projects: [{ projectNo: 'SYN-BETA', projectName: '合成项目乙', projectStatus: 'active', pendingDecisionCount: 0 }],
      } }))
      : read(url))
    resetStockPreparationOperatorHomeDirectoryThrottle()
    h.route.query = { projectId: 'proj-alpha' }
    const root = await mountShell()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-bom-snapshot-diff"]')!.click()
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')

    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-home"]')!.click()
    const input = await waitForSelector(root, '[data-testid="stock-prep-operator-home-search"]') as HTMLInputElement
    input.value = 'SYN-BETA'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    const project = await waitForSelector(root, '[data-project-no="SYN-BETA"] [data-testid="stock-prep-operator-home-card-open"]') as HTMLButtonElement
    project.click()
    await nextTick()
    expect.soft(h.router.replace).toHaveBeenCalledWith({ query: { projectNo: 'SYN-BETA' } })

    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-bom-snapshot-diff"]')!.click()
    await flushUi()
    expect.soft(root.querySelector('[data-testid="stock-prep-snapshot-no-project"]')).not.toBeNull()
    expect(h.apiFetch.mock.calls.filter(([url]) => String(url).includes('/snapshot-batches'))).toHaveLength(1)
  })

  it('clears the previous pull queue when a different project is selected in the project workspace', async () => {
    mockStockPrepReads()
    h.route.query = { projectNo: 'SYN-BETA', tab: 'project-workspace' }
    const root = await mountShell()
    const select = await waitForSelector(root, '[data-testid="stock-prep-project-select"]') as HTMLButtonElement
    select.click()
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
    expect.soft(h.router.replace).toHaveBeenCalledWith({ query: { tab: 'bom-snapshot-diff', projectId: 'proj-alpha' } })

    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-refresh-queue"]')!.click()
    await flushUi()
    expect.soft(root.querySelector('[data-testid="stock-prep-refresh-queue"]')?.getAttribute('data-refresh-rendering')).toBe('no_project')
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/refresh/holds'))).toBe(false)
  })

  it('keeps the project number when the existing snapshot selection is repeated', async () => {
    mockStockPrepReads()
    h.route.query = { tab: 'project-workspace', projectNo: 'SYN-ALPHA', projectId: 'proj-alpha' }
    const root = await mountShell()
    const select = await waitForSelector(root, '[data-testid="stock-prep-project-select"]') as HTMLButtonElement
    select.click()
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
    expect.soft(h.router.replace).toHaveBeenCalledWith({ query: { ...h.route.query, tab: 'bom-snapshot-diff' } })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-refresh-queue"]')!.click()
    await nextTick()
    expect(root.querySelector('[data-testid="stock-prep-refresh-project"]')?.textContent).toBe('SYN-ALPHA')
  })

  it('keeps the snapshot handle when the current project number is reopened', async () => {
    mockStockPrepReads()
    h.route.query = { projectNo: 'SYN-ALPHA', projectId: 'proj-alpha' }
    const root = await mountShell()
    const switcher = await waitForSelector(root, '[data-testid="stock-prep-project-board-switch"]') as HTMLButtonElement
    switcher.click()
    await flushUi()
    expect(switcher.getAttribute('aria-expanded')).toBe('true')
    const open = await waitForSelector(root, '[data-testid="stock-prep-project-board-open"]:enabled') as HTMLButtonElement
    open.click()
    await nextTick()
    expect(h.router.replace).toHaveBeenCalledWith({ query: h.route.query })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-bom-snapshot-diff"]')!.click()
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
  })

  // 旧「备料行」(view 5) and 旧「异常队列」(view 6) were retired on 2026-10-27 (owner: 「不用就去掉」), and
  // 旧「仪表盘」 with them; 「物料映射确认」(view 3) and 「单位换算确认」(view 4) followed on 2026-12-24. The
  // tests that used to walk the shared projectId into them are replaced by the retirement contract: no
  // tab, no panel, no read of either route — and a stale `?tab=` deep link folds back to the landing
  // instead of opening a page that no longer exists.
  it('retired legacy tabs: no rail item, and a stale ?tab= deep link folds to the landing', async () => {
    const landingRoot = await mountShell()
    const landing = landingRoot.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')
    expect(landing).toBe('home')

    for (const key of RETIRED_LEGACY_VIEW_KEYS) {
      app?.unmount()
      app = null
      h.apiFetch.mockClear()
      // The project handle rides along: without one the old views asked nothing anyway.
      h.route.query = { tab: key, projectId: 'proj-alpha' }
      const root = await mountShell()
      expect(root.querySelector(`[data-testid="stock-prep-tab-${key}"]`), `${key} must not be in the rail`).toBeNull()
      const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
      expect(panel.getAttribute('data-active'), `?tab=${key} folds to the landing`).not.toBe(key)
      expect(panel.getAttribute('data-active')).toBe(landing)
      expect(root.querySelector('[data-testid="stock-prep-panel-pending"]')).toBeNull()
      expect(root.querySelector(`[data-testid="stock-prep-desc-${key}"]`)).toBeNull()
      const retiredReads = h.apiFetch.mock.calls
        .map((call) => String(call[0]).split('?')[0])
        .filter((url) => url === '/api/integration/stock-preparation/prep-lines'
          || url === '/api/integration/stock-preparation/exceptions'
          || url.startsWith('/api/integration/stock-preparation/material-mappings/')
          || url.startsWith('/api/integration/stock-preparation/unit-conversions/'))
      expect(retiredReads, `?tab=${key} must not read a retired route`).toEqual([])
    }
  })

  it.each([
    { name: '只读', permissions: ['stock-prep:read'], landing: 'confirmation-queue' },
    { name: '一线', permissions: ['stock-prep:read', 'stock-prep:operate'], landing: 'home' },
    { name: '拉取人员', permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'], landing: 'home' },
    { name: '备料管理员', permissions: ['stock-prep:admin'], landing: 'home' },
    { name: '平台管理员', permissions: ['integration:admin', 'stock-prep:read'], landing: 'home' },
  ])('旧链接 ?tab=material-mapping / unit-conversion 落到$name自己的落地页,不报错、不空白', async ({ permissions, landing }) => {
    h.permissions = permissions
    for (const tab of ['material-mapping', 'unit-conversion']) {
      app?.unmount()
      app = null
      h.route.query = { tab }
      const root = await mountShell()
      const panel = root.querySelector('[data-testid="stock-prep-panel"]') as HTMLElement
      expect(panel.getAttribute('data-active'), tab).toBe(landing)
      expect(panel.childElementCount, `${tab}: the landing has content`).toBeGreaterThan(0)
      expect(root.querySelector(`[data-testid="stock-prep-tab-${landing}"]`)?.getAttribute('aria-selected')).toBe('true')
      expect(root.querySelector('[data-testid="stock-prep-legacy-note"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-panel-pending"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-session-expired"]')).toBeNull()
    }
  })

  it('seeds the shared project context from the ?projectId= route query (deep link / reload)', async () => {
    mockStockPrepReads()
    h.route = {
      path: '/stock-prep',
      fullPath: '/stock-prep?projectId=proj-alpha',
      meta: {},
      query: { projectId: 'proj-alpha' },
    }
    const root = await mountShell()

    const snapshotTab = root.querySelector('[data-testid="stock-prep-tab-bom-snapshot-diff"]') as HTMLButtonElement
    snapshotTab.click()

    // View 2 opens already scoped to the query's project handle — no re-select state. Poll for the
    // settled data view (real Response.json() timing differs between local and CI).
    await waitForSelector(root, '[data-testid="stock-prep-snapshot-overview"]')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-no-project"]')).toBeNull()
    const batchListCalls = h.apiFetch.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.includes('/snapshot-batches'))
    // ONE call now, where it used to be two. The second was the dashboard's own eager stage
    // aggregation on mount, back when the dashboard was the landing tab; O1' §附 made the
    // confirmation queue the landing tab, and that tab reads nothing until the operator asks. So
    // arriving on a deep link no longer fires an admin-tier MVP read the arriving principal may not
    // even be permitted to make — the count dropping is the point, not an omission.
    expect(batchListCalls.length).toBe(1)
    for (const call of batchListCalls) {
      expect(call).toContain('projectId=proj-alpha')
    }
  })

  // -------------------------------------------------------------------------
  // 数据冲突确认's two PLATFORM-ADMIN buttons — the wiring, and what it may say
  // -------------------------------------------------------------------------
  //
  // THE BUG THESE PIN. `StockPreparationConfirmationQueueView` rendered 建立确认账本 and
  // 重新扫描待确认的事 and emitted `admin-action` for both. This shell is the component's ONLY mount
  // point and declared no listener, so both clicks were swallowed entirely: no request left the
  // browser, no error appeared, and the admin who pressed 建账本 had every reason to believe the
  // ensure had run. Every assertion below is about a request that must now be made and a sentence
  // that must now appear.

  /** The queue tab's own on-mount reads answered with empty, valid envelopes. */
  function answerQueueReads(): void {
    h.apiFetch.mockImplementation(async (url: string) => new Response(JSON.stringify({
      ok: true,
      data: String(url).includes('/operator/projects')
        ? { tenantId: 't1', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] }
        : {},
    }), { status: 200 }))
  }

  function postCalls(pathFragment: string): string[] {
    return h.apiFetch.mock.calls
      .filter((call) => String((call[1] as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === 'POST')
      .map((call) => String(call[0]))
      .filter((url) => url.includes(pathFragment))
  }

  it('the ensure button really calls the confirmation-ledger ensure route and says what happened', async () => {
    answerQueueReads()
    const root = await mountShellOnTheQueue()
    const ensure = root.querySelector('[data-testid="stock-prep-confirmation-ensure"]') as HTMLButtonElement
    expect(ensure).not.toBeNull()
    ensure.click()
    const notice = await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')

    expect(postCalls('/stock-preparation/confirmation-decisions/ensure').length).toBe(1)
    expect(notice.textContent).toContain('确认账本已经就位')
    // A SUCCESS carries no error token — the code element renders only on a failure.
    expect(notice.querySelector('code')).toBeNull()
  })

  it('the reconcile button calls the table-action reconcile route for the number on screen', async () => {
    answerQueueReads()
    const root = await mountShellOnTheQueue()
    const input = root.querySelector('[data-testid="stock-prep-confirmation-project-input"]') as HTMLInputElement
    input.value = '200000006'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    const notice = await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')

    const calls = postCalls('/confirmation-decisions/reconcile')
    expect(calls.length).toBe(1)
    expect(calls[0]).toContain('/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/')
    expect(notice.textContent).toContain('已经重新扫描过一遍')
  })

  it('reconcile with no project number asks for one instead of firing a request that cannot succeed', async () => {
    answerQueueReads()
    const root = await mountShellOnTheQueue()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    const notice = await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')

    expect(postCalls('/confirmation-decisions/reconcile').length).toBe(0)
    expect(notice.textContent).toContain('请先填一个项目号')
  })

  // A REFUSED RECONCILE. It reaches the shell as an ordinary clamped code, so the notice must be the
  // code's OWN sentence — not the generic "did not save" — and must carry no project number of its
  // own.
  //
  // THE CODE HERE USED TO BE `STOCK_PREPARATION_RECONCILE_PROJECT_NOT_VISIBLE`, the project gate
  // #5516 put on the server. The owner ruled on 2026-09-06 that stock-prep will not do project
  // ownership; the gate and its copy were deleted, so no server path can produce that code any more
  // and a test that kept asserting its sentence would have been witnessing dead copy. This case is
  // what it was always really about — the notice renders the refusal's own words plus the code —
  // repointed at a refusal this button can genuinely receive: the 403 `FORBIDDEN` that
  // `requireTableActionAccess` raises.
  it('a refused reconcile shows the plain-language refusal plus its code, values-free', async () => {
    h.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'FORBIDDEN', message: 'nope' },
        }), { status: 403 })
      }
      return new Response(JSON.stringify({
        ok: true,
        data: String(url).includes('/operator/projects')
          ? { tenantId: 't1', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] }
          : {},
      }), { status: 200 })
    })
    const root = await mountShellOnTheQueue()
    const input = root.querySelector('[data-testid="stock-prep-confirmation-project-input"]') as HTMLInputElement
    input.value = '200000006'
    input.dispatchEvent(new Event('input'))
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    const notice = await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')

    expect(notice.textContent).toContain('当前账号没有做这件事的权限')
    expect(notice.querySelector('code')?.textContent).toBe('FORBIDDEN')
    // The wording is the CODE's own, not the write-generic every unknown code falls back to.
    expect(notice.textContent).not.toContain('这一步没有保存成功')
    // ...and the number the admin typed is not echoed back into the notice.
    expect(notice.textContent).not.toContain('200000006')
  })

  // -------------------------------------------------------------------------
  // THE NOTICE IS A NOTICE, NOT A BRANCH — the v-else-if chain must stay whole
  // -------------------------------------------------------------------------
  //
  // Vue attaches `v-else-if` to its immediately preceding sibling branch. An element carrying its own
  // `v-if`, dropped BETWEEN two branches of the panel's chain, therefore splits that chain in two —
  // silently, with no compiler warning. The first cut of the admin notice sat between the queue and
  // the install branch, and the two observable consequences are exactly what these cases pin:
  //   * chain 1 (project-board, confirmation-queue) lost its `v-else`, so the "container placeholder"
  //     paragraph — the fallback for a tab with no view — rendered UNDER both of the only two tabs an
  //     operator ever sees, with no admin action involved at all;
  //   * chain 2 began at the notice, so the moment one appeared, install / dashboard / every legacy
  //     panel stopped rendering.
  // Neither shows up in an assertion about the notice text or the request, which is why the five
  // cases above all passed while this was broken.

  it('the container placeholder never renders under a real tab (the notice must not split the chain)', async () => {
    answerQueueReads()
    const root = await mountShellOnTheQueue()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('confirmation-queue')
    expect(root.querySelector('[data-testid="stock-prep-panel-pending"]')).toBeNull()
  })

  it('...including the operator landing tab, which is the other half of the split chain', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    answerQueueReads()
    const root = await mountShell()
    // P1-1 / D2=A: 'project-board' -> 'home'. WHAT THE OPERATOR SEES IS THE SAME PIXELS. P0 shipped
    // the task home INSIDE the board view, keyed on 「?projectNo= 无值即首页」, so a bare landing on
    // 项目备料 already painted 今天要处理. P1-1 gives that page its own rail item and lands on it by
    // name; the branch is literally the same component with the number withheld, which is why this
    // is a key rename in the assertion rather than a behaviour change under it.
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
    expect(root.querySelector('[data-testid="stock-prep-panel-pending"]')).toBeNull()
  })

  // 项目查询 was merged into 项目列表 (2026-12-25). Its links must keep working, with their filters.
  const LIST_PROJECTS = [
    { projectNo: 'SYN-OLD-1', projectName: '甲', projectStatus: 'active', pendingDecisionCount: 2, sources: ['mvp'] },
    { projectNo: 'SYN-OLD-2', projectName: '乙', projectStatus: 'active', pendingDecisionCount: 1, sources: ['pull_target'] },
    { projectNo: 'SYN-OLD-3', projectName: '丙', projectStatus: 'active', pendingDecisionCount: 0, sources: ['mvp'] },
  ]
  function answerListReads(): void {
    resetStockPreparationOperatorHomeDirectoryThrottle()
    h.apiFetch.mockImplementation(async (url: string) => (String(url).includes('/operator/projects')
      ? new Response(JSON.stringify({ ok: true, data: { tenantId: 'default', directoryReady: true, ledgerReady: true,
        projectCount: 3, pendingProjectCount: 2, projects: LIST_PROJECTS } }))
      : new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }), { status: 404 })))
  }
  const listed = (root: HTMLElement) => [...root.querySelectorAll('[data-testid="stock-prep-operator-home-card"]')]
    .map(card => card.getAttribute('data-project-no'))

  it('clears list filters and selection at the bare URL and restores both on Back', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    answerListReads()
    const projectNo = 'SYN-OLD-1'
    const query = { tab: 'home', q: projectNo, status: 'pending_decision', source: 'mvp', sel: projectNo }
    const { root, router } = await mountRouted(query)
    const search = () => root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')?.value
    const summary = () => root.querySelector('[data-testid="stock-prep-project-summary"]')
    await vi.waitFor(() => expect(listed(root)).toEqual([projectNo]))
    expect(search()).toBe(projectNo)
    expect(summary()?.getAttribute('data-project-no')).toBe(projectNo)

    await router.push('/stock-prep')
    await vi.waitFor(() => expect(listed(root)).toHaveLength(3))
    expect(router.currentRoute.value.fullPath).toBe('/stock-prep')
    expect(search()).toBe('')
    expect(summary()).toBeNull()

    // The list's own URL updates must not remount the field between keystrokes.
    const input = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!
    input.value = 'SYN-OLD-2'
    input.dispatchEvent(new Event('input'))
    await vi.waitFor(() => expect(router.currentRoute.value.query.q).toBe(input.value))
    expect(root.contains(input)).toBe(true)

    await historyStep(router, 'back')
    await vi.waitFor(() => expect(listed(root)).toEqual([projectNo]))
    expect(search()).toBe(projectNo)
    expect(summary()?.getAttribute('data-project-no')).toBe(projectNo)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-material-rules"]')!.click()
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ tab: 'material-rules', projectNo }))
  })

  it('keeps a project note when Back reaches Members before its availability read finishes', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin']
    let finish!: (response: Response) => void
    const members = new Promise<Response>(resolve => { finish = resolve })
    const ok = (data: unknown) => Response.json({ ok: true, data })
    h.apiFetch.mockImplementation(async (url: string) => {
      const path = url.split('?')[0]
      if (path.endsWith('/members')) return members
      if (path.endsWith('/target')) return ok({ status: 'active', may: { create: false, archive: false, restore: false } })
      if (path.endsWith('/project-fields')) return ok({ status: 'active', fields: {}, may: { update: true } })
      return Response.json({ ok: false }, { status: 404 })
    })
    const query = { projectNo: 'SYN-OLD-1' }
    const { root, router } = await mountRouted(query, { ...query, tab: 'members' })
    const note = await waitForSelector(root, '[data-testid="stock-prep-project-fields-note"]:enabled') as HTMLInputElement
    note.value = 'edited draft'
    note.dispatchEvent(new Event('input'))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    try {
      await historyStep(router, 'back')
      finish(ok({ enabled: true, actor: {}, builtInRoles: [], customRoles: [] }))
      await waitForSelector(root, '[data-testid="stock-prep-tab-members"]')
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual(query))
      expect(confirm).toHaveBeenCalledOnce()
      expect(root.contains(note)).toBe(true)
      expect(note.value).toBe('edited draft')
    } finally { confirm.mockRestore() }
  })

  it('keeps a conflict draft and its URL when staying and leaves a clean form without prompting', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    answerListReads()
    const read = h.apiFetch.getMockImplementation()!
    const rows = [{ decisionId: 'SYN-DECISION', conflictType: 'duplicate_expanded_key', status: 'pending', inputFingerprint: 'SYN' }]
    h.apiFetch.mockImplementation((url: string) => url.includes('/confirmation-decisions')
      ? Response.json({ ok: true, data: { rowCount: rows.length, rows } })
      : read(url))
    const query = { tab: 'confirmation-queue', projectNo: 'SYN-OLD-1' }
    const { root, router } = await mountRouted(query, { tab: 'help' })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-confirmation-queue-refresh"]')!.click()
    await nextTick()
    await waitForSelector(root, '[data-testid="stock-prep-confirmation-queue-refresh"]:enabled')
    ;(await waitForSelector(root, '[data-testid="stock-prep-confirmation-select"]:enabled') as HTMLButtonElement).click()
    await waitForSelector(root, '[data-testid="stock-prep-confirmation-notes-input"]')
    const field = (name: string) => root.querySelector<HTMLInputElement>(`[data-testid="stock-prep-confirmation-${name}-input"]`)!
    const edit = (name: string, value: string) => {
      field(name).value = value
      field(name).dispatchEvent(new Event('input'))
    }
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    try {
      edit('value', 'SYN-VALUE')
      edit('notes', 'SYN-NOTE')
      await router.replace({ query, hash: '#queue' })
      expect(confirm).not.toHaveBeenCalled()
      const before = router.currentRoute.value.fullPath
      await router.push('/stock-prep')
      expect(confirm).toHaveBeenCalledOnce()
      expect(router.currentRoute.value.fullPath).toBe(before)
      await historyStep(router, 'back')
      await router.push({ query: { ...query, projectNo: 'SYN-OLD-2' } })
      await router.push('/elsewhere')
      expect(confirm).toHaveBeenCalledTimes(4)
      expect(router.currentRoute.value.fullPath).toBe(before)
      expect(field('value').value).toBe('SYN-VALUE')
      expect(field('notes').value).toBe('SYN-NOTE')

      edit('value', '')
      edit('notes', '')
      await router.push('/stock-prep')
      expect(confirm).toHaveBeenCalledTimes(4)
      expect(router.currentRoute.value.fullPath).toBe('/stock-prep')
      expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).not.toBeNull()
    } finally { confirm.mockRestore() }
  })

  it('an old 项目查询 link opens 项目列表 with the same filters, and rewrites the URL only when something changes', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.route.query = { tab: 'project-query', status: 'pending_decision', source: 'mvp', q: 'syn', keep: 'context' }
    answerListReads()
    const root = await mountShell()
    await waitForSelector(root, '[data-testid="stock-prep-operator-home-card"]')
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
    expect(listed(root)).toEqual(['SYN-OLD-1'])
    expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!.value).toBe('syn')
    expect(h.router.replace, '深链进来本身不发 replace').not.toHaveBeenCalled()

    ;(root.querySelector('[data-testid="stock-prep-operator-home-filter-all"]') as HTMLButtonElement).click()
    await flushUi()
    expect(listed(root)).toEqual(['SYN-OLD-1', 'SYN-OLD-3'])
    expect(h.router.push).not.toHaveBeenCalled()
    expect(h.router.replace).toHaveBeenLastCalledWith({
      query: { tab: 'home', q: 'syn', source: 'mvp', detail: '1', removed: '1', keep: 'context' },
    })
  })

  it('restores a filtered list on board back but opens the plain list from the menu', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.route.query = { q: 'syn', status: 'pending_decision', keep: 'context' }
    answerListReads()
    const root = await mountShell()
    const open = async () => {
      const button = await waitForSelector(root, '[data-testid="stock-prep-operator-home-card-open"]')
      ;(button as HTMLButtonElement).click()
      await flushUi()
      h.route.query = h.router.replace.mock.calls.at(-1)![0].query
      expect(h.route.query).toEqual({ keep: 'context', projectNo: 'SYN-OLD-1' })
    }
    await open()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-board-back-home"]')!.click()
    await waitForSelector(root, '[data-testid="stock-prep-operator-home-card"]')
    expect(h.router.replace).toHaveBeenLastCalledWith({ query: { q: 'syn', status: 'pending_decision', keep: 'context' } })
    h.route.query = h.router.replace.mock.calls.at(-1)![0].query
    expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!.value).toBe('syn')
    expect(listed(root)).toEqual(['SYN-OLD-1', 'SYN-OLD-2'])
    await open()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-tab-home"]')!.click()
    await waitForSelector(root, '[data-testid="stock-prep-operator-home-card"]')
    expect(h.router.replace).toHaveBeenLastCalledWith({ query: { tab: 'home', keep: 'context' } })
    expect(listed(root)).toHaveLength(3)
  })

  it('returns to the original search and selection after switching projects on the board', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    answerListReads()
    const first = 'SYN-OLD-1'
    const { root, router } = await mountRouted({ tab: 'home', q: first, sel: first })
    const click = async (id: string) => {
      const button = await waitForSelector(root, `[data-testid="stock-prep-${id}"]:enabled`)
      ;(button as HTMLButtonElement).click()
      await nextTick()
    }
    await click('project-summary-open-board')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: first }))
    await click('project-board-switch')
    const input = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-board-input"]')!
    input.value = 'SYN-OLD-2'
    input.dispatchEvent(new Event('input'))
    await click('project-board-open')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: 'SYN-OLD-2' }))
    await click('project-board-back-home')
    await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ q: first, sel: first }))
    await vi.waitFor(() => expect(listed(root)).toEqual([first]))
    expect(root.querySelector('[data-testid="stock-prep-project-summary"]')?.getAttribute('data-project-no')).toBe(first)
  })

  it.each(['refresh-queue', 'confirmation-queue'])('returns to the filtered list after a visit to %s, once, and not after the menu', async (queue) => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    answerListReads()
    const projectNo = 'SYN-OLD-1'
    const filters = { q: projectNo, status: 'pending_decision', source: 'mvp', removed: '1', sel: projectNo }
    const { root, router } = await mountRouted({ tab: 'home', ...filters })
    const click = async (id: string) => {
      ;(await waitForSelector(root, `[data-testid="stock-prep-${id}"]:enabled`) as HTMLButtonElement).click()
      await flushUi()
    }
    const query = () => router.currentRoute.value.query
    const shown = query()
    const openAndVisit = async () => {
      await click('project-summary-open-board')
      await vi.waitFor(() => expect(query()).toEqual({ projectNo }))
      await click(`tab-${queue}`)
      await vi.waitFor(() => expect(query()).toEqual({ tab: queue, projectNo }))
    }
    await openAndVisit()
    await router.push({ query: { projectNo } })
    await click('project-board-back-home')
    const { tab: _tab, ...restored } = shown
    await vi.waitFor(() => expect(query()).toEqual(restored))
    await vi.waitFor(() => expect(listed(root)).toEqual([projectNo]))
    expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-operator-home-search"]')!.value).toBe(projectNo)
    expect(root.querySelector('[data-testid="stock-prep-project-summary"]')?.getAttribute('data-project-no')).toBe(projectNo)

    // The menu shows the plain list, and that is then the list to come back to.
    await openAndVisit()
    await click('tab-home')
    await vi.waitFor(() => expect(query()).toEqual({ tab: 'home' }))
    await router.push({ query: { projectNo } })
    await click('project-board-back-home')
    await vi.waitFor(() => expect(query()).toEqual({}))
    await vi.waitFor(() => expect(listed(root)).toHaveLength(3))
  })

  describe('leaving while a pull is not finished', () => {
    const first = 'SYN-OLD-1'
    const other = 'SYN-OLD-2'
    const running = '还在拉取数据，现在离开会停在半路，备料表可能不完整，要重新拉取才能补齐。确定离开吗？'
    const reading = '还在读取 PLM，现在离开，这次拉取可能不会写入，要回来再拉取一次。确定离开吗？'
    const waiting = '拉取正在等您确认，现在离开就停在这里，还没写入的数据要重新拉取才有。确定离开吗？'
    const actions = '/api/integration/table-actions/'
    const activeTarget = { projectNo: first, status: 'active', sheetId: 'syn-sheet', viewId: 'syn-view', rowCount: 3, activeRowCount: 3,
      rowCountBounded: false, may: { create: false, archive: false, restore: false } }
    let confirm: ReturnType<typeof vi.spyOn>
    let target: Record<string, unknown> | null
    let trial: Record<string, unknown>
    let expansion: Promise<void> | null
    let sheetBroken: boolean
    let finishRead: () => void
    let finishWrite: () => void
    let chunks: number

    beforeEach(() => {
      h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
      answerListReads()
      target = null
      trial = { status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} }
      expansion = null
      sheetBroken = false
      chunks = 0
      confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      const read = new Promise<void>(resolve => { finishRead = resolve })
      const written = new Promise<void>(resolve => { finishWrite = resolve })
      const lists = h.apiFetch.getMockImplementation()!
      const ok = (data: unknown) => Response.json({ ok: true, data })
      h.apiFetch.mockImplementation(async (url: string, options?: RequestInit) => {
        const path = url.split('?')[0]
        if (path.endsWith('/target')) {
          return target ? ok(options?.method === 'POST' ? { ...target, created: false } : target) : Response.json({ ok: false, error: { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED' } }, { status: 404 })
        }
        if (path.endsWith('/project-fields')) return ok({ status: 'active', fields: {}, may: { update: true } })
        if (!path.startsWith(actions)) return lists(url, options)
        if (path.endsWith('/dry-run-jobs')) {
          // Before the press the page only looks for an earlier trial.
          if (options?.method === 'POST' && sheetBroken) {
            return Response.json({ ok: false, error: { code: 'TARGET_SCHEMA_INCOMPLETE' } }, { status: 422 })
          }
          if (options?.method === 'POST') return ok({ jobId: 'syn-trial', status: 'running' })
          if (!h.apiFetch.mock.calls.some(([called, sent]) => called.includes('/dry-run-jobs') && sent?.method === 'POST')) {
            return Response.json({ ok: false, error: { code: 'NOT_FOUND' } }, { status: 404 })
          }
          await read
          return ok({ status: 'succeeded', result: trial })
        }
        if (path.endsWith('/apply')) {
          chunks += 1
          await written
          return ok({ status: 'succeeded', apply: { counts: { created: 5 } } })
        }
        const job = { jobId: 'syn-large', status: 'completed', authoritative: true }
        if (path.endsWith('/apply-jobs')) return ok({ jobId: 'syn-write', status: 'queued', counts: {} })
        if (path.endsWith('/syn-write/run')) {
          chunks += 1
          await written
          return ok({ jobId: 'syn-write', status: 'succeeded', counts: { created: 5 } })
        }
        if (path.endsWith('/plan')) return ok({ ...job, evidence: { plan: { counts: { add: 5, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } } } })
        if (path.includes('/large-bom/')) {
          await expansion
          return ok(job)
        }
        return Response.json({ ok: false }, { status: 404 })
      })
    })
    afterEach(() => confirm.mockRestore())

    const phase = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')
    const press = async (root: HTMLElement, id: string) => {
      ;(await waitForSelector(root, `[data-testid="stock-prep-${id}"]:enabled`) as HTMLButtonElement).click()
      await flushUi()
    }
    const closing = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    async function pull() {
      const mounted = await mountRouted({ projectNo: first }, { projectNo: other })
      await press(mounted.root, 'project-sync-run')
      return mounted
    }
    async function pullUntilWriting() {
      const mounted = await pull()
      finishRead()
      await vi.waitFor(() => expect(phase(mounted.root)).toBe('applying'))
      await vi.waitFor(() => expect(chunks).toBe(1))
      return mounted
    }
    async function openOther(root: HTMLElement) {
      await press(root, 'project-board-switch')
      const input = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-board-input"]')!
      input.value = other
      input.dispatchEvent(new Event('input'))
      await press(root, 'project-board-open')
    }

    it('asks once on every way out of a background write; staying keeps the page and the write', async () => {
      const { root, router } = await pullUntilWriting()
      const panel = root.querySelector('[data-testid="stock-prep-large-bom-pull"]')
      const ways: Array<() => unknown> = [
        () => historyStep(router, 'back'),
        () => router.push('/stock-prep'),
        () => router.push({ query: { projectNo: other } }),
        () => router.push({ query: { bomReview: 'syn-review' } }),
        () => router.push('/elsewhere'),
        () => press(root, 'tab-refresh-queue'),
        () => press(root, 'tab-home'),
        () => press(root, 'project-board-back-home'),
      ]
      for (const [index, leave] of ways.entries()) {
        await leave()
        await flushUi()
        expect(confirm, `way ${index}`).toHaveBeenCalledTimes(index + 1)
        expect(confirm).toHaveBeenLastCalledWith(running)
        expect(router.currentRoute.value.query, `way ${index}`).toEqual({ projectNo: first })
        expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]'), `way ${index}`).toBe(panel)
      }
      expect(closing()).toBe(true)
      // The address names the same page, so nothing stops.
      await router.replace({ query: { projectNo: first, tab: 'project-board' } })
      expect(confirm).toHaveBeenCalledTimes(ways.length)

      finishWrite()
      await vi.waitFor(() => expect(phase(root)).toBe('done'))
      expect(closing()).toBe(false)
      await historyStep(router, 'back')
      expect(router.currentRoute.value.query).toEqual({ projectNo: other })
      expect(confirm).toHaveBeenCalledTimes(ways.length)
    })

    it('leaves on a yes, without a second question', async () => {
      const { root, router } = await pullUntilWriting()
      confirm.mockReturnValue(true)
      await press(root, 'project-board-back-home')
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({}))
      expect(confirm.mock.calls).toEqual([[running]])
      expect(phase(root)).toBeUndefined()
      expect(closing()).toBe(false)
    })

    it('does not ask when another project is opened beside a write that goes on', async () => {
      const { root, router } = await pullUntilWriting()
      await openOther(root)
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: other }))
      expect(confirm).not.toHaveBeenCalled()
      expect(phase(root)).toBe('applying')
      // This page still writes the first project, so leaving it does ask.
      await router.push('/stock-prep')
      expect(confirm.mock.calls).toEqual([[running]])
      finishWrite()
      await vi.waitFor(() => expect(phase(root)).toBe('done'))
    })

    /** A project that already has its sheet: nothing is asked after 「重新拉取」 unless the plan needs it. */
    async function pullAgain() {
      target = activeTarget
      const mounted = await pull()
      await press(mounted.root, 'project-sync-target-prompt-confirm')
      return mounted
    }

    it('asks before another project is opened while a re-pull still reads PLM; staying lets a large project write', async () => {
      const { root, router } = await pullAgain()
      await openOther(root)
      expect(confirm.mock.calls).toEqual([[reading]])
      expect(router.currentRoute.value.query).toEqual({ projectNo: first })
      let finishExpansion!: () => void
      expansion = new Promise<void>(resolve => { finishExpansion = resolve })
      finishRead()
      // The background channel reads PLM too, and its plan may still need a yes.
      await vi.waitFor(() => expect(phase(root)).toBeDefined())
      expect(chunks).toBe(0)
      await openOther(root)
      expect(confirm.mock.calls).toEqual([[reading], [reading]])
      expect(router.currentRoute.value.query).toEqual({ projectNo: first })
      finishExpansion()
      await vi.waitFor(() => expect(chunks).toBe(1))
      expect(phase(root)).toBe('applying')
      await openOther(root)
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: other }))
      expect(confirm).toHaveBeenCalledTimes(2)
      finishWrite()
      await vi.waitFor(() => expect(phase(root)).toBe('done'))
    })

    it('opens the other project on a yes while a re-pull still reads PLM, and nothing is written', async () => {
      const { root, router } = await pullAgain()
      confirm.mockReturnValue(true)
      await openOther(root)
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: other }))
      expect(confirm.mock.calls).toEqual([[reading]])
      finishRead()
      await flushUi(20)
      expect(phase(root)).toBeUndefined()
      expect(chunks).toBe(0)
    })

    it('asks the same while the pull after a repair still reads PLM', async () => {
      sheetBroken = true
      const { root, router } = await pullAgain()
      await waitForSelector(root, '[data-testid="stock-prep-project-sync-repair-action"]:enabled')
      sheetBroken = false
      await press(root, 'project-sync-repair-action')
      await openOther(root)
      expect(confirm.mock.calls).toEqual([[reading]])
      expect(router.currentRoute.value.query).toEqual({ projectNo: first })
    })

    it('asks nothing when another project is opened after a small re-pull has begun to write', async () => {
      trial = { status: 'ready', canApply: true, dryRunToken: 'syn-token', counts: { add: 5, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } }
      const { root, router } = await pullAgain()
      finishRead()
      await vi.waitFor(() => expect(chunks).toBe(1))
      await openOther(root)
      await vi.waitFor(() => expect(router.currentRoute.value.query).toEqual({ projectNo: other }))
      expect(confirm).not.toHaveBeenCalled()
      finishWrite()
    })

    it('names the unsaved edits in the same question while PLM is still being read', async () => {
      target = activeTarget
      const { root, router } = await mountRouted({ projectNo: first }, { projectNo: other })
      const note = await waitForSelector(root, '[data-testid="stock-prep-project-fields-note"]:enabled') as HTMLInputElement
      note.value = 'edited draft'
      note.dispatchEvent(new Event('input'))
      await press(root, 'project-sync-run')
      await press(root, 'project-sync-target-prompt-confirm')
      await historyStep(router, 'back')
      expect(confirm.mock.calls).toEqual([[running.replace('。确定', '；没保存的修改也会丢失。确定')]])
      expect(router.currentRoute.value.query).toEqual({ projectNo: first })
      expect(root.contains(note)).toBe(true)
      expect(note.value).toBe('edited draft')
      confirm.mockReturnValue(true)
      await historyStep(router, 'back')
      expect(confirm).toHaveBeenCalledTimes(2)
      expect(router.currentRoute.value.query).toEqual({ projectNo: other })
      expect(chunks).toBe(0)
    })

    it('keeps an open question on a no, also when another project is opened', async () => {
      target = activeTarget
      const { root, router } = await pull()
      const question = await waitForSelector(root, '[data-testid="stock-prep-project-sync-target-prompt"]')
      await historyStep(router, 'back')
      await openOther(root)
      expect(confirm.mock.calls).toEqual([[waiting], [waiting]])
      expect(router.currentRoute.value.query).toEqual({ projectNo: first })
      expect(root.contains(question)).toBe(true)
      expect(closing()).toBe(true)
      await press(root, 'project-sync-target-prompt-cancel')
      expect(closing()).toBe(false)
      await historyStep(router, 'back')
      expect(router.currentRoute.value.query).toEqual({ projectNo: other })
      expect(confirm).toHaveBeenCalledTimes(2)
    })

    it('guards a pull started on the list, and opens its project without a question', async () => {
      const { root, router } = await mountRouted({ tab: 'home', q: first }, { tab: 'help' })
      await press(root, 'home-pull-project')
      const address = router.currentRoute.value.fullPath
      await historyStep(router, 'back')
      expect(confirm.mock.calls).toEqual([[running]])
      expect(router.currentRoute.value.fullPath).toBe(address)
      finishRead()
      await vi.waitFor(() => expect(router.currentRoute.value.query.projectNo).toBe(first))
      expect(confirm).toHaveBeenCalledOnce()
      await press(root, 'project-sync-target-prompt-confirm')
      await vi.waitFor(() => expect(chunks).toBe(1))
      finishWrite()
      await vi.waitFor(() => expect(phase(root)).toBe('done'))
    })
  })

  it.each(['project-query', 'home'])('leaving the list clears a bare `?tab=%s` — no filter key left is not "clean"', async (tab) => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    h.route.query = { tab, keep: 'context' }
    answerQueueReads()
    const root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('home')
    expect(h.router.replace).not.toHaveBeenCalled()

    ;(root.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.router.replace).toHaveBeenCalledTimes(1)
    expect(h.router.replace.mock.calls[0][0]).toEqual({ query: { tab: 'confirmation-queue', keep: 'context' } })
  })

  // A 纯 read principal could not open 项目查询 and cannot open 项目列表: the link folds to their own
  // landing page, reads no project, and its keys do not follow them around.
  it('an old 项目查询 link lands a read-only principal on 数据冲突确认 and drops the list keys', async () => {
    h.permissions = ['stock-prep:read']
    h.route.query = { tab: 'project-query', status: 'ready', source: 'mvp', q: 'x', sel: 'PRJ-1' }
    answerQueueReads()
    const root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('confirmation-queue')
    expect(root.querySelector('[data-testid="stock-prep-operator-home"]')).toBeNull()
    expect(h.apiFetch.mock.calls.some(([url]) => String(url).includes('/operator/projects') || String(url).includes('PRJ-1'))).toBe(false)

    ;(root.querySelector('[data-testid="stock-prep-tab-help"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.router.replace).toHaveBeenCalledTimes(1)
    expect(h.router.replace.mock.calls[0][0]).toEqual({ query: { tab: 'help' } })
  })

  it('a notice never replaces the panel, and does not follow the admin onto the next tab', async () => {
    // The install tab is the nearest branch BELOW the notice in the panel's chain, so it is the one
    // that disappeared; it needs the workbench-admin code to be on screen at all.
    h.permissions = ['integration:admin', 'stock-prep:read', 'stock-prep:admin']
    answerQueueReads()
    const root = await mountShell()
    ;(root.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]') as HTMLButtonElement).click()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-ensure"]') as HTMLButtonElement).click()
    await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')
    // The panel it was pressed on is still the panel — the notice sits beside the view, not instead
    // of it, and the placeholder is still absent.
    expect(root.querySelector('[data-testid="stock-prep-confirmation-ensure"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-panel-pending"]')).toBeNull()

    ;(root.querySelector('[data-testid="stock-prep-tab-install"]') as HTMLButtonElement).click()
    await flushUi()
    // The install view really renders (it was swallowed whole while a notice was showing) ...
    expect(root.querySelector('[data-testid="stock-prep-install"]')).not.toBeNull()
    // ... and the sentence about the OTHER tab is gone rather than stale-hanging over this one.
    expect(root.querySelector('[data-testid="stock-prep-admin-action-notice"]')).toBeNull()
  })

  // The install client's error type carries a status and no `code` (by design — it never surfaces a
  // server message), so an ensure failure has no token to quote. It must still say something, and it
  // must not invent a code.
  it('a failed ensure says so with the generic sentence and no invented error code', async () => {
    h.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({ ok: false, error: { code: 'SOMETHING', message: 'nope' } }), { status: 500 })
      }
      return new Response(JSON.stringify({
        ok: true,
        data: String(url).includes('/operator/projects')
          ? { tenantId: 't1', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] }
          : {},
      }), { status: 200 })
    })
    const root = await mountShellOnTheQueue()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-ensure"]') as HTMLButtonElement).click()
    const notice = await waitForSelector(root, '[data-testid="stock-prep-admin-action-notice"]')

    expect(notice.textContent).toContain('这一步没有保存成功')
    expect(notice.querySelector('code')).toBeNull()
  })

  // R-11's other half, restated for the newly-live buttons: wiring them must not have made them
  // reachable by anyone who could not see them before.
  it('a stock-prep operator sees neither admin button, so neither can be pressed', async () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    answerQueueReads()
    const root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-confirmation-ensure"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-confirmation-reconcile"]')).toBeNull()
    expect(postCalls('/confirmation-decisions/').length).toBe(0)
  })

  it('shell copy is values-free (no secrets, no long numeric runs) in both locales', async () => {
    for (const locale of ['zh-CN', 'en']) {
      h.locale = locale
      const root = await mountShell()
      const text = (root.textContent || '').toLowerCase()
      for (const forbidden of FORBIDDEN_SUBSTRINGS) {
        expect(text).not.toContain(forbidden.toLowerCase())
      }
      // No digit-run >= 5 (no real project/material/BOM identifiers in placeholder copy).
      expect(root.textContent || '').not.toMatch(/\d{5,}/)
      if (app) app.unmount()
      app = null
    }
  })
})

describe('App nav entry for Stock Preparation', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  function mountApp(): void {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(App as Component)
    provideRouterDouble(app)
    app.component('RouterView', () => null)
    // Anchor stub so each nav link's href + label text are queryable.
    const link: FunctionalComponent<{ to: string | object }> = (props, { slots }) =>
      vh('a', { href: props.to }, slots.default?.() ?? [])
    link.props = ['to']
    app.component('RouterLink', link)
    app.mount(container)
  }

  beforeEach(() => {
    h.locale = 'zh-CN'
    // O2 / R-11: the nav link follows the ROUTE's gate. A stock-prep:read holder is the minimal
    // principal the link must appear for; integration:write (the old gate) is deliberately absent.
    h.permissions = ['stock-prep:read']
    h.route = { path: '/multitable', fullPath: '/multitable', meta: {}, query: {} }
    window.localStorage.clear()
    window.localStorage.setItem('auth_token', 'session-token')
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function findStockPrepLink(root: HTMLElement): HTMLAnchorElement | undefined {
    return Array.from(root.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/stock-prep')
  }

  it('renders a /stock-prep nav link with the zh label when the user has stock-prep:read', async () => {
    mountApp()
    await flushUi()
    const link = findStockPrepLink(container as HTMLElement)
    expect(link).toBeTruthy()
    expect(link!.textContent).toContain('备料工作台')
  })

  it('renders the English nav label when locale is not zh-CN', async () => {
    h.locale = 'en'
    mountApp()
    await flushUi()
    const link = findStockPrepLink(container as HTMLElement)
    expect(link).toBeTruthy()
    expect(link!.textContent).toContain('Stock Preparation')
  })

  // Review item 7 — THE ROW THE GATE-ALIGNMENT CHANGE EXISTS FOR, asserted on the real shell.
  //
  // The `describe` above this one pins the three predicates as pure functions. This pins the
  // rendered LINK, which is the only thing a user can actually see, for the principal the old gate
  // got wrong in the dangerous direction: a bare `integration:admin` is a platform admin to the
  // server and to every predicate in `workbenchAccess.ts`, yet `useAuth().hasPermission` derives no
  // `stock-prep:read` from it, so the link used to be absent and the guard used to redirect. Mount
  // the shell, hold only that code, and the link has to be there.
  it('renders the /stock-prep nav link for a bare integration:admin — the principal the old gate hid', async () => {
    h.permissions = ['integration:admin']
    mountApp()
    await flushUi()
    const link = findStockPrepLink(container as HTMLElement)
    expect(link, 'a platform admin on this surface must not be hidden from the page it may fully use').toBeTruthy()
    expect(link!.textContent).toContain('备料工作台')
  })

  // ...and the other direction, on the same surface: a code the SERVER refuses must not render a
  // link, however the app-wide probe would expand it. Without this row, widening the nav predicate
  // back to something permissive would still pass the row above.
  it('hides the /stock-prep nav link for stock-prep:* and *:* — codes the server refuses literally', async () => {
    for (const held of [['stock-prep:*'], ['*:*'], ['stock-prep:write'], ['users:write']]) {
      h.permissions = [...held]
      mountApp()
      await flushUi()
      expect(findStockPrepLink(container as HTMLElement), `${held[0]} must not render the link`).toBeFalsy()
      if (app) app.unmount()
      if (container) container.remove()
      app = null
      container = null
    }
  })

  it('hides the /stock-prep nav link when the user lacks stock-prep:read', async () => {
    h.permissions = []
    mountApp()
    await flushUi()
    expect(findStockPrepLink(container as HTMLElement)).toBeUndefined()
  })
})

describe('Stock Preparation per-view service stubs (readonly GET, values-free)', () => {
  beforeEach(() => {
    h.apiFetch.mockReset()
    // Each GET needs its own consumable body, including in the parallel readonly-method check.
    h.apiFetch.mockImplementation(async (path: string) => {
      const data = path.split('?')[0].endsWith('/snapshot-batches') ? { projectId: 'p1', batchCount: 0, batches: [] } : {}
      return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
    })
  })

  function lastCall(): [string, unknown?] {
    const calls = h.apiFetch.mock.calls
    return calls[calls.length - 1] as [string, unknown?]
  }

  it('projectWorkspace GETs the projects summary with no write options', async () => {
    await getStockPreparationWorkspaceOverview({ tenantId: 't1' })
    const [url, options] = lastCall()
    expect(url).toContain('/api/integration/stock-preparation/projects')
    expect(url).toContain('tenantId=t1')
    expect(options).toBeUndefined() // no method/body → readonly GET
  })

  it('bomSnapshotDiff lists snapshot batches and diffs by batch id (readonly)', async () => {
    await listStockPreparationSnapshotBatches({ projectId: 'p1' })
    expect(lastCall()[0]).toContain('/api/integration/stock-preparation/snapshot-batches')
    expect(lastCall()[0]).toContain('projectId=p1')
    const read = { cache: 'no-store', signal: expect.any(AbortSignal), assertSession: expect.any(Function) }
    expect(lastCall()[1]).toEqual(read)

    h.apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: {
      snapshotBatchId: 'batch-1', baseSnapshotBatchId: null, blockingExceptionCount: 0,
      changeCounts: {
        added: 2, removed: 0, quantityChanged: 0, unitChanged: 0, versionChanged: 0, pathChanged: 0,
        missingChildBom: 0, fingerprintChanged: 0, componentCodeChanged: 0, materialChanged: 0,
      },
    } })))
    await getStockPreparationSnapshotDiff('batch-1')
    expect(lastCall()[0]).toContain('/api/integration/stock-preparation/snapshot-batches/batch-1/diff')
    expect(lastCall()[1]).toEqual({ ...read, headers: { 'X-Stock-Prep-Snapshot-Spec': '1' } })
  })

  it('materialMapping GETs the mapping summary (readonly)', async () => {
    await getStockPreparationMaterialMappingSummary()
    expect(lastCall()[0]).toContain('/api/integration/stock-preparation/material-mappings/summary')
    expect(lastCall()[1]).toBeUndefined()
  })

  it('unitConversion GETs the unit-conversion summary (readonly)', async () => {
    await getStockPreparationUnitConversionSummary()
    expect(lastCall()[0]).toContain('/api/integration/stock-preparation/unit-conversions/summary')
    expect(lastCall()[1]).toBeUndefined()
  })

  it('NONE of the readonly stubs ever issues a write method (no POST/PUT/PATCH/DELETE)', async () => {
    await Promise.all([
      getStockPreparationWorkspaceOverview(),
      listStockPreparationSnapshotBatches(),
      getStockPreparationMaterialMappingSummary(),
      getStockPreparationUnitConversionSummary(),
    ])
    for (const call of h.apiFetch.mock.calls) {
      const options = call[1] as { method?: string } | undefined
      expect(options?.method).toBeUndefined()
    }
  })
})

// Preload the compiler during collection; the guard keeps its dynamic import and assertions.
await import('typescript')
