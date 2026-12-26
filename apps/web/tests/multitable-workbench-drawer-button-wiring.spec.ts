import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref, type App as VueApp, type Component } from 'vue'

// Wire-drift lock for the B1-e record-drawer button (mirrors the restore-wiring
// lock #2662). The drawer emits `run-button { recordId, field }`; the ONLY
// untested link between that emit and `client.runButton` is the `@run-button`
// listener the workbench wires onto <MetaRecordDrawer> + the existing
// onRunButton handler. The drawer-emit (multitable-record-drawer-button.spec)
// and the client call (multitable-button-run-client.spec) are covered, but a
// drawer-component test stays green even if the workbench forgets `@run-button`,
// so the feature would ship dead (the #1779/#1781 wire-vs-fixture trap). This
// captures the real listener the workbench passes down and asserts the payload
// round-trips into the exact client args + the failed (HTTP-200) status branch.

const showErrorSpy = vi.fn()
const showSuccessSpy = vi.fn()

let capturedDrawerAttrs: Record<string, unknown> | null = null
let onRulesUpdated: () => void
let capturedGridAttrs: Record<string, unknown> | null = null
let capturedViewManagerAttrs: Record<string, unknown> | null = null

// One shared push spy (not a fresh vi.fn() per useRouter() call) so the F5 template-center
// navigation lock below can assert the target route AND drive the guard-abort branch.
const routerPushSpy = vi.fn<(to: unknown) => Promise<unknown>>().mockResolvedValue(undefined)
// The "More templates ->" entry keeps a REAL href (new-tab / copy-link affordances) resolved through
// router.resolve(), never a hardcoded path — this spy pins that wire.
const routerResolveSpy = vi.fn<(to: unknown) => { href: string }>(() => ({ href: '/base/multitable/templates' }))

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRouter: () => ({ push: routerPushSpy, resolve: routerResolveSpy }) }
})

function stubComponent(name: string) {
  return defineComponent({ name, render() { return h('div', { [`data-stub-${name}`]: 'true' }) } })
}

let workbenchMock: any
let gridMock: any

vi.mock('../src/multitable/composables/useMultitableWorkbench', () => ({
  useMultitableWorkbench: () => workbenchMock,
}))
vi.mock('../src/multitable/composables/useMultitableGrid', () => ({
  useMultitableGrid: () => gridMock,
}))
vi.mock('../src/multitable/composables/useMultitableCapabilities', () => ({
  useMultitableCapabilities: () => ({
    canRead: ref(true), canCreateRecord: ref(true), canEditRecord: ref(true), canDeleteRecord: ref(true),
    canManageFields: ref(true), canManageSheetAccess: ref(true), canManageViews: ref(true), canComment: ref(true),
    canManageAutomation: ref(false), canExport: ref(true),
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
// Capturing stub for the grid — records the real listeners (for the duplicate-record wire-drift lock).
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
vi.mock('../src/multitable/components/MetaFormView.vue', () => ({ default: stubComponent('MetaFormView') }))
vi.mock('../src/multitable/components/MetaAutomationManager.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    setup(_, { attrs }) {
      onRulesUpdated = attrs.onUpdated as () => void
      return () => null
    },
  }),
}))
// Capturing stub for the component under wiring test — records the real listeners.
// W2 S3: MultitableWorkbench.vue now renders MetaRecordInspector.vue directly (MetaRecordDrawer.vue
// is a deprecated thin compat shell no longer mounted by the workbench, OD-W2-7=b); this stub's mock
// path + name follow that swap 1:1, capture logic unchanged.
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({
  default: defineComponent({
    name: 'MetaRecordInspector',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      capturedDrawerAttrs = attrs as Record<string, unknown>
      return () => h('div', { 'data-stub-MetaRecordInspector': 'true' })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
// Capturing stub: the F5 lock needs the REAL `@update:dirty` listener to make the workbench
// genuinely dirty (that is what makes confirmPageLeave() ask window.confirm).
vi.mock('../src/multitable/components/MetaViewManager.vue', () => ({
  default: defineComponent({
    name: 'MetaViewManager',
    inheritAttrs: false,
    setup(_props, { attrs }) {
      capturedViewManagerAttrs = attrs as Record<string, unknown>
      return () => h('div', { 'data-stub-MetaViewManager': 'true' })
    },
  }),
}))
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
      expose({ showError: showErrorSpy, showSuccess: showSuccessSpy })
      return () => h('div', { 'data-toast': 'true' })
    },
  }),
}))

import { createMemoryHistory, createRouter, isNavigationFailure, NavigationFailureType } from 'vue-router'
import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'
import { workbenchLabel } from '../src/multitable/utils/workbench-labels'
import { useLocale } from '../src/composables/useLocale'
import * as featureFlags from '../src/stores/featureFlags'
import { AppRouteNames } from '../src/router/types'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

async function flushUi(cycles = 5): Promise<void> {
  for (let i = 0; i < cycles; i += 1) { await Promise.resolve(); await nextTick() }
}

const buttonField = { id: 'fld_btn', name: 'Approve', type: 'button', property: { label: 'Approve', variant: 'primary' } }

function createWorkbenchMock() {
  const activeBaseId = ref('base_ops')
  const activeSheetId = ref<string | null>('sheet_orders')
  const activeViewId = ref('view_grid')
  const views = ref([{ id: 'view_grid', sheetId: 'sheet_orders', name: 'Grid', type: 'grid' }])
  return {
    client: {
      listBases: vi.fn().mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] }),
      loadContext: vi.fn().mockResolvedValue({ base: { id: 'base_ops' }, sheet: null, sheets: [], views: [], capabilities: {} }),
      loadFormContext: vi.fn(), createSheet: vi.fn(), createBase: vi.fn(),
      getRecord: vi.fn(async (id: string) => ({ record: { id, version: 1, data: {} } })),
      createField: vi.fn(), preparePersonField: vi.fn(), updateField: vi.fn(), deleteField: vi.fn(),
      createView: vi.fn(), deleteView: vi.fn(), patchRecords: vi.fn(), submitForm: vi.fn(), updateView: vi.fn(),
      // The function under test:
      runButton: vi.fn().mockResolvedValue({ status: 'succeeded', executionId: 'exec_1' }),
      listTemplates: vi.fn().mockResolvedValue({ templates: [] }),
    },
    sheets: ref([{ id: 'sheet_orders', baseId: 'base_ops', name: 'Orders', description: null }]),
    fields: ref([buttonField]),
    views, activeBaseId, activeSheetId, activeViewId,
    capabilities: ref({
      canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true, canManageFields: true,
      canManageSheetAccess: true, canManageViews: true, canComment: true, canManageAutomation: false, canExport: true,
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
    captureWriteIdentity: () => ({ principal: 'account-a', tenant: 'org-a', orgClaim: '' }), isWriteIdentityCurrent: () => true,
    fields: ref([]), rows: ref([]), loading: ref(false), currentPage: ref(1), totalPages: ref(1),
    page: ref({ offset: 0, limit: 50, total: 0, hasMore: false }), visibleFields: ref([]), sortRules: ref([]),
    filterRules: ref([]), filterConjunction: ref('and'), filterGroups: ref([]), canLoadMore: ref(false), canUndo: ref(false), canRedo: ref(false),
    groupFieldId: ref<string | null>(null), groupFieldIds: ref([]), groupField: ref(null), groupFields: ref([]), hiddenFieldIds: ref<string[]>([]),
    columnWidths: ref<Record<string, number>>({}), linkSummaries: ref({}), personSummaries: ref({}), attachmentSummaries: ref({}),
    fieldPermissions: ref({}), viewPermission: ref(null), rowActions: ref(null), rowActionOverrides: ref({}),
    capabilityOrigin: ref(null), conflict: ref(null), error: ref<string | null>(null), sortFilterDirty: ref(false),
    toggleFieldVisibility: vi.fn(), addSortRule: vi.fn(), removeSortRule: vi.fn(), addFilterRule: vi.fn(),
    updateFilterRule: vi.fn(), removeFilterRule: vi.fn(), clearFilters: vi.fn(), applySortFilter: vi.fn(),
    undo: vi.fn(), redo: vi.fn(), setGroupField: vi.fn(), setGroupFields: vi.fn(), goToPage: vi.fn(), patchCell: vi.fn(),
    createRecord: vi.fn(), deleteRecord: vi.fn(), duplicateRecord: vi.fn().mockResolvedValue('rec_clone'), resolveRowActions: vi.fn(() => null),
    loadViewData: vi.fn().mockResolvedValue(true), reloadCurrentPage: vi.fn(), dismissConflict: vi.fn(),
    retryConflict: vi.fn(), setColumnWidth: vi.fn(), setSearchQuery: vi.fn(),
  }
}

type RunButtonFn = (p: { recordId: string; field: { id: string } }) => Promise<void>

describe('MultitableWorkbench drawer run-button handler wiring (B1-e)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    workbenchMock = createWorkbenchMock()
    gridMock = createGridMock()
    capturedDrawerAttrs = null
    capturedGridAttrs = null
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    showErrorSpy.mockReset(); showSuccessSpy.mockReset()
    vi.unstubAllGlobals(); vi.clearAllMocks()
  })

  async function mountAndGetRunButton(): Promise<RunButtonFn> {
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component) } })
    app = createApp(Host)
    app.mount(container!)
    await flushUi()
    expect(capturedDrawerAttrs).not.toBeNull()
    // The wire under test: the workbench MUST pass `@run-button` down to the drawer.
    const onRunButton = capturedDrawerAttrs!.onRunButton as RunButtonFn
    expect(typeof onRunButton).toBe('function')
    return onRunButton
  }

  it('threads the drawer emit into client.runButton(sheetId, recordId, fieldId) and shows the success toast', async () => {
    const onRunButton = await mountAndGetRunButton()
    await onRunButton({ recordId: 'rec_42', field: { id: 'fld_btn' } })
    await flushUi()
    expect(workbenchMock.client.runButton).toHaveBeenCalledTimes(1)
    // Active sheet from the workbench + record + field id, in order — a reorder would silently
    // run the wrong button; caught here. B1-S1 D0-A passes an options 4th arg carrying a
    // generated requestId. A non-confirm button does NOT set confirmed.
    expect(workbenchMock.client.runButton).toHaveBeenCalledWith(
      'sheet_orders', 'rec_42', 'fld_btn',
      expect.objectContaining({ requestId: expect.any(String), confirmed: false }),
    )
    expect(showSuccessSpy).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('branches on a failed (HTTP-200, resolved) result and shows an error toast (not a throw)', async () => {
    workbenchMock.client.runButton.mockResolvedValueOnce({ status: 'failed', executionId: 'exec_2', message: 'Action rejected' })
    const onRunButton = await mountAndGetRunButton()
    await onRunButton({ recordId: 'rec_42', field: { id: 'fld_btn' } })
    await flushUi()
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
    expect(showErrorSpy.mock.calls[0][0]).toBe('Action rejected')
    expect(showSuccessSpy).not.toHaveBeenCalled()
  })

  it('passes a buttonRunPending array down to the drawer (shared in-flight key surface)', async () => {
    await mountAndGetRunButton()
    // Plain (non-event) attrs land under their kebab-case key in `attrs`.
    const pending = capturedDrawerAttrs!['button-run-pending'] ?? capturedDrawerAttrs!.buttonRunPending
    expect(Array.isArray(pending)).toBe(true)
  })

  it('does nothing when there is no active sheet', async () => {
    const onRunButton = await mountAndGetRunButton()
    workbenchMock.activeSheetId.value = null
    await onRunButton({ recordId: 'rec_42', field: { id: 'fld_btn' } })
    await flushUi()
    expect(workbenchMock.client.runButton).not.toHaveBeenCalled()
  })

  // B1-S1 D0-A confirm enforcement: a confirm.enabled button must NOT dispatch
  // (no runButton call → no notification, no audit) when the user cancels the
  // confirm; it MUST dispatch when confirmed.
  const confirmField = { id: 'fld_btn', name: 'Notify', type: 'button', property: { label: 'Notify', actionType: 'send_notification', confirm: { enabled: true, message: 'Send it?' } } }

  it('confirm.enabled + user CANCELS → runButton is NOT called (no side effect)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const onRunButton = await mountAndGetRunButton()
    await onRunButton({ recordId: 'rec_42', field: confirmField as any })
    await flushUi()
    expect(confirmSpy).toHaveBeenCalledWith('Send it?')
    expect(workbenchMock.client.runButton).not.toHaveBeenCalled()
    expect(showSuccessSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('confirm.enabled + user CONFIRMS → runButton IS called with a requestId AND confirmed:true', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const onRunButton = await mountAndGetRunButton()
    await onRunButton({ recordId: 'rec_42', field: confirmField as any })
    await flushUi()
    // §4: confirming sends confirmed:true so the server-confirm gate passes.
    expect(workbenchMock.client.runButton).toHaveBeenCalledWith(
      'sheet_orders', 'rec_42', 'fld_btn',
      expect.objectContaining({ requestId: expect.any(String), confirmed: true }),
    )
    confirmSpy.mockRestore()
  })
})

// The drawer and the selected grid row both use the existing duplicate confirmation.
describe('MultitableWorkbench duplicate-record and row fill handlers', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    workbenchMock = createWorkbenchMock()
    gridMock = createGridMock()
    capturedDrawerAttrs = null
    capturedGridAttrs = null
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    showErrorSpy.mockReset(); showSuccessSpy.mockReset()
    useLocale().setLocale('en')
    vi.restoreAllMocks()
    vi.unstubAllGlobals(); vi.clearAllMocks()
  })

  async function mountWorkbench(): Promise<void> {
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component) } })
    app = createApp(Host)
    app.mount(container!)
    await flushUi()
  }

  it('passes row fills for the active sheet to the inspector and reads a filled row again in place', async () => {
    const flags = featureFlags.useFeatureFlags()
    vi.spyOn(featureFlags, 'useFeatureFlags').mockReturnValue({
      ...flags,
      hasFeature: (key) => [
        'integrationAutomationCallConnection', 'automationStepOutputs',
        'integrationAutomationRowWriteBack', 'integrationAutomationRowFill',
      ].includes(key),
    })
    const rules = [{ id: 'fill_1', name: '填入数量' }]
    workbenchMock.client.listRowFills = vi.fn().mockResolvedValue(rules)
    await mountWorkbench()
    expect(workbenchMock.client.listRowFills).toHaveBeenCalledWith('sheet_orders')
    expect(capturedDrawerAttrs!['row-fills']).toEqual(rules)
    gridMock.rows.value = [{ id: 'rec_1', version: 1, data: {} }]
    gridMock.isRowsIdentity = () => true
    gridMock.mergeRemoteRecord = vi.fn(() => true)
    gridMock.reloadCurrentPage.mockClear()
    const recordsChanged = capturedDrawerAttrs!.onRecordsChanged as (recordId: string) => Promise<void>
    await recordsChanged('rec_1')
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith('rec_1', { sheetId: 'sheet_orders', viewId: expect.anything() })
    expect(gridMock.mergeRemoteRecord.mock.calls[0][0]).toMatchObject({ id: 'rec_1' })
    expect(gridMock.reloadCurrentPage, 'a page reload can drop the row, and the dialog with it').not.toHaveBeenCalled()
    await recordsChanged('rec_of_another_sheet')
    expect(workbenchMock.client.getRecord, 'an answer that came after leaving the sheet').toHaveBeenCalledTimes(1)
    workbenchMock.client.getRecord.mockRejectedValueOnce(new Error('lost'))
    await recordsChanged('rec_1')
    expect(gridMock.reloadCurrentPage).toHaveBeenCalledTimes(1)
    workbenchMock.client.listRowFills.mockResolvedValue([])
    onRulesUpdated()
    await flushUi()
    expect(workbenchMock.client.listRowFills).toHaveBeenCalledTimes(2)
    expect(capturedDrawerAttrs!['row-fills']).toEqual([])
    workbenchMock.client.listRowFills.mockResolvedValue(rules)
    localStorage.setItem('auth_token', 'another-account')
    try {
      notifyAuthPrincipalChange()
      await flushUi()
      expect(workbenchMock.client.listRowFills, 'another account has its own list').toHaveBeenCalledTimes(3)
      expect(capturedDrawerAttrs!['row-fills']).toEqual(rules)
    } finally {
      localStorage.removeItem('auth_token')
    }
  })

  async function selectAndDuplicateFromDrawer(recordId = 'rec_open'): Promise<void> {
    // The workbench wires `@duplicate="onDuplicateRecord(selectedRecordId)"`. Drive a selection first so the
    // handler has a source id to duplicate (mirrors a user opening a record then clicking 复制).
    const onSelectRecord = capturedGridAttrs!.onSelectRecord as (id: string) => void
    onSelectRecord(recordId)
    await flushUi()
    const onDuplicate = capturedDrawerAttrs!.onDuplicate as () => Promise<void>
    expect(typeof onDuplicate).toBe('function')
    await onDuplicate()
    await flushUi()
  }

  it('threads the row menu, without a selection, into grid.duplicateRecord after a confirm, with the "added" toast', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mountWorkbench()
    expect(capturedGridAttrs).not.toBeNull()
    const copyAsNewRow = capturedGridAttrs!.onCopyAsNewRow as (recordId: string) => Promise<void>
    expect(typeof copyAsNewRow).toBe('function')

    await copyAsNewRow('rec_source')
    await flushUi()

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(confirmSpy).toHaveBeenCalledWith(workbenchLabel('confirm.duplicateRecord', false))
    expect(gridMock.duplicateRecord).toHaveBeenCalledTimes(1)
    expect(gridMock.duplicateRecord).toHaveBeenCalledWith('rec_source')
    expect(showSuccessSpy).toHaveBeenCalledTimes(1)
    expect(showSuccessSpy.mock.calls[0][0]).toBe('Added 1 duplicated record')
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps a pending grid copy from being submitted again through the row menu or drawer', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    let resolveCopy!: (recordId: string) => void
    gridMock.duplicateRecord.mockReturnValueOnce(new Promise<string>(resolve => { resolveCopy = resolve }))
    await mountWorkbench()
    const select = capturedGridAttrs!.onSelectRecord as (id: string) => void
    select('rec_source')
    await flushUi()
    expect(capturedGridAttrs!['can-copy-as-new-row']).toBe(true)
    const copy = capturedGridAttrs!.onCopyAsNewRow as (id: string) => Promise<void>
    const first = copy('rec_source')
    await flushUi()
    expect(capturedGridAttrs!['can-copy-as-new-row']).toBe(false)
    await copy('rec_source')
    await (capturedDrawerAttrs!.onDuplicate as () => Promise<void>)()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(gridMock.duplicateRecord).toHaveBeenCalledTimes(1)
    resolveCopy('rec_clone')
    await first
    await flushUi()
    expect(capturedGridAttrs!['can-copy-as-new-row']).toBe(true)
  })

  it('drawer 复制 + user CONFIRMS → grid.duplicateRecord with the selected record id; zh copy says a record was ADDED', async () => {
    useLocale().setLocale('zh-CN')
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mountWorkbench()
    expect(capturedDrawerAttrs).not.toBeNull()

    await selectAndDuplicateFromDrawer('rec_open')

    expect(confirmSpy).toHaveBeenCalledWith('将在本表新增一条与此行内容相同的记录（不是复制到剪贴板），确定吗？')
    expect(gridMock.duplicateRecord).toHaveBeenCalledWith('rec_open')
    // Customer feedback 2026-10-27: 「记录已复制」 read as a clipboard copy — the toast must say a record was added.
    expect(showSuccessSpy).toHaveBeenCalledTimes(1)
    expect(showSuccessSpy.mock.calls[0][0]).toBe('已新增 1 条复制的记录')
  })

  it('drawer 复制 + user CANCELS → no duplicate request, no toast', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await mountWorkbench()

    await selectAndDuplicateFromDrawer('rec_open')

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(gridMock.duplicateRecord).not.toHaveBeenCalled()
    expect(showSuccessSpy).not.toHaveBeenCalled()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('/context recordDuplicateBlocked → the drawer gets the reason, and a (stale) 复制 is refused before any confirm or request', async () => {
    workbenchMock.capabilities.value = { ...workbenchMock.capabilities.value, recordDuplicateBlocked: true }
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mountWorkbench()
    const reason = capturedDrawerAttrs!['duplicate-blocked-reason'] ?? capturedDrawerAttrs!.duplicateBlockedReason
    expect(reason).toBe(workbenchLabel('notice.recordDuplicateBlocked', false))
    expect(capturedGridAttrs!['can-copy-as-new-row']).toBe(false)
    const select = capturedGridAttrs!.onSelectRecord as (id: string) => void
    select('rec_open')
    await flushUi()
    await (capturedGridAttrs!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_open')
    expect(confirmSpy).not.toHaveBeenCalled()


    await selectAndDuplicateFromDrawer('rec_open')

    expect(confirmSpy).not.toHaveBeenCalled()
    expect(gridMock.duplicateRecord).not.toHaveBeenCalled()
    expect(showSuccessSpy).not.toHaveBeenCalled()
    expect(showErrorSpy).toHaveBeenCalledWith(workbenchLabel('notice.recordDuplicateBlocked', false))
  })

  it('marker absent → the drawer gets no blocked reason (ordinary sheets unchanged)', async () => {
    await mountWorkbench()
    const reason = capturedDrawerAttrs!['duplicate-blocked-reason'] ?? capturedDrawerAttrs!.duplicateBlockedReason
    expect(reason ?? null).toBeNull()
  })

  it('surfaces grid.error on a failed duplicate (null id) instead of a success toast', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    gridMock.duplicateRecord.mockResolvedValueOnce(null)
    gridMock.error.value = 'Failed to duplicate record'
    await mountWorkbench()
    const onDuplicateRecord = capturedGridAttrs!.onDuplicateRecord as (recordId: string) => Promise<void>

    await onDuplicateRecord('rec_source')
    await flushUi()

    expect(showSuccessSpy).not.toHaveBeenCalled()
    expect(showErrorSpy).toHaveBeenCalledWith('Failed to duplicate record')
  })
})

function signedTestToken(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, '')
  const head = encode({ alg: 'none', typ: 'JWT' })
  const body = encode({ ...payload, exp: Math.floor(Date.now() / 1000) + 3600 })
  return [head, body, 'sig'].join('.')
}

// F5 (feedback 2026-09-11): the template library's "More templates ->" entry closed the panel but
// did not navigate. Root cause: the old <router-link> ran its inline `@click="showTemplateLibrary =
// false"` synchronously while the page-leave guard (MultitableEmbedHost's onBeforeRouteLeave ->
// workbench confirmPageLeave()) could still abort the navigation -- vue-router RESOLVES push() with
// a NavigationFailure instead of throwing, so nothing surfaced the block. The lock below drives the
// real chain: click -> onGoToTemplateCenter -> router.push -> guard -> confirmPageLeave ->
// window.confirm, and pins that the panel closes ONLY when the navigation actually happened.
// Mints GENUINE NavigationFailure instances by driving a throwaway memory router, because
// vue-router brands them with a module-private Symbol that isNavigationFailure() insists on.
const ProbeBlank = defineComponent({ name: 'ProbeBlank', render: () => h('div') })
async function realNavigationFailure(kind: 'aborted' | 'cancelled' | 'duplicated'): Promise<unknown> {
  const probe = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'probe-home', component: ProbeBlank },
      { path: '/a', name: 'probe-a', component: ProbeBlank },
      { path: '/b', name: 'probe-b', component: ProbeBlank },
    ],
  })
  await probe.push('/')
  if (kind === 'aborted') {
    probe.beforeEach((to) => (to.path === '/a' ? false : true))
    return await probe.push('/a')
  }
  if (kind === 'duplicated') {
    await probe.push('/a')
    return await probe.push('/a')
  }
  // cancelled: a second navigation supersedes the in-flight one (double click on the entry while the
  // lazy template-center chunk loads, or the embed host replacing the route mid-flight).
  const superseded = probe.push('/a')
  await probe.push('/b')
  return await superseded
}

describe('MultitableWorkbench template center navigation (F5)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let confirmSpy: ReturnType<typeof vi.spyOn> | null = null
  const { isZh } = useLocale()
  const blockedMessage = () => workbenchLabel('toast.templateCenterBlocked', isZh.value)

  beforeEach(() => {
    workbenchMock = createWorkbenchMock()
    gridMock = createGridMock()
    capturedDrawerAttrs = null
    capturedGridAttrs = null
    capturedViewManagerAttrs = null
    routerPushSpy.mockReset()
    routerPushSpy.mockResolvedValue(undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null; container = null
    confirmSpy?.mockRestore(); confirmSpy = null
    for (const key of ['auth_token', 'jwt', 'user_permissions']) localStorage.removeItem(key)
    showErrorSpy.mockReset(); showSuccessSpy.mockReset()
    vi.unstubAllGlobals(); vi.clearAllMocks()
  })

  function panelIsOpen(): boolean {
    return container!.querySelector('[data-testid="multitable-template-library"]') !== null
  }

  function moreTemplatesLink(): HTMLElement {
    const el = container!.querySelector('[data-testid="multitable-workbench-template-center-link"]')
    expect(el, '"More templates" entry is missing from the open template library').not.toBeNull()
    return el as HTMLElement
  }

  async function mountAndOpenTemplateLibrary() {
    // canCreateBasesAndSheets reads useAuth().getAccessSnapshot(). A tokenless session wipes the
    // stored permission snapshot (bootstrapSession -> resetSessionBootstrap), so grant the
    // permission the way a real session does: inside the token payload.
    const token = signedTestToken({ email: 'tester@example.com', perms: ['multitable:write'] })
    localStorage.setItem('auth_token', token)
    localStorage.setItem('jwt', token)
    const workbenchRef = ref<any>(null)
    const Host = defineComponent({
      setup() { return () => h(MultitableWorkbench as Component, { ref: workbenchRef }) },
    })
    app = createApp(Host)
    app.mount(container!)
    await flushUi()
    const openButton = container!.querySelector('[data-action="open-template-library"]') as HTMLButtonElement | null
    expect(openButton, 'template library entry button not rendered').not.toBeNull()
    openButton!.click()
    await flushUi()
    expect(panelIsOpen()).toBe(true)
    return workbenchRef
  }

  // Reproduces vue-router's real contract: a guard that returns false makes push() RESOLVE with a
  // NavigationFailure (it does not throw), which is exactly why the old code never noticed.
  // The failure object must be a REAL one: isNavigationFailure() checks a module-private Symbol, so
  // a hand-rolled `Object.assign(new Error(), { type: 4 })` look-alike would silently take the wrong
  // branch and make these locks lie about which failure kinds surface a toast.
  async function wireRouterThroughPageLeaveGuard(workbenchRef: { value: any }) {
    const abortedFailure = await realNavigationFailure('aborted')
    expect(isNavigationFailure(abortedFailure, NavigationFailureType.aborted)).toBe(true)
    routerPushSpy.mockImplementation(async () => {
      const allowed = workbenchRef.value?.confirmPageLeave?.() ?? true
      if (allowed) return undefined
      return abortedFailure
    })
  }

  it('navigates to the template center and only then closes the panel', async () => {
    await mountAndOpenTemplateLibrary()
    const link = moreTemplatesLink()
    // Still an anchor with a real href, but the plain left click is handled programmatically so the
    // close can wait for the push result.
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('role')).toBe('link')

    const plainClick = new MouseEvent('click', { bubbles: true, cancelable: true })
    link.dispatchEvent(plainClick)
    expect(plainClick.defaultPrevented).toBe(true)
    await flushUi()

    expect(routerPushSpy).toHaveBeenCalledTimes(1)
    expect(routerPushSpy).toHaveBeenCalledWith({ name: AppRouteNames.MULTITABLE_TEMPLATES })
    expect(panelIsOpen()).toBe(false)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps the panel open and explains why when the page-leave guard aborts the navigation', async () => {
    const workbenchRef = await mountAndOpenTemplateLibrary()
    await wireRouterThroughPageLeaveGuard(workbenchRef)
    // Real dirty state via the real wire the view manager uses (@update:dirty).
    expect(capturedViewManagerAttrs).not.toBeNull()
    ;(capturedViewManagerAttrs!['onUpdate:dirty'] as (v: boolean) => void)(true)
    await flushUi()
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)

    moreTemplatesLink().click()
    await flushUi()

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(routerPushSpy).toHaveBeenCalledTimes(1)
    // The whole point of F5: navigation did NOT happen, so the panel must still be there.
    expect(panelIsOpen()).toBe(true)
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).toHaveBeenCalledWith(blockedMessage())
  })

  it('navigates normally when the guard lets the user leave (confirm accepted)', async () => {
    const workbenchRef = await mountAndOpenTemplateLibrary()
    await wireRouterThroughPageLeaveGuard(workbenchRef)
    ;(capturedViewManagerAttrs!['onUpdate:dirty'] as (v: boolean) => void)(true)
    await flushUi()
    confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)

    moreTemplatesLink().click()
    await flushUi()

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(routerPushSpy).toHaveBeenCalledWith({ name: AppRouteNames.MULTITABLE_TEMPLATES })
    expect(panelIsOpen()).toBe(false)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps the panel open when the router rejects the navigation', async () => {
    await mountAndOpenTemplateLibrary()
    routerPushSpy.mockRejectedValueOnce(new Error('router exploded'))

    moreTemplatesLink().click()
    await flushUi()

    expect(panelIsOpen()).toBe(true)
    expect(showErrorSpy).toHaveBeenCalledWith(blockedMessage())
  })

  // "push resolved with a failure" is NOT the same as "the guard blocked you". The template center is
  // a lazy route (appRoutes.ts `component: () => import(...)`), so a double click — or the embed
  // host's applyHostOverrides router.replace() landing mid-flight — makes the first push resolve with
  // a `cancelled` failure while the succeeding navigation goes through. Treating that as a block
  // flashed a bogus "unsaved changes" toast on a navigation that actually succeeded.
  it('stays silent when a later navigation supersedes the push (cancelled failure)', async () => {
    await mountAndOpenTemplateLibrary()
    const cancelled = await realNavigationFailure('cancelled')
    expect(isNavigationFailure(cancelled, NavigationFailureType.cancelled)).toBe(true)
    routerPushSpy.mockResolvedValueOnce(cancelled)

    moreTemplatesLink().click()
    await flushUi()

    expect(routerPushSpy).toHaveBeenCalledTimes(1)
    // No error: the succeeding navigation owns the outcome, and it must not close the panel either
    // (if that navigation is aborted in turn, the user still needs this entry).
    expect(showErrorSpy).not.toHaveBeenCalled()
    expect(panelIsOpen()).toBe(true)
  })

  it('stays silent when the push is a duplicate of the current route', async () => {
    await mountAndOpenTemplateLibrary()
    const duplicated = await realNavigationFailure('duplicated')
    expect(isNavigationFailure(duplicated, NavigationFailureType.duplicated)).toBe(true)
    routerPushSpy.mockResolvedValueOnce(duplicated)

    moreTemplatesLink().click()
    await flushUi()

    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  // Dropping <router-link> must not drop what a real link gives the user: the href stays real (and is
  // resolved through the router, so a sub-path deployment via createWebHistory(BASE_URL) still works),
  // and modified clicks are handed back to the browser instead of being hijacked into this tab.
  it('keeps the native link affordances: router-resolved href + Ctrl-click left to the browser', async () => {
    await mountAndOpenTemplateLibrary()
    const link = moreTemplatesLink()

    expect(routerResolveSpy).toHaveBeenCalledWith({ name: AppRouteNames.MULTITABLE_TEMPLATES })
    expect(link.getAttribute('href')).toBe('/base/multitable/templates')

    let defaultPreventedByComponent: boolean | null = null
    link.addEventListener('click', (event) => {
      // Registered after Vue's own listener on the same element/phase, so this observes the verdict
      // of the component handler; the preventDefault() only keeps jsdom from attempting navigation.
      defaultPreventedByComponent = event.defaultPrevented
      event.preventDefault()
    })
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }))
    await flushUi()

    expect(defaultPreventedByComponent).toBe(false)
    expect(routerPushSpy).not.toHaveBeenCalled()
    expect(panelIsOpen()).toBe(true)
  })
})
