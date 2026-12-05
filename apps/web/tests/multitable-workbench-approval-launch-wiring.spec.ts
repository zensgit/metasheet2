/**
 * #7094 S1b — MultitableWorkbench wiring of 「关联流程」 and 「发起流程」.
 *
 *   - 「关联流程」 shows only for canManageAutomation && canManageSheetAccess (the links route's own pair) and
 *     mounts MetaSheetApprovalFlowsPanel for the active sheet with the workbench client.
 *   - 「发起流程（N）」 shows only while the grid reports a selection (selection-change), and disappears when the
 *     grid's rows array is replaced — MetaGridTable clears its own selection then WITHOUT emitting
 *     selection-change, so a stale count would launch rows the user no longer sees as selected.
 *   - Clicking it mounts MetaApprovalLaunchDialog with the active sheet, the selected ids and the client.
 *
 * Same mount-the-real-workbench + capturing-stub pattern as multitable-workbench-bulk-delete.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref, type App as VueApp, type Component } from 'vue'

let capturedGridAttrs: Record<string, unknown> | null = null
let capturedPanelAttrs: Record<string, unknown> | null = null
let capturedDialogAttrs: Record<string, unknown> | null = null
const caps = { canManageAutomation: ref(true), canManageSheetAccess: ref(true) }

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }) }
})

function stubComponent(name: string) {
  return defineComponent({ name, render() { return h('div', { [`data-stub-${name}`]: 'true' }) } })
}

let workbenchMock: any
let gridMock: any

vi.mock('../src/multitable/composables/useMultitableWorkbench', () => ({ useMultitableWorkbench: () => workbenchMock }))
vi.mock('../src/multitable/composables/useMultitableGrid', () => ({ useMultitableGrid: () => gridMock }))
vi.mock('../src/multitable/composables/useMultitableCapabilities', () => ({
  useMultitableCapabilities: () => ({
    canRead: ref(true), canCreateRecord: ref(true), canEditRecord: ref(true), canDeleteRecord: ref(true),
    canManageFields: ref(false), canManageSheetAccess: caps.canManageSheetAccess, canManageViews: ref(false), canComment: ref(true),
    canManageAutomation: caps.canManageAutomation, canExport: ref(true),
  }),
}))
vi.mock('../src/multitable/composables/useMultitableComments', () => ({
  useMultitableComments: () => ({
    comments: ref([]), loading: ref(false), submitting: ref(false), resolvingIds: ref<string[]>([]),
    updatingIds: ref<string[]>([]), deletingIds: ref<string[]>([]), error: ref<string | null>(null),
    reactingKeys: ref<string[]>([]),
    loadComments: vi.fn(), addComment: vi.fn(), updateComment: vi.fn(), deleteComment: vi.fn(), resolveComment: vi.fn(),
    addReaction: vi.fn(), removeReaction: vi.fn(),
  }),
}))
vi.mock('../src/multitable/composables/useMultitableCommentInbox', () => ({
  useMultitableCommentInbox: () => ({ unreadCount: ref(0), refreshUnreadCount: vi.fn().mockResolvedValue(0) }),
}))
vi.mock('../src/multitable/composables/useMultitableCommentRealtime', () => ({ useMultitableCommentRealtime: vi.fn() }))
vi.mock('../src/multitable/composables/useMultitableSheetRealtime', () => ({ useMultitableSheetRealtime: vi.fn() }))
vi.mock('../src/multitable/import/bulk-import', () => ({ bulkImportRecords: vi.fn() }))

vi.mock('../src/multitable/components/MetaSheetViewRail.vue', () => ({ default: stubComponent('MetaSheetViewRail') }))
vi.mock('../src/multitable/components/MetaToolbar.vue', () => ({ default: stubComponent('MetaToolbar') }))
vi.mock('../src/multitable/components/MetaGridTable.vue', () => ({
  default: defineComponent({
    name: 'MetaGridTable',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      capturedGridAttrs = attrs as Record<string, unknown>
      return () => h('div', { 'data-stub-MetaGridTable': 'true' })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaSheetApprovalFlowsPanel.vue', () => ({
  default: defineComponent({
    name: 'MetaSheetApprovalFlowsPanel',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      capturedPanelAttrs = attrs as Record<string, unknown>
      return () => h('div', { 'data-stub-approval-flows-panel': 'true' })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaApprovalLaunchDialog.vue', () => ({
  default: defineComponent({
    name: 'MetaApprovalLaunchDialog',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      capturedDialogAttrs = attrs as Record<string, unknown>
      return () => h('div', { 'data-stub-approval-launch-dialog': 'true' })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaFormView.vue', () => ({ default: stubComponent('MetaFormView') }))
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({ default: stubComponent('MetaRecordInspector') }))
vi.mock('../src/multitable/components/RestorePreviewDialog.vue', () => ({ default: stubComponent('RestorePreviewDialog') }))
vi.mock('../src/multitable/components/RestoreBatchDialog.vue', () => ({ default: stubComponent('RestoreBatchDialog') }))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
vi.mock('../src/multitable/components/MetaKanbanView.vue', () => ({ default: stubComponent('MetaKanbanView') }))
vi.mock('../src/multitable/components/MetaGalleryView.vue', () => ({ default: stubComponent('MetaGalleryView') }))
vi.mock('../src/multitable/components/MetaCalendarView.vue', () => ({ default: stubComponent('MetaCalendarView') }))
vi.mock('../src/multitable/components/MetaTimelineView.vue', () => ({ default: stubComponent('MetaTimelineView') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaBasePicker.vue', () => ({ default: stubComponent('MetaBasePicker') }))
vi.mock('../src/multitable/components/MetaToast.vue', () => ({
  default: defineComponent({
    name: 'MetaToast',
    setup(_, { expose }) {
      expose({ showError: vi.fn(), showSuccess: vi.fn() })
      return () => h('div', { 'data-toast': 'true' })
    },
  }),
}))

import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'
import { useLocale } from '../src/composables/useLocale'

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) { await Promise.resolve(); await nextTick() }
}

function createWorkbenchMock() {
  const activeBaseId = ref('base_ops')
  const activeSheetId = ref<string | null>('sheet_orders')
  const activeViewId = ref('view_grid')
  const views = ref([{ id: 'view_grid', sheetId: 'sheet_orders', name: 'Grid', type: 'grid' }])
  return {
    client: {
      listBases: vi.fn().mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] }),
      loadContext: vi.fn().mockResolvedValue({ base: { id: 'base_ops' }, sheet: null, sheets: [], views: [], capabilities: {} }),
      loadFormContext: vi.fn(), getRecord: vi.fn(), createSheet: vi.fn(), createBase: vi.fn(),
      createField: vi.fn(), preparePersonField: vi.fn(), updateField: vi.fn(), deleteField: vi.fn(),
      createView: vi.fn(), deleteView: vi.fn(), patchRecords: vi.fn(), submitForm: vi.fn(), updateView: vi.fn(),
    },
    sheets: ref([{ id: 'sheet_orders', baseId: 'base_ops', name: 'Orders', description: null }]),
    fields: ref([{ id: 'fld_title', name: 'Title', type: 'string' }]),
    views, activeBaseId, activeSheetId, activeViewId,
    capabilities: ref({
      canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true, canManageFields: false,
      canManageSheetAccess: true, canManageViews: false, canComment: true, canManageAutomation: true, canExport: true,
    }),
    capabilityOrigin: ref(null), fieldPermissions: ref({}), viewPermissions: ref({}),
    activeView: computed(() => views.value.find((v) => v.id === activeViewId.value) ?? null),
    loading: ref(false), error: ref<string | null>(null),
    loadSheets: vi.fn().mockResolvedValue(true), loadBaseContext: vi.fn().mockResolvedValue(true),
    loadSheetMeta: vi.fn().mockResolvedValue(true), switchBase: vi.fn().mockResolvedValue(true),
    syncExternalContext: vi.fn().mockResolvedValue(true),
    selectBase: vi.fn((id: string) => { activeBaseId.value = id }),
    selectSheet: vi.fn((id: string) => { activeSheetId.value = id }),
    selectView: vi.fn((id: string) => { activeViewId.value = id }),
  }
}

function createGridMock() {
  return {
    fields: ref([]), rows: ref([{ id: 'r1', data: {} }, { id: 'r2', data: {} }, { id: 'r3', data: {} }]), loading: ref(false), currentPage: ref(1), totalPages: ref(1),
    page: ref({ offset: 0, limit: 50, total: 3, hasMore: false }), visibleFields: ref([]), sortRules: ref([]),
    filterRules: ref([]), filterConjunction: ref('and'), filterGroups: ref([]), canLoadMore: ref(false), canUndo: ref(false), canRedo: ref(false),
    groupFieldId: ref<string | null>(null), groupFieldIds: ref([]), groupField: ref(null), groupFields: ref([]), hiddenFieldIds: ref<string[]>([]),
    columnWidths: ref<Record<string, number>>({}), linkSummaries: ref({}), personSummaries: ref({}), attachmentSummaries: ref({}),
    fieldPermissions: ref({}), viewPermission: ref(null), rowActions: ref(null), rowActionOverrides: ref({}),
    capabilityOrigin: ref(null), conflict: ref(null), error: ref<string | null>(null), sortFilterDirty: ref(false),
    toggleFieldVisibility: vi.fn(), addSortRule: vi.fn(), removeSortRule: vi.fn(), addFilterRule: vi.fn(),
    updateFilterRule: vi.fn(), removeFilterRule: vi.fn(), clearFilters: vi.fn(), applySortFilter: vi.fn(),
    undo: vi.fn(), redo: vi.fn(), setGroupField: vi.fn(), setGroupFields: vi.fn(), goToPage: vi.fn(), patchCell: vi.fn(),
    createRecord: vi.fn(), deleteRecord: vi.fn(), resolveRowActions: vi.fn(() => null),
    loadViewData: vi.fn().mockResolvedValue(true), reloadCurrentPage: vi.fn().mockResolvedValue(undefined), dismissConflict: vi.fn(),
    retryConflict: vi.fn(), setColumnWidth: vi.fn(), setSearchQuery: vi.fn(),
  }
}

describe('MultitableWorkbench — 关联流程 / 发起流程 wiring (#7094 S1b)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    workbenchMock = createWorkbenchMock()
    gridMock = createGridMock()
    capturedGridAttrs = null
    capturedPanelAttrs = null
    capturedDialogAttrs = null
    caps.canManageAutomation.value = true
    caps.canManageSheetAccess.value = true
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  async function mount(): Promise<void> {
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component) } })
    app = createApp(Host)
    app.mount(container!)
    await flushUi()
    expect(capturedGridAttrs).not.toBeNull()
  }

  const flowsButton = () => container!.querySelector('[data-action="open-approval-flows"]') as HTMLButtonElement | null
  const launchButton = () => container!.querySelector('[data-action="open-approval-launch"]') as HTMLButtonElement | null
  const selectRows = async (ids: string[]) => {
    ;(capturedGridAttrs!.onSelectionChange as (ids: string[]) => void)(ids)
    await flushUi()
  }

  it('「关联流程」 needs BOTH canManageAutomation and canManageSheetAccess, and mounts the panel for the active sheet', async () => {
    caps.canManageAutomation.value = false
    await mount()
    expect(flowsButton()).toBeNull()
    caps.canManageAutomation.value = true
    caps.canManageSheetAccess.value = false
    await flushUi()
    expect(flowsButton()).toBeNull()
    caps.canManageSheetAccess.value = true
    await flushUi()
    expect(flowsButton()).not.toBeNull()
    expect(capturedPanelAttrs).toBeNull()
    flowsButton()!.click()
    await flushUi()
    expect(capturedPanelAttrs).not.toBeNull()
    expect(capturedPanelAttrs!.visible).toBe(true)
    expect(capturedPanelAttrs!['sheet-id']).toBe('sheet_orders')
    expect(capturedPanelAttrs!.client).toBe(workbenchMock.client)
  })

  it('「发起流程（N）」 follows the grid selection and opens the dialog with exactly those rows', async () => {
    await mount()
    expect(launchButton()).toBeNull()
    await selectRows(['r1', 'r3'])
    expect(launchButton()?.textContent).toContain('发起流程（2）')
    launchButton()!.click()
    await flushUi()
    expect(capturedDialogAttrs).not.toBeNull()
    expect(capturedDialogAttrs!.visible).toBe(true)
    expect(capturedDialogAttrs!['sheet-id']).toBe('sheet_orders')
    expect(capturedDialogAttrs!['record-ids']).toEqual(['r1', 'r3'])
    expect(capturedDialogAttrs!.client).toBe(workbenchMock.client)
    await selectRows([])
    expect(launchButton()).toBeNull()
  })

  it('replacing the grid rows (the grid silently clears its selection) hides the launch entry', async () => {
    await mount()
    await selectRows(['r1', 'r2'])
    expect(launchButton()).not.toBeNull()
    gridMock.rows.value = [{ id: 'r1', data: {} }, { id: 'r2', data: {} }, { id: 'r3', data: {} }]
    await flushUi()
    expect(launchButton()).toBeNull()
  })
})
