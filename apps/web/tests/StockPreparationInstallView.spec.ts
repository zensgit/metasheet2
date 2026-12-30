import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h as createVNode, nextTick, ref, shallowReactive, type App as VueApp, type Component } from 'vue'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// BOM备料 安装页 — the DOM half.
//
// §14 of docs/development/platform-overall-design/multitable-application-model-20260830.md:
// "安装不是「填表」,是「看默认值并确认」". This suite drives the real component over a mocked
// `apiFetch`, so the real services (installPlan.ts / installRun.ts) run underneath it.
//
// Guards (each RED-witnessed by mutation; see the PR body's mutation table):
//   V-01 every §14 row renders FROM the served manifest — display names, the read-only objectIds and
//        permission codes with their locked tags, config surfaces marked deployment data, the four
//        fences, the acceptance criteria
//   V-02 the defaults section is a READING, not a form: no input/select/textarea anywhere in it, and
//        no control at all beside a fence
//   V-03 a preflight blocker renders its code and the route's own paste-able `fix.run`, VERBATIM
//   V-04 SKIP IS RENDERED — a held step and a "deployment data not supplied yet" step both show as
//        SKIP with their reason, and the run still reports no failure
//   V-05 R-11: the run control renders only for a platform admin; a workbench admin sees the
//        defaults, the preflight and a line saying who runs it
//   V-06 stop-on-FAIL still renders every step that completed
//   V-07 VALUES-FREE: business values planted throughout the payloads never reach the DOM
//   V-08 a 2xx that is not this API's envelope renders FAIL — a gateway answering 200 with HTML must
//        never read as a provisioned table
//
// V-03 also covers the polluted-allowlist COUNT: the server withholds any sandbox write-allowlist
// entry outside the namespace, so the page can only ever report how many there were.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: [] as string[],
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

// Exact-code matching, the same double the workspace shell spec uses: the permission LADDER lives in
// workbenchAccess.ts and is exercised by stockPrepPermissionMatrix.spec.ts, so reproducing it here
// would only give the two a way to drift.
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasPermission: (permission: string) => h.permissions.includes(permission),
    hasAdminAccess: () => false,
    getAccessSnapshot: () => ({ isAdmin: false, roles: [], permissions: h.permissions }),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch }
})

import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import StockPreparationInstallView from '../src/components/integration/stockPreparation/StockPreparationInstallView.vue'

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-default' }

/** Planted business values / credentials. None may reach the DOM. */
const PLANTED_DRAWING_NO = 'DWG-51190-C'
const PLANTED_MATERIAL_CODE = 'MAT-KK7781'
const PLANTED_PROJECT_NAME = '涡轮增压器总成'
const PLANTED_DSN = 'sqlserver://sa:hunter2@10.2.3.4/PLM'
const FORBIDDEN = [PLANTED_DRAWING_NO, PLANTED_MATERIAL_CODE, PLANTED_PROJECT_NAME, PLANTED_DSN]

const LEDGER_OBJECT_ID = 'plm_stock_preparation_confirmation_decision'
const SANDBOX_NAMESPACE = 'plm_stock_preparation_sandbox'
const PACKS_PATH_ENV = 'INTEGRATION_CORE_STOCK_PREPARATION_CUSTOMER_PACKS_PATH'
const B2A_ENV = 'INTEGRATION_CORE_B2A_REGISTRY_PATH'

/** The catalog payload, shaped like the widened /api/platform/apps projection. */
function manifestPayload(): Record<string, unknown> {
  return {
    id: 'stock-preparation',
    displayName: 'BOM备料',
    version: '0.1.0',
    valueStatement: '从 PLM 拉取项目 BOM,逐层展开为备料明细;冲突交人工确认,人工列永不被系统覆盖。',
    permissions: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin'],
    permissionPolicy: {
      automaticHolders: [],
      note: 'R-11 映射零自动:安装只把三个码种子化,持有者为零。',
    },
    objects: [
      {
        id: 'confirmationDecisionLedger',
        name: '备料确认账本',
        backing: 'multitable',
        objectIdPolicy: 'fixed',
        objectId: LEDGER_OBJECT_ID,
        displayNames: { 'zh-CN': '备料确认账本', en: 'Stock Preparation Confirmation Decision' },
        columnCount: 16,
        ensure: { idempotent: true, method: 'POST', path: '/api/integration/stock-preparation/confirmation-decisions/ensure' },
        note: '受管对象,按需创建。',
      },
      {
        id: 'sandboxTarget',
        name: '备料沙箱目标表',
        backing: 'multitable',
        objectIdPolicy: 'from-config',
        objectIdNamespace: SANDBOX_NAMESPACE,
        objectIdFrom: { configSurface: 'customerPack', field: 'targetObjectId' },
        displayNames: { 'zh-CN': '备料沙箱目标表', en: 'PLM Stock Preparation Sandbox' },
        columnCount: 35,
        ensure: { idempotent: true, method: 'POST', path: '/api/integration/stock-preparation/sandbox-target/ensure' },
      },
    ],
    configSurfaces: [
      {
        id: 'customerPack',
        name: '客户包(装 ext_ 列与字典)',
        kind: 'deployment-data-file',
        envVar: PACKS_PATH_ENV,
        serverConfigKey: 'stockPreparationCustomerPacks',
        committed: false,
        note: '部署期数据,永不入库、永不经请求、永不进仓库。',
      },
    ],
    posture: {
      mode: 'reported-not-installed',
      installerMayModify: false,
      note: '这四道围栏只报状态,永远没有「修复」按钮。',
      entries: [
        { id: 'productionApply', expectedState: 'closed', what: '生产 Apply 关闭。' },
        { id: 'b2aTrialRegistry', expectedState: 'dormant', envVar: B2A_ENV, what: 'B2a 试用登记休眠。' },
      ],
    },
    acceptance: {
      verifiedBy: { script: 'scripts/ops/stock-prep-acceptance-bootstrap.mjs' },
      runbook: 'docs/development/takeover-beiliao-20260821/r6-upgrade-222-runbook.md',
      criteria: [
        { id: 'ext-columns-written-human-band-untouched', statement: 'ext_ 列出现非空值,而 human_preserved 一档保持为空。' },
        { id: 'second-refresh-all-skip', statement: '同配置的第二次 dry-run 计划全部为 skip。' },
      ],
    },
    // Planted: a projection that stringified the payload rather than reading named fields would
    // carry these into the DOM.
    instance: { config: { dsn: PLANTED_DSN, projectName: PLANTED_PROJECT_NAME } },
  }
}

const LEDGER_FIX = 'POST /api/integration/stock-preparation/confirmation-decisions/ensure {}'

function preflightPayload(options: { ready?: boolean; polluted?: number; posture?: Record<string, unknown> } = {}): Record<string, unknown> {
  const ready = options.ready !== false
  return {
    ready,
    blockerCount: ready ? 0 : 1,
    blockers: ready ? [] : [{
      code: 'STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY',
      what: `账本表尚未创建(drawing ${PLANTED_DRAWING_NO} 无关)`.replace(PLANTED_DRAWING_NO, 'n/a'),
      fix: {
        kind: 'http',
        method: 'POST',
        path: '/api/integration/stock-preparation/confirmation-decisions/ensure',
        body: {},
        run: LEDGER_FIX,
      },
    }],
    posture: {
      productionApply: { state: 'closed' },
      k3ExternalWrite: { state: 'permanently_disabled' },
      b2aTrialRegistry: { state: 'dormant', envVar: B2A_ENV },
      outboundHttpWrite: { state: 'unset', envVar: 'INTEGRATION_CORE_OUTBOUND_HTTP_WRITE_TARGETS' },
      ...options.posture,
    },
    checks: {
      // The count the server reports when the sandbox write-allowlist env holds something that is
      // not a sandbox objectId. The entries themselves never cross — the plugin filters them out
      // before the response exists (stock-preparation-preflight.cjs; plugin suite P-15).
      sandboxWriteAuthorization: { droppedNonNamespaceEntries: options.polluted ?? 0 },
    },
  }
}

/** Minimal well-formed source-preflight payload — only the fields the copilot-signals derivation reads. */
function sourcePreflightPayload(): Record<string, unknown> {
  return {
    ok: true,
    verdict: 'go',
    externalSystemId: 'plm-1',
    readPlanId: 'plan-1',
    rowCap: 200,
    checks: {
      reachability: { reachable: true, objectsProbed: 2, objectsAnswered: 2, failureCode: null },
      projectData: {
        entryObject: null, entryObjectPresent: true, matchField: 'x', rowsObserved: 1, exact: true,
        populatedMatchRows: 1, nodeTypeColumn: null, projectNodeType: null, projectNodeRows: null,
        hasProjectNumbers: true, livenessSamples: [], errorCode: null,
      },
      bomData: {
        bomHeadObject: null, bomHeadRows: 1, bomHeadExact: true, bomHeadPresent: true,
        bomDetailObject: null, bomDetailRows: 1, bomDetailExact: true, bomDetailPresent: true, hasBomRows: true,
      },
      bomStore: {
        store: 'bom-details', reason: 'ok', signals: [], strongSignals: [], volumeUndecidableAtCap: false,
        rowCap: 200, authorityBasis: null, dominanceRatio: 1, minLines: 0, candidates: [],
      },
      topology: {
        detectedBridge: 'order-module', reason: 'ok', bridgeSource: 'measured', declaredBridge: null,
        declarationContradictsMeasurement: false, measuredBridge: 'order-module', undecidableAtCap: false,
        rowCap: 200, configuredBridge: 'order-module', matchesConfigured: true, dominanceRatio: 1,
        minLines: 0, candidates: [],
      },
      presetMatch: {
        matchedBy: 'signature', presetId: null, reason: 'ok', tablesAnswered: 2,
        matchedSignatureTables: 0, requiredSignatureTables: null, missingSignatureTables: [],
      },
      quantityField: {
        carrierObject: null, carrierStore: 'bom-details', carrierUndecided: false, carrierShape: 'columnar-numeric',
        jsonSlotColumn: null, jsonFamilySlotKeys: [], jsonOtherKeyCount: 0, jsonPopulatedSlotRows: 0,
        slotsUndetectable: false, configuredField: 'qty', dictionaryObject: null, dictionaryReadable: false,
        dictionaryKeyColumn: null, dictionaryEnabledRows: 0, dictionarySlot: null, measuredSlot: 'qty',
        measuredNumericRatio: 0.9, measuredCandidates: [], qualifyingSlots: [], measuredAmbiguous: false,
        configuredAmongCandidates: true, resolvedSlot: 'qty', readingsAgree: true, matchesConfigured: true,
        numericDensityFloor: 0.5,
      },
    },
    blockers: [],
    warnings: [],
    probes: [
      { role: 'project', object: 'plm_order_head', present: true, rowsObserved: 5, exact: true, columns: ['proj_no', 'status'], errorCode: null },
      { role: 'bomDetail', object: 'plm_bom_detail', present: true, rowsObserved: 12, exact: true, columns: ['material_code', 'qty', 'status'], errorCode: null },
    ],
  }
}

interface RouteBehaviour {
  preflightReady?: boolean
  pollutedAllowlistCount?: number
  /** Merged over the boundaries that the health check reports. */
  preflightPosture?: Record<string, unknown>
  packs?: Array<Record<string, unknown>>
  ledgerStatus?: number
  sourcePreflight?: boolean
  sourcePreflightStatus?: number
  /** Merged over the source preflight's answer. */
  sourcePreflightData?: Record<string, unknown>
  /** What is missing can only be supplied on the deployment machine. */
  deploymentBlocker?: boolean
  /** Fail the MANIFEST read only — the one read this page issues without being asked. */
  manifestStatus?: number
  preflightStatus?: number
  /** What the source-binding GET answers; unset leaves an empty envelope, i.e. nothing chosen. */
  sourceBinding?: Record<string, unknown>
  sourceBindingStatus?: number
  /** Merged over the served manifest. */
  manifest?: Record<string, unknown>
}

function installRoutes(behaviour: RouteBehaviour = {}): void {
  const envelope = (data: unknown, status = 200): Response =>
    new Response(JSON.stringify({ ok: status < 400, data }), { status })

  h.apiFetch.mockImplementation(async (input: string) => {
    const url = String(input)
    if (url.includes('/api/platform/apps/stock-preparation')) {
      const status = behaviour.manifestStatus ?? 200
      if (status >= 400) return new Response(JSON.stringify({ ok: false }), { status })
      return new Response(JSON.stringify({ ...manifestPayload(), ...behaviour.manifest }), { status: 200 })
    }
    if (url.includes('/stock-preparation/source-preflight')) {
      if (behaviour.sourcePreflightStatus) {
        return new Response(JSON.stringify({ ok: false }), { status: behaviour.sourcePreflightStatus })
      }
      return envelope({ ...sourcePreflightPayload(), ...behaviour.sourcePreflightData })
    }
    if (behaviour.sourceBindingStatus && url.includes('/stock-preparation/source-binding')) {
      return new Response(JSON.stringify({ ok: false }), { status: behaviour.sourceBindingStatus })
    }
    if (behaviour.sourceBinding && url.includes('/stock-preparation/source-binding')) {
      return envelope(behaviour.sourceBinding)
    }
    if (url.includes('/stock-preparation/preflight') && (behaviour.preflightStatus ?? 200) >= 400) {
      return new Response(JSON.stringify({ ok: false }), { status: behaviour.preflightStatus })
    }
    if (url.includes('/stock-preparation/preflight') && behaviour.deploymentBlocker) {
      return envelope({
        ...preflightPayload({ ready: false }),
        blockers: [{ code: 'STOCK_PREP_CUSTOMER_PACK_NOT_CONFIGURED', what: 'n/a', fix: { kind: 'env', run: `${PACKS_PATH_ENV}=<path>` } }],
      })
    }
    if (url.includes('/stock-preparation/preflight')) {
      return envelope(preflightPayload({ ready: behaviour.preflightReady, polluted: behaviour.pollutedAllowlistCount, posture: behaviour.preflightPosture }))
    }
    if (url.includes('/confirmation-decisions/ensure')) {
      const status = behaviour.ledgerStatus ?? 200
      return status >= 400
        ? new Response(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN' } }), { status })
        : envelope({ mode: 'confirmation_decision_existing', projectName: PLANTED_PROJECT_NAME })
    }
    if (url.includes('/stock-preparation/customer-packs')) {
      const packs = behaviour.packs ?? []
      return envelope({ packCount: packs.length, packs })
    }
    if (url.includes('/sandbox-target/ensure')) {
      return envelope({ mode: 'sandbox_existing', ready: true, dsn: PLANTED_DSN })
    }
    // 批次标识 BI-7 (R-65): the pull-batch settings read — the realistic default is the switch-off 404 (C6: the panel
    // renders nothing), never the empty envelope below (which its strict clamp would refuse and paint as a line).
    if (url.includes('/stock-preparation/pull-batch/settings')) {
      return new Response(JSON.stringify({ ok: false, error: { code: 'STOCK_PREP_PULL_BATCH_SETTINGS_DISABLED' } }), { status: 404 })
    }
    return envelope({})
  })
}

async function flush(cycles = 8): Promise<void> {
  for (let turn = 0; turn < cycles; turn += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

describe('BOM备料 install page (§14 defaults for confirmation)', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.permissions = ['stock-prep:admin']
    h.apiFetch.mockReset()
    installRoutes()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  async function mountView(
    mode?: 'full' | 'wizard' | 'review',
    listeners: Record<string, unknown> = {},
  ): Promise<HTMLDivElement> {
    app = createApp(
      StockPreparationInstallView as Component,
      mode === undefined ? { scope: SCOPE, ...listeners } : { scope: SCOPE, mode, ...listeners },
    )
    app.mount(container!)
    await flush()
    return container!
  }

  function text(root: HTMLElement, selector: string): string {
    return (root.querySelector(selector) as HTMLElement | null)?.textContent ?? ''
  }

  // ---------------------------------------------------------------------------
  // V-01 the defaults
  // ---------------------------------------------------------------------------

  it('V-01: renders every §14 row from the served manifest', async () => {
    const root = await mountView()
    const defaultsSection = root.querySelector('[data-testid="stock-prep-install-defaults"]') as HTMLElement
    expect(defaultsSection).not.toBeNull()

    // Identity + the display name the owner set (read from the manifest, never restated here).
    expect(text(root, '[data-testid="stock-prep-install-app"]')).toContain('BOM备料')
    expect(text(root, '[data-testid="stock-prep-install-app"]')).toContain('stock-preparation')

    // Managed tables: display name (customer vocabulary) + the id nobody may retype.
    const objectRows = root.querySelectorAll('[data-testid="stock-prep-install-object-row"]')
    expect(objectRows.length).toBe(2)
    expect(Array.from(objectRows, (row) => row.querySelectorAll('td')[2].textContent?.trim())).toEqual(['16', '35'])
    expect(defaultsSection.textContent).toContain('备料确认账本')
    expect(text(root, '[data-testid="stock-prep-install-object-id"]')).toContain(LEDGER_OBJECT_ID)
    // The from-config object shows its NAMESPACE and where the concrete id comes from — the two
    // facts that stopped operators inventing table names.
    expect(text(root, '[data-testid="stock-prep-install-object-namespace"]')).toContain(SANDBOX_NAMESPACE)
    expect(defaultsSection.textContent).toContain('customerPack.targetObjectId')
    // ...and both id cells are tagged read-only.
    expect(objectRows[0].textContent).toContain('不可改')

    // Permission codes, and R-11's zero automatic holders stated rather than inferred.
    const permissions = text(root, '[data-testid="stock-prep-install-permissions"]')
    for (const code of ['stock-prep:read', 'stock-prep:operate', 'stock-prep:admin']) {
      expect(permissions).toContain(code)
    }
    expect(permissions).toContain('不可改')
    // ...each led by WHAT THE HOLDER CAN DO, not by the code (2026-08-31 plain-language wave).
    expect(permissions).toContain('填写数据')
    expect(permissions).toContain('管理表结构')
    // R-11's zero automatic holders, said the way the person reading it needs to hear it: nobody
    // holds these yet and an admin has to assign them. The manifest's own wording is not lost — it
    // is in the panel's 技术详情 disclosure, asserted below.
    const holders = text(root, '[data-testid="stock-prep-install-permission-holders"]')
    expect(holders).toContain('暂无人持有')
    expect(holders).toContain('管理员')

    // Config surfaces: what has to be set up on the server, named by their ENV VAR (never a value).
    const surface = root.querySelector('[data-testid="stock-prep-install-config-surface"]') as HTMLElement
    expect(surface.textContent).toContain('装在服务器上')
    expect(surface.textContent).toContain(PACKS_PATH_ENV)

    // Fences: shown, with the contract that no installer may arm one.
    const fences = root.querySelectorAll('[data-testid="stock-prep-install-posture-entry"]')
    expect(fences.length).toBe(2)
    expect(fences[0].textContent).toContain('productionApply')
    expect(fences[0].textContent).toContain('closed')
    // §4's 「只展示,无开关」 contract, said as a promise rather than as a posture name: this page
    // reports the boundaries and offers no switch, and an unset/closed reading is the correct one.
    const noSwitch = text(root, '[data-testid="stock-prep-install-no-switch"]')
    expect(noSwitch).toContain('没有开关')
    expect(noSwitch).toContain('不是漏配')
    expect(text(root, '[data-testid="stock-prep-install-installer-may-modify"]')).toContain('false')

    // Acceptance: what "installed" means, and who proves it.
    const acceptance = text(root, '[data-testid="stock-prep-install-acceptance"]')
    expect(acceptance).toContain('ext-columns-written-human-band-untouched')
    expect(acceptance).toContain('second-refresh-all-skip')
    expect(defaultsSection.textContent).toContain('scripts/ops/stock-prep-acceptance-bootstrap.mjs')
  })

  // ---------------------------------------------------------------------------
  // V-02 a reading, not a form
  // ---------------------------------------------------------------------------

  it('V-02: the defaults are a READING — no field to fill and no switch beside a fence', async () => {
    const root = await mountView()
    const defaultsSection = root.querySelector('[data-testid="stock-prep-install-defaults"]') as HTMLElement

    // §14's judgement criterion: "客户全程零填空". A rename box here would also contradict §12 —
    // display names are adjusted in the multitable, and the page says so instead of offering one.
    expect(defaultsSection.querySelectorAll('input').length).toBe(0)
    expect(defaultsSection.querySelectorAll('select').length).toBe(0)
    expect(defaultsSection.querySelectorAll('textarea').length).toBe(0)
    // §4: "posture 四项只展示,永无「修复」按钮" — and the whole defaults panel carries no control.
    expect(defaultsSection.querySelectorAll('button').length).toBe(0)
    // The sentence about renaming in the multitable is in the shell's help drawer (Workspace spec).
  })

  // ---------------------------------------------------------------------------
  // V-03 the preflight and its verbatim fixes
  // ---------------------------------------------------------------------------

  it('V-03: a blocker renders its code and the route\'s own paste-able fix line, verbatim', async () => {
    installRoutes({ preflightReady: false })
    const root = await mountView()

    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()

    expect(text(root, '[data-testid="stock-prep-install-preflight-result"]')).toContain('未就绪')
    const blocker = root.querySelector('[data-testid="stock-prep-install-blocker"]') as HTMLElement
    expect(blocker.textContent).toContain('STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY')
    // VERBATIM — the operator copies this line; rewriting it would be rewriting the fix.
    expect(text(root, '[data-testid="stock-prep-install-blocker-fix"]').trim()).toBe(LEDGER_FIX)

    // Posture is reported below, states only, and with no control anywhere near it.
    const fences = root.querySelectorAll('[data-testid="stock-prep-install-preflight-posture"]')
    expect(fences.length).toBe(4)
    for (const label of root.querySelectorAll('.stock-prep-install__tag--locked')) {
      expect(label.textContent, 'a state in words, not the served token').not.toMatch(/[a-z]/)
    }
    const preflightPanel = root.querySelector('[data-testid="stock-prep-install-preflight"]') as HTMLElement
    // One button in the whole panel: "run preflight". No fix button, no arm button.
    expect(preflightPanel.querySelectorAll('button').length).toBe(1)
  })

  it('V-03: a boundary that is not as promised says what was found', async () => {
    installRoutes({
      preflightPosture: {
        productionApply: { state: 'configured' }, b2aTrialRegistry: { state: 'armed' },
        carryTargetBinding: { state: 'not_derived' }, outboundHttpWrite: { state: 'set' },
      },
    })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()
    expect(Array.from(root.querySelectorAll('[data-testid="stock-prep-install-fence"]')).map((row) => row.querySelector('em')?.textContent))
      .toEqual(['实际已配置', '永久禁用', '实际已启用', '实际已配置', '不一致'])
  })

  it('V-03: a polluted sandbox allowlist is reported as a COUNT — the page never receives the entries', async () => {
    // The server withholds any allowlist entry outside the sandbox namespace before the response
    // exists (stock-preparation-preflight.cjs; plugin suite P-15 proves it, including with a
    // connection string seeded into that env). All this side can ever have is the count, and it must
    // say so rather than leave a polluted deployment looking clean.
    installRoutes({ preflightReady: false, pollutedAllowlistCount: 3 })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()

    const notice = text(root, '[data-testid="stock-prep-install-allowlist-polluted"]')
    expect(notice).toContain('3')
    expect(notice).toContain('命名空间')

    // ...and a clean deployment gets no notice at all: the line has to distinguish states.
    if (app) app.unmount()
    app = null
    container!.innerHTML = ''
    installRoutes({ preflightReady: false })
    const clean = await mountView()
    ;(clean.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()
    expect(clean.querySelector('[data-testid="stock-prep-install-allowlist-polluted"]')).toBeNull()
  })

  // ---------------------------------------------------------------------------
  // V-04 SKIP IS RENDERED
  // ---------------------------------------------------------------------------

  it('V-04: SKIP is rendered with its reason — a held plan is human work, not a broken install', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    // Deployment data not supplied yet: the ledger provisions, the pack catalog is empty.
    installRoutes({ packs: [] })
    const root = await mountView()

    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    const stepsByKey = new Map<string, HTMLElement>()
    for (const node of root.querySelectorAll('[data-testid="stock-prep-install-step"]')) {
      stepsByKey.set((node as HTMLElement).dataset.step as string, node as HTMLElement)
    }
    expect(stepsByKey.size).toBe(9)

    // The dynamic SKIP: the ledger IS provisioned and the reason says the pack is what is missing.
    const managed = stepsByKey.get('managed-tables')!
    expect(managed.dataset.status).toBe('skip')
    expect(managed.textContent).toContain('SKIP')
    expect(managed.textContent).toContain('客户包未配置')
    expect(managed.textContent).toContain('ledgerMode=confirmation_decision_existing')

    // The five HELD steps: each SKIP, each carrying the reason it is held.
    for (const key of ['source-wiring', 'confirmation-queue', 'acceptance-dry-run', 'acceptance-apply', 'acceptance-idempotent']) {
      const node = stepsByKey.get(key)!
      expect(node.dataset.status, `${key} must render as SKIP`).toBe('skip')
      expect((node.textContent ?? '').length, `${key} must say why it is held`).toBeGreaterThan(20)
    }
    // ...and the queue names the load-bearing order it is part of.
    expect(stepsByKey.get('confirmation-queue')!.textContent).toContain('先排空')

    // A run of OK + SKIP has NOT failed. Saying so is the whole point of a first-class SKIP.
    const summary = text(root, '[data-testid="stock-prep-install-summary"]')
    expect(summary).toContain('FAIL 0')
    // The verdict answers 「装好了吗?」 in words before the tally that an implementer scans for.
    expect(summary).toContain('没有失败')
    expect(text(root, '[data-testid="stock-prep-install-verdict"]')).toContain('装好了')
    expect(root.querySelectorAll('[data-status="fail"]').length).toBe(0)
  })

  // ---------------------------------------------------------------------------
  // COPILOT SIGNALS — the dead-control fix: 获取列映射建议 must not be permanently disabled.
  // ---------------------------------------------------------------------------

  it('copilot signals stay null (button stays disabled, empty-state copy shows) until a source preflight lands', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes()
    const root = await mountView()

    const propose = root.querySelector('[data-testid="copilot-propose"]') as HTMLButtonElement
    expect(propose).not.toBeNull()
    expect(propose.disabled).toBe(true)
    expect(root.textContent || '').toContain('尚无来源结构信号')
  })

  it('copilot signals become non-null and the propose button enables once the source preflight succeeds', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes({ sourceBinding: boundSource() })
    const root = await mountView()

    const runSource = root.querySelector('[data-testid="stock-prep-source-preflight-run"]') as HTMLButtonElement
    expect(runSource).not.toBeNull()
    runSource.click()
    await flush()

    const propose = root.querySelector('[data-testid="copilot-propose"]') as HTMLButtonElement
    expect(propose.disabled).toBe(false)
    expect(root.textContent || '').not.toContain('尚无来源结构信号')
  })

  // ---------------------------------------------------------------------------
  // V-09 / V-10 — the two behaviours the plain-language rewrite must not regress
  // ---------------------------------------------------------------------------

  it('V-09: a skipped step still renders its REASON — the sentence that stops SKIP reading as failure', async () => {
    // The rewrite turned `SKIP` into 跳过 and put the raw token beside it. The load-bearing half is
    // NOT the badge: it is the reason underneath, which says why this step was skipped and whether
    // that is a problem. A SKIP with no reason is indistinguishable from a broken install, which is
    // the exact confusion this page existed to cause and now exists to prevent.
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes({ packs: [] })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    const managed = root.querySelector(
      '[data-testid="stock-prep-install-step"][data-step="managed-tables"]',
    ) as HTMLElement
    expect(managed.dataset.status).toBe('skip')
    // 跳过, in words, in the colour the panel already uses for that state.
    expect(managed.textContent).toContain('跳过')

    const reason = managed.querySelector('[data-testid="stock-prep-install-step-reason"]') as HTMLElement
    expect(reason, 'a skipped step must carry a reason element').not.toBeNull()
    const reasonText = (reason.textContent ?? '').trim()
    expect(reasonText.length, 'the reason must not be blank').toBeGreaterThan(20)
    expect(reasonText).toContain('客户包未配置')
    // ...and it must say this is outstanding work rather than a failure.
    expect(reasonText).toContain('不是安装失败')

    // Every HELD step carries one too — those are the five that are ALWAYS skipped, so a blank
    // reason there would leave the operator with five unexplained amber lines and no next step.
    for (const key of ['source-wiring', 'confirmation-queue', 'acceptance-dry-run', 'acceptance-apply', 'acceptance-idempotent']) {
      const step = root.querySelector(`[data-testid="stock-prep-install-step"][data-step="${key}"]`) as HTMLElement
      const held = step.querySelector('[data-testid="stock-prep-install-step-reason"]') as HTMLElement
      expect(held, `${key} must carry a reason element`).not.toBeNull()
      expect((held.textContent ?? '').trim().length, `${key} must say why it is skipped`).toBeGreaterThan(20)
    }
  })

  it('V-10: the 技术详情 disclosure carries the paste-able fix line VERBATIM', async () => {
    // Plain language is the default and the technical detail is DEMOTED, never deleted. The fix line
    // is the sharpest case: an operator copies it into a terminal, so a summarised, prettified or
    // re-composed version is a WRONG fix. It has to survive the rewrite byte-for-byte, inside a real
    // disclosure that is keyboard-operable and reports its own state.
    installRoutes({ preflightReady: false })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()

    const disclosure = root.querySelector('[data-testid="stock-prep-install-preflight-tech"]') as HTMLDetailsElement
    expect(disclosure, 'the preflight panel must carry a technical disclosure').not.toBeNull()
    expect(disclosure.tagName.toLowerCase(), 'a real <details>, not a CSS-only hide').toBe('details')

    // Collapsed by default, and the state is on the summary rather than implied.
    const summary = disclosure.querySelector('summary') as HTMLElement
    expect(summary).not.toBeNull()
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(disclosure.open).toBe(false)
    summary.click()
    await nextTick()
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    expect(disclosure.open).toBe(true)

    // THE fix line, inside that disclosure, verbatim and alone in its element.
    const fix = disclosure.querySelector('[data-testid="stock-prep-install-blocker-fix"]') as HTMLElement
    expect(fix, 'the fix line must live inside the technical disclosure').not.toBeNull()
    expect((fix.textContent ?? '').trim()).toBe(LEDGER_FIX)

    // ...and the blocker itself reads as a sentence out in the open, with its code subordinate.
    const blocker = root.querySelector('[data-testid="stock-prep-install-blocker"]') as HTMLElement
    expect(blocker.textContent).toContain('确认账本这张表还没建好')
    expect(text(root, '[data-testid="stock-prep-install-blocker-next"]')).toContain('开始安装')
    expect(blocker.textContent).toContain('STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY')
  })

  // ---------------------------------------------------------------------------
  // V-05 R-11 on the run control
  // ---------------------------------------------------------------------------

  it('V-05: the run control is platform-admin only; a workbench admin is told who runs it', async () => {
    h.permissions = ['stock-prep:admin']
    const workbenchAdmin = await mountView()
    expect(workbenchAdmin.querySelector('[data-testid="stock-prep-install-run"]')).toBeNull()
    expect(text(workbenchAdmin, '[data-testid="stock-prep-install-run-denied"]')).toContain('平台管理员')
    // ...but the defaults and the preflight ARE theirs: nothing on this page 403s for them.
    expect(workbenchAdmin.querySelector('[data-testid="stock-prep-install-defaults"]')).not.toBeNull()
    expect(workbenchAdmin.querySelector('[data-testid="stock-prep-install-preflight-run"]')).not.toBeNull()

    if (app) app.unmount()
    app = null
    container!.innerHTML = ''

    h.permissions = ['stock-prep:admin', 'integration:admin']
    const platformAdmin = await mountView()
    expect(platformAdmin.querySelector('[data-testid="stock-prep-install-run"]')).not.toBeNull()
    expect(platformAdmin.querySelector('[data-testid="stock-prep-install-run-denied"]')).toBeNull()
  })

  // ---------------------------------------------------------------------------
  // V-06 stop on FAIL, render what completed
  // ---------------------------------------------------------------------------

  it('V-06: a FAIL stops the run and everything that completed stays on screen', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes({ ledgerStatus: 403 })
    const root = await mountView()

    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    const preflightStep = root.querySelector('[data-testid="stock-prep-install-step"][data-step="preflight"]') as HTMLElement
    expect(preflightStep.dataset.status).toBe('ok')
    const managed = root.querySelector('[data-testid="stock-prep-install-step"][data-step="managed-tables"]') as HTMLElement
    expect(managed.dataset.status).toBe('fail')
    expect(managed.textContent).toContain('status=403')
    // Steps after the failure are listed but never ran.
    const pack = root.querySelector('[data-testid="stock-prep-install-step"][data-step="customer-pack"]') as HTMLElement
    expect(pack.dataset.status).toBe('pending')
    expect(text(root, '[data-testid="stock-prep-install-summary"]')).toContain('managed-tables')
  })

  // ---------------------------------------------------------------------------
  // P0-8 — action → result → AUTO-REREAD: a successful run repaints the preflight card on its own.
  // ---------------------------------------------------------------------------

  it('P0-8: a successful install run RE-READS the preflight card — no separate click needed', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    // A mutable behaviour object: `installRoutes` closes over it and re-reads `.preflightReady` on
    // EVERY GET, so flipping it between actions simulates "the run itself fixed what the earlier
    // check complained about" without a second `installRoutes()` call tearing down the mock.
    const behaviour: RouteBehaviour = { preflightReady: false, packs: [] }
    installRoutes(behaviour)
    const root = await mountView()

    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()
    expect(text(root, '[data-testid="stock-prep-install-preflight-result"]')).toContain('未就绪')

    behaviour.preflightReady = true
    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    // The run's OWN final preflight read repaints this line — the "检查一下" button above was
    // pressed exactly once, before the run, never again.
    expect(text(root, '[data-testid="stock-prep-install-preflight-result"]')).toContain('都齐了')
  })

  // ---------------------------------------------------------------------------
  // V-08 a proxy answering 200 with HTML must not read as a finished install
  // ---------------------------------------------------------------------------

  it('V-08: a 2xx that is not the API envelope renders FAIL, not OK', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes()
    // Everything up to the ledger ensure behaves; the ensure gets an auth proxy's sign-in page.
    const good = h.apiFetch.getMockImplementation() as (input: string) => Promise<Response>
    h.apiFetch.mockImplementation(async (input: string) => (
      String(input).includes('/confirmation-decisions/ensure')
        ? new Response('<!doctype html><title>Sign in</title>', { status: 200, headers: { 'Content-Type': 'text/html' } })
        : good(input)
    ))

    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    const managed = root.querySelector('[data-testid="stock-prep-install-step"][data-step="managed-tables"]') as HTMLElement
    expect(managed.dataset.status, 'a 200 carrying HTML must not read as a provisioned table').toBe('fail')
    expect(managed.textContent).toContain('status=200')
    // The operator is told WHICH failure this is — a gateway answered, not the server refusing.
    expect(managed.textContent).toContain('网关')
    expect(text(root, '[data-testid="stock-prep-install-summary"]')).toContain('FAIL 1')
    // And nothing of the HTML body reaches the page.
    expect(root.textContent ?? '').not.toContain('Sign in')
  })

  // ---------------------------------------------------------------------------
  // V-07 values-free
  // ---------------------------------------------------------------------------

  it('V-07: no planted business value or credential reaches the DOM', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    installRoutes({ preflightReady: false, packs: [] })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement).click()
    await flush()
    ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
    await flush(14)

    const rendered = root.textContent ?? ''
    for (const forbidden of FORBIDDEN) {
      expect(rendered, `values-free: "${forbidden}" reached the DOM`).not.toContain(forbidden)
    }
    // Positive control: the page IS populated, so the assertion above is not vacuous.
    expect(rendered).toContain(LEDGER_OBJECT_ID)
    expect(rendered).toContain('STOCK_PREP_CONFIRMATION_LEDGER_NOT_READY')
  })

  // ---------------------------------------------------------------------------
  // P0-4: 「部署」向导已渲染, mounted FIRST — the design's "寄生在既有 install tab 顶部" hand-off.
  // The wizard's own behaviour has its own suite (StockPreparationGettingStarted.spec.ts); this is
  // only the mount-point contract — it is present, and it renders BEFORE every existing card, so
  // "existing card testids and order are untouched" stays checkable from this file alone.
  // ---------------------------------------------------------------------------

  it('P0-4: the getting-started wizard is mounted, ahead of every existing card', async () => {
    const root = await mountView()
    const wizard = root.querySelector('[data-testid="stock-prep-getting-started"]')
    expect(wizard).not.toBeNull()

    const intro = root.querySelector('[data-testid="stock-prep-install-intro"]')
    expect(intro).not.toBeNull()
    // DOCUMENT_POSITION_FOLLOWING: `intro` comes AFTER `wizard` in tree order.
    // eslint-disable-next-line no-bitwise
    expect(Boolean(wizard!.compareDocumentPosition(intro!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    // The seven-step map renders too — the wizard is not an empty shell at this mount point.
    // SEVEN since ①拆分 (2026-09-10): 「登记外接数据源」 and 「新增 SQL 绑定」 are two acts
    // with two controls and two different reads, so they are two rows.
    expect(root.querySelectorAll('[data-testid="stock-prep-getting-started-step"]').length).toBe(7)
  })

  it('P0-4: a MANIFEST failure does not repaint the wizard\'s ④ badge, and a good check does not clear its banner', async () => {
    // `errorStatus` is the page-wide banner slot, shared by three actions. Feeding it to the wizard
    // meant the manifest read — which runs on mount, unprompted — decided what 「建表 + 装列」 said.
    // A deployment whose backend is simply down was told step ④ was 「卡住了」 / 「? 看不到」 before
    // anyone had pressed a single button. The preflight now has its own slot.
    installRoutes({ manifestStatus: 500 })
    const root = await mountView()
    // The banner still fires — this is a real read failure and the page says so.
    expect(root.querySelector('[data-testid="stock-prep-install-error"]')).not.toBeNull()
    // ...but ④ says what its OWN read answered (the page ran it, and it passed), not blocked or unknown.
    const step = root.querySelector('[data-testid="stock-prep-getting-started-step"][data-step="install-tables"]') as HTMLElement
    expect(step.dataset.badge).toBe('done')
  })

  // ---------------------------------------------------------------------------
  // P0-7 —— 诚实文案 that this page did not carry before. Each is a line about what a
  // control/verdict MEANS, positioned where the misreading actually happens.
  // ---------------------------------------------------------------------------

  it('P0-7a: the two-preflight relation sentence sits BETWEEN the two cards and matches the page order', async () => {
    const root = await mountView()
    const relation = root.querySelector('[data-testid="stock-prep-install-preflight-relation"]') as HTMLElement
    expect(relation).not.toBeNull()

    const deployment = root.querySelector('[data-testid="stock-prep-install-preflight"]') as HTMLElement
    const source = root.querySelector('[data-testid="stock-prep-source-preflight"]') as HTMLElement
    // eslint-disable-next-line no-bitwise
    expect(Boolean(deployment.compareDocumentPosition(relation) & Node.DOCUMENT_POSITION_FOLLOWING), 'after the deployment card').toBe(true)
    // eslint-disable-next-line no-bitwise
    expect(Boolean(source.compareDocumentPosition(relation) & Node.DOCUMENT_POSITION_PRECEDING), 'before the source card').toBe(true)
    // It is INSIDE neither card, so 上面/下面 mean the two cards and not a heading.
    expect(deployment.contains(relation)).toBe(false)
    expect(source.contains(relation)).toBe(false)

    // ...and it points the right way round for THIS page's order: this system above, customer below.
    const said = relation.textContent ?? ''
    const aboveIsSystem = said.indexOf('这台系统') < said.indexOf('客户的库')
    expect(aboveIsSystem, `the sentence must follow the page order: ${said}`).toBe(true)
  })

  it('P0-7b: the source-preflight button says it never runs by itself (D6/I-12)', async () => {
    h.permissions = ['stock-prep:admin', 'integration:read']
    const root = await mountView()
    const note = root.querySelector('[data-testid="stock-prep-source-preflight-button-note"]')
    expect(note).not.toBeNull()
    expect(note!.textContent).toContain('不会自动跑')
    // The denied line is its own `v-if`, not the tail of a chain, so it is absent here.
    expect(root.querySelector('[data-testid="stock-prep-source-preflight-denied"]')).toBeNull()
  })

  it('P0-7b\': a caller who cannot run it sees the denied line and NOT the button note', async () => {
    const root = await mountView()
    expect(root.querySelector('[data-testid="stock-prep-source-preflight-button-note"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-source-preflight-denied"]')).not.toBeNull()
  })

  it('P0-7c: a no-go verdict is labelled a diagnosis, not a gate (I-10/G5)', async () => {
    h.permissions = ['stock-prep:admin', 'integration:read']
    installRoutes({ sourcePreflight: true })
    h.apiFetch.mockImplementation(async (input: string) => {
      const url = String(input)
      if (url.includes('/api/platform/apps/stock-preparation')) {
        return new Response(JSON.stringify(manifestPayload()), { status: 200 })
      }
      if (url.includes('/stock-preparation/source-preflight')) {
        const payload = { ...sourcePreflightPayload(), verdict: 'no-go' }
        return new Response(JSON.stringify({ ok: true, data: payload }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })
    const root = await mountView()
    ;(root.querySelector('[data-testid="stock-prep-source-preflight-run"]') as HTMLButtonElement).click()
    await flush()
    const disclaimer = root.querySelector('[data-testid="stock-prep-source-preflight-no-go-disclaimer"]')
    expect(disclaimer, 'a no-go reading owes the reader this sentence').not.toBeNull()
    expect(disclaimer!.textContent).toContain('不是一道闸门')
  })

  it('P0-5: the page\'s read failure renders two lines and offers a values-free copy payload', async () => {
    installRoutes({ manifestStatus: 500 })
    const root = await mountView()
    expect(root.querySelector('[data-testid="stock-prep-install-error-next"]')?.textContent?.trim().length ?? 0).toBeGreaterThan(0)
    expect(root.querySelector('[data-testid="stock-prep-install-error-copy"]')).not.toBeNull()
  })

  // ---------------------------------------------------------------------------
  // P1-7 — the three-region reorg. ① (the wizard, mounted first) is unchanged and already covered by
  // the P0-4 tests above. These three pin ② (「会装哪些东西」split into <details>, first section
  // open) and ③ (the new 「体检与安装」 wrapper, including the one card that MOVES into it —
  // StockPreparationSourceBindingPanel — and the new error-code drawer mounted at its foot).
  // ---------------------------------------------------------------------------

  it('P1-7a: 「会装哪些东西」splits into <details> — first section open, the rest collapsed', async () => {
    const root = await mountView()
    const defaultsSection = root.querySelector('[data-testid="stock-prep-install-defaults"]') as HTMLElement
    const folds = Array.from(defaultsSection.querySelectorAll('[data-testid="stock-prep-install-fold"]')) as HTMLDetailsElement[]
    // 五段:会建哪几张表 / 装好之后谁能做什么 / 需要在服务器上准备的东西 / 系统绝对不会做的事 / 怎么算装成功了
    expect(folds.length).toBe(5)
    expect(folds.map((fold) => fold.tagName.toLowerCase()), 'a real <details>, not a CSS-only hide').toEqual(Array(5).fill('details'))
    expect(folds[0].dataset.fold).toBe('objects')
    expect(folds[0].open, 'the first section (哪几张表) renders expanded').toBe(true)
    for (const fold of folds.slice(1)) {
      expect(fold.open, `${fold.dataset.fold} must start collapsed`).toBe(false)
    }

    // Collapsed does NOT mean absent from the DOM: V-01 above already reads every one of these rows
    // by testid regardless of which <details> it now sits inside — restated here as the structural
    // guarantee the split depends on, using a row inside a COLLAPSED section (config surfaces, the
    // third fold) rather than the open first one.
    const configFold = folds.find((fold) => fold.dataset.fold === 'config-surfaces')!
    expect(configFold.open).toBe(false)
    expect(configFold.querySelector('[data-testid="stock-prep-install-config-surface"]')).not.toBeNull()
    expect(configFold.textContent).toContain('装在服务器上')

    // V-02's "no button in this panel" still holds: <summary> is not a <button>.
    expect(defaultsSection.querySelectorAll('button').length).toBe(0)

    // A11Y: the five section titles must STILL be headings. Replacing each <h4> with a bare <summary>
    // would drop this whole region out of the screen-reader outline — heading navigation through
    // 「会装哪些东西」would silently stop working, and no other assertion here would notice.
    for (const fold of folds) {
      const summary = fold.querySelector('summary')!
      expect(summary, `${fold.dataset.fold} needs a <summary>`).not.toBeNull()
      const heading = summary.querySelector('h4')
      expect(heading, `${fold.dataset.fold}'s summary must still carry its <h4>`).not.toBeNull()
      expect(heading!.textContent?.trim().length ?? 0).toBeGreaterThan(0)
    }
  })

  it('P1-7b: 「体检与安装」wraps the preflight, source-preflight and run panels', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    const root = await mountView()
    const review = root.querySelector('[data-testid="stock-prep-install-review-section"]') as HTMLElement
    expect(review, 'the review region must exist').not.toBeNull()

    for (const testid of [
      'stock-prep-install-preflight',
      'stock-prep-install-preflight-relation',
      'stock-prep-source-preflight',
      'stock-prep-install-run-panel',
    ]) {
      const node = root.querySelector(`[data-testid="${testid}"]`)
      expect(node, `${testid} must still render`).not.toBeNull()
      expect(review.contains(node), `${testid} must sit inside the review region`).toBe(true)
    }

    // 「会装哪些东西」is region ②, not part of region ③ — the two must not nest either way.
    const defaults = root.querySelector('[data-testid="stock-prep-install-defaults"]') as HTMLElement
    expect(review.contains(defaults)).toBe(false)
    expect(defaults.contains(review)).toBe(false)
  })

  it('P1-7b: the source-binding panel STAYS under the wizard — after it, above ②, outside ③', async () => {
    // The wizard's step ③「告诉备料用这条源」has no button, no anchor and no scroll of its own:
    // StockPreparationSourceBindingPanel IS its only execution site. An earlier draft of this wave
    // moved that panel below ②'s ~240 template lines, which left the wizard's next action somewhere
    // the reader had to go hunting for — and nothing in this suite noticed, because every other
    // assertion locates by testid and testids are position-independent. This pins the ORDER itself.
    h.permissions = ['stock-prep:admin', 'integration:admin']
    const root = await mountView()
    const binding = root.querySelector('[data-testid="stock-prep-source-binding"]') as HTMLElement
    const wizard = root.querySelector('[data-testid="stock-prep-getting-started"]') as HTMLElement
    const defaults = root.querySelector('[data-testid="stock-prep-install-defaults"]') as HTMLElement
    const review = root.querySelector('[data-testid="stock-prep-install-review-section"]') as HTMLElement
    expect(binding, 'the source-binding panel must still render').not.toBeNull()
    expect(wizard, 'the wizard must still render').not.toBeNull()
    expect(defaults, 'the manifest defaults card must render on this route double').not.toBeNull()

    const afterWizard = (wizard.compareDocumentPosition(binding) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    const beforeDefaults = (defaults.compareDocumentPosition(binding) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
    expect(afterWizard, 'source binding must follow the wizard').toBe(true)
    expect(beforeDefaults, 'source binding must precede 「会装哪些东西」').toBe(true)
    expect(review.contains(binding), 'and must NOT have been swept into region ③').toBe(false)
  })

  it('the source panel has exactly one instance per page, and 「部署」 holds it inside step ③', async () => {
    h.permissions = ['stock-prep:admin', 'integration:admin']
    const wizard = await mountView('wizard')
    expect(wizard.querySelectorAll('[data-testid="stock-prep-source-binding"]').length).toBe(1)
    const step = wizard.querySelector('[data-testid="stock-prep-getting-started-step"][data-step="source-bind"]')!
    expect(step.querySelector('[data-testid="stock-prep-source-binding"]')).not.toBeNull()

    for (const mode of ['review', 'full'] as const) {
      app!.unmount()
      const page = await mountView(mode)
      expect(page.querySelectorAll('[data-testid="stock-prep-source-binding"]').length, mode).toBe(1)
    }
  })

  it('P1-7c: the page points at the one error-code table instead of carrying a second copy', async () => {
    const onNavigateStage = vi.fn()
    const onOpenCodeHelp = vi.fn()
    const root = await mountView('review', { onNavigateStage, onOpenCodeHelp })
    expect(root.querySelector('[data-testid="stock-prep-code-help"]')).toBeNull()
    const pointer = root.querySelector('[data-testid="stock-prep-install-code-pointer"]') as HTMLElement
    expect(pointer.textContent).toContain('帮助')
    // The table is in the shell's help drawer. Changing page instead would clear the result being looked up.
    ;(pointer.querySelector('button') as HTMLButtonElement).click()
    expect(onOpenCodeHelp).toHaveBeenCalledTimes(1)
    expect(onNavigateStage).not.toHaveBeenCalled()
  })

  // ---------------------------------------------------------------------------
  // 数据来源与体检: what a reader sees before opening anything
  // ---------------------------------------------------------------------------

  const PLATFORM = ['stock-prep:admin', 'integration:admin']

  function boundSource(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const kind = { kind: 'data-source:sql-readonly', kindLabel: { zh: '只读库', en: 'Read-only DB' } }
    return {
      actionId: 'plm.stock-preparation.pull-bom.v1',
      effectiveExternalSystemId: sourcePreflightPayload().externalSystemId,
      effectiveSourceKind: kind.kind,
      origin: 'deploy_default',
      persistedBinding: null,
      effectiveSourceProblem: null,
      takesEffectWithoutRestart: true,
      eligibleSources: [{
        externalSystemId: sourcePreflightPayload().externalSystemId, name: '合成只读源', ...kind,
        projectId: null, status: 'active', workspaceScoped: false,
      }],
      ...overrides,
    }
  }

  function strip(root: HTMLElement): Record<string, { text: string; tone: string | undefined }> {
    return Object.fromEntries(Array.from(root.querySelectorAll<HTMLElement>('[data-testid="stock-prep-install-status-cell"]'))
      .map((cell) => [cell.dataset.cell!, { text: cell.querySelector('dd')!.textContent!.trim(), tone: cell.dataset.tone }]))
  }

  async function press(root: HTMLElement, testid: string): Promise<void> {
    ;(root.querySelector(`[data-testid="${testid}"]`) as HTMLButtonElement).click()
    await flush(16)
  }

  function insideClosedFold(node: Element | null): boolean {
    expect(node, 'the element must be on the page').not.toBeNull()
    for (let parent = node!.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement && !parent.open && !node!.closest('summary')) return true
    }
    return false
  }

  it('the status strip says 未检查 for what has not run, and never paints it green', async () => {
    // The deployment check runs by itself except for an account its route refuses, so that is where its
    // 未检查 is still seen; the source check is 未检查 for everybody until it is pressed.
    h.permissions = ['integration:read', 'integration:write']
    installRoutes({ sourceBinding: boundSource() })
    const cells = strip(await mountView('review'))
    expect(Object.keys(cells)).toEqual(['source', 'preflight', 'install'])
    expect(cells.source.text).toContain('未检查')
    expect(cells.preflight.text).toBe('未检查点「检查一下」就能看到')
    expect(cells.install.text).toBe('这次还没运行')
    expect(Object.values(cells).map((cell) => cell.tone)).toEqual(['unknown', 'unknown', 'unknown'])
  })

  // ---------------------------------------------------------------------------
  // The deployment check runs once by itself when either page opens. The SOURCE check never does.
  // ---------------------------------------------------------------------------

  describe('the automatic deployment check', () => {
    interface Read { url: string; answer: (data?: Record<string, unknown>, status?: number) => Promise<void> }
    const READY = () => preflightPayload({ ready: true })
    const MISSING = () => preflightPayload({ ready: false })
    let reads: Read[] = []
    const view = shallowReactive<{ scope: Record<string, string>; mode: 'wizard' | 'review' }>({ scope: SCOPE, mode: 'review' })

    /** Every other route answers at once; a deployment check waits until the test answers it. */
    async function open(mode: 'wizard' | 'review', behaviour: RouteBehaviour = {}): Promise<HTMLDivElement> {
      reads = []
      installRoutes({ sourceBinding: boundSource(), ...behaviour })
      const others = h.apiFetch.getMockImplementation()!
      h.apiFetch.mockImplementation((input: string) => {
        if (!String(input).includes('/stock-preparation/preflight')) return others(input)
        return new Promise<Response>((resolve) => {
          reads.push({
            url: String(input),
            answer: async (data = READY(), status = 200) => {
              resolve(new Response(JSON.stringify({ ok: status < 400, data }), { status }))
              await flush()
            },
          })
        })
      })
      Object.assign(view, { scope: SCOPE, mode })
      app = createApp({ render: () => createVNode(StockPreparationInstallView as Component, { ...view }) })
      app.mount(container!)
      await flush()
      return container!
    }

    async function show(next: Partial<typeof view>): Promise<void> {
      Object.assign(view, next)
      await flush()
    }

    const button = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-install-preflight-run"]') as HTMLButtonElement
    const sourceReads = () => h.apiFetch.mock.calls.filter(([url]) => String(url).includes('/source-preflight'))

    function signIn(sub: string, issue = 1): void {
      localStorage.setItem('auth_token', `h.${btoa(JSON.stringify({ sub, issue }))}.s`)
      notifyAuthPrincipalChange()
    }

    beforeEach(() => { h.permissions = PLATFORM })
    afterEach(() => { localStorage.clear() })

    it('opens with one check on either page, says 正在检查… meanwhile, and leaves every button usable', async () => {
      const root = await open('review')
      expect(reads).toHaveLength(1)
      expect(strip(root).preflight).toEqual({ text: '正在检查…', tone: 'unknown' })
      expect(button(root).textContent?.trim()).toBe('检查一下')
      for (const id of ['install-preflight-run', 'source-preflight-run', 'install-run']) {
        expect((root.querySelector(`[data-testid="stock-prep-${id}"]`) as HTMLButtonElement).disabled, id).toBe(false)
      }
      await reads[0].answer()
      expect(strip(root).preflight).toEqual({ text: '都齐了', tone: 'ok' })
      expect(button(root).textContent?.trim()).toBe('重新检查')

      app!.unmount()
      const wizard = await open('wizard')
      expect(reads).toHaveLength(1)
      const step = wizard.querySelector('[data-testid="stock-prep-getting-started-step"][data-step="install-tables"]') as HTMLElement
      expect(step.dataset.badge).toBe('checking')
      expect(step.textContent).toContain('正在检查…')
      expect(step.textContent).not.toContain('未检查')
      await reads[0].answer(MISSING())
      expect(step.dataset.badge).toBe('pending_items')
    })

    it('the button also changes in English', async () => {
      h.locale = 'en'
      const root = await open('review')
      expect(button(root).textContent?.trim()).toBe('Run the check')
      await reads[0].answer()
      expect(button(root).textContent?.trim()).toBe('Check again')
    })

    it('NEVER runs the source check by itself: not on opening, changing page, changing scope or failing', async () => {
      await open('wizard')
      await reads[0].answer({}, 500)
      await show({ mode: 'review' })
      await reads[1].answer()
      await show({ mode: 'wizard' })
      await show({ scope: { tenantId: 'tenant-b', workspaceId: 'workspace-default' } })
      await reads[2].answer(MISSING())
      expect(sourceReads()).toEqual([])
      // And opening the pages wrote nothing at all.
      expect(h.apiFetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toEqual([])
      // Control: a press is what sends it.
      await press(container!, 'stock-prep-getting-started-run-source-preflight')
      expect(sourceReads()).toHaveLength(1)
    })

    it('changing page repeats neither a finished check nor one still out', async () => {
      const root = await open('wizard')
      await show({ mode: 'review' })
      expect(reads).toHaveLength(1)
      await reads[0].answer()
      expect(strip(root).preflight.text).toBe('都齐了')
      await show({ mode: 'wizard' })
      await show({ mode: 'review' })
      expect(reads).toHaveLength(1)
    })

    it('a failed check keeps 没读到, the HTTP code and the button, and is not tried again until a page is opened', async () => {
      const root = await open('review')
      await reads[0].answer({}, 500)
      expect(strip(root).preflight).toEqual({ text: '没读到', tone: 'danger' })
      expect(text(root, '[data-testid="stock-prep-install-error"]')).toContain('HTTP 500')
      expect(button(root).textContent?.trim()).toBe('重新检查')
      await flush(16)
      expect(reads).toHaveLength(1)

      await show({ mode: 'wizard' })
      expect(reads).toHaveLength(2)
      await reads[1].answer({}, 500)
      await flush(16)
      expect(reads).toHaveLength(2)

      await show({ mode: 'review' })
      await reads[2].answer({}, 500)
      button(root).click()
      await flush()
      expect(strip(root).preflight.text).toBe('正在检查…')
      await reads[3].answer()
      expect(strip(root).preflight.text).toBe('都齐了')
      expect(root.querySelector('[data-testid="stock-prep-install-error"]')).toBeNull()
    })

    it('an automatic retry takes down its own old banner, or updates the code in it', async () => {
      const root = await open('review')
      const banner = () => root.querySelector('[data-testid="stock-prep-install-error"]')?.textContent ?? null
      await reads[0].answer({}, 500)
      expect(banner()).toContain('HTTP 500')
      await show({ mode: 'wizard' })
      await reads[1].answer({}, 503)
      expect(banner()).toContain('HTTP 503')
      await show({ mode: 'review' })
      await reads[2].answer()
      expect(strip(root).preflight.text).toBe('都齐了')
      expect(banner()).toBeNull()
    })

    it('a scope change keeps the banner of another failed read, even when the check failed with the same code', async () => {
      const root = await open('review', { manifestStatus: 500 })
      await reads[0].answer({}, 500)
      await show({ scope: { tenantId: 'tenant-b', workspaceId: 'workspace-default' } })
      await reads[1].answer()
      expect(strip(root).preflight.text).toBe('都齐了')
      expect(text(root, '[data-testid="stock-prep-install-error"]')).toContain('HTTP 500')
    })

    it('a check that fails after an earlier success is no current answer: a press says 正在检查…, and opening a page retries', async () => {
      const root = await open('review')
      await reads[0].answer()
      button(root).click()
      await flush()
      expect(strip(root).preflight.text, 'a current result stays up meanwhile').toBe('都齐了')
      await reads[1].answer({}, 500)
      expect(strip(root).preflight.text).toBe('没读到')
      button(root).click()
      await flush()
      expect(strip(root).preflight.text).toBe('正在检查…')
      await reads[2].answer({}, 500)

      await show({ mode: 'wizard' })
      expect(reads).toHaveLength(4)
      await reads[3].answer()
      await show({ mode: 'review' })
      expect(strip(root).preflight.text).toBe('都齐了')
      expect(reads).toHaveLength(4)
    })

    it('a failed check does not replace the banner of another failed read', async () => {
      const root = await open('review', { manifestStatus: 503 })
      await reads[0].answer({}, 500)
      expect(text(root, '[data-testid="stock-prep-install-error"]')).toContain('HTTP 503')
      expect(strip(root).preflight.text).toBe('没读到')
    })

    it('a 200 that is not a check result reads 没读到 instead of breaking the page', async () => {
      const root = await open('review')
      await reads[0].answer({})
      expect(strip(root).preflight).toEqual({ text: '没读到', tone: 'danger' })
      expect(button(root).disabled).toBe(false)
    })

    it('a press wins over the automatic answer, whichever lands last', async () => {
      const root = await open('review')
      button(root).click()
      await flush()
      expect(reads).toHaveLength(2)
      await reads[1].answer()
      await reads[0].answer(MISSING())
      expect(strip(root).preflight.text).toBe('都齐了')

      app!.unmount()
      const other = await open('review')
      button(other).click()
      await flush()
      await reads[0].answer({}, 500)
      expect(strip(other).preflight.text, 'the pressed one is still out').toBe('正在检查…')
      expect(other.querySelector('[data-testid="stock-prep-install-error"]')).toBeNull()
      await reads[1].answer(MISSING())
      expect(strip(other).preflight.text).toBe('还差 1 项')
    })

    it('an install run wins over the automatic answer, during the run and after it', async () => {
      const root = await open('review')
      ;(root.querySelector('[data-testid="stock-prep-install-run"]') as HTMLButtonElement).click()
      await flush()
      expect(reads.length).toBeGreaterThan(1)
      await reads[0].answer(MISSING())
      expect(strip(root).preflight.text, 'the old answer must not land mid-run').toBe('正在检查…')
      for (let index = 1; index < reads.length; index += 1) await reads[index].answer()
      expect(strip(root).preflight.text).toBe('都齐了')
      expect(button(root).disabled).toBe(false)
    })

    it('「部署」 says 正在安装… while an install run is writing, and 正在检查… only for the check that closes it', async () => {
      const root = await open('wizard')
      const step = root.querySelector('[data-testid="stock-prep-getting-started-step"][data-step="install-tables"]') as HTMLElement
      ;(root.querySelector('[data-testid="stock-prep-getting-started-run-install"]') as HTMLButtonElement).click()
      await flush()
      expect(step.dataset.badge).toBe('installing')
      expect(step.textContent).toContain('正在安装…')
      expect(step.textContent).not.toContain('正在检查')
      expect(reads).toHaveLength(2)
      // Hold the first write open: this is the moment the page used to call a check.
      const others = h.apiFetch.getMockImplementation()!
      let release = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      h.apiFetch.mockImplementation(async (input: string, init?: RequestInit) => {
        if ((init?.method ?? 'GET') !== 'GET') await held
        return others(input, init)
      })
      await reads[1].answer(MISSING())
      expect(h.apiFetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true)
      expect(step.dataset.badge).toBe('installing')
      expect(step.textContent).not.toContain('正在检查')
      release()
      await flush(16)
      // The run's own re-check is still part of the run; the one after it is a plain check.
      expect(reads).toHaveLength(3)
      expect(step.dataset.badge).toBe('installing')
      await reads[2].answer()
      await flush(16)
      expect(reads).toHaveLength(4)
      expect(step.dataset.badge).toBe('checking')
      await reads[3].answer()
      expect(step.dataset.badge).toBe('done')
    })

    it('a scope change drops the old answer and checks the new scope once', async () => {
      const root = await open('review')
      await show({ scope: { tenantId: 'tenant-b', workspaceId: 'workspace-default' } })
      expect(reads.map((read) => new URL(read.url, 'http://x').searchParams.get('tenantId'))).toEqual(['tenant-a', 'tenant-b'])
      await reads[0].answer()
      expect(strip(root).preflight.text).toBe('正在检查…')
      await reads[1].answer(MISSING())
      expect(strip(root).preflight.text).toBe('还差 1 项')
      // The same scope handed over as a new object is not a change.
      await show({ scope: { tenantId: 'tenant-b', workspaceId: 'workspace-default' } })
      expect(reads).toHaveLength(2)
    })

    it('an account change drops the result and any late answer, and sends nothing for the new account until a page is opened', async () => {
      signIn('person-a')
      const root = await open('review')
      signIn('person-b')
      await flush()
      await reads[0].answer()
      expect(strip(root).preflight.text).toContain('未检查')
      expect(reads).toHaveLength(1)
      await show({ mode: 'wizard' })
      await show({ mode: 'review' })
      expect(reads).toHaveLength(2)
      await reads[1].answer()
      expect(strip(root).preflight.text).toBe('都齐了')

      // A new token for the same person keeps the result.
      signIn('person-b', 2)
      await flush()
      expect(strip(root).preflight.text).toBe('都齐了')
      signIn('person-c')
      await flush()
      expect(strip(root).preflight.text).toContain('未检查')
    })

    it('an account swapped by another tab, which notifies nobody, still cannot receive the old answer', async () => {
      signIn('person-a')
      const root = await open('review')
      localStorage.setItem('auth_token', `h.${btoa(JSON.stringify({ sub: 'person-b' }))}.s`)
      await reads[0].answer()
      expect(strip(root).preflight.text).toContain('未检查')
    })

    it('sends nothing for an account whose tier the route refuses', async () => {
      for (const permissions of [[], ['integration:read', 'integration:write'], ['stock-prep:operate']]) {
        h.permissions = permissions
        const root = await open('review')
        await show({ mode: 'wizard' })
        await show({ mode: 'review' })
        expect(reads, permissions.join()).toEqual([])
        expect(strip(root).preflight.text).toBe('未检查点「检查一下」就能看到')
        app!.unmount()
      }
      h.permissions = ['stock-prep:read']
      await open('review')
      expect(reads).toHaveLength(1)
    })

    it('an answer after leaving the page asks for nothing more and warns about nothing', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      for (const status of [200, 500]) {
        await open('review')
        app!.unmount()
        const calls = h.apiFetch.mock.calls.length
        await reads[0].answer(READY(), status)
        expect(h.apiFetch.mock.calls).toHaveLength(calls)
      }
      expect(warn).not.toHaveBeenCalled()
      warn.mockRestore()
    })

    it('neither moves the focus nor scrolls when the answer lands', async () => {
      const scroll = vi.fn()
      const original = Element.prototype.scrollIntoView
      Element.prototype.scrollIntoView = scroll
      try {
        for (const [mode, id] of [
          ['review', 'stock-prep-install-preflight-run'],
          ['wizard', 'stock-prep-getting-started-check-preflight'],
        ] as const) {
          const root = await open(mode)
          const focused = root.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement
          focused.focus()
          await reads[0].answer(MISSING())
          expect(document.activeElement, mode).toBe(focused)
          app!.unmount()
        }
        expect(scroll).not.toHaveBeenCalled()
      } finally {
        Element.prototype.scrollIntoView = original
      }
    })
  })

  it('the status strip follows the answers, and only a verdict on THIS connection counts', async () => {
    h.permissions = PLATFORM
    installRoutes({ sourceBinding: boundSource(), sourcePreflight: true })
    const root = await mountView('review')
    await press(root, 'stock-prep-install-preflight-run')
    await press(root, 'stock-prep-source-preflight-run')
    expect(strip(root).preflight).toEqual({ text: '都齐了', tone: 'ok' })
    expect(strip(root).source.tone).toBe('ok')
    expect(strip(root).source.text).toContain('合成只读源')

    app!.unmount()
    installRoutes({
      sourceBinding: boundSource({ effectiveExternalSystemId: 'another-source' }),
      preflightReady: false,
    })
    const other = await mountView('review')
    await press(other, 'stock-prep-install-preflight-run')
    await press(other, 'stock-prep-source-preflight-run')
    expect(strip(other).preflight).toEqual({ text: '还差 1 项', tone: 'warning' })
    expect(strip(other).source.tone).toBe('unknown')
    expect(strip(other).source.text).toContain('未检查')
  })

  it('the status strip names a source that cannot be read, a failed read and an account that may not look', async () => {
    h.permissions = PLATFORM
    installRoutes({ sourceBinding: boundSource({ effectiveSourceProblem: 'not_found' }), preflightStatus: 500 })
    const root = await mountView('review')
    expect(strip(root).source).toMatchObject({ tone: 'danger' })
    expect(strip(root).source.text).toContain('现在读不了')
    await press(root, 'stock-prep-install-preflight-run')
    expect(strip(root).preflight).toEqual({ text: '没读到', tone: 'danger' })
    // The error bar is above everything else and in no fold.
    const bar = root.querySelector('[data-testid="stock-prep-install-error"]')
    expect(insideClosedFold(bar)).toBe(false)
    // eslint-disable-next-line no-bitwise
    expect(Boolean(bar!.compareDocumentPosition(root.querySelector('h2')!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)

    app!.unmount()
    installRoutes({ sourceBindingStatus: 500 })
    expect(strip(await mountView('review')).source).toEqual({ text: '没读到', tone: 'danger' })

    app!.unmount()
    installRoutes()
    expect(strip(await mountView('review')).source).toEqual({ text: '还没选', tone: 'warning' })

    app!.unmount()
    h.permissions = ['stock-prep:admin']
    const denied = strip(await mountView('review')).source
    expect(denied.text).toContain('看不到')
    expect(denied.tone).toBe('unknown')
  })

  it('an install shows its verdict and every step reason without opening anything; before that the steps are folded', async () => {
    h.permissions = PLATFORM
    installRoutes({ sourceBinding: boundSource() })
    const root = await mountView('review')
    const fold = root.querySelector('[data-testid="stock-prep-install-steps-fold"]') as HTMLDetailsElement
    expect(fold.open).toBe(false)
    await press(root, 'stock-prep-install-run')
    expect(fold.open).toBe(true)
    expect(insideClosedFold(root.querySelector('[data-testid="stock-prep-install-verdict"]'))).toBe(false)
    expect(root.querySelector('.stock-prep-install__reason'), 'a held step explains itself').not.toBeNull()
    expect(insideClosedFold(root.querySelector('.stock-prep-install__reason'))).toBe(false)
    expect(strip(root).install.text).toContain('没有失败')
    expect(strip(root).install.text).toContain('跳过')

    app!.unmount()
    installRoutes({ sourceBinding: boundSource(), ledgerStatus: 403 })
    const failed = await mountView('review')
    await press(failed, 'stock-prep-install-run')
    expect(strip(failed).install.tone).toBe('danger')
    expect(strip(failed).install.text).toContain('停在')
  })

  it('a second run reopens the steps the reader had closed', async () => {
    h.permissions = PLATFORM
    installRoutes({ sourceBinding: boundSource() })
    const root = await mountView('review')
    const fold = root.querySelector('[data-testid="stock-prep-install-steps-fold"]') as HTMLDetailsElement
    await press(root, 'stock-prep-install-run')
    fold.open = false
    await press(root, 'stock-prep-install-run')
    expect(fold.open).toBe(true)
  })

  it('a second source check reopens the readings the reader had closed', async () => {
    h.permissions = PLATFORM
    installRoutes({ sourceBinding: boundSource(), sourcePreflightData: { verdict: 'no-go' } })
    const root = await mountView('review')
    await press(root, 'stock-prep-source-preflight-run')
    const fold = root.querySelector('[data-testid="stock-prep-source-preflight-measurements"]') as HTMLDetailsElement
    expect(fold.open).toBe(true)
    fold.open = false
    await press(root, 'stock-prep-source-preflight-run')
    expect(fold.open).toBe(true)
  })

  it('「更多设置」 says what is inside before it is opened, and lists only what this account will find', async () => {
    h.permissions = PLATFORM
    const root = await mountView('review')
    const contents = root.querySelector('[data-testid="stock-prep-install-more-contents"]')
    expect(insideClosedFold(contents)).toBe(false)
    for (const name of ['表头改中文', '批次标识设置', '字段映射助手']) expect(contents!.textContent).toContain(name)

    app!.unmount()
    h.permissions = ['stock-prep:admin']
    const admin = await mountView('review')
    expect(text(admin, '[data-testid="stock-prep-install-more-contents"]')).toContain('批次标识设置')
    expect(text(admin, '[data-testid="stock-prep-install-more-contents"]')).not.toContain('字段映射助手')
    expect(admin.querySelector('[data-testid="stock-prep-install-copilot"]')).toBeNull()
  })

  it('missing items, the withheld-list count and both denials are readable with every fold closed', async () => {
    installRoutes({ preflightReady: false, pollutedAllowlistCount: 2 })
    const root = await mountView('review')
    await press(root, 'stock-prep-install-preflight-run')
    for (const id of [
      'install-blocker', 'install-blocker-next', 'install-allowlist-polluted', 'install-preflight-relation',
      'source-preflight-denied', 'install-run-denied', 'install-defaults-summary',
    ]) {
      expect(insideClosedFold(root.querySelector(`[data-testid="stock-prep-${id}"]`)), id).toBe(false)
    }
    // Control: the read-once list is folded, so the checks above mean something.
    expect(insideClosedFold(root.querySelector('[data-testid="stock-prep-install-defaults"]'))).toBe(true)
    expect(insideClosedFold(root.querySelector('[data-testid="stock-prep-relabel"]'))).toBe(true)
  })

  it('a manifest that says the installer may change the settings is called out while the list is folded', async () => {
    const { posture } = manifestPayload() as { posture: Record<string, unknown> }
    installRoutes({ manifest: { posture: { ...posture, installerMayModify: true } } })
    const root = await mountView('review')
    expect(insideClosedFold(root.querySelector('[data-testid="stock-prep-install-may-modify-warning"]'))).toBe(false)

    app!.unmount()
    installRoutes()
    expect((await mountView('review')).querySelector('[data-testid="stock-prep-install-may-modify-warning"]')).toBeNull()
  })

  it('the page has one title and one solid button, which every reader of the page may press', async () => {
    for (const permissions of [PLATFORM, ['stock-prep:admin']]) {
      h.permissions = permissions
      const root = await mountView('review')
      expect(Array.from(root.querySelectorAll('h2')).map((node) => node.textContent?.trim())).toEqual(['数据来源与体检'])
      const primary = Array.from(root.querySelectorAll<HTMLElement>('.stock-prep-install__primary'))
      expect(primary.map((node) => node.dataset.testid)).toEqual(['stock-prep-install-preflight-run'])
      app!.unmount()
    }
    app = null
  })

  // ---------------------------------------------------------------------------
  // P1-7d — the STYLE BLOCK actually compiles to the rules it appears to declare.
  //
  // Why this exists as a test at all: this file's `<style scoped>` once ended a CSS comment with the
  // HTML terminator `-->` instead of `*/`. PostCSS reads on to the next real `*/`, so 74 lines were
  // silently swallowed — the six new `__fold*` rules AND six pre-existing ones (`__table` and
  // `__table th,td` among them, i.e. every bit of styling on the one section P1-7 leaves expanded).
  // Nothing in the toolchain saw it: vue-tsc does not parse CSS, jsdom does not apply scoped styles,
  // there is no stylelint, and this file is not in ui-foundation-style-guard's TARGET_FILES. Eight
  // suites were green while the page's table had lost its padding and its row separators.
  //
  // So this asserts on the compiled shape rather than on the source text: strip comments the way a CSS
  // parser does, then require each selector to survive. A comment that swallows a block fails here.
  // ---------------------------------------------------------------------------

  it('P1-7d: every selector this page declares survives comment-stripping (no `-->`-terminated comment eats a block)', () => {
    const SFC = readFileSync(
      join(__dirname, '../src/components/integration/stockPreparation/StockPreparationInstallView.vue'),
      'utf8',
    )
    const styleBlock = SFC.match(/<style scoped>([\s\S]*?)<\/style>/)?.[1]
    expect(styleBlock, 'this component must have a <style scoped> block').toBeTruthy()

    // Exactly what PostCSS does: a comment runs from `/*` to the FIRST `*/`, and `-->` is just text.
    const stripped = styleBlock!.replace(/\/\*[\s\S]*?\*\//g, '')

    // The selectors that actually survive to a rule: every `…{` header, split on `,` and trimmed.
    // No regex over the selector itself, so nothing here depends on escaping `[`, `>` or `::`.
    const declared = new Set<string>()
    for (const header of stripped.split('{')) {
      const selectorGroup = header.slice(header.lastIndexOf('}') + 1).trim()
      if (selectorGroup.length === 0 || selectorGroup.startsWith('@')) continue
      for (const one of selectorGroup.split(',')) declared.add(one.trim().replace(/\s+/g, ' '))
    }
    const declares = (selector: string): boolean => declared.has(selector)

    // Six rules P1-7 ADDS (the five <details> disclosures' affordance and keyboard focus ring)...
    for (const selector of [
      '.stock-prep-install__fold',
      '.stock-prep-install__fold > summary',
      '.stock-prep-install__fold > summary::before',
      '.stock-prep-install__fold[open] > summary::before',
      '.stock-prep-install__fold > summary:focus-visible',
      '.stock-prep-install__section-title',
    ]) {
      expect(declares(selector), `${selector} must reach the compiled stylesheet`).toBe(true)
    }

    // ...and six that were already on main, which the swallowed comment took down with it. These are
    // the regression half: they are not this wave's styles, and nothing else in the suite covers them.
    for (const selector of [
      '.stock-prep-install__app',
      '.stock-prep-install__value',
      '.stock-prep-install__table',
      '.stock-prep-install__purpose',
      '.stock-prep-install__list',
    ]) {
      expect(declares(selector), `${selector} (pre-existing) must not be swallowed by a comment`).toBe(true)
    }
    // Both halves of the grouped `th,td` rule — the cell padding, row separators and alignment.
    expect(declares('.stock-prep-install__table th')).toBe(true)
    expect(declares('.stock-prep-install__table td')).toBe(true)

    // A positive control on the checker itself: a selector that is only ever mentioned INSIDE a
    // comment must NOT be reported as declared, or every assertion above would pass vacuously.
    expect(declares('.stock-prep-install__no-such-rule')).toBe(false)

    // The direct cause, pinned separately so the failure message names it: a CSS comment never ends
    // with `-->`. (Template comments above the <style> block are HTML and are unaffected.)
    expect(styleBlock!.includes('-->'), 'a CSS comment must end with `*/`, never `-->`').toBe(false)
  })

  // ---------------------------------------------------------------------------
  // mode 形态 — P1-1 split this component into three renderings ('full' default / 'wizard' /
  // 'review'), each mounted twice from the shell (getting-started / install rail items). U4's
  // counter-review named the gap R-01 "jsdom 没人写" rather than "jsdom 看不到": nothing about the
  // branch is unreachable from jsdom, nobody had asserted through it from THIS file. These three
  // cases put that assertion back where the component's whole DOM contract already lives, rather
  // than leaving `mode="wizard"` / `mode="review"` unattested by anything except eyeballing the
  // shell's own two mount sites.
  // ---------------------------------------------------------------------------

  describe('mode 形态', () => {
    it('mode="wizard": wizard + source-binding panel + error bar render; none of the three main sections do', async () => {
      // The manifest read fires unprompted on mount (`loadDefaults`, called from `onMounted`) —
      // failing it is the cheapest way to prove the error bar renders in wizard mode too.
      // `errorStatus`'s <p> sits OUTSIDE both `v-if="props.mode !== 'wizard'"` template wrappers on
      // purpose (see the component's own comment above that paragraph: "IN EVERY MODE"), so a
      // brand-new deployment landed on the wizard-only rail item still gets told a read failed
      // instead of silently showing an empty wizard.
      installRoutes({ manifestStatus: 500 })
      const root = await mountView('wizard')

      expect(root.querySelector('[data-testid="stock-prep-install"]')?.getAttribute('data-mode')).toBe('wizard')

      // The wizard mounts (`v-if="props.mode !== 'review'"` — true for 'wizard').
      expect(root.querySelector('[data-testid="stock-prep-getting-started"]')).not.toBeNull()
      // The source-binding panel renders in EVERY mode: it is the wizard's own steps ①③ evidence
      // and is deliberately not wrapped in either `mode !== 'wizard'` template.
      expect(root.querySelector('[data-testid="stock-prep-source-binding"]')).not.toBeNull()
      // The page-wide read-failure bar, and its copy-to-clipboard control, render in every mode too.
      expect(root.querySelector('[data-testid="stock-prep-install-error"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-install-error-copy"]')).not.toBeNull()

      // None of the three `mode !== 'wizard'`-gated main sections render: the intro paragraphs, the
      // §14 defaults panel (probed via its <details> folds), and the "装完之后回来复查" wrapper.
      expect(root.querySelector('[data-testid="stock-prep-install-intro"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-install-review-section"]')).toBeNull()
      expect(root.querySelectorAll('[data-testid="stock-prep-install-fold"]').length).toBe(0)
    })

    // The wizard's own spec hands these answers in by hand; here they come from the real page.
    function wizardStep(root: HTMLElement, key: string): HTMLElement {
      return root.querySelector(`[data-testid="stock-prep-getting-started-step"][data-step="${key}"]`) as HTMLElement
    }

    it('wizard: ③ cannot be folded away while a change of source waits for its confirmation', async () => {
      h.permissions = PLATFORM
      const first = (boundSource().eligibleSources as Array<Record<string, unknown>>)[0]
      installRoutes({
        sourceBinding: boundSource({ eligibleSources: [first, { ...first, externalSystemId: 'plm-2', name: '另一个合成源' }] }),
      })
      const root = await mountView('wizard')
      const step = wizardStep(root, 'source-bind')
      const fold = step.querySelector('details') as HTMLDetailsElement
      const toggle = async () => {
        ;(fold.querySelector('summary') as HTMLElement).click()
        await flush()
      }
      if (!fold.open) await toggle()
      await toggle()
      expect(fold.open, 'control: with nothing pending it folds').toBe(false)
      await toggle()

      const select = step.querySelector('select') as HTMLSelectElement
      select.value = 'plm-2'
      select.dispatchEvent(new Event('change'))
      await nextTick()
      await press(root, 'stock-prep-source-save')
      expect(root.querySelector('[data-testid="stock-prep-source-confirm"]')).not.toBeNull()
      await toggle()
      expect(fold.open).toBe(true)
    })

    it.each([null, undefined, ''])('wizard: an unnamed result cannot verify a visible source (%s)', async externalSystemId => {
      h.permissions = PLATFORM
      installRoutes({ sourceBinding: boundSource(), sourcePreflightData: { externalSystemId } })
      const root = await mountView('wizard')
      const verify = () => wizardStep(root, 'source-verify').textContent
      const before = verify()
      await press(root, 'stock-prep-getting-started-run-source-preflight')
      expect(verify()).toBe(before)
    })

    it.each([
      { sourcePreflightStatus: undefined, readFails: false, post: 'ok' },
      { sourcePreflightStatus: 500, readFails: false, post: 'ok' },
      { sourcePreflightStatus: undefined, readFails: true, post: 'ok' },
      { sourcePreflightStatus: undefined, readFails: false, post: 'lost' },
      { sourcePreflightStatus: undefined, readFails: false, post: 'error' },
      { sourcePreflightStatus: undefined, readFails: true, post: 'lost' },
      { sourcePreflightStatus: undefined, readFails: false, post: 'mismatch' },
      { sourcePreflightStatus: undefined, readFails: false, post: 'lost-mismatch' },
      { sourcePreflightStatus: undefined, readFails: false, post: 'delayed-mismatch' },
      { sourcePreflightStatus: 500, readFails: false, post: 'delayed-mismatch' },
      { sourcePreflightStatus: 500, readFails: false, post: 'check-before-reload' },
      { sourcePreflightStatus: 500, readFails: false, post: 'check-after-reload' },
    ])('wizard: a previous check does not count after a source change (%#)', async ({ sourcePreflightStatus, readFails, post }) => {
      h.permissions = PLATFORM
      const first = (boundSource().eligibleSources as Array<Record<string, unknown>>)[0]
      const eligibleSources = [first, { ...first, externalSystemId: 'plm-2', name: '另一个合成源' }]
      installRoutes({ sourceBinding: boundSource({ eligibleSources }), sourcePreflight: true, sourcePreflightStatus })
      const root = await mountView('wizard')
      const verify = () => wizardStep(root, 'source-verify').getAttribute('data-badge')
      expect(verify()).toBe('not_checked')
      let releaseCheck = (): void => {}
      if (post === 'delayed-mismatch') {
        const answer = h.apiFetch.getMockImplementation()!
        const held = new Promise<void>(resolve => { releaseCheck = resolve })
        h.apiFetch.mockImplementationOnce(async (input: string) => {
          await held
          return answer(input)
        })
      }
      await press(root, 'stock-prep-getting-started-run-source-preflight')
      if (post !== 'delayed-mismatch') expect(verify()).toBe(sourcePreflightStatus ? 'unknown' : 'done')

      const select = wizardStep(root, 'source-bind').querySelector('select') as HTMLSelectElement
      select.value = 'plm-2'
      select.dispatchEvent(new Event('change'))
      await nextTick()
      await press(root, 'stock-prep-source-save')
      const expectedId = post.endsWith('mismatch') ? first.externalSystemId : 'plm-2'
      installRoutes(readFails ? { sourceBindingStatus: 500 } : {
        sourceBinding: boundSource({ eligibleSources, effectiveExternalSystemId: expectedId }),
      })
      let releaseSave = (): void => {}
      if (post.startsWith('check-')) {
        const saving = new Promise<void>(resolve => { releaseSave = resolve })
        h.apiFetch.mockImplementationOnce(async () => {
          await saving
          return new Response(JSON.stringify({ ok: true, data: { changed: true } }))
        })
      } else if (post.startsWith('lost')) h.apiFetch.mockRejectedValueOnce(new Error('response lost'))
      else if (post === 'error') h.apiFetch.mockResolvedValueOnce(new Response(null, { status: 500 }))
      else h.apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { changed: true } })))
      await press(root, 'stock-prep-source-confirm-save')
      if (post.startsWith('check-')) {
        const checking = new Promise<void>(resolve => { releaseCheck = resolve })
        const check = vi.fn(async () => {
          await checking
          return new Response(null, { status: 500 })
        })
        h.apiFetch.mockImplementationOnce(check)
        await press(root, 'stock-prep-getting-started-run-source-preflight')
        expect(check).toHaveBeenCalledOnce()
        if (post === 'check-before-reload') {
          releaseCheck()
          await flush()
        }
        releaseSave()
        await flush(16)
        expect(root.querySelector('[data-testid="stock-prep-source-current-id"]')?.textContent?.trim()).toBe('plm-2')
      }
      releaseCheck()
      await flush()
      if (readFails) {
        expect(root.textContent).toContain(post === 'ok' ? '来源已更改，请刷新页面后重新检查' : '无法确认当前来源，请刷新页面后重新检查')
        expect(root.querySelector('[data-testid="stock-prep-source-current-id"]')).toBeNull()
        expect(root.querySelector('[data-testid="stock-prep-source-empty"]')).toBeNull()
      } else {
        expect(root.querySelector('[data-testid="stock-prep-source-current-id"]')?.textContent?.trim()).toBe(expectedId)
        if (expectedId === 'plm-2') expect(root.querySelector('[data-testid="stock-prep-source-current-name"]')?.textContent).toContain('另一个合成源')
      }
      if (readFails || (post !== 'ok' && !post.startsWith('check-'))) {
        expect(root.querySelector('[data-testid="stock-prep-source-saved"]')).toBeNull()
        expect(root.querySelector('[data-testid="stock-prep-source-no-restart"]')).toBeNull()
      }
      expect(verify()).toBe('not_checked')
    })

    it('wizard: 「下一步」 waits for the source panel to answer', async () => {
      h.permissions = PLATFORM
      installRoutes({ sourceBinding: boundSource() })
      const answer = h.apiFetch.getMockImplementation()!
      let release = (): void => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      h.apiFetch.mockImplementation(async (input: string) => {
        if (String(input).includes('/source-binding')) await held
        return answer(input)
      })
      const root = await mountView('wizard')
      expect(root.querySelector('[data-testid="stock-prep-getting-started-next"]')).toBeNull()
      release()
      await flush()
      expect(root.querySelector('[data-testid="stock-prep-getting-started-next"]')).not.toBeNull()
    })

    it('wizard: a stopped install says where and why, in words that hold on this page, and offers the way to the steps', async () => {
      h.permissions = PLATFORM
      const onNavigateStage = vi.fn()
      installRoutes({ sourceBinding: boundSource(), ledgerStatus: 403 })
      const root = await mountView('wizard', { onNavigateStage })
      expect(root.querySelector('[data-testid="stock-prep-getting-started-install-failure"]')).toBeNull()
      await press(root, 'stock-prep-getting-started-run-install')
      const failure = root.querySelector('[data-testid="stock-prep-getting-started-install-failure"]') as HTMLElement
      expect(insideClosedFold(failure)).toBe(false)
      expect(failure.textContent).toContain('没装完:停在「')
      expect(failure.textContent).toContain('这一步需要平台管理员权限')
      expect(failure.textContent).not.toContain('下面那一行')
      ;(failure.querySelector('button') as HTMLButtonElement).click()
      expect(onNavigateStage).toHaveBeenCalledWith('install')

      app!.unmount()
      installRoutes({ sourceBinding: boundSource(), deploymentBlocker: true })
      const missing = await mountView('wizard')
      await press(missing, 'stock-prep-getting-started-run-install')
      const reason = text(missing, '[data-testid="stock-prep-getting-started-install-failure"]')
      expect(reason).toContain('部署机')
      expect(reason, 'this page has no 技术详情 to send anyone to').not.toContain('技术详情')
    })

    it('wizard: a source check that failed says so under ②', async () => {
      h.permissions = PLATFORM
      installRoutes({ sourceBinding: boundSource(), sourcePreflightStatus: 500 })
      const root = await mountView('wizard')
      expect(root.querySelector('[data-testid="stock-prep-getting-started-source-verify-error"]')).toBeNull()
      await press(root, 'stock-prep-getting-started-run-source-preflight')
      const error = wizardStep(root, 'source-verify').querySelector('[data-testid="stock-prep-getting-started-source-verify-error"]')
      expect(insideClosedFold(error)).toBe(false)
      expect(error!.textContent).toContain('HTTP 500')
    })

    it('mode="review": the three main sections render; the wizard does not', async () => {
      installRoutes()
      const root = await mountView('review')

      expect(root.querySelector('[data-testid="stock-prep-install"]')?.getAttribute('data-mode')).toBe('review')

      // `v-if="props.mode !== 'review'"` is false here — the wizard never mounts.
      expect(root.querySelector('[data-testid="stock-prep-getting-started"]')).toBeNull()

      // The three `mode !== 'wizard'`-gated sections all render: the intro paragraphs, the §14
      // defaults panel's five <details> folds, and the "装完之后回来复查" wrapper.
      expect(root.querySelector('[data-testid="stock-prep-install-intro"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-install-review-section"]')).not.toBeNull()
      expect(root.querySelectorAll('[data-testid="stock-prep-install-fold"]').length).toBe(5)
    })

    describe('宜搭首次接入', () => {
      const entry = '[data-testid="stock-prep-yida-setup-entry"]'
      const setupPanel = '[data-testid="stock-prep-yida-preview-panel"]'
      const yidaFetch = vi.fn()
      beforeEach(() => { yidaFetch.mockReset(); vi.stubGlobal('fetch', yidaFetch) })
      afterEach(() => { vi.unstubAllGlobals() })

      it('sits between the install run and the list of what gets installed, folded', async () => {
        h.permissions = ['stock-prep:admin', 'integration:admin']
        const root = await mountView('review')
        const order = ['stock-prep-install-run-panel', 'stock-prep-yida-setup-entry', 'stock-prep-install-defaults-drawer']
        expect([...root.querySelectorAll<HTMLElement>('[data-testid]')].map(node => node.dataset.testid!).filter(id => order.includes(id))).toEqual(order)
        expect(root.querySelector(setupPanel)).toBeNull()
        expect(yidaFetch).not.toHaveBeenCalled()
      })

      it.each([
        ['review', ['stock-prep:admin']],
        ['wizard', ['stock-prep:admin', 'integration:admin']],
        ['full', ['stock-prep:admin', 'integration:admin']],
      ] as const)('is absent in mode %s for %j', async (mode, permissions) => {
        h.permissions = [...permissions]
        const root = await mountView(mode)
        expect(root.querySelector(entry)).toBeNull()
        expect(yidaFetch).not.toHaveBeenCalled()
      })

      it('goes and starts afresh with the mode of the one shared instance', async () => {
        h.permissions = ['stock-prep:admin', 'integration:admin']
        const mode = ref<'wizard' | 'review'>('review')
        app = createApp(() => createVNode(StockPreparationInstallView, { scope: SCOPE, mode: mode.value }))
        app.mount(container!)
        await flush()
        const page = container!.querySelector('[data-testid="stock-prep-install"]')
        const press = async () => { container!.querySelector<HTMLButtonElement>('[data-testid="stock-prep-yida-setup-toggle"]')!.click(); await flush() }
        await press()
        expect(container!.querySelector(setupPanel)).not.toBeNull()
        const app1 = container!.querySelector<HTMLInputElement>('[data-testid="sp-yida-form-uuid"]')!
        app1.value = 'FORM-SYN-01'; app1.dispatchEvent(new Event('input'))
        mode.value = 'wizard'; await flush()
        expect(container!.querySelector(entry)).toBeNull()
        mode.value = 'review'; await flush()
        expect(container!.querySelector('[data-testid="stock-prep-install"]')).toBe(page)
        expect(container!.querySelector(setupPanel)).toBeNull()
        await press()
        expect(container!.querySelector<HTMLInputElement>('[data-testid="sp-yida-form-uuid"]')!.value).toBe('')
      })
    })

    it('mode omitted (defaults to \'full\'): every existing assertion in this file is untouched', async () => {
      // A positive control, not a new claim: proves the two cases above exercise a REAL three-way
      // branch rather than a component that renders this shape regardless of `mode` — and that the
      // default stays exactly what every other test in this file already mounts via `mountView()`
      // with no argument.
      installRoutes()
      const root = await mountView()
      expect(root.querySelector('[data-testid="stock-prep-install"]')?.getAttribute('data-mode')).toBe('full')
      expect(root.querySelector('[data-testid="stock-prep-getting-started"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-install-intro"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-install-review-section"]')).not.toBeNull()
      expect(root.querySelectorAll('[data-testid="stock-prep-install-fold"]').length).toBe(5)
    })
  })
})
