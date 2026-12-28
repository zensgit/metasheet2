/**
 * Tests that MultitableWorkbench correctly wires field/view permission data
 * into MetaSheetPermissionManager when the Access panel is opened.
 *
 * This test does NOT mock MetaSheetPermissionManager — it mounts the real
 * component through the workbench to verify end-to-end prop passing.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, computed, shallowRef, type App as VueApp, type Component } from 'vue'
import type { GridDemandDates } from '../src/multitable/composables/useStockPrepDemandDates'

function stubComponent(name: string) {
  return defineComponent({ name, render() { return h('div', { [`data-stub-${name}`]: 'true' }) } })
}

let workbenchMock: any
let gridMock: any
let capsMock: any
const yidaRoute = {
  path: '/table', params: { sheetId: 'sheet_1', viewId: 'view_1' },
  query: { stockPrepYida: undefined as string | undefined, keep: 'old' }, hash: '#tab',
}
const replaceRoute = vi.fn().mockResolvedValue(undefined)
const toastError = vi.fn()

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined), currentRoute: { value: yidaRoute }, replace: replaceRoute }),
    RouterLink: defineComponent({ props: ['to'], setup(_, { slots }) { return () => h('a', {}, slots.default?.()) } }),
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
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasPermission: (name: string) => name === 'integration:admin',
    getCurrentUserId: vi.fn().mockResolvedValue('user_1'),
    getAccessSnapshot: () => ({ userId: 'user_1', isAdmin: false, permissions: [] }),
    // useMultitableSheetPresence calls auth.getToken() unconditionally before opening the
    // presence socket — stub it so the sheet-activation watcher doesn't throw.
    getToken: vi.fn().mockReturnValue('token_permission_wiring'),
  }),
}))
vi.mock('../src/composables/useToast', () => ({
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() }),
}))

// Stub heavy sub-components that aren't under test
vi.mock('../src/multitable/components/MetaGridTable.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    emits: ['selection-change'],
    setup(_, { expose, emit, attrs }) {
      expose({ displayedRecords: gridMock.displayedRecords })
      return () => h('button', {
        'data-test-grid': String(attrs['enable-multi-select']),
        onClick: () => emit('selection-change', ['visible', 'collapsed', 'old-page']),
      })
    },
  }),
}))
const demandDates = shallowRef<GridDemandDates | null>(null)
vi.mock('../src/multitable/composables/useStockPrepDemandDates', () => ({ useStockPrepDemandDates: () => demandDates }))
let yidaProps: { openSettingsOnEntry?: boolean; availableRows?: unknown; labels?: unknown; selectedIds?: unknown; fields?: unknown
  readCell?: (recordId: string, fieldId: string) => unknown }
const rotationUnresolved = ref(false)
const mayLeaveYida = vi.fn(() => false)
vi.mock('../src/components/integration/stockPreparation/StockPreparationYidaTargets.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    props: ['availableRows', 'selectedIds', 'labels', 'openSettingsOnEntry', 'fields', 'readCell'],
    setup(props, { expose }) {
      expose({ rotationUnresolved, mayLeave: mayLeaveYida })
      yidaProps = props
      return () => h('div', { 'data-test-yida': '' })
    },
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
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({ default: stubComponent('MetaRecordInspector') }))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
vi.mock('../src/multitable/components/MetaViewManager.vue', () => ({ default: stubComponent('MetaViewManager') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaToast.vue', () => ({
  default: defineComponent({ setup(_, { expose }) {
    expose({ showError: toastError })
    return () => h('div')
  } }),
}))
vi.mock('../src/multitable/components/MetaBasePicker.vue', () => ({ default: stubComponent('MetaBasePicker') }))
// Do NOT mock MetaSheetPermissionManager — we want to test the real component

vi.mock('../src/multitable/import/bulk-import', () => ({ bulkImportRecords: vi.fn() }))

const fields = [
  { id: 'fld_1', name: 'Title', type: 'string', property: {}, order: 0, options: [] },
  { id: 'fld_2', name: 'Status', type: 'select', property: {}, order: 1, options: [] },
]
const views = [
  { id: 'view_1', name: 'Grid View', sheetId: 'sheet_1', type: 'grid', filterInfo: null, sortInfo: null, groupInfo: null, hiddenFieldIds: [], config: {} },
]

function createWorkbenchMock() {
  const listFieldPermissionsFn = vi.fn().mockResolvedValue({
    items: [
      {
        fieldId: 'fld_2',
        subjectType: 'user',
        subjectId: 'user_2',
        subjectLabel: 'Bob',
        visible: false,
        readOnly: false,
      },
    ],
  })
  const listViewPermissionsFn = vi.fn().mockResolvedValue({
    items: [
      {
        viewId: 'view_1',
        subjectType: 'user',
        subjectId: 'user_2',
        permission: 'read',
      },
    ],
  })
  return {
    activeBaseId: ref('base_1'),
    activeSheetId: ref('sheet_1'),
    activeViewId: ref('view_1'),
    activeView: computed(() => views[0]),
    sheets: ref([{ id: 'sheet_1', name: 'Sheet 1', baseId: 'base_1', description: '' }]),
    fields: ref(fields),
    views: ref(views),
    bases: ref([]),
    capabilities: ref({
      canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true,
      canManageFields: true, canManageSheetAccess: true, canManageViews: true,
      canComment: true, canManageAutomation: false, canExport: true,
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
      listSheetPermissions: vi.fn().mockResolvedValue({ items: [
        { subjectType: 'user', subjectId: 'user_2', label: 'Bob', accessLevel: 'write', isActive: true },
      ] }),
      listSheetPermissionCandidates: vi.fn().mockResolvedValue({ items: [] }),
      updateSheetPermission: vi.fn().mockResolvedValue({}),
      listFieldPermissions: listFieldPermissionsFn,
      updateFieldPermission: vi.fn().mockResolvedValue({}),
      listViewPermissions: listViewPermissionsFn,
      updateViewPermission: vi.fn().mockResolvedValue({}),
    },
    listFieldPermissionsFn,
    listViewPermissionsFn,
  }
}

function createGridMock() {
  return {
    fields: ref(fields), rows: ref([]), loading: ref(false),
    displayedRecords: ref([]), rowsMatchQuery: ref(true),
    currentPage: ref(1), totalPages: ref(1),
    page: ref({ offset: 0, limit: 50, total: 0, hasMore: false }),
    visibleFields: ref(fields), sortRules: ref([]), filterRules: ref([]),
    filterConjunction: ref('and'), filterGroups: ref([]), canLoadMore: ref(false), canUndo: ref(false), canRedo: ref(false),
    groupFieldId: ref(null), groupFieldIds: ref([]), groupField: ref(null), groupFields: ref([]),
    hiddenFieldIds: ref([]), columnWidths: ref({}),
    linkSummaries: ref({}), personSummaries: ref({}), attachmentSummaries: ref({}),
    fieldPermissions: ref({}), viewPermission: ref(null),
    rowActions: ref(null), rowActionOverrides: ref({}),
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

// Load the full workbench once after mocks are registered. Cold transforms belong to
// module collection, not the timeout budget of whichever test runs first.
const MultitableWorkbench = (await import('../src/multitable/views/MultitableWorkbench.vue')).default

describe('MultitableWorkbench -> MetaSheetPermissionManager wiring', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null

  async function flushUi() {
    await nextTick(); await nextTick()
    await new Promise((r) => setTimeout(r, 20))
    await nextTick()
  }

  beforeEach(() => {
    const wb = createWorkbenchMock()
    workbenchMock = wb
    gridMock = createGridMock()
    capsMock = {
      canRead: ref(true), canCreateRecord: ref(true), canEditRecord: ref(true),
      canDeleteRecord: ref(true), canManageFields: ref(true), canManageSheetAccess: ref(true),
      canManageViews: ref(true), canComment: ref(true), canManageAutomation: ref(false),
      canExport: ref(true),
    }
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    yidaRoute.query.stockPrepYida = undefined
    rotationUnresolved.value = false
    vi.clearAllMocks()
  })

  it('acknowledges a project settings link when the Yida toolbar is denied', async () => {
    yidaRoute.query.stockPrepYida = 'settings'
    workbenchMock.capabilities.value.canExport = false
    app = createApp(MultitableWorkbench as Component, yidaRoute.params)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-test-yida]')).toBeNull()
    expect(replaceRoute).toHaveBeenCalledWith({ path: '/table', query: { stockPrepYida: undefined, keep: 'old' }, hash: '#tab' })
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/「数据来源与体检」里的「宜搭首次接入」|“First-time Yida setup”, under “Sources & Health Check”/))
  })

  it('leaves an eligible project settings link for the mounted Yida dialog', async () => {
    yidaRoute.query.stockPrepYida = 'settings'
    gridMock.fields.value = [...fields, { id: 'marker', property: { stockPreparation: { key: true } } }]
    app = createApp(MultitableWorkbench as Component, yidaRoute.params)
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-test-yida]')).not.toBeNull()
    expect(yidaProps.openSettingsOnEntry).toBe(true)
    expect(replaceRoute).not.toHaveBeenCalled()
  })

  it('guards navigation and reload while a YiDa rotation is unresolved, then releases both', async () => {
    gridMock.fields.value = [...fields, { id: 'marker', property: { stockPreparation: { key: true } } }]
    app = createApp(MultitableWorkbench as Component, yidaRoute.params)
    const host = app.mount(container!) as InstanceType<typeof MultitableWorkbench>
    await flushUi()
    const canUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    rotationUnresolved.value = true
    expect(host.getEmbedHostState().blockingReason).toBe('busy')
    expect(host.confirmPageLeave()).toBe(false)
    expect(canUnload()).toBe(false)
    mayLeaveYida.mockReturnValueOnce(true)
    expect(host.confirmPageLeave()).toBe(true)
    rotationUnresolved.value = false
    expect(host.confirmPageLeave()).toBe(true)
    expect(mayLeaveYida).toHaveBeenCalledTimes(2)
    expect(canUnload()).toBe(true)
  })

  it('limits YiDa choices to displayed readable rows independently of edit and delete rights', async () => {
    // Nor may this user add rows: copying alone would show the grid's checkboxes too.
    capsMock.canCreateRecord.value = workbenchMock.capabilities.value.canCreateRecord = false
    capsMock.canEditRecord.value = capsMock.canDeleteRecord.value = false
    workbenchMock.capabilities.value.canEditRecord = workbenchMock.capabilities.value.canDeleteRecord = false
    gridMock.fields.value = [...fields, { id: 'marker', property: { stockPreparation: { key: true } } }]
    gridMock.rows.value = [
      { id: 'visible', version: 1, data: { marker: 'secret', fld_1: 'Visible title', fld_2: 'Next' } },
      { id: 'collapsed', version: 1, data: { fld_1: 'Collapsed title' } },
    ]
    gridMock.displayedRecords.value = [{ id: 'visible', version: 1 }, { id: 'old-page', version: 1 }]
    app = createApp(MultitableWorkbench as Component)
    app.mount(container!)
    await flushUi()
    const gridButton = container!.querySelector<HTMLButtonElement>('[data-test-grid]')!
    expect(gridButton.dataset.testGrid).toBe('false')
    const initial = yidaProps.availableRows
    expect(initial).toEqual([{ id: 'visible', label: 'Visible title' }])
    expect(yidaProps.selectedIds).toEqual([])
    gridButton.click()
    await nextTick()
    expect(yidaProps.availableRows).toBe(initial)
    expect(yidaProps.selectedIds).toEqual(['visible'])
    const cell = yidaProps.readCell!
    expect(cell('visible', 'fld_1')).toEqual({ name: 'Title', value: 'Visible title' })
    expect(cell('visible', 'marker')).toBeUndefined()
    // The table shows a calculated date in a cell that is still empty.
    demandDates.value = { fieldId: 'fld_1', byRecord: new Map([['visible', { recordId: 'visible', effectiveDemandDate: '2026-12-31', status: 'calculated', valid: true }]]) }
    expect(cell('visible', 'fld_1')).toEqual({ name: 'Title', value: 'Visible title', note: '表里显示的是自动计算的日期' })
    demandDates.value.byRecord.get('visible')!.status = 'manual'
    expect(cell('visible', 'fld_1')).toEqual({ name: 'Title', value: 'Visible title' })
    demandDates.value = null
    expect(cell('collapsed', 'fld_1')).toBeUndefined()
    expect(cell('old-page', 'fld_1')).toBeUndefined()
    gridMock.rows.value[0].version++
    await nextTick()
    expect(yidaProps.availableRows).toEqual([])
    expect(cell('visible', 'fld_1')).toBeUndefined()
    gridMock.displayedRecords.value[0].version++
    await nextTick()
    expect(yidaProps.availableRows).toEqual(initial)
    expect(yidaProps.availableRows).not.toBe(initial)
    gridMock.visibleFields.value = [{ ...fields[0], property: { hidden: true } }, fields[1]]
    expect(cell('visible', 'fld_1')).toBeUndefined()
    gridMock.visibleFields.value = fields
    // The server reports a column that only this view hides like one without permission, but still sends its value.
    gridMock.visibleFields.value = [fields[0]]
    workbenchMock.fieldPermissions.value = { fld_2: { visible: false } }
    expect(cell('visible', 'fld_2')).toBeUndefined()
    gridMock.hiddenFieldIds.value = ['fld_2', 'fld_unset', 'fld_secret']
    expect(cell('visible', 'fld_2')).toEqual({ name: 'Status', value: 'Next', note: '当前视图已隐藏' })
    const unset = { ...fields[0], id: 'fld_unset', name: 'Never filled' }
    gridMock.fields.value = [...gridMock.fields.value, unset, { id: 'fld_secret', name: 'Secret', property: { hidden: true } }]
    gridMock.rows.value[0].data.fld_secret = 'secret'
    expect(cell('visible', 'fld_unset')).toBeUndefined()
    expect(cell('visible', 'fld_secret')).toBeUndefined()
    // Shown again in the toolbar: the list stored with the view still names the column.
    workbenchMock.views.value[0].hiddenFieldIds = ['fld_2']
    gridMock.hiddenFieldIds.value = []
    gridMock.visibleFields.value = [...fields, unset]
    workbenchMock.fieldPermissions.value = {}
    expect(cell('visible', 'fld_2')).toEqual({ name: 'Status', value: 'Next' })
    expect(cell('visible', 'fld_unset')).toEqual({ name: 'Never filled', value: undefined })
    gridMock.visibleFields.value = fields
    workbenchMock.views.value[0].hiddenFieldIds = []
    gridMock.hiddenFieldIds.value = []
    workbenchMock.fieldPermissions.value = { fld_1: { visible: false } }
    await nextTick()
    expect(yidaProps.labels).toEqual({ visible: 'Next' })
    expect(cell('visible', 'fld_1')).toBeUndefined()
    expect(cell('visible', 'fld_2')).toEqual({ name: 'Status', value: 'Next' })
    gridMock.fieldPermissions.value = { fld_2: { visible: false } }
    await nextTick()
    expect(yidaProps.labels).toEqual({ visible: 'visible' })
    expect(cell('visible', 'fld_2')).toBeUndefined()
    // Hidden in this view, yet a form may need them. The dialog keeps only what the server lists for this account.
    expect(yidaProps.fields).toBe(workbenchMock.fields.value)
    gridMock.rowsMatchQuery.value = false
    await nextTick()
    expect(yidaProps.availableRows).toEqual([])
    expect(yidaProps.selectedIds).toEqual([])
    gridMock.rowsMatchQuery.value = true
    gridMock.viewPermission.value = { canAccess: false }
    await nextTick()
    expect(yidaProps.availableRows).toEqual([])
    gridMock.viewPermission.value = { canAccess: true }
    await nextTick()
    expect(yidaProps.availableRows).toEqual([{ id: 'visible', label: 'visible' }])
    workbenchMock.capabilities.value.canExport = false
    await nextTick()
    expect(container!.querySelector('[data-test-yida]')).toBeNull()
  })

  it('opens Access panel and loads field/view permission entries via client API', async () => {
    app = createApp(defineComponent({
      setup() { return () => h(MultitableWorkbench as Component) },
    }))
    app.mount(container!)
    await flushUi()

    // Click Access button
    const accessBtn = Array.from(container!.querySelectorAll('.mt-workbench__mgr-btn'))
      .find((btn) => btn.textContent?.includes('Access')) as HTMLButtonElement
    expect(accessBtn).toBeTruthy()
    accessBtn.click()
    await flushUi()

    // Verify the real MetaSheetPermissionManager rendered with tabs
    const tabs = Array.from(container!.querySelectorAll('[role="tab"]'))
    expect(tabs.length).toBeGreaterThanOrEqual(3)
    const tabLabels = tabs.map((t) => t.textContent?.trim())
    expect(tabLabels).toContain('Field Permissions')
    expect(tabLabels).toContain('View Permissions')

    // Verify client API was called to load permission entries
    expect(workbenchMock.listFieldPermissionsFn).toHaveBeenCalledWith('sheet_1')
    expect(workbenchMock.listViewPermissionsFn).toHaveBeenCalledWith('view_1')

    const fieldTab = tabs.find((t) => t.textContent?.includes('Field Permissions')) as HTMLElement
    fieldTab.click()
    await flushUi()

    const fieldRow = container!.querySelector('[data-field-permission-row="fld_2:user:user_2"]')
    expect(fieldRow).toBeTruthy()
    expect(fieldRow?.textContent).toContain('Bob')
    expect(fieldRow?.textContent).toContain('Hidden')

    const viewTab = tabs.find((t) => t.textContent?.includes('View Permissions')) as HTMLElement
    viewTab.click()
    await flushUi()

    const viewRow = container!.querySelector('[data-view-permission-row="view_1:user:user_2"]')
    expect(viewRow).toBeTruthy()
    expect(viewRow?.textContent).toContain('Bob')
    expect(viewRow?.textContent).toContain('Read')
  })
})
