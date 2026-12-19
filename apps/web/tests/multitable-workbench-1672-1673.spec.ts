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

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }),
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
        onClick: () => emit('selection-change', ['rec_1']),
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
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({ default: stubComponent('MetaRecordInspector') }))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
vi.mock('../src/multitable/components/MetaViewManager.vue', () => ({ default: stubComponent('MetaViewManager') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaToast.vue', () => ({ default: stubComponent('MetaToast') }))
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
