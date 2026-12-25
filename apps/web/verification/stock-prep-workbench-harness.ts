// 备料工作台 browser-acceptance harness (设计稿 §6.1 P0 十一条 / §6.2 P1 七条).
//
// WHAT THIS MOUNTS: the REAL `StockPreparationWorkspace.vue`, on a real Vue Router, with the real
// `--ms-*` token sheet — i.e. everything the app composes for `/stock-prep` EXCEPT the app shell's
// sidebar and its route guards, neither of which any acceptance item below is about.
//
// WHY A MINI ROUTER RATHER THAN THE APP'S. The shell reads `route.query` (`?tab=`, `?projectNo=`,
// `?projectId=`) and writes it back through `router.replace`, and §2.3 makes `?projectNo=` the
// 首页 ⇄ 工作区 state bit. So a router is mandatory; the app's own `appRoutes.ts` is not, and pulling
// it in would drag every other view's import closure (and its guards) into a lane that is about one
// page. `createMemoryHistory` keeps the harness page's own URL — which carries `?actor=` /
// `?scenario=` — from being rewritten by the shell's `replace`.
//
// WHY EVERY APP IMPORT IS DYNAMIC. `useLocale.ts` resolves the locale ONCE, at module evaluation,
// from `localStorage`; `useAuth`'s snapshot reads `user_roles` / `user_permissions` the same way.
// A static top-level import would evaluate those modules before this file could seed either, and the
// page would render in English against an anonymous principal. Same discipline as
// `approval-instance-consistency-race-harness.ts`.
//
// ELEMENT PLUS IS DELIBERATELY *NOT* REGISTERED GLOBALLY. 设计稿 G6 says the 备料 components must not
// depend on global registration (the jsdom specs host them on a bare `createApp`), and a harness that
// registered it would mask exactly that class of defect. The stylesheet is not imported either: the
// rail's 「默认收起」 assertion turns on the absence of a global `[hidden]` reset, and a lane that
// pulled in another stylesheet could only weaken that.
import { createApp, defineAsyncComponent, defineComponent, h, type Component } from 'vue'
import { createMemoryHistory, createRouter, createWebHashHistory, RouterView, useRoute } from 'vue-router'
import { buildMultitableRoute } from '../src/router/multitableRoute'
import { AppRouteNames } from '../src/router/types'
import '../src/styles/tokens.css'

/** The four principals §7 of the design distinguishes, spelled as the server spells them. */
const ACTORS = {
  // 值面看不见的队列观察者:只有 read。
  reader: { roles: [] as string[], permissions: ['stock-prep:read'] },
  // 一线:read ∧ operate(合取,不是蕴含 —— workbenchAccess.ts 的原话)。
  operator: { roles: [] as string[], permissions: ['stock-prep:read', 'stock-prep:operate'] },
  // 拥有字段回填权限的岗位，无 PLM 拉取及批次档案权限。
  filler: { roles: [] as string[], permissions: ['stock-prep:read', 'stock-prep:operate', 'multitable:read', 'multitable:write'] },
  // 工作台管理员:stock-prep:admin,能开安装页,但 /admin/roles 会 403(F10)。
  stockadmin: { roles: [] as string[], permissions: ['stock-prep:admin'] },
  // 平台管理员:role:admin。
  platform: { roles: ['admin'], permissions: [] as string[] },
  // 拉取人员(R-33):pull ∧ operate ∧ read —— 备料分批拉取第一期 step 4 PR-7 的「物料变更确认」只对这一档及以上开放。
  puller: { roles: [] as string[], permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] },
} as const

type ActorKey = keyof typeof ACTORS

declare global {
  interface Window {
    __STOCK_PREP_READY__?: boolean
    __STOCK_PREP_ACTOR__?: string
    __STOCK_PREP_SCENARIO__?: string
  }
}

function resolveActor(raw: string | null): ActorKey {
  return raw && Object.prototype.hasOwnProperty.call(ACTORS, raw) ? raw as ActorKey : 'operator'
}

// The Back scenarios mount the real embed host with this probe in place of the
// grid. Other scenarios mount the probe directly through the production route.
const stockPrepHarnessMultitableProbe = defineComponent({
  props: {
    sheetId: { type: String, default: '' },
    viewId: { type: String, default: '' },
    recordId: { type: String, default: '' },
  },
  setup(props) {
    const route = useRoute()
    return () => h('div', {
      'data-testid': 'stock-prep-harness-multitable-destination',
      'data-full-path': route.fullPath,
      'data-sheet-id': props.sheetId,
      'data-view-id': props.viewId,
      'data-record-id': props.recordId,
    }, '待填写')
  },
})

const harnessParams = new URLSearchParams(window.location.search)
// The toolbar's 「表设置」, mounted as MultitableWorkbench.vue mounts it: one per sheet.
const sheetSettingsToolbar = defineAsyncComponent(async () => {
  const { default: SheetSettings } = await import('../src/multitable/components/MetaMaterialChangeRules.vue')
  return defineComponent({
    props: { sheetId: { type: String, default: '' } },
    setup: props => () => h(SheetSettings, { key: props.sheetId, sheetId: props.sheetId, isZh: true }),
  })
})

// The document's scoped import map supplies this component only to the real embed host.
// Resolve production modules after priming the synthetic identity, as for the workspace below.
export default harnessParams.get('harnessSheetSettings') === 'true' ? sheetSettingsToolbar : harnessParams.get('harnessExecutionGrid') === 'true'
  ? defineAsyncComponent(async () => {
    const grids = import.meta.glob<{ default: Component }>([
      '../src/multitable/components/MetaGridTable.vue',
      '../src/multitable/components/StockPrepLightFill.vue',
    ])
    const [{ createExecutionCheckGrid }, { default: Grid }, { default: LightFill }, { multitableClient }] = await Promise.all([
      import('./stock-prep-fixtures'),
      grids['../src/multitable/components/MetaGridTable.vue'](),
      grids['../src/multitable/components/StockPrepLightFill.vue'](),
      import('../src/multitable/api/client'),
    ])
    return createExecutionCheckGrid(Grid, LightFill, multitableClient)
  })
  : stockPrepHarnessMultitableProbe

async function main(): Promise<void> {
  const params = new URLSearchParams(window.location.search)
  const browserHistory = params.get('harnessBrowserHistory') === 'true'
  const actorKey = resolveActor(params.get('actor'))
  const actor = ACTORS[actorKey]
  const scenario = params.get('scenario') ?? 'ready'

  // ---- identity, minted locally, zero network ------------------------------------------------
  // `primeSession` fills `useAuth`'s session cache so `getCurrentUserId()` answers WITHOUT a
  // `/api/auth/session` round trip (the ops panel calls it on mount), and it persists the same
  // roles/permissions snapshot the shell's `getAccessSnapshot()` reads. The explicit
  // `localStorage` writes below are not redundant: they must be in place before the FIRST module
  // that reads them evaluates, and `user_roles`/`user_permissions` is exactly what
  // `workbenchAccess.ts` flattens.
  localStorage.setItem('metasheet_locale', 'zh-CN')
  localStorage.setItem('tenantId', 'syn-tenant')
  localStorage.setItem('user_roles', JSON.stringify(actor.roles))
  localStorage.setItem('user_permissions', JSON.stringify(actor.permissions))

  const { useAuth } = await import('../src/composables/useAuth')
  useAuth().primeSession({
    data: {
      user: {
        id: 'syn-user-self',
        tenantId: 'syn-tenant',
        roles: [...actor.roles],
        permissions: [...actor.permissions],
      },
    },
  })
  // `primeSession` → `persistUserSnapshot` rewrites the two keys from the payload; re-assert them so
  // an actor whose payload projection ever drifts cannot silently widen the principal under test.
  localStorage.setItem('user_roles', JSON.stringify(actor.roles))
  localStorage.setItem('user_permissions', JSON.stringify(actor.permissions))

  const { default: StockPreparationWorkspace } = await import(
    '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
  )

  let multitableDestination: Component = stockPrepHarnessMultitableProbe
  if (browserHistory) {
    // Exercise the real host's route and history handling with the child selected above.
    const hosts = import.meta.glob<{ default: Component }>('../src/multitable/views/MultitableEmbedHost.vue')
    const loadHost = hosts['../src/multitable/views/MultitableEmbedHost.vue']
    if (!loadHost) throw new Error('Missing Multitable embed host')
    multitableDestination = (await loadHost()).default
  }
  const router = createRouter({
    // Only the Back acceptance case needs the browser history stack. Keep the harness document at its test URL.
    history: browserHistory ? createWebHashHistory() : createMemoryHistory(),
    routes: [
      { path: '/stock-prep', name: AppRouteNames.INTEGRATION_STOCK_PREPARATION, component: StockPreparationWorkspace },
      buildMultitableRoute(multitableDestination),
    ],
  })

  // The query is carried over VERBATIM: `?tab=` and `?projectNo=` are the shell's own deep links and
  // several acceptance items are written in them. `actor`/`scenario` ride along harmlessly — the
  // shell reads three named keys and ignores everything else.
  await router.push({ path: '/stock-prep', query: Object.fromEntries(params.entries()) })
  await router.isReady()

  const app = createApp(RouterView)
  app.use(router)
  app.mount('#app')

  document.documentElement.setAttribute('data-harness-actor', actorKey)
  document.documentElement.setAttribute('data-harness-scenario', scenario)
  window.__STOCK_PREP_ACTOR__ = actorKey
  window.__STOCK_PREP_SCENARIO__ = scenario
  window.__STOCK_PREP_READY__ = true
  window.dispatchEvent(new Event('stock-prep-harness-ready'))
}

void main()
