/**
 * Regression coverage for:
 *  - #1673: the multitable "Workflow" toolbar entry must be hidden when the
 *    global `workflow` product feature is unavailable, otherwise the router
 *    guard redirects /workflows/designer -> resolveHomePath() (/attendance).
 *  - #1672: closing the record drawer / unloading the page must flush a
 *    focused field edit (blur the active element) so text/longText commits,
 *    matching select/checkbox which commit on selection.
 *
 * Mounts the real MultitableWorkbench.vue with the same composable scaffold
 * proven by multitable-workbench-permission-wiring.spec.ts.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { initialized, ok, token } from './fixtures/yidaTargetSettings'
import { createApp, defineComponent, h, nextTick, ref, computed, type App as VueApp, type Component } from 'vue'

function stubComponent(name: string) {
  return defineComponent({ name, render() { return h('div', { [`data-stub-${name}`]: 'true' }) } })
}

let workbenchMock: any
let gridMock: any
let capsMock: any
let hasFeatureMock: (feature: string) => boolean
let integrationAdmin = false
const currentRoute = ref<{ params: Record<string, string>; query: Record<string, string | string[]> }>({ params: {}, query: {} })

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined), currentRoute }),
    RouterLink: defineComponent({ props: ['to'], setup(_, { slots }) { return () => h('a', {}, slots.default?.()) } }),
  }
})

// Preserve every real export; only swap hasFeature so the workflow gate is
// controllable per test (other modules in the tree still see the real store).
vi.mock('../src/stores/featureFlags', async () => {
  const actual = await vi.importActual<any>('../src/stores/featureFlags')
  return {
    ...actual,
    useFeatureFlags: () => ({ ...actual.useFeatureFlags(), hasFeature: (f: string) => hasFeatureMock(f) }),
  }
})

vi.mock('../src/multitable/composables/useMultitableWorkbench', () => ({
  useMultitableWorkbench: () => workbenchMock,
}))
vi.mock('../src/multitable/composables/useMultitableGrid', () => ({
  useMultitableGrid: () => gridMock,
}))
vi.mock('../src/multitable/composables/useMultitableCapabilities', () => ({
  useMultitableCapabilities: () => capsMock,
}))
vi.mock('../src/multitable/composables/useMultitableComments', () => ({
  useMultitableComments: () => ({
    comments: ref([]), loading: ref(false), submitting: ref(false),
    resolvingIds: ref([]), updatingIds: ref([]), deletingIds: ref([]), reactingKeys: ref([]),
    error: ref(null), loadComments: vi.fn(), addComment: vi.fn(),
    resolveComment: vi.fn(), deleteComment: vi.fn(), updateComment: vi.fn(), clearComments: vi.fn(),
    addReaction: vi.fn(), removeReaction: vi.fn(),
  }),
}))
vi.mock('../src/multitable/composables/useMultitableCommentRealtime', () => ({
  useMultitableCommentRealtime: () => ({ reconnect: vi.fn(), disconnect: vi.fn() }),
}))
vi.mock('socket.io-client', () => ({
  io: () => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn(), disconnect: vi.fn() }),
}))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasPermission: (value: string) => value === 'integration:admin' && integrationAdmin,
    getCurrentUserId: vi.fn().mockResolvedValue('user_1'),
    getAccessSnapshot: () => ({ userId: 'user_1', isAdmin: false, permissions: [] }),
    // useMultitableSheetPresence calls auth.getToken() unconditionally before opening the
    // presence socket — stub it so the sheet-activation watcher doesn't throw.
    getToken: vi.fn().mockReturnValue('token_1672_1673'),
  }),
}))
vi.mock('../src/composables/useToast', () => ({
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() }),
}))

vi.mock('../src/multitable/components/MetaBusinessAssistantFollowUp.vue', () => ({ default: stubComponent('MetaBusinessAssistantFollowUp') }))
vi.mock('../src/multitable/components/MetaGridTable.vue', () => ({
  default: defineComponent({
    emits: ['selection-change'],
    setup(_, { emit, expose }) {
      expose({ displayedRecords: gridMock.displayedRecords })
      return () => h('button', {
        'data-stub-MetaGridTable': 'true',
        onClick: () => emit('selection-change', gridMock.selectionOnClick.value),
      }, 'Select row')
    },
  }),
}))
vi.mock('../src/multitable/components/MetaExportDialog.vue', () => ({
  default: defineComponent({
    props: ['selectedRowCount'],
    setup(props) { return () => h('div', { 'data-export-count': props.selectedRowCount }) },
  }),
}))
vi.mock('../src/multitable/components/MetaFormView.vue', () => ({ default: stubComponent('MetaFormView') }))
vi.mock('../src/multitable/components/MetaKanbanView.vue', () => ({ default: stubComponent('MetaKanbanView') }))
vi.mock('../src/multitable/components/MetaGalleryView.vue', () => ({ default: stubComponent('MetaGalleryView') }))
vi.mock('../src/multitable/components/MetaCalendarView.vue', () => ({ default: stubComponent('MetaCalendarView') }))
vi.mock('../src/multitable/components/MetaTimelineView.vue', () => ({ default: stubComponent('MetaTimelineView') }))
vi.mock('../src/multitable/components/MetaSheetViewRail.vue', () => ({ default: stubComponent('MetaSheetViewRail') }))
// W2 S3: MultitableWorkbench.vue now renders MetaRecordInspector.vue directly (MetaRecordDrawer.vue
// is a deprecated thin compat shell no longer mounted by the workbench, OD-W2-7=b).
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({
  default: (props: { visible: boolean; record: { id: string } | null }) => h('div', {
    'data-stub-MetaRecordInspector': 'true', 'data-visible': String(props.visible),
    'data-record-id': props.record?.id,
  }),
}))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
vi.mock('../src/multitable/components/MetaViewManager.vue', () => ({ default: stubComponent('MetaViewManager') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaToast.vue', () => ({
  default: { ...stubComponent('MetaToast'), methods: { showError: vi.fn(), showSuccess: vi.fn() } },
}))
vi.mock('../src/multitable/components/MetaBasePicker.vue', () => ({ default: stubComponent('MetaBasePicker') }))
vi.mock('../src/multitable/import/bulk-import', () => ({ bulkImportRecords: vi.fn() }))

import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'

const fields = [
  { id: 'fld_1', name: 'Title', type: 'string', property: {}, order: 0, options: [] },
]
const views = [
  { id: 'view_1', name: 'Grid View', sheetId: 'sheet_1', type: 'grid', filterInfo: null, sortInfo: null, groupInfo: null, hiddenFieldIds: [], config: {} },
]

function createWorkbenchMock() {
  return {
    activeBaseId: ref('base_1'),
    activeSheetId: ref('sheet_1'),
    capabilitiesSheetId: ref('sheet_1'),
    activeViewId: ref('view_1'),
    businessAssistantFollowUpViewId: ref<string | null>(null),
    activeView: computed(() => views[0]),
    sheets: ref([{ id: 'sheet_1', name: 'Sheet 1', baseId: 'base_1', description: '' }]),
    fields: ref(fields),
    views: ref(views),
    bases: ref([]),
    capabilities: ref({
      canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true,
      canManageFields: true, canManageSheetAccess: true, canManageViews: true,
      canComment: true, canManageAutomation: true, canExport: true,
    }),
    capabilityOrigin: ref(null),
    fieldPermissions: ref({}),
    viewPermissions: ref({}),
    loading: ref(false),
    error: ref(null),
    loadSheets: vi.fn().mockResolvedValue(true),
    loadBaseContext: vi.fn().mockResolvedValue(true),
    loadSheetMeta: vi.fn().mockResolvedValue(true),
    switchBase: vi.fn().mockResolvedValue(true),
    syncExternalContext: vi.fn().mockResolvedValue(true),
    selectBase: vi.fn(),
    selectSheet: vi.fn(),
    selectView: vi.fn(),
    client: {
      loadContext: vi.fn().mockResolvedValue({ sheets: [], views: [], capabilities: {} }),
      getViewData: vi.fn().mockResolvedValue({ fields: [], rows: [], page: { offset: 0, limit: 50, total: 0, hasMore: false } }),
    },
  }
}

function createGridMock() {
  return {
    fields: ref(fields), rows: ref([]), loading: ref(false),
    displayedRecords: ref([]), rowsMatchQuery: ref(true), selectionOnClick: ref(['rec_1']),
    captureWriteIdentity: vi.fn(), isWriteIdentityCurrent: vi.fn().mockReturnValue(true),
    currentPage: ref(1), totalPages: ref(1),
    page: ref({ offset: 0, limit: 50, total: 0, hasMore: false }),
    visibleFields: ref(fields), sortRules: ref([]), filterRules: ref([]),
    filterConjunction: ref('and'), filterGroups: ref([]), canLoadMore: ref(false), canUndo: ref(false), canRedo: ref(false),
    groupFieldId: ref(null), groupFieldIds: ref([]), groupField: ref(null), groupFields: ref([]),
    hiddenFieldIds: ref([]), columnWidths: ref({}),
    linkSummaries: ref({}), personSummaries: ref({}), attachmentSummaries: ref({}),
    fieldPermissions: ref({}), viewPermission: ref(null),
    rowActions: ref(null), rowActionOverrides: ref({}), resolveRowActions: vi.fn().mockReturnValue(null),
    capabilityOrigin: ref(null), conflict: ref(null),
    error: ref(null), sortFilterDirty: ref(false),
    toggleFieldVisibility: vi.fn(), addSortRule: vi.fn(), removeSortRule: vi.fn(),
    addFilterRule: vi.fn(), updateFilterRule: vi.fn(), removeFilterRule: vi.fn(),
    clearFilters: vi.fn(), applySortFilter: vi.fn(), undo: vi.fn(), redo: vi.fn(),
    setGroupField: vi.fn(), setGroupFields: vi.fn(), goToPage: vi.fn(), patchCell: vi.fn(),
    createRecord: vi.fn(), deleteRecord: vi.fn(),
    loadViewData: vi.fn().mockResolvedValue(true),
    reloadCurrentPage: vi.fn(), dismissConflict: vi.fn(), retryConflict: vi.fn(),
    setColumnWidth: vi.fn(), setSearchQuery: vi.fn(),
  }
}

describe('MultitableWorkbench #1672 / #1673', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  async function flushUi() {
    await nextTick(); await nextTick()
    await new Promise((r) => setTimeout(r, 20))
    await nextTick()
  }

  function managerButtons(): HTMLButtonElement[] {
    return Array.from(container!.querySelectorAll('.mt-workbench__mgr-btn')) as HTMLButtonElement[]
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
    currentRoute.value = { params: {}, query: {} }
    workbenchMock = createWorkbenchMock()
    gridMock = createGridMock()
    capsMock = {
      canRead: ref(true), canCreateRecord: ref(true), canEditRecord: ref(true),
      canDeleteRecord: ref(true), canManageFields: ref(true), canManageSheetAccess: ref(true),
      canManageViews: ref(true), canComment: ref(true), canManageAutomation: ref(true),
      canExport: ref(true),
    }
    hasFeatureMock = () => false
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  async function mountWorkbench() {
    app = createApp(defineComponent({ setup() { return () => h(MultitableWorkbench as Component) } }))
    app.mount(container!)
    await flushUi()
  }

  it('#1673 hides the Workflow designer entry when the workflow feature is unavailable', async () => {
    hasFeatureMock = (f) => f === 'workflow' ? false : true
    await mountWorkbench()

    const texts = managerButtons().map((b) => b.textContent?.trim() ?? '')
    // The sibling "Automations" button is gated by canManageAutomation only and
    // must still render — proving canManageAutomation=true and that the missing
    // Workflow button is specifically the workflow-feature gate, not caps.
    expect(texts.some((t) => t.includes('Automations'))).toBe(true)
    expect(texts.some((t) => t.includes('Workflow'))).toBe(false)
  })

  it('#1673 shows the Workflow designer entry when the workflow feature is available', async () => {
    hasFeatureMock = (f) => f === 'workflow' ? true : false
    await mountWorkbench()

    const texts = managerButtons().map((b) => b.textContent?.trim() ?? '')
    expect(texts.some((t) => t.includes('Workflow'))).toBe(true)
    expect(texts.some((t) => t.includes('Automations'))).toBe(true)
  })

  it('uses the authorized follow-up panel in place of the grid and its ordinary count action', async () => {
    workbenchMock.client.businessAssistantCapabilities = vi.fn().mockResolvedValue({ enabled: true, canManage: false, mode: 'inherit' })
    await mountWorkbench()
    expect(container!.querySelector('[data-stub-MetaGridTable]')).toBeTruthy()

    workbenchMock.businessAssistantFollowUpViewId.value = 'view_1'
    await flushUi()
    expect(container!.querySelector('[data-stub-MetaBusinessAssistantFollowUp]')).toBeTruthy()
    expect(container!.querySelector('[data-stub-MetaGridTable]')).toBeNull()
    expect(container!.querySelector('.meta-toolbar')).toBeNull()
    container!.querySelector<HTMLButtonElement>('[data-action="open-business-assistant"]')!.click()
    await flushUi()
    const panel = container!.querySelector('[data-testid="business-assistant"]')
    expect(panel).toBeTruthy()
    expect(panel?.textContent).not.toContain('Count current view records')
  })

  it('#7251 exposes YiDa on a readable stock-preparation grid and forwards the real selection only while export is permitted', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', token)
    integrationAdmin = true
    vi.stubGlobal('fetch', vi.fn(async () => ok(initialized)))
    try {
      workbenchMock.capabilities.value.stockPreparationRowHandoffs = true
      workbenchMock.client.listStockPrepHandoffs = vi.fn().mockResolvedValue({ available: true, canCreate: true, batches: [] })
      gridMock.rows.value = [{ id: 'rec_1', version: 1, data: { fld_1: 'Material' } }]
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 1 }]
      await mountWorkbench()
      const push = () => container!.querySelector('[data-testid="sp-push-open"]')
      expect(container!.querySelector('[data-testid="sp-target-open"]')).toBeNull()
      const tools = container!.querySelector('.meta-toolbar__left')!
      expect(tools).toBeTruthy()
      // Fields, sort, filter and group precede the one push menu. Undo and redo follow it.
      expect(tools.querySelectorAll('button')[4]).toBe(push())
      expect(tools.textContent).not.toContain('推送与配置')
      expect(container!.querySelectorAll('[data-testid="sp-push-open"]')).toHaveLength(1)
      container!.querySelector<HTMLButtonElement>('[data-stub-MetaGridTable]')!.click()
      await flushUi()
      expect(push()?.getAttribute('title')).toContain('已选 1 条')
      gridMock.rowsMatchQuery.value = false
      await flushUi()
      expect(push()?.getAttribute('title')).not.toContain('已选')
      capsMock.canExport.value = false
      await flushUi()
      expect(push()).toBeNull()
    } finally {
      integrationAdmin = false
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
      vi.unstubAllGlobals()
    }
  })

  describe('light fill in a mounted workbench', () => {
    const progress = () => container!.querySelector('[data-testid="stock-prep-light-fill"]')
    const role = () => container!.querySelector<HTMLButtonElement>('[data-testid="stock-prep-fill-process"]')
    const ids = ['rec_2', 'rec_1']

    beforeEach(() => {
      workbenchMock.capabilities.value.stockPreparationRowHandoffs = true
      capsMock.canExport.value = false
      workbenchMock.client.listStockPrepHandoffs = vi.fn().mockResolvedValue({ available: true, canCreate: true, batches: [] })
      workbenchMock.client.readStockPrepFillProgress = vi.fn(async (sheetId: string, recordIds: string[]) => ({
        available: true, sheetId,
        rows: recordIds.map(id => ({ id, version: 1 })),
        roles: [{ stepKey: 'process', fieldIds: ['fld_1'], pendingIds: [recordIds[0]], mine: true }],
      }))
      gridMock.rows.value = [...ids, 'cached'].map(id => ({ id, version: 1, data: { fld_1: 'Material ' + id } }))
      gridMock.displayedRecords.value = ids.map(id => ({ id, version: 1 }))
    })

    it('uses displayed rows, narrows to the selection, and opens the exact record in the ordinary inspector', async () => {
      await mountWorkbench()
      const read = workbenchMock.client.readStockPrepFillProgress
      expect(read.mock.calls.map((args: unknown[]) => args.slice(0, 2))).toEqual([['sheet_1', ids]])
      expect(progress()?.textContent).toMatch(/This page.*2 included, 1 incomplete/)
      container!.querySelector<HTMLButtonElement>('[data-stub-MetaGridTable]')!.click()
      await flushUi()
      expect(read).toHaveBeenLastCalledWith('sheet_1', ['rec_1'], expect.any(AbortSignal))
      expect(progress()?.textContent).toMatch(/Selection.*1 included, 1 incomplete/)
      role()!.click()
      await nextTick()
      const record = container!.querySelector<HTMLButtonElement>('[data-testid="stock-prep-fill-pending"] button')!
      expect(record.textContent?.trim()).toBe('Material rec_1')
      record.click()
      await flushUi()
      const inspector = container!.querySelector('[data-stub-MetaRecordInspector]')
      expect(inspector?.getAttribute('data-visible')).toBe('true')
      expect(inspector?.getAttribute('data-record-id')).toBe('rec_1')
      expect(gridMock.patchCell).not.toHaveBeenCalled()
      expect(gridMock.createRecord).not.toHaveBeenCalled()
      expect(gridMock.deleteRecord).not.toHaveBeenCalled()
      expect(container!.querySelector('.handoffs__confirm')).toBeNull()
      expect(container!.querySelector('.handoffs__detail')).toBeNull()
    })

    it('suppresses off-page selections and rows whose displayed version no longer matches the loaded record', async () => {
      await mountWorkbench()
      const read = workbenchMock.client.readStockPrepFillProgress
      container!.querySelector<HTMLButtonElement>('[data-stub-MetaGridTable]')!.click()
      await flushUi()
      read.mockClear()
      gridMock.displayedRecords.value = [{ id: 'rec_2', version: 1 }]
      await flushUi()
      expect(progress()).toBeNull()
      expect(read).not.toHaveBeenCalled()
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 0 }]
      await flushUi()
      expect(progress()).toBeNull()
      expect(read).not.toHaveBeenCalled()
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 1 }]
      await flushUi()
      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith('sheet_1', ['rec_1'], expect.any(AbortSignal))
    })

    it('never silently truncates an oversized page or a mixed on-page and off-page selection', async () => {
      const records = Array.from({ length: 201 }, (_, i) => ({
        id: 'rec_' + i, version: 1, data: { fld_1: 'Fixture ' + i },
      }))
      gridMock.rows.value = records
      gridMock.displayedRecords.value = records.map(({ id, version }) => ({ id, version }))
      await mountWorkbench()
      const read = workbenchMock.client.readStockPrepFillProgress
      expect(read).not.toHaveBeenCalled()
      const limit = () => container!.querySelector('[data-testid="stock-prep-fill-limit"]')
      expect(limit()?.textContent).toContain('Select up to 200 rows')
      const grid = container!.querySelector<HTMLButtonElement>('[data-stub-MetaGridTable]')!
      gridMock.selectionOnClick.value = ['rec_1', 'off-page']
      grid.click()
      await flushUi()
      expect(read).not.toHaveBeenCalled()
      gridMock.selectionOnClick.value = ['rec_1', 'rec_2']
      grid.click()
      await flushUi()
      expect(read.mock.calls.map((args: unknown[]) => args.slice(0, 2))).toEqual([['sheet_1', ['rec_1', 'rec_2']]])
      expect(progress()?.textContent).toMatch(/Selection.*2 included/)
      expect(limit()).toBeNull()
    })

    it('identifies materials by visible drawing and name instead of repeating the project number', async () => {
      workbenchMock.capabilities.value.stockPreparationBomRelations = {
        componentSourceFieldId: 'child', parentSourceFieldId: 'parent', activeFieldId: 'active',
        componentCodeFieldId: 'code', componentNameFieldId: 'part',
      }
      gridMock.visibleFields.value = [
        ...fields, { ...fields[0], id: 'code', name: 'Drawing' }, { ...fields[0], id: 'part', name: 'Name' },
      ]
      gridMock.rows.value = ids.map((id, i) => ({
        id, version: 1, data: { fld_1: 'Same project', code: 'Part-' + i, part: 'Shaft' },
      }))
      workbenchMock.client.readStockPrepFillProgress.mockImplementation(async () => ({
        available: true, sheetId: 'sheet_1', rows: ids.map(id => ({ id, version: 1 })),
        roles: [{ stepKey: 'process', fieldIds: ['fld_1'], pendingIds: ids, mine: true }],
      }))
      await mountWorkbench()
      role()!.click()
      await flushUi()
      const labels = () => Array.from(container!.querySelectorAll('[data-testid="stock-prep-fill-pending"] button'),
        el => el.textContent?.trim())
      expect(labels()).toEqual(['Part-0 · Shaft', 'Part-1 · Shaft'])
      gridMock.fieldPermissions.value = { code: { visible: false } }
      await flushUi()
      expect(labels()).toEqual(['Shaft · Row 1', 'Shaft · Row 2'])
      workbenchMock.fieldPermissions.value = { part: { visible: false } }
      await flushUi()
      expect(labels()).toEqual(['Same project · Row 1', 'Same project · Row 2'])
    })

    it('distinguishes duplicate pending materials by verified visible fields and opens the chosen row', async () => {
      const relations = {
        componentSourceFieldId: 'child', parentSourceFieldId: 'parent', activeFieldId: 'active',
        componentCodeFieldId: 'code', componentNameFieldId: 'part',
        componentSpecFieldId: 'physical-model', totalQuantityFieldId: 'physical-quantity',
      }
      workbenchMock.capabilities.value.stockPreparationBomRelations = relations
      gridMock.visibleFields.value = [
        ...fields, { ...fields[0], id: 'code', name: 'Drawing' }, { ...fields[0], id: 'part', name: 'Name' },
        { ...fields[0], id: 'physical-model', name: 'Renamed model' },
        { ...fields[0], id: 'physical-quantity', name: 'Renamed count', type: 'number' },
        { ...fields[0], id: 'unrelated', name: 'Quantity', type: 'number' },
      ]
      const recordIds = ['rec_1', 'rec_2', 'rec_3']
      gridMock.rows.value = recordIds.map((id, i) => ({
        id, version: 1, data: {
          fld_1: 'Same project', code: i < 2 ? 'SYN-PART' : 'SYN-OTHER', part: 'Shaft',
          'physical-model': 'M4', 'physical-quantity': [7, 1, 8][i], unrelated: 99,
        },
      }))
      gridMock.displayedRecords.value = recordIds.map(id => ({ id, version: 1 }))
      const read = workbenchMock.client.readStockPrepFillProgress
      read.mockImplementation(async () => ({
        available: true, sheetId: 'sheet_1', rows: recordIds.map(id => ({ id, version: 1 })),
        roles: [{ stepKey: 'process', fieldIds: ['fld_1'], pendingIds: recordIds, mine: true }],
      }))
      await mountWorkbench()
      role()!.click()
      await flushUi()
      const buttons = () => [...container!.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-fill-pending"] button')]
      const labels = () => buttons().map(button => button.textContent?.trim())
      expect(labels()).toEqual(['SYN-PART · Shaft · Spec M4 · Quantity 7', 'SYN-PART · Shaft · Spec M4 · Quantity 1', 'SYN-OTHER · Shaft'])
      expect(read.mock.calls).toEqual([['sheet_1', recordIds, expect.any(AbortSignal)]])

      buttons().find(button => button.textContent?.includes('Quantity 1'))!.click()
      await flushUi()
      expect(container!.querySelector('[data-stub-MetaRecordInspector]')?.getAttribute('data-record-id')).toBe('rec_2')
      expect(gridMock.patchCell).not.toHaveBeenCalled()

      const uniqueRecord = gridMock.rows.value[2].data
      gridMock.rows.value[2].data = { ...uniqueRecord, code: 'SYN-PART', part: 'Shaft · Spec M4 · Quantity 1' }
      await flushUi()
      expect(labels()).toEqual([
        'SYN-PART · Shaft · Spec M4 · Quantity 7',
        'SYN-PART · Shaft · Spec M4 · Quantity 1 · Row 2',
        'SYN-PART · Shaft · Spec M4 · Quantity 1',
      ])
      gridMock.rows.value[2].data = uniqueRecord
      gridMock.fieldPermissions.value = { 'physical-quantity': { visible: false } }
      await flushUi()
      expect(labels()).toEqual(['SYN-PART · Shaft · Spec M4 · Row 1', 'SYN-PART · Shaft · Spec M4 · Row 2', 'SYN-OTHER · Shaft'])
      workbenchMock.fieldPermissions.value = { 'physical-model': { visible: false } }
      await flushUi()
      const rowNumbers = ['SYN-PART · Shaft · Row 1', 'SYN-PART · Shaft · Row 2', 'SYN-OTHER · Shaft']
      expect(labels()).toEqual(rowNumbers)

      gridMock.fieldPermissions.value = {}
      workbenchMock.fieldPermissions.value = {}
      workbenchMock.capabilities.value.stockPreparationBomRelations = {
        ...relations, componentSpecFieldId: relations.componentCodeFieldId, totalQuantityFieldId: ['physical-quantity'],
      }
      await flushUi()
      expect(labels()).toEqual(rowNumbers)

      workbenchMock.fieldPermissions.value = { code: { visible: false }, part: { visible: false } }
      workbenchMock.capabilities.value.stockPreparationBomRelations = relations
      await flushUi()
      expect(labels()).toEqual(['Same project · Row 1', 'Same project · Row 2', 'Same project · Row 3'])
    })

    it('refreshes progress on a saved row version and clears the old pending list', async () => {
      await mountWorkbench()
      role()!.click()
      await flushUi()
      expect(container!.querySelector('[data-testid="stock-prep-fill-pending"]')).toBeTruthy()
      const read = workbenchMock.client.readStockPrepFillProgress
      read.mockResolvedValueOnce({
        available: true, sheetId: 'sheet_1',
        rows: ids.map(id => ({ id, version: id === 'rec_2' ? 2 : 1 })),
        roles: [{ stepKey: 'process', mine: true, fieldIds: ['fld_1'], pendingIds: [] }],
      })
      gridMock.rows.value[0].version = 2
      gridMock.displayedRecords.value = ids.map(id => ({ id, version: id === 'rec_2' ? 2 : 1 }))
      await flushUi()
      expect(read).toHaveBeenCalledTimes(2)
      expect(role()?.textContent).toContain('2/2')
      expect(role()?.disabled).toBe(true)
      expect(container!.querySelector('[data-testid="stock-prep-fill-pending"]')).toBeNull()
    })

    it.each(['workspace hint', 'grid owner'])('keeps the old page out of fill progress after a %s change and dashboard round trip', async source => {
      await mountWorkbench()
      expect(progress()).toBeTruthy()
      const read = workbenchMock.client.readStockPrepFillProgress
      read.mockClear()
      // The two tenants happen to have the same sheet/record IDs and versions.
      // The grid still holds the old workspace's record labels and permissions.
      if (source === 'workspace hint') localStorage.setItem('workspaceId', 'other-fixture-workspace')
      if (source === 'grid owner') gridMock.isWriteIdentityCurrent.mockReturnValue(false)
      window.dispatchEvent(new Event('storage'))
      await flushUi()
      const dashboard = () => container!.querySelector<HTMLButtonElement>('[data-action="toggle-dashboard"]')!
      dashboard().click()
      await flushUi()
      dashboard().click()
      await flushUi()
      expect(container!.querySelector('[data-stub-MetaGridTable]')).toBeTruthy()
      expect(read).not.toHaveBeenCalled()
      expect(progress()).toBeNull()
    })

    it.each(['context permission', 'grid permission', 'property', 'view'])(
      'removes progress when the configured role field is hidden by %s', async source => {
        const other = { ...fields[0], id: 'visible_other', name: 'Other field' }
        gridMock.visibleFields.value = [...fields, other]
        await mountWorkbench()
        expect(role()?.textContent).toContain('Title')
        if (source === 'context permission') workbenchMock.fieldPermissions.value = { fld_1: { visible: false } }
        if (source === 'grid permission') gridMock.fieldPermissions.value = { fld_1: { visible: false } }
        if (source === 'property') gridMock.visibleFields.value = [{ ...fields[0], property: { hidden: true } }, other]
        if (source === 'view') gridMock.visibleFields.value = [other]
        await flushUi()
        expect(progress()).toBeNull()
        expect(role()).toBeNull()
        expect(container!.querySelector('[data-testid="stock-prep-fill-pending"]')).toBeNull()
      },
    )

    it.each(['stale search', 'denied view', 'unconfirmed table capabilities'])(
      'makes no progress read for %s', async source => {
        if (source === 'stale search') gridMock.rowsMatchQuery.value = false
        if (source === 'denied view') workbenchMock.viewPermissions.value = { view_1: { canAccess: false } }
        if (source === 'unconfirmed table capabilities') workbenchMock.capabilitiesSheetId.value = 'other-sheet'
        await mountWorkbench()
        expect(progress()).toBeNull()
        expect(workbenchMock.client.readStockPrepFillProgress).not.toHaveBeenCalled()
      },
    )
  })

  describe('handoff links in a mounted workbench', () => {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    const params = { sheetId: 'sheet_1', viewId: 'view_1' }
    const drawer = () => container!.querySelector('.handoffs__detail')
    const editor = () => container!.querySelector<HTMLTextAreaElement>('.handoffs__row form textarea')
    const dashboard = () => container!.querySelector<HTMLButtonElement>('[data-action="toggle-dashboard"]')!
    const routeTo = (id: string | string[], route = params) => {
      currentRoute.value = { params: route, query: { stockPrepHandoff: id } }
    }
    function detail(sheetId: string, id: string) {
      return {
        id, sheetId, projectNo: 'Demo', status: 'open', version: 1, stepKey: 'process',
        notification: { status: 'sent', stepKey: 'process' }, canComplete: false,
        rows: [{
          recordId: 'rec_1', displayName: id === first ? 'First material' : 'Second material',
          status: 'active', missing: false, version: 1, recordVersion: 1, canHandle: true,
          editableFields: [], correctableSteps: [], audit: [], steps: [{ stepKey: 'process', status: 'pending', result: null }],
        }],
      }
    }
    beforeEach(() => {
      routeTo(first)
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 1 }]
      workbenchMock.client.listStockPrepHandoffs = vi.fn().mockResolvedValue({ available: true, canCreate: false, batches: [] })
      workbenchMock.client.getStockPrepHandoff = vi.fn(async (sheet: string, id: string) => detail(sheet, id))
    })
    async function mountLinked() {
      app = createApp(MultitableWorkbench, params)
      const vm = app.mount(container!) as InstanceType<typeof MultitableWorkbench>
      await flushUi()
      return vm
    }
    async function startEdit() {
      const buttons = container!.querySelectorAll<HTMLButtonElement>('.handoffs__row > button')
      buttons[1].click()
      await nextTick()
      editor()!.value = 'draft-one'
      editor()!.dispatchEvent(new Event('input'))
      await nextTick()
    }
    it.each(['save', 'correct', 'skip'])('requires review before %s when the batch is newer than the displayed row', async action => {
      const batch = detail('sheet_1', first)
      const row = { ...batch.rows[0], recordVersion: 8 }
      const current = { ...batch, rows: [action === 'correct' ? {
        ...row, canHandle: false, canCorrect: true, correctableSteps: [{ stepKey: 'process', editableFields: [] }],
        steps: [{ stepKey: 'process', status: 'saved', result: 'Done' }],
      } : row] }
      gridMock.rows.value = [{ id: 'rec_1', version: 7, data: { qty: 10 } }]
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 7 }]
      const client = workbenchMock.client
      client.getStockPrepHandoff.mockResolvedValueOnce(current)
      client.getStockPrepHandoffMaterial = vi.fn().mockResolvedValue({
        sheet: { id: 'sheet_1' }, record: { id: 'rec_1', version: 9, data: { qty: 20 } },
        fields: [{ id: 'qty', type: 'number', name: 'Quantity' }],
      })
      client.updateStockPrepHandoffRow = vi.fn().mockResolvedValue(current)
      await mountLinked()
      const buttons = drawer()!.querySelectorAll<HTMLButtonElement>('.handoffs__row > button')
      buttons[action === 'skip' ? 2 : 1].click()
      await flushUi()
      const form = drawer()!.querySelector('form')!
      for (const input of form.querySelectorAll('textarea')) {
        input.value = 'Checked'
        input.dispatchEvent(new Event('input'))
      }
      await nextTick()
      expect(client.getStockPrepHandoffMaterial).toHaveBeenCalledWith('rec_1', { sheetId: 'sheet_1' })
      expect(form.textContent).toMatch(/Quantity\s*20/)
      const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!
      expect(submit.disabled).toBe(true)
      form.dispatchEvent(new Event('submit', { cancelable: true }))
      expect(client.updateStockPrepHandoffRow).not.toHaveBeenCalled()
      form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
      await nextTick()
      submit.click()
      await flushUi()
      expect(client.updateStockPrepHandoffRow).toHaveBeenCalledWith('sheet_1', first, 'rec_1',
        expect.objectContaining({ action, recordVersion: 9, expectedVersion: 1 }))
    })
    it.each(['entry approval', 'sequential notification'])('opens the %s in preference to fill progress on a readable grid', async entry => {
      workbenchMock.capabilities.value.stockPreparationRowHandoffs = true
      workbenchMock.client.readStockPrepFillProgress = vi.fn()
      gridMock.rows.value = [{ id: 'rec_1', version: 1, data: { fld_1: 'Material' } }]
      gridMock.displayedRecords.value = [{ id: 'rec_1', version: 1 }]
      if (entry === 'entry approval') {
        workbenchMock.client.getStockPrepHandoff.mockResolvedValueOnce({
          ...detail('sheet_1', first),
          flows: { entry: { id: 'flow', phase: 'entry', status: 'pending', releaseOn: 'human_approved', instanceId: 'approval' }, completionCc: null },
        })
      }
      await mountLinked()
      expect(workbenchMock.client.getStockPrepHandoff).toHaveBeenCalledWith('sheet_1', first)
      expect(container!.querySelector('[data-testid="handoff-linked-summary"]')?.textContent)
        .toContain(entry === 'entry approval' ? 'Awaiting release' : 'You can handle')
      if (entry === 'entry approval') expect(container!.querySelector('.handoffs__flow a')?.getAttribute('href')).toBe('/approvals/approval')
      expect(workbenchMock.client.readStockPrepFillProgress).not.toHaveBeenCalled()
      expect(container!.querySelector('[data-testid="stock-prep-light-fill"]')).toBeNull()
    })
    it('waits for capabilities from the exact linked table, then targets the notified batch', async () => {
      workbenchMock.capabilities.value.stockPreparationRowHandoffs = true
      workbenchMock.capabilitiesSheetId.value = null
      await mountLinked()
      expect(workbenchMock.client.listStockPrepHandoffs).not.toHaveBeenCalled()
      workbenchMock.capabilitiesSheetId.value = 'sheet_1'
      await flushUi()
      expect(workbenchMock.client.getStockPrepHandoff.mock.calls).toEqual([['sheet_1', first]])
      expect(drawer()?.textContent).toContain('First material')
      workbenchMock.activeSheetId.value = 'sheet_2'
      workbenchMock.capabilitiesSheetId.value = 'sheet_2'
      await flushUi()
      expect(drawer()).toBeNull()
      expect(workbenchMock.client.getStockPrepHandoff).toHaveBeenCalledTimes(1)
    })
    it.each(['other-sheet', 'other-view', 'malformed', 'ambiguous', 'unreadable'])('rejects a %s notification without requesting its batch', async variant => {
      if (variant === 'other-sheet') routeTo(first, { ...params, sheetId: 'sheet_2' })
      if (variant === 'other-view') routeTo(first, { ...params, viewId: 'view_2' })
      if (variant === 'malformed') routeTo('not-a-batch')
      if (variant === 'ambiguous') routeTo([first, second])
      if (variant === 'unreadable') workbenchMock.capabilities.value.canRead = false
      await mountLinked()
      expect(workbenchMock.client.getStockPrepHandoff).not.toHaveBeenCalled()
      expect(container!.querySelector('[data-testid="handoff-link-notice"]')).toBeTruthy()
      expect(container!.textContent).not.toContain(first)
    })
    it('protects handoff input during a query-only notification, dashboard switch, unload and route leave', async () => {
      const vm = await mountLinked()
      await startEdit()
      routeTo(second)
      await flushUi()
      expect(editor()?.value).toBe('draft-one')
      expect(container!.querySelector('[data-testid="handoff-pending-link"]')).toBeTruthy()
      expect(workbenchMock.client.getStockPrepHandoff).toHaveBeenCalledTimes(1)
      const unloading = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(unloading)
      expect(unloading.defaultPrevented).toBe(true)
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
      try {
        expect(vm.confirmPageLeave()).toBe(false)
        expect(vm.getEmbedHostState()).toMatchObject({ hasUnsavedDrafts: true, blockingReason: 'unsaved-drafts' })
        dashboard().click()
        await flushUi()
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(editor()?.value).toBe('draft-one')
        expect(dashboard().getAttribute('aria-pressed')).toBe('false')
        container!.querySelector<HTMLButtonElement>('.handoffs__row form button[type="button"]')!.click()
        await nextTick()
        expect(vm.confirmPageLeave()).toBe(true)
        container!.querySelector<HTMLButtonElement>('[data-testid="handoff-open-pending"]')!.click()
        await flushUi()
        expect(drawer()?.textContent).toContain('Second material')
        expect(workbenchMock.client.getStockPrepHandoff).toHaveBeenLastCalledWith('sheet_1', second)
      } finally { confirm.mockRestore() }
    })
    it('defers a cross-table notification while editing, with no reads of that batch on the old table', async () => {
      const vm = await mountLinked()
      await startEdit()
      const destination = { sheetId: 'sheet_2', viewId: 'view_2' }
      routeTo(second, destination)
      await flushUi()
      expect((await vm.requestExternalContextSync(destination)).status).toBe('deferred')
      expect(workbenchMock.syncExternalContext).not.toHaveBeenCalled()
      expect(editor()?.value).toBe('draft-one')
      workbenchMock.syncExternalContext.mockImplementationOnce(async () => {
        workbenchMock.activeSheetId.value = destination.sheetId
        workbenchMock.activeViewId.value = destination.viewId
        workbenchMock.capabilitiesSheetId.value = destination.sheetId
        return true
      })
      container!.querySelector<HTMLButtonElement>('.handoffs__row form button[type="button"]')!.click()
      await flushUi()
      expect(workbenchMock.syncExternalContext).toHaveBeenCalledTimes(1)
      expect(workbenchMock.client.getStockPrepHandoff.mock.calls).toEqual([['sheet_1', first], ['sheet_2', second]])
      expect(drawer()?.textContent).toContain('Second material')
      expect(editor()).toBeNull()
    })
    it('brings a new same-sheet notification to the front when the dashboard is open', async () => {
      await mountLinked()
      dashboard().click()
      await flushUi()
      expect(drawer()).toBeNull()
      routeTo(second)
      await flushUi()
      expect(drawer()?.textContent).toContain('Second material')
      expect(dashboard().getAttribute('aria-pressed')).toBe('false')
    })
    it('reopens the linked table only on a new notification after a sidebar-only table switch', async () => {
      await mountLinked()
      workbenchMock.activeSheetId.value = 'sheet_2'
      workbenchMock.activeViewId.value = 'view_2'
      workbenchMock.capabilitiesSheetId.value = 'sheet_2'
      await flushUi()
      expect(workbenchMock.syncExternalContext).not.toHaveBeenCalled()
      expect(drawer()).toBeNull()
      workbenchMock.syncExternalContext.mockImplementationOnce(async () => {
        workbenchMock.activeSheetId.value = params.sheetId
        workbenchMock.activeViewId.value = params.viewId
        workbenchMock.capabilitiesSheetId.value = params.sheetId
        return true
      })
      routeTo(second)
      await flushUi()
      expect(workbenchMock.syncExternalContext).toHaveBeenCalledTimes(1)
      expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(expect.objectContaining(params))
      expect(workbenchMock.client.getStockPrepHandoff.mock.calls).toEqual([['sheet_1', first], ['sheet_1', second]])
      expect(drawer()?.textContent).toContain('Second material')
    })
    it.each(['context', 'grid'])('drops previous material values when the %s revokes access to the linked view', async source => {
      await mountLinked()
      await startEdit()
      gridMock.viewPermission.value = { canAccess: source !== 'grid' }
      workbenchMock.viewPermissions.value = { view_1: { canAccess: source !== 'context' } }
      await flushUi()
      expect(editor()).toBeNull()
      expect(drawer()).toBeNull()
      expect(container!.textContent).not.toContain('First material')
      expect(container!.querySelector('[data-testid="handoff-link-notice"]')).toBeTruthy()
      expect(workbenchMock.client.getStockPrepHandoff).toHaveBeenCalledTimes(1)
    })
    it('waits for a pending submission even if the host asks to discard edits', async () => {
      let complete!: () => void
      workbenchMock.client.updateStockPrepHandoffRow = vi.fn(() => new Promise(resolve => {
        complete = () => resolve(detail('sheet_1', first))
      }))
      const vm = await mountLinked()
      await startEdit()
      container!.querySelector<HTMLButtonElement>('.handoffs__row form button[type="submit"]')!.click()
      await flushUi()
      expect(vm.getEmbedHostState()).toMatchObject({ busy: true, blockingReason: 'busy' })
      const target = { sheetId: 'sheet_2', viewId: 'view_2' }
      const outcome = await vm.requestExternalContextSync(target, { confirmIfBlocked: true })
      expect(outcome).toMatchObject({ status: 'deferred', reason: 'busy' })
      dashboard().click()
      await nextTick()
      expect(dashboard().getAttribute('aria-pressed')).toBe('false')
      expect(workbenchMock.syncExternalContext).not.toHaveBeenCalled()
      complete()
      await flushUi()
      expect(workbenchMock.syncExternalContext).toHaveBeenCalledTimes(1)
      expect(editor()).toBeNull()
      expect(vm.getEmbedHostState()).toMatchObject({ busy: false, hasUnsavedDrafts: false })
    })
  })

  it('restores only permitted batch actions without stale selection after leaving the assistant follow-up view', async () => {
    const capabilities = workbenchMock.capabilities.value
    capabilities.stockPreparationRowHandoffs = true
    capabilities.canSubmitApproval = true
    workbenchMock.client.listStockPrepHandoffs = vi.fn().mockResolvedValue({ available: true, canCreate: true, batches: [] })
    workbenchMock.businessAssistantFollowUpViewId.value = 'follow_up'
    gridMock.rows.value = [{ id: 'rec_1', data: { fld_1: 'Material' } }]
    await mountWorkbench()
    const handoffs = () => container!.querySelector('.handoffs__bar')
    const history = () => container!.querySelector('[data-testid="batch-push-history"]')
    const push = () => container!.querySelector('[data-testid="batch-push-open"]')
    const exportCount = () => container!.querySelector('[data-export-count]')?.getAttribute('data-export-count')

    container!.querySelector<HTMLButtonElement>('[data-stub-MetaGridTable]')!.click()
    await flushUi()
    expect(handoffs()?.textContent).toContain('Hand off selected rows (1)')
    expect(push()?.textContent).toContain('Push selected records (1)')
    expect(exportCount()).toBe('1')

    // Keep the same loaded rows. Only the view switch unmounts the grid and its checkboxes.
    workbenchMock.activeViewId.value = 'follow_up'
    await flushUi()
    expect(container!.querySelector('[data-stub-MetaBusinessAssistantFollowUp]')).toBeTruthy()
    expect(handoffs()).toBeNull()
    expect(history()).toBeNull()
    expect(push()).toBeNull()
    expect(exportCount()).toBe('0')

    workbenchMock.activeViewId.value = 'view_1'
    await flushUi()
    expect(container!.querySelector('[data-stub-MetaGridTable]')).toBeTruthy()
    expect(handoffs()).toBeTruthy()
    expect(handoffs()?.textContent).not.toContain('Hand off selected rows')
    expect(history()).toBeTruthy()
    expect(push()).toBeNull()
    expect(exportCount()).toBe('0')

    capabilities.canSubmitApproval = false
    await flushUi()
    expect(handoffs()).toBeTruthy()
    expect(history()).toBeNull()
    capabilities.stockPreparationRowHandoffs = false
    capabilities.canSubmitApproval = true
    await flushUi()
    expect(handoffs()).toBeNull()
    expect(history()).toBeTruthy()
    expect(push()).toBeNull()
  })

  it('#1672 flushes a focused field edit by blurring the active element on page unload', async () => {
    await mountWorkbench()

    const input = document.createElement('input')
    input.type = 'text'
    container!.appendChild(input)
    input.focus()
    expect(document.activeElement).toBe(input)
    const blurSpy = vi.spyOn(input, 'blur')

    // The workbench registers onBeforeUnload in onMounted; it must flush the
    // in-progress edit (blur) before the early hasBlockingUnloadState return.
    window.dispatchEvent(new Event('beforeunload'))

    expect(blurSpy).toHaveBeenCalledTimes(1)
  })
})
