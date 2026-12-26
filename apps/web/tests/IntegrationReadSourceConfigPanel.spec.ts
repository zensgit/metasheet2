import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLocale } from '../src/composables/useLocale'
import { createApp, h, nextTick, type App as VueApp } from 'vue'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  apiGet: vi.fn(),
}))

import IntegrationReadSourceConfigPanel from '../src/components/integration/IntegrationReadSourceConfigPanel.vue'
import {
  buildReadSourceConfigPayload,
  createReadSourceConfigDraft,
  isCoarseSafeRelativeReadPath,
  listReadSourceConfigs,
  normalizeReadSourceProbeEvidence,
  validateReadSourceDraft,
  type ReadSourceConfigDraft,
} from '../src/services/integration/readSourceConfigs'
import { listWorkbenchExternalSystems, type WorkbenchExternalSystem } from '../src/services/integration/workbench'

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function errorResponse(status: number, code: string, reason: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'coarse', details: { reason } } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function waitUntil(condition: () => boolean, label: string, attempts = 50): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
    await nextTick()
  }
  throw new Error(`waitUntil timed out: ${label}`)
}

// --- pure helper tests (DOM-free) -------------------------------------------

describe('readSourceConfigs pure helpers', () => {
  function validDraft(mode: ReadSourceConfigDraft['mode'] = 'single_record'): ReadSourceConfigDraft {
    const draft = createReadSourceConfigDraft()
    draft.systemId = 'sys_1'
    draft.requiredKind = 'erp:k3-wise-webapi'
    draft.object = 'material'
    draft.mode = mode
    draft.readPath = '/K3API/Material/GetDetail'
    draft.readMethod = 'POST'
    if (mode === 'single_record' || mode === 'resolver_lookup') {
      draft.keyField = 'FNumber'
      draft.containerPaths = 'Data'
    }
    // R3: a valid resolver_lookup needs resolverRule + exactly one fieldMap target. Base = exactly_one
    // (the simplest rule — no multiplicityRuleField / sortDirection / discriminatorValue).
    if (mode === 'resolver_lookup') {
      draft.resolverRule = 'exactly_one'
      draft.fieldMap = [{ source: 'FItemID', target: 'item_id' }]
    }
    if (mode === 'list_page') draft.containerPaths = 'Data.Data, Data.DATA'
    if (mode === 'detail_with_lines') {
      draft.headerContainerPaths = 'Data.Page1'
      draft.lineContainerPaths = 'Data.Page2'
    }
    return draft
  }

  it('per-mode required fields gate validation', () => {
    expect(validateReadSourceDraft(validDraft('single_record'))).toEqual([])
    expect(validateReadSourceDraft(validDraft('list_page'))).toEqual([])
    expect(validateReadSourceDraft(validDraft('detail_with_lines'))).toEqual([])
    expect(validateReadSourceDraft(validDraft('resolver_lookup'))).toEqual([])

    const missingKey = validDraft('single_record')
    missingKey.keyField = ''
    expect(validateReadSourceDraft(missingKey).some((p) => p.includes('keyField'))).toBe(true)

    const missingContainers = validDraft('list_page')
    missingContainers.containerPaths = ' '
    expect(validateReadSourceDraft(missingContainers).some((p) => p.includes('containerPaths'))).toBe(true)

    const missingLines = validDraft('detail_with_lines')
    missingLines.lineContainerPaths = ''
    expect(validateReadSourceDraft(missingLines).some((p) => p.includes('lineContainerPaths'))).toBe(true)

    const missingRule = validDraft('resolver_lookup')
    missingRule.resolverRule = ''
    expect(validateReadSourceDraft(missingRule).some((p) => p.includes('resolverRule'))).toBe(true)

    const halfFieldMap = validDraft('single_record')
    halfFieldMap.fieldMap = [{ source: 'FName', target: '' }]
    expect(validateReadSourceDraft(halfFieldMap).some((p) => p.includes('fieldMap'))).toBe(true)
  })

  it('R3 resolver_lookup: per-rule required/forbidden validation + rule-specific payload shaping', () => {
    // exactly_one (from validDraft) is valid with just resolverRule + one fieldMap target; sends none of
    // the three rule-specific keys.
    const one = validDraft('resolver_lookup')
    expect(validateReadSourceDraft(one)).toEqual([])
    const onePayload = buildReadSourceConfigPayload(one)
    expect(onePayload.resolverRule).toBe('exactly_one')
    expect(onePayload.multiplicityRuleField).toBeUndefined()
    expect(onePayload.resolverSortDirection).toBeUndefined()
    expect(onePayload.resolverDiscriminatorValue).toBeUndefined()

    // first_when_sorted: needs sort field + direction; forbids discriminatorValue (not sent even if set).
    const sorted = validDraft('resolver_lookup')
    sorted.resolverRule = 'first_when_sorted'
    expect(validateReadSourceDraft(sorted).some((p) => p.includes('multiplicityRuleField'))).toBe(true)
    sorted.multiplicityRuleField = 'FVersion'
    expect(validateReadSourceDraft(sorted).some((p) => p.includes('resolverSortDirection'))).toBe(true)
    sorted.resolverSortDirection = 'desc'
    sorted.resolverDiscriminatorValue = 'STRAY' // set but forbidden for this rule
    expect(validateReadSourceDraft(sorted)).toEqual([])
    const sortedPayload = buildReadSourceConfigPayload(sorted)
    expect(sortedPayload).toMatchObject({ resolverRule: 'first_when_sorted', multiplicityRuleField: 'FVersion', resolverSortDirection: 'desc' })
    expect(sortedPayload.resolverDiscriminatorValue).toBeUndefined() // forbidden field never rides along

    // field_equals: needs discriminator field + bounded token value; forbids sortDirection.
    const eq = validDraft('resolver_lookup')
    eq.resolverRule = 'field_equals'
    eq.multiplicityRuleField = 'FIsCurrent'
    expect(validateReadSourceDraft(eq).some((p) => p.includes('resolverDiscriminatorValue'))).toBe(true)
    eq.resolverDiscriminatorValue = 'has space' // not a bounded token
    expect(validateReadSourceDraft(eq).some((p) => p.includes('token'))).toBe(true)
    eq.resolverDiscriminatorValue = 'Y'
    eq.resolverSortDirection = 'asc' // set but forbidden for this rule
    expect(validateReadSourceDraft(eq)).toEqual([])
    const eqPayload = buildReadSourceConfigPayload(eq)
    expect(eqPayload).toMatchObject({ resolverRule: 'field_equals', multiplicityRuleField: 'FIsCurrent', resolverDiscriminatorValue: 'Y' })
    expect(eqPayload.resolverSortDirection).toBeUndefined()

    // resolver_lookup requires exactly one fieldMap target.
    const twoTargets = validDraft('resolver_lookup')
    twoTargets.fieldMap = [{ source: 'FItemID', target: 'a' }, { source: 'FName', target: 'b' }]
    expect(validateReadSourceDraft(twoTargets).some((p) => p.includes('fieldMap'))).toBe(true)
  })

  it('coarse relative-path guard mirrors the server reject classes', () => {
    expect(isCoarseSafeRelativeReadPath('/K3API/Material/GetDetail')).toBe(true)
    expect(isCoarseSafeRelativeReadPath('K3API/Material/GetList')).toBe(true)
    for (const bad of ['https://evil.example.com/x', '//evil.example.com/x', '/a/%2e%2e/x', '/a/../x', '\\\\host\\share', '', '   ', 'javascript:alert(1)']) {
      expect(isCoarseSafeRelativeReadPath(bad), bad).toBe(false)
    }
  })

  it('payload assembly pins operations to [read], keeps only mode-relevant fields, drops empties', () => {
    const single = buildReadSourceConfigPayload(validDraft('single_record'))
    expect(single).toEqual({
      version: 1,
      systemId: 'sys_1',
      requiredKind: 'erp:k3-wise-webapi',
      object: 'material',
      mode: 'single_record',
      readPath: '/K3API/Material/GetDetail',
      readMethod: 'POST',
      operations: ['read'],
      keyField: 'FNumber',
      containerPaths: ['Data'],
    })

    const detail = validDraft('detail_with_lines')
    detail.containerPaths = 'ShouldBe.Dropped'
    detail.keyField = 'FBillNo'
    const detailPayload = buildReadSourceConfigPayload(detail)
    expect(detailPayload.containerPaths).toBeUndefined()
    expect(detailPayload.headerContainerPaths).toEqual(['Data.Page1'])
    expect(detailPayload.lineContainerPaths).toEqual(['Data.Page2'])
    expect(detailPayload.keyField).toBe('FBillNo')

    const list = validDraft('list_page')
    list.keyField = 'ShouldBeDropped'
    list.multiplicityRuleField = 'AlsoDropped'
    const listPayload = buildReadSourceConfigPayload(list)
    expect(listPayload.keyField).toBeUndefined()
    expect(listPayload.multiplicityRuleField).toBeUndefined()
    expect(listPayload.containerPaths).toEqual(['Data.Data', 'Data.DATA'])

    const mapped = validDraft('single_record')
    mapped.fieldMap = [
      { source: ' FName ', target: ' material_name ' },
      { source: '', target: '' },
    ]
    expect(buildReadSourceConfigPayload(mapped).fieldMap).toEqual([{ source: 'FName', target: 'material_name' }])
    const emptyMap = validDraft('single_record')
    emptyMap.fieldMap = [{ source: '', target: '' }]
    expect(buildReadSourceConfigPayload(emptyMap).fieldMap).toBeUndefined()
  })

  it('evidence normalizer is an allowlist: illegal fields (row values) are dropped', () => {
    const evidence = normalizeReadSourceProbeEvidence({
      ok: true,
      object: 'material',
      mode: 'single_record',
      boundedSmoke: true,
      containers: {
        primary: { type: 'array', arrayLength: 3, firstRowValue: 'LEAKY-VALUE' },
        header: { type: 'nonsense' },
        bogusAlias: { type: 'array', arrayLength: 1 },
      },
      containerLocated: true,
      boundedSmokeExecuted: true,
      recordCount: 3,
      capReached: false,
      rows: [{ FName: 'SECRET-ROW-VALUE' }],
      firstRowValue: 'LEAKY-VALUE',
      message: 'secret M-001 at https://k3host',
    })
    expect(evidence).toEqual({
      ok: true,
      object: 'material',
      mode: 'single_record',
      boundedSmoke: true,
      containers: { primary: { type: 'array', arrayLength: 3 } },
      containerLocated: true,
      boundedSmokeExecuted: true,
      recordCount: 3,
      capReached: false,
    })
    const text = JSON.stringify(evidence)
    for (const leak of ['SECRET-ROW-VALUE', 'LEAKY-VALUE', 'M-001', 'k3host', 'bogusAlias', 'nonsense']) {
      expect(text.includes(leak), leak).toBe(false)
    }
  })

  it('evidence normalizer keeps only enum-shaped error codes/types and only when not ok', () => {
    const failed = normalizeReadSourceProbeEvidence({
      ok: false,
      object: 'material',
      mode: 'list_page',
      boundedSmoke: false,
      errorCode: 'READ_SOURCE_PROBE_TIMEOUT',
      errorType: 'TimeoutError',
      timeoutReached: true,
    })
    expect(failed).toMatchObject({ ok: false, errorCode: 'READ_SOURCE_PROBE_TIMEOUT', errorType: 'TimeoutError', timeoutReached: true })

    // value-carrying strings fall back to the coarse defaults
    const hostile = normalizeReadSourceProbeEvidence({
      ok: false,
      object: 'material',
      mode: 'list_page',
      boundedSmoke: false,
      errorCode: 'FAILED M-001 https://k3host',
      errorType: 'Error<script>',
    })
    expect(hostile?.errorCode).toBe('READ_SOURCE_PROBE_FAILED')
    expect(hostile?.errorType).toBe('Error')

    // enum-SHAPED but outside the frozen S2-a vocabularies → fallback, never rendered verbatim
    for (const [errorCode, errorType] of [
      ['MATERIAL_2024_SECRET', 'AdapterValidationError'],
      ['READ_SOURCE_PROBE_BOGUS', 'SecretLeakError'],
    ]) {
      const nonVocabulary = normalizeReadSourceProbeEvidence({
        ok: false,
        object: 'material',
        mode: 'list_page',
        boundedSmoke: false,
        errorCode,
        errorType,
      })
      expect(nonVocabulary?.errorCode).toBe('READ_SOURCE_PROBE_FAILED')
      expect(nonVocabulary?.errorType).toBe('Error')
      const text = JSON.stringify(nonVocabulary)
      expect(text.includes(errorCode)).toBe(false)
      expect(text.includes(errorType)).toBe(false)
    }

    // R0 (#1709): the 9 resolver codes + resolver evidence keys render; non-vocabulary codes/rule drop.
    const resolver = normalizeReadSourceProbeEvidence({
      ok: false,
      object: 'material',
      mode: 'resolver_lookup',
      boundedSmoke: false,
      errorCode: 'READ_SOURCE_RESOLVER_AMBIGUOUS',
      errorType: 'ReadSourceResolverError',
      candidateCount: 2,
      matchedCount: 2,
      ambiguous: true,
      resolved: false,
      rule: 'field_equals',
    })
    expect(resolver).toMatchObject({
      errorCode: 'READ_SOURCE_RESOLVER_AMBIGUOUS',
      errorType: 'ReadSourceResolverError',
      candidateCount: 2,
      matchedCount: 2,
      ambiguous: true,
      resolved: false,
      rule: 'field_equals',
    })
    // a resolver-looking-but-unregistered code + a raw rule string fall back / drop (no prefix match).
    const bogusResolver = normalizeReadSourceProbeEvidence({
      ok: false,
      object: 'material',
      mode: 'resolver_lookup',
      boundedSmoke: false,
      errorCode: 'READ_SOURCE_RESOLVER_SECRET_MAT-001',
      rule: 'take_the_first_row',
    })
    expect(bogusResolver?.errorCode).toBe('READ_SOURCE_PROBE_FAILED')
    expect('rule' in (bogusResolver ?? {})).toBe(false)
    const bogusText = JSON.stringify(bogusResolver)
    expect(bogusText.includes('MAT-001')).toBe(false)
    expect(bogusText.includes('take_the_first_row')).toBe(false)
  })

  it('payload assembly normalizes readPath to carry the leading slash (server byte-normalization mirror)', () => {
    const draft = validDraft('list_page')
    draft.readPath = 'K3API/Material/GetList'
    expect(buildReadSourceConfigPayload(draft).readPath).toBe('/K3API/Material/GetList')
    draft.readPath = '/K3API/Material/GetList'
    expect(buildReadSourceConfigPayload(draft).readPath).toBe('/K3API/Material/GetList')
  })
})

// --- component tests ---------------------------------------------------------

const SYSTEMS: WorkbenchExternalSystem[] = [
  { id: 'sys_1', tenantId: 'default', workspaceId: null, name: 'K3 WISE', kind: 'erp:k3-wise-webapi', role: 'target', status: 'active' },
  { id: 'sys_http', tenantId: 'default', workspaceId: null, name: 'Generic HTTP', kind: 'http', role: 'source', status: 'active' },
]

describe('IntegrationReadSourceConfigPanel', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let originalConfirm: typeof window.confirm | undefined
  let confirmMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    apiFetchMock.mockReset()
    originalConfirm = window.confirm
    confirmMock = vi.fn(() => true)
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirmMock })
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    Object.defineProperty(window, 'confirm', { configurable: true, value: originalConfirm })
    app = null
    container = null
  })

  function mountPanel(): HTMLDivElement {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp({
      render: () => h(IntegrationReadSourceConfigPanel, {
        scope: { tenantId: 'default', workspaceId: null },
        systems: SYSTEMS,
        // IU-3 (design-lock integration-iu3-read-source-wizard-design-lock-20260707.md): the panel
        // now defaults its new-config surface to the four-step wizard; every assertion in this file
        // targets the pre-existing expert flat form's testids, so pin the panel to expert mode via
        // the new prop. PROP ADDITION ONLY — no existing assertion in this file changed (design-lock
        // §2 既有测试不变量). The wizard surface + the wizard↔expert toggle are covered by
        // IntegrationReadSourceWizard.spec.ts, which mounts this same panel in its default mode.
        initialViewMode: 'expert' as const,
      }),
    })
    app.mount(container)
    return container
  }

  function q<T extends HTMLElement>(root: HTMLElement, testid: string): T {
    const el = root.querySelector<T>(`[data-testid="${testid}"]`)
    if (!el) throw new Error(`missing [data-testid=${testid}]`)
    return el
  }

  function setInput(root: HTMLElement, testid: string, value: string): void {
    const input = q<HTMLInputElement>(root, testid)
    input.value = value
    input.dispatchEvent(new Event('input'))
  }

  function setSelect(root: HTMLElement, testid: string, value: string): void {
    const select = q<HTMLSelectElement>(root, testid)
    select.value = value
    select.dispatchEvent(new Event('change'))
  }

  function mockListOnly(rows: unknown[] = []): void {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.startsWith('/api/integration/read-source-configs')) {
        return jsonResponse(rows)
      }
      return jsonResponse(null)
    })
  }

  async function fillValidSingleRecordDraft(root: HTMLElement): Promise<void> {
    setSelect(root, 'rsc-system', 'sys_1')
    await flushUi()
    setInput(root, 'rsc-object', 'material')
    setInput(root, 'rsc-read-path', 'K3API/Material/GetDetail')
    setInput(root, 'rsc-key-field', 'FNumber')
    setInput(root, 'rsc-container-paths', 'Data')
    await flushUi()
  }

  it('renders list rows with status badges; approve only on draft, retire only on approved', async () => {
    mockListOnly([
      { id: 'cfg_draft', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 1, status: 'draft', contentKey: 'ck1', createdBy: 'op', updatedAt: '2026-07-01' },
      { id: 'cfg_appr', systemId: 'sys_1', object: 'material', mode: 'list_page', version: 2, status: 'approved', contentKey: 'ck2', createdBy: 'op', updatedAt: '2026-07-01' },
      { id: 'cfg_ret', systemId: 'sys_http', object: 'order', mode: 'list_page', version: 1, status: 'retired', contentKey: 'ck3', createdBy: 'op', updatedAt: '2026-07-01' },
    ])
    const root = mountPanel()
    await flushUi()

    expect(q(root, 'rsc-status-cfg_draft').textContent).toContain('草稿')
    expect(q(root, 'rsc-status-cfg_appr').textContent).toContain('已审批')
    expect(q(root, 'rsc-status-cfg_ret').textContent).toContain('已停用')
    expect(root.querySelector('[data-testid="rsc-approve-cfg_draft"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-retire-cfg_draft"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-approve-cfg_appr"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-retire-cfg_appr"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-approve-cfg_ret"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-retire-cfg_ret"]')).toBeNull()
    expect([...root.querySelectorAll('[data-testid^="rsc-discard-"]')].map((button) => button.getAttribute('data-testid'))).toEqual(['rsc-discard-cfg_draft'])
  })

  // IU-6a (design-lock docs/development/integration-ux-workbench-redesign-design-lock-20260706.md
  // #3739): the saved-configs empty state must guide, not just say "nothing here" — one line for
  // "what is this list" and one line for "what's the first step".
  it('renders a guided empty state (what-this-is + first-step) when there are no saved configs', async () => {
    mockListOnly([])
    const root = mountPanel()
    await flushUi()

    const empty = q(root, 'rsc-empty')
    expect(empty).not.toBeNull()
    const what = q(root, 'rsc-empty-what')
    const firstStep = q(root, 'rsc-empty-first-step')
    expect(what.textContent?.trim().length ?? 0).toBeGreaterThan(0)
    expect(firstStep.textContent?.trim().length ?? 0).toBeGreaterThan(0)
    // Default test-env locale is 'en' (see localstorage.ts setup) — assert the guidance actually
    // mentions the concrete first action (probe → save), not a generic "no data" placeholder.
    expect(firstStep.textContent).toMatch(/probe/i)
    expect(firstStep.textContent).toMatch(/save version/i)

    // zh variant coverage (quality-gate finding on IU-6: the en assertions above never see the zh
    // copy, so it could rot to a generic placeholder unnoticed). Switch locale via the composable's
    // setter (the module-level ref is resolved once at import — localStorage alone won't flip it),
    // remount, and assert the concrete first action is mentioned in zh too.
    const { setLocale } = useLocale()
    setLocale('zh-CN')
    try {
      mockListOnly([])
      const zhRoot = mountPanel()
      await flushUi()
      const zhFirstStep = q(zhRoot, 'rsc-empty-first-step')
      expect(zhFirstStep.textContent).toContain('定位容器探测')
      expect(zhFirstStep.textContent).toContain('保存版本')
    } finally {
      setLocale('en')
    }
  })

  it('gates fields per mode and blocks probe/save until required fields are present', async () => {
    mockListOnly()
    const root = mountPanel()
    await flushUi()

    // single_record (default): keyField + containerPaths visible; probe disabled while invalid
    expect(root.querySelector('[data-testid="rsc-key-field"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-container-paths"]')).not.toBeNull()
    expect(q<HTMLButtonElement>(root, 'rsc-probe').disabled).toBe(true)
    expect(q<HTMLButtonElement>(root, 'rsc-save').disabled).toBe(true)
    expect(q(root, 'rsc-validation').textContent).toContain('keyField')

    // list_page: keyField hidden
    setSelect(root, 'rsc-mode', 'list_page')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-key-field"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-container-paths"]')).not.toBeNull()

    // detail_with_lines: header/line inputs replace containerPaths
    setSelect(root, 'rsc-mode', 'detail_with_lines')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-container-paths"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-header-container-paths"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-line-container-paths"]')).not.toBeNull()

    // resolver_lookup R3: resolverRule select appears; per-rule inputs show/hide.
    setSelect(root, 'rsc-mode', 'resolver_lookup')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-resolver-rule"]')).not.toBeNull()
    // exactly_one: none of the three rule-specific inputs render.
    setSelect(root, 'rsc-resolver-rule', 'exactly_one')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-resolver-sort-field"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-sort-direction"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-discriminator-field"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-discriminator-value"]')).toBeNull()
    // first_when_sorted: sort field + direction, NO discriminator value.
    setSelect(root, 'rsc-resolver-rule', 'first_when_sorted')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-resolver-sort-field"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-sort-direction"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-discriminator-value"]')).toBeNull()
    // field_equals: discriminator field + value, NO sort direction.
    setSelect(root, 'rsc-resolver-rule', 'field_equals')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-resolver-discriminator-field"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-discriminator-value"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="rsc-resolver-sort-direction"]')).toBeNull()

    // valid single_record enables the buttons
    setSelect(root, 'rsc-mode', 'single_record')
    await fillValidSingleRecordDraft(root)
    expect(q(root, 'rsc-required-kind').getAttribute('value') ?? q<HTMLInputElement>(root, 'rsc-required-kind').value).toContain('erp:k3-wise-webapi')
    expect(root.querySelector('[data-testid="rsc-validation"]')).toBeNull()
    expect(q<HTMLButtonElement>(root, 'rsc-probe').disabled).toBe(false)
    expect(q<HTMLButtonElement>(root, 'rsc-save').disabled).toBe(false)
  })

  it('probe posts the exact contract body (config + boundedSmoke + inputs.key) and renders values-free evidence', async () => {
    const probeBodies: Array<Record<string, unknown>> = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (url.startsWith('/api/integration/external-systems/sys_1/read-source-probe')) {
        probeBodies.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>)
        return jsonResponse({
          ok: true,
          object: 'material',
          mode: 'single_record',
          boundedSmoke: true,
          containers: { primary: { type: 'object', arrayLength: null } },
          containerLocated: true,
          boundedSmokeExecuted: true,
          recordCount: 1,
          capReached: false,
          timeoutReached: false,
          rows: [{ FName: 'SECRET-ROW-VALUE' }],
          firstRowValue: 'LEAKY-VALUE',
        })
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)

    const smoke = q<HTMLInputElement>(root, 'rsc-bounded-smoke')
    smoke.checked = true
    smoke.dispatchEvent(new Event('change'))
    await flushUi()
    setInput(root, 'rsc-probe-key', ' M-001 ')
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await flushUi()

    expect(probeBodies).toHaveLength(1)
    expect(probeBodies[0]).toEqual({
      config: {
        version: 1,
        systemId: 'sys_1',
        requiredKind: 'erp:k3-wise-webapi',
        object: 'material',
        mode: 'single_record',
        readPath: '/K3API/Material/GetDetail',
        readMethod: 'POST',
        operations: ['read'],
        keyField: 'FNumber',
        containerPaths: ['Data'],
      },
      boundedSmoke: true,
      inputs: { key: 'M-001' },
    })

    const evidence = q(root, 'rsc-probe-evidence')
    expect(evidence.textContent).toContain('ok: true')
    expect(q(root, 'rsc-evidence-container-primary').textContent).toContain('type=object')
    expect(q(root, 'rsc-evidence-record-count').textContent).toContain('recordCount: 1')

    // leak guard: illegal fields in the response never reach the DOM
    for (const leak of ['SECRET-ROW-VALUE', 'LEAKY-VALUE']) {
      expect(root.innerHTML.includes(leak), leak).toBe(false)
    }
  })

  it('probe with declared keyField but empty key fail-closes client-side (no fetch)', async () => {
    mockListOnly()
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)
    apiFetchMock.mockClear()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await flushUi()

    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(q(root, 'rsc-error').textContent).toContain('keyField')
  })

  it('renders coarse failure evidence codes', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (url.includes('/read-source-probe')) {
        return jsonResponse({
          ok: false,
          object: 'material',
          mode: 'single_record',
          boundedSmoke: false,
          errorCode: 'READ_SOURCE_PROBE_CONTAINER_NOT_FOUND',
          errorType: 'ReadSourceProbeRuntimeError',
          containers: { primary: { type: 'missing', arrayLength: null } },
          containerLocated: false,
        })
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)
    setInput(root, 'rsc-probe-key', 'M-001')
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await flushUi()

    expect(q(root, 'rsc-evidence-error-code').textContent).toContain('READ_SOURCE_PROBE_CONTAINER_NOT_FOUND')
    expect(q(root, 'rsc-evidence-error-type').textContent).toContain('ReadSourceProbeRuntimeError')
    expect(q(root, 'rsc-evidence-located').textContent).toContain('false')

    // IU-1: the humanized label renders prominently; the raw code is still present (demoted) for
    // expert troubleshooting. Test environment defaults useLocale() to 'en'.
    expect(q(root, 'rsc-evidence-error-label').textContent).toContain('The target data container could not be found.')
    expect(q(root, 'rsc-evidence-error-code').textContent).toContain('READ_SOURCE_PROBE_CONTAINER_NOT_FOUND')
  })

  it('surfaces contract 400 as coarse code/reason without echoing values', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (url.includes('/read-source-probe')) {
        return errorResponse(400, 'READ_SOURCE_PROBE_CONTRACT_INVALID', 'unexpected_field')
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)
    setInput(root, 'rsc-probe-key', 'M-001')
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await flushUi()

    const message = q(root, 'rsc-error').textContent ?? ''
    expect(message).toContain('READ_SOURCE_PROBE_CONTRACT_INVALID')
    expect(message).toContain('unexpected_field')
    expect(message.includes('M-001')).toBe(false)
  })

  it('save renders 已保存新版本 vs 已复用现有版本 and refreshes the list', async () => {
    let saved = false
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/integration/read-source-configs') && init?.method === 'POST') {
        const reused = saved
        saved = true
        return jsonResponse({ id: 'cfg_1', version: 3, status: 'draft', reused, contentKey: 'ck' })
      }
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)

    q<HTMLButtonElement>(root, 'rsc-save').click()
    await waitUntil(() => (root.querySelector('[data-testid="rsc-save-result"]')?.textContent ?? '').includes('已保存新版本'), 'first save settles')
    expect(q(root, 'rsc-save-result').textContent).toContain('已保存新版本 v3')

    q<HTMLButtonElement>(root, 'rsc-save').click()
    await waitUntil(() => (root.querySelector('[data-testid="rsc-save-result"]')?.textContent ?? '').includes('已复用'), 'second save settles')
    expect(q(root, 'rsc-save-result').textContent).toContain('已复用现有版本 v3')
  })

  it('approve requires confirm; cancel means no API call', async () => {
    const approveCalls: string[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/approve') && init?.method === 'POST') {
        approveCalls.push(url)
        return jsonResponse({ id: 'cfg_draft', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 1, status: 'approved', contentKey: 'ck1' })
      }
      if (url.startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([
          { id: 'cfg_draft', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 1, status: 'draft', contentKey: 'ck1' },
        ])
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()

    confirmMock.mockReturnValueOnce(false)
    q<HTMLButtonElement>(root, 'rsc-approve-cfg_draft').click()
    await flushUi()
    expect(approveCalls).toHaveLength(0)

    confirmMock.mockReturnValueOnce(true)
    q<HTMLButtonElement>(root, 'rsc-approve-cfg_draft').click()
    await flushUi()
    expect(approveCalls).toHaveLength(1)
    expect(approveCalls[0]).toContain('/api/integration/read-source-configs/cfg_draft/approve')
  })

  it.each([
    ['draft', 'rsc-discard-cfg_1', '丢弃草稿', ['丢弃草稿(material v2)', '不能恢复']],
    ['approved', 'rsc-retire-cfg_1', '停用', ['停用该读取源(material v2)', '所有用到它的地方(自动化规则、读取组合、备料取数)都会停止', '不能重新启用', '保存并审批一个新版本']],
  ])('taking a %s read out of use requires confirm; cancel means no API call', async (status, testid, label, says) => {
    const bodies: unknown[] = []
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const row = { id: 'cfg_1', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 2, status, contentKey: 'ck1' }
      if (url.startsWith('/api/integration/read-source-configs/cfg_1/retire') && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)))
        return jsonResponse({ ...row, status: 'retired' })
      }
      return jsonResponse(url.startsWith('/api/integration/read-source-configs') ? [row] : null)
    })
    const root = mountPanel()
    await flushUi()
    expect(q(root, testid).textContent).toBe(label)

    confirmMock.mockReturnValueOnce(false)
    q<HTMLButtonElement>(root, testid).click()
    await flushUi()
    expect(bodies).toEqual([])
    for (const part of says) expect(confirmMock.mock.calls[0][0]).toContain(part)

    q<HTMLButtonElement>(root, testid).click()
    await flushUi()
    expect(bodies).toEqual([{ from: status }])
  })

  it.each(['rsc-discard-cfg_1', 'rsc-approve-cfg_1'])('a refused %s is explained beside the list, which then shows the read as it is now', async (testid) => {
    let status = 'draft'
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        status = 'approved'
        return errorResponse(409, 'READ_SOURCE_CONFIG_CONFLICT', 'raw conflict prose')
      }
      return jsonResponse(url.startsWith('/api/integration/read-source-configs')
        ? [{ id: 'cfg_1', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 2, status, contentKey: 'ck1' }]
        : null)
    })
    const root = mountPanel()
    await flushUi()
    q<HTMLButtonElement>(root, testid).click()
    await waitUntil(() => root.querySelector('[data-testid="rsc-list-error"]') !== null, 'the refusal appears')
    expect(q(root, 'rsc-list-error').textContent).toContain('READ_SOURCE_CONFIG_CONFLICT')
    expect(root.textContent).not.toContain('raw conflict prose')
    expect(root.querySelector('[data-testid="rsc-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-retire-cfg_1"]')).not.toBeNull()
  })

  it('an older list that arrives late does not replace the newer one', async () => {
    const status: Record<string, string> = { cfg_1: 'draft', cfg_2: 'draft' }
    const rows = () => Object.keys(status).map((id) => ({ id, systemId: 'sys_1', object: id, mode: 'single_record', version: 1, status: status[id], contentKey: id }))
    let releaseOld!: () => void
    const held = new Promise<void>((resolve) => { releaseOld = resolve })
    let holdNextList = false
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        if (url.includes('cfg_1')) {
          holdNextList = true
          return errorResponse(409, 'READ_SOURCE_CONFIG_CONFLICT', 'raw conflict prose')
        }
        status.cfg_2 = 'approved'
        return jsonResponse(null)
      }
      if (!url.startsWith('/api/integration/read-source-configs')) return jsonResponse(null)
      const answer = jsonResponse(rows())
      if (holdNextList) {
        holdNextList = false
        await held
      }
      return answer
    })
    const root = mountPanel()
    await flushUi()
    q<HTMLButtonElement>(root, 'rsc-approve-cfg_1').click()
    await flushUi()
    q<HTMLButtonElement>(root, 'rsc-approve-cfg_2').click()
    await waitUntil(() => root.querySelector('[data-testid="rsc-retire-cfg_2"]') !== null, 'the second read is approved')
    releaseOld()
    await waitUntil(() => root.querySelector('[data-testid="rsc-list-error"]') !== null, 'the refusal of the first appears')
    expect(root.querySelector('[data-testid="rsc-approve-cfg_2"]')).toBeNull()
  })

  it('switching the external system clears stale probe evidence and save state', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (url.includes('/read-source-probe')) {
        return jsonResponse({
          ok: true,
          object: 'material',
          mode: 'single_record',
          boundedSmoke: false,
          containers: { primary: { type: 'object', arrayLength: null } },
          containerLocated: true,
        })
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)
    setInput(root, 'rsc-probe-key', 'M-001')
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await waitUntil(() => root.querySelector('[data-testid="rsc-probe-evidence"]') !== null, 'probe evidence appears')

    setSelect(root, 'rsc-system', 'sys_http')
    await flushUi()
    expect(root.querySelector('[data-testid="rsc-probe-evidence"]')).toBeNull()
    expect(root.querySelector('[data-testid="rsc-save-result"]')).toBeNull()
  })

  it('clamps hostile top-level error code/reason before they can reach the DOM', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      if (url.includes('/read-source-probe')) {
        return errorResponse(400, 'FAILED M-001 https://k3host', 'Value M-001 leaked')
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)
    setInput(root, 'rsc-probe-key', 'M-001')
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-probe').click()
    await waitUntil(() => root.querySelector('[data-testid="rsc-error"]') !== null, 'error appears')

    const message = q(root, 'rsc-error').textContent ?? ''
    expect(message).toContain('READ_SOURCE_REQUEST_FAILED')
    for (const leak of ['M-001', 'k3host', 'leaked']) {
      expect(root.innerHTML.includes(leak), leak).toBe(false)
    }
  })

  it('save 400 renders a coarse per-field list and drops hostile tuples', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/integration/read-source-configs') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          ok: false,
          error: {
            code: 'READ_SOURCE_CONFIG_INVALID',
            message: 'coarse',
            details: {
              errors: [
                { code: 'READ_SOURCE_ENDPOINT_NOT_RELATIVE', field: 'readPath', reason: 'not_safe_relative_path' },
                { code: 'READ_SOURCE_KEY_FIELD_INVALID', field: 'keyField', reason: 'invalid_identifier' },
                { code: 'READ_SOURCE_X', field: '<img src=x> M-001', reason: 'bad reason with spaces' },
                { code: 'lower_case_code M-001', field: 'object', reason: 'ok_reason' },
              ],
            },
          },
        }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.startsWith('/api/integration/read-source-configs')) return jsonResponse([])
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()
    await fillValidSingleRecordDraft(root)

    q<HTMLButtonElement>(root, 'rsc-save').click()
    await waitUntil(() => root.querySelector('[data-testid="rsc-error"]') !== null, 'save error appears')

    const message = q(root, 'rsc-error').textContent ?? ''
    expect(message).toContain('READ_SOURCE_CONFIG_INVALID')
    expect(message).toContain('readPath: not_safe_relative_path')
    expect(message).toContain('keyField: invalid_identifier')
    for (const leak of ['<img', 'M-001', 'bad reason with spaces', 'lower_case_code']) {
      expect(root.innerHTML.includes(leak), leak).toBe(false)
    }
  })

  it('audit toggle loads values-free audit rows', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/audit')) {
        return jsonResponse([
          { action: 'save_version', actor: 'consultant_1', detail: { status: 'draft' }, createdAt: '2026-07-01T00:00:00Z' },
          { action: 'status_change', actor: 'admin_1', detail: { from: 'draft', to: 'approved' }, createdAt: '2026-07-02T00:00:00Z' },
        ])
      }
      if (url.startsWith('/api/integration/read-source-configs')) {
        return jsonResponse([
          { id: 'cfg_1', systemId: 'sys_1', object: 'material', mode: 'single_record', version: 1, status: 'approved', contentKey: 'ck1' },
        ])
      }
      return jsonResponse(null)
    })
    const root = mountPanel()
    await flushUi()

    q<HTMLButtonElement>(root, 'rsc-audit-toggle-cfg_1').click()
    await flushUi()

    const audit = q(root, 'rsc-audit-list')
    expect(audit.textContent).toContain('保存新版本')
    expect(audit.textContent).toContain('状态变更')
    expect(audit.textContent).toContain('consultant_1')
  })
})

describe('lists to choose from', () => {
  // The server's own cut: 100 rows unless asked for more, never more than 500.
  const total = 501
  const answer = (url: string) => {
    const query = new URL(url, 'http://x').searchParams
    const offset = Number(query.get('offset') ?? 0)
    const end = Math.min(total, offset + Math.min(500, Number(query.get('limit') ?? 100)))
    return jsonResponse(Array.from({ length: end - offset }, (_, index) => ({
      id: `row_${offset + index}`, systemId: 'sys_1', object: 'o', mode: 'list_page', status: 'approved', version: 1,
    })))
  }

  beforeEach(() => {
    apiFetchMock.mockReset()
    apiFetchMock.mockImplementation(async (url: string) => answer(url))
  })

  it.each([
    ['reads', (all?: boolean) => listReadSourceConfigs({ workspaceId: 'ws_1' }, { status: 'approved', all })],
    ['connections', (all?: boolean) => listWorkbenchExternalSystems({ workspaceId: 'ws_1' }, { all })],
  ])('%s come whole when all are asked for', async (_name, list) => {
    const rows = await list(true)
    expect(rows).toHaveLength(total)
    expect(rows.at(-1)?.id).toBe('row_500')
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock.mock.calls.every(([url]) => String(url).includes('workspaceId=ws_1'))).toBe(true)
    apiFetchMock.mockClear()
    expect(await list()).toHaveLength(100)
    expect(String(apiFetchMock.mock.calls[0][0])).not.toMatch(/limit|offset/)
  })
})
