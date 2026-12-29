import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'
import { metaCoreLabel } from '../src/multitable/utils/meta-core-labels'
import { linkPickerLabel } from '../src/multitable/utils/meta-link-picker-labels'
import { manualRowLabel } from '../src/multitable/utils/manual-row-labels'
import type { GridDemandDates } from '../src/multitable/composables/useStockPrepDemandDates'
import type { ManualCellWrite } from '../src/multitable/composables/useMultitableGrid'
import { MultitableApiClient } from '../src/multitable/api/client'

// 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.1, §3.3, §3.4, §3.7, §8 「B3」; #6664 notes N2 / N5 / N12) —
// the workbench wiring, with the REAL capabilities composable reading /context's `stockPreparationManualRows` block:
//
//   W-01 block present → EVERY generic create entry is off (toolbar add / import, grid "+ row" and footer, inspector
//        duplicate, kanban / gallery / calendar / timeline / gantt / hierarchy), whatever the state; the in-place
//        「新增人工补充行」 (toolbar, inline row, footer) only in `allowed`; a new form-view submission keeps its pre-B3 gate
//        (OQ7, the form route is unchanged); the R68 note gives way to the manual-rows note;
//   W-02 the note per state (zh): in `allowed` the line pointing to 「新增人工补充行」 (no button of its own — the entries
//        are in place), otherwise the state's reason (lock_missing → 「需管理员修复本表」);
//   W-03 block absent → exactly the old entries, no note, and a row's `manualSupplement` mark alone enables nothing
//        (N2: no manual grid cells, no 复制为新行, the route resolver answers /patch);
//   W-04 an actor who cannot create sees no note and no manual entry;
//   W-05 a stale generic-create emit on a P_reg sheet is refused with the note's text;
//   W-06 the dialog: 名称 / 总用量 required, 项目号 read-only, POST /sheets/:sheetId/manual-rows, then the new row opens;
//   W-07 N5: a column the actor's field permissions hide is neither editable nor offered;
//   W-08 复制为新行: asks, POST /records/:recordId/manual-copy, opens the new row;
//   W-09 the grid's route resolver (patchCell / undo / redo) and the grid props;
//   W-10 the drawer: the fillable columns of a manual row are lifted; its saves go one at a time, each carrying the version
//        the previous step returned (ADR §3.4 「第二步必须带第一步返回的 version」): on the page the drawer shows the grid's
//        row (also when it holds a copy) and the grid sends them; a row it shows as a copy (a new row off the page) is
//        chained by the drawer. W-10R runs the REAL grid composable under the workbench, on a stand-in server;
//   W-11 the three in-place entries with the REAL toolbar and grid fed the workbench's own props (fix round 2, R74's
//        footer kept): in `allowed` the toolbar, inline-row and footer places hold 「+ 新增人工补充行」 and open the
//        dialog, never a generic create; lock_missing / disabled: no entry in any of them; an ordinary sheet keeps
//        「+ 新建记录」 in all three, each sending the generic create.
//
// Collected by the required web gate through the existing `multitable-workbench-permission-wiring` token.

const showErrorSpy = vi.fn()
const showSuccessSpy = vi.fn()
const loadCommentsSpy = vi.fn()
const captured: Record<string, Record<string, unknown> | null> = {}
let capturedGridOptions: { onRowsOwnerChanged?: () => void; resolveManualCellWrite?: (recordId: string, fieldId: string) => ManualCellWrite | null } | null = null

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }) }
})

function stubComponent(name: string) {
  return defineComponent({ name, render() { return h('div', { [`data-stub-${name}`]: 'true' }) } })
}
function capturingStub(name: string) {
  return defineComponent({
    name,
    inheritAttrs: false,
    setup(_props, { attrs, expose }) {
      captured[name] = attrs as Record<string, unknown>
      expose({ canAnchorFieldError: () => false })
      return () => h('div', { [`data-stub-${name}`]: 'true' })
    },
  })
}

let workbenchMock: any
let gridMock: any

vi.mock('../src/multitable/composables/useMultitableWorkbench', () => ({ useMultitableWorkbench: () => workbenchMock }))
// W-10R: the REAL grid composable on `realGridClient` when it is set; the mock otherwise.
let realGridClient: MultitableApiClient | null = null
let realGrid: any = null
vi.mock('../src/multitable/composables/useMultitableGrid', async () => {
  const actual = await vi.importActual<typeof import('../src/multitable/composables/useMultitableGrid')>('../src/multitable/composables/useMultitableGrid')
  return {
    ...actual,
    useMultitableGrid: (options: typeof capturedGridOptions) => {
      capturedGridOptions = options
      if (realGridClient) {
        realGrid = actual.useMultitableGrid({ ...(options as Parameters<typeof actual.useMultitableGrid>[0]), client: realGridClient })
        return realGrid
      }
      return gridMock
    },
  }
})
vi.mock('../src/multitable/composables/useMultitableComments', () => ({
  useMultitableComments: () => ({
    comments: ref([]), loading: ref(false), submitting: ref(false), resolvingIds: ref<string[]>([]),
    updatingIds: ref<string[]>([]), deletingIds: ref<string[]>([]), error: ref<string | null>(null),
    reactingKeys: ref<string[]>([]),
    loadComments: loadCommentsSpy, addComment: vi.fn(), updateComment: vi.fn(), deleteComment: vi.fn(), resolveComment: vi.fn(),
    addReaction: vi.fn(), removeReaction: vi.fn(),
  }),
}))
vi.mock('../src/multitable/composables/useMultitableCommentInbox', () => ({
  useMultitableCommentInbox: () => ({ unreadCount: ref(0), refreshUnreadCount: vi.fn().mockResolvedValue(0) }),
}))
vi.mock('../src/multitable/composables/useMultitableCommentRealtime', () => ({ useMultitableCommentRealtime: vi.fn() }))
vi.mock('../src/multitable/composables/useMultitableSheetRealtime', () => ({ useMultitableSheetRealtime: vi.fn() }))
vi.mock('../src/multitable/import/bulk-import', () => ({ bulkImportRecords: vi.fn() }))

vi.mock('../src/multitable/components/MetaToolbar.vue', () => ({ default: capturingStub('MetaToolbar') }))
vi.mock('../src/multitable/components/MetaGridTable.vue', () => ({ default: capturingStub('MetaGridTable') }))
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({ default: capturingStub('MetaRecordInspector') }))
vi.mock('../src/multitable/components/MetaFormView.vue', () => ({ default: capturingStub('MetaFormView') }))
vi.mock('../src/multitable/components/MetaKanbanView.vue', () => ({ default: capturingStub('MetaKanbanView') }))
vi.mock('../src/multitable/components/MetaSheetViewRail.vue', () => ({ default: capturingStub('MetaSheetViewRail') }))
vi.mock('../src/multitable/components/SheetTrashModal.vue', () => ({ default: stubComponent('SheetTrashModal') }))
vi.mock('../src/multitable/components/HistoryCenterModal.vue', () => ({ default: stubComponent('HistoryCenterModal') }))
vi.mock('../src/multitable/components/MetaConfigHistoryModal.vue', () => ({ default: stubComponent('MetaConfigHistoryModal') }))
vi.mock('../src/multitable/components/RestorePreviewDialog.vue', () => ({ default: stubComponent('RestorePreviewDialog') }))
vi.mock('../src/multitable/components/RestoreBatchDialog.vue', () => ({ default: stubComponent('RestoreBatchDialog') }))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaPersonPicker.vue', () => ({ default: capturingStub('MetaPersonPicker') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({ default: stubComponent('MetaFieldManager') }))
vi.mock('../src/multitable/components/MetaGalleryView.vue', () => ({ default: capturingStub('MetaGalleryView') }))
vi.mock('../src/multitable/components/MetaCalendarView.vue', () => ({ default: capturingStub('MetaCalendarView') }))
vi.mock('../src/multitable/components/MetaTimelineView.vue', () => ({ default: capturingStub('MetaTimelineView') }))
vi.mock('../src/multitable/components/MetaGanttView.vue', () => ({ default: capturingStub('MetaGanttView') }))
vi.mock('../src/multitable/components/MetaHierarchyView.vue', () => ({ default: capturingStub('MetaHierarchyView') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaNotificationBell.vue', () => ({ default: capturingStub('MetaNotificationBell') }))
vi.mock('../src/multitable/components/MetaBasePicker.vue', () => ({ default: capturingStub('MetaBasePicker') }))
vi.mock('../src/multitable/components/MetaToast.vue', () => ({
  default: defineComponent({
    name: 'MetaToast',
    setup(_, { expose }) {
      expose({ showError: showErrorSpy, showSuccess: showSuccessSpy })
      return () => h('div', { 'data-toast': 'true' })
    },
  }),
}))

import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'

/** The drawer asks for the version the server returns on every save (`patchCell`'s `onCommitted`). */
const GRID_IDENTITY = { principal: 'account-a', tenant: undefined, orgClaim: '' }
const ROW_SAVE = { writeIdentity: GRID_IDENTITY, onCommitted: expect.any(Function) }
const COPY_SAVE = { ...ROW_SAVE, chainVersion: false }
import { useMultitableSheetRealtime } from '../src/multitable/composables/useMultitableSheetRealtime'

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) { await Promise.resolve(); await nextTick() }
}

const LOCK = { humanWriteLock: 'plm_system' }
// Synthetic physical ids for 名称 / 总用量 / 图号 / 规格 / 用量 (locked), 备注 (human) and 唯一键 (locked, never fillable).
const F = { name: 'fld_wb_name', total: 'fld_wb_total', code: 'fld_wb_code', spec: 'fld_wb_spec', raw: 'fld_wb_raw', notes: 'fld_wb_notes', key: 'fld_wb_key' }
const FIELDS = [
  { id: F.code, name: '图号', type: 'string', property: { ...LOCK } },
  { id: F.name, name: '名称', type: 'string', property: { ...LOCK } },
  { id: F.spec, name: '组件规格', type: 'string', property: { ...LOCK } },
  { id: F.raw, name: '单层用量', type: 'number', property: { ...LOCK } },
  { id: F.total, name: '总用量', type: 'number', property: { ...LOCK } },
  { id: F.notes, name: '备注', type: 'string', property: {} },
  { id: F.key, name: '唯一键', type: 'string', property: { ...LOCK } },
]
const PERMS = Object.fromEntries(FIELDS.map((f) => [f.id, { visible: true, readOnly: f.id !== F.notes }]))
const BLOCK = {
  state: 'allowed',
  editableFieldIds: [F.code, F.name, F.spec, F.raw, F.total],
  requiredFieldIds: [F.name, F.total],
  dialogFieldIds: [F.name, F.total, F.code, F.spec, F.raw, F.notes],
}
const WRITER_CAPS = {
  canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true, canManageFields: false,
  canManageSheetAccess: false, canManageViews: false, canComment: true, canManageAutomation: false, canExport: true,
}
const MANUAL_ACTIONS = { canEdit: true, canDelete: true, canComment: true, manualSupplement: true }
const ROWS = () => [
  { id: 'rec_wb_manual', version: 3, data: { [F.name]: 'Synthetic part', [F.spec]: 'SPEC-A', [F.notes]: '' } },
  { id: 'rec_wb_plm', version: 5, data: { [F.name]: 'PLM part', [F.spec]: 'SPEC-P', [F.notes]: '' } },
]

function createWorkbenchMock(viewType: string, capabilities: Record<string, unknown>) {
  const activeBaseId = ref('base_wb')
  const activeSheetId = ref<string | null>('sheet_wb')
  const activeViewId = ref('view_wb')
  const views = ref([{ id: 'view_wb', sheetId: 'sheet_wb', name: 'Main', type: viewType, hiddenFieldIds: [] as string[] }])
  return {
    client: {
      getStockPrepDemandDates: vi.fn(async (_sheetId: string, recordIds: string[], _signal: AbortSignal) => ({
        available: true, manualDateFieldId: F.notes,
        dates: recordIds.map(recordId => ({ recordId, effectiveDemandDate: '2026-12-15', status: 'calculated', valid: true })),
      })),
      listBases: vi.fn().mockResolvedValue({ bases: [{ id: 'base_wb', name: 'Base' }] }),
      loadContext: vi.fn().mockResolvedValue({ base: { id: 'base_wb' }, sheet: null, sheets: [], views: [], capabilities: {} }),
      loadFormContext: vi.fn(), getRecord: vi.fn(), createSheet: vi.fn(), createBase: vi.fn(), renameSheet: vi.fn(),
      createField: vi.fn(), preparePersonField: vi.fn(), updateField: vi.fn(), deleteField: vi.fn(),
      createView: vi.fn(), deleteView: vi.fn(), patchRecords: vi.fn(), submitForm: vi.fn(), updateView: vi.fn(),
      getConfigHistory: vi.fn().mockResolvedValue([]), deleteSheet: vi.fn(),
      createManualRow: vi.fn(), copyAsManualRow: vi.fn(), getManualRowCopyPreview: vi.fn(),
      aggregateView: vi.fn().mockResolvedValue({ aggregates: {} }),
      countManualRowParentDependents: vi.fn().mockResolvedValue({ count: 0 }),
      patchManualRowFields: vi.fn().mockResolvedValue({ updated: [{ recordId: 'rec_wb_manual', version: 4 }] }),
    },
    sheets: ref([{ id: 'sheet_wb', baseId: 'base_wb', name: 'Sheet', description: null }]),
    fields: ref(FIELDS),
    views, activeBaseId, activeSheetId, activeViewId,
    capabilities: ref(capabilities),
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
  const manualRowsOnly = ref(false)
  return {
    captureWriteIdentity: () => GRID_IDENTITY, isRowsIdentity: () => true, isWriteIdentityCurrent: () => true,
    fields: ref(FIELDS), rows: ref(ROWS()), loading: ref(false), loadingMore: ref(false), currentPage: ref(1), totalPages: ref(1),
    page: ref({ offset: 0, limit: 50, total: 2, hasMore: false }), visibleFields: ref(FIELDS), sortRules: ref([]),
    filterRules: ref([]), filterConjunction: ref('and'), filterGroups: ref([]), canLoadMore: ref(false), canUndo: ref(false), canRedo: ref(false),
    groupFieldId: ref<string | null>(null), groupFieldIds: ref([]), groupField: ref(null), groupFields: ref([]), hiddenFieldIds: ref<string[]>([]),
    columnWidths: ref<Record<string, number>>({}), linkSummaries: ref({}), personSummaries: ref({}), attachmentSummaries: ref({}),
    fieldPermissions: ref<Record<string, { visible: boolean; readOnly: boolean }>>({ ...PERMS }), viewPermission: ref(null),
    rowActions: ref({ canEdit: true, canDelete: true, canComment: true }),
    rowActionOverrides: ref<Record<string, unknown>>({ rec_wb_manual: MANUAL_ACTIONS }),
    capabilityOrigin: ref(null), conflict: ref(null), error: ref<string | null>(null), sortFilterDirty: ref(false), lastBatchId: ref(null),
    toggleFieldVisibility: vi.fn(), addSortRule: vi.fn(), removeSortRule: vi.fn(), addFilterRule: vi.fn(),
    updateFilterRule: vi.fn(), removeFilterRule: vi.fn(), clearFilters: vi.fn(), applySortFilter: vi.fn(),
    undo: vi.fn(), redo: vi.fn(), setGroupField: vi.fn(), setGroupFields: vi.fn(), goToPage: vi.fn(), patchCell: vi.fn().mockResolvedValue(null),
    createRecord: vi.fn().mockResolvedValue(undefined), duplicateRecord: vi.fn().mockResolvedValue(null),
    deleteRecord: vi.fn(), resolveRowActions: vi.fn((id: string) => (id === 'rec_wb_manual' ? MANUAL_ACTIONS : null)),
    loadViewData: vi.fn().mockResolvedValue(true), reloadCurrentPage: vi.fn(), dismissConflict: vi.fn(),
    retryConflict: vi.fn(), setColumnWidth: vi.fn(), setSearchQuery: vi.fn(),
    manualRowsOnly,
    setManualRowsOnly: vi.fn(async (enabled: boolean) => { manualRowsOnly.value = enabled }),
  }
}

const withBlock = (block: Record<string, unknown> = BLOCK, caps: Record<string, unknown> = WRITER_CAPS) => ({ ...caps, stockPreparationManualRows: block })

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
const workbenchRef = ref<InstanceType<typeof MultitableWorkbench> | null>(null)
const routeProps = ref<{ baseId?: string; sheetId?: string; viewId?: string; batchRows?: string; recordId?: string }>({})

async function mount(viewType: string, capabilities: Record<string, unknown>, prepared = createWorkbenchMock(viewType, capabilities)): Promise<void> {
  workbenchMock = prepared
  const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component, { ...routeProps.value, ref: workbenchRef }) } })
  app = createApp(Host)
  app.mount(container!)
  await flushUi()
}
function unmount(): void {
  app?.unmount()
  app = null
}

const note = () => container!.querySelector('[data-testid="manual-rows-note"]')
// The note's own button (before fix round 2) — must stay gone: the entries are in the generic entries' places now.
const createButton = () => container!.querySelector<HTMLButtonElement>('[data-testid="manual-row-create"]')
const dialog = () => document.body.querySelector('[data-testid="manual-row-dialog"]')
/** What the toolbar's in-place 「新增人工补充行」 emits (W-11 proves the real button reaches this listener). */
async function openFromToolbarEntry(): Promise<void> {
  const onAddManualRow = captured.MetaToolbar!.onAddManualRow as () => void
  onAddManualRow()
  await flushUi()
}

// W-11: the REAL toolbar / grid, mounted beside the workbench with the props and listeners the stubs captured.
const realApps: VueApp<Element>[] = []
const REAL = {
  MetaNotificationBell: () => vi.importActual<{ default: Component }>('../src/multitable/components/MetaNotificationBell.vue'),
  MetaToolbar: () => vi.importActual<{ default: Component }>('../src/multitable/components/MetaToolbar.vue'),
  MetaGridTable: () => vi.importActual<{ default: Component }>('../src/multitable/components/MetaGridTable.vue'),
}
async function mountReal(name: keyof typeof REAL): Promise<HTMLElement> {
  const { default: Real } = await REAL[name]()
  const props = { ...captured[name]! }
  const el = document.createElement('div')
  document.body.appendChild(el)
  const realApp = createApp({ render: () => h(Real, props) })
  realApp.mount(el)
  realApps.push(realApp)
  await flushUi()
  return el
}

async function openBellItem(): Promise<void> {
  const root = await mountReal('MetaNotificationBell')
  root.querySelector<HTMLButtonElement>('[data-test="notification-bell-btn"]')!.click()
  await flushUi()
  root.querySelector<HTMLButtonElement>('[data-test="notification-item"]')!.click()
  await flushUi()
}

beforeEach(() => {
  routeProps.value = {}
  for (const key of Object.keys(captured)) captured[key] = null
  capturedGridOptions = null
  gridMock = createGridMock()
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterEach(() => {
  while (realApps.length) realApps.pop()!.unmount()
  unmount()
  container?.remove()
  container = null
  document.body.innerHTML = ''
  window.history.replaceState(null, '', '/')
  useLocale().setLocale('en')
  showErrorSpy.mockReset(); showSuccessSpy.mockReset()
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks()
})

describe('W-01 a P_reg sheet (block present): every generic create entry is off, whatever the state', () => {
  it.each(['allowed', 'disabled', 'unavailable'])('state %s: toolbar add / import, grid "+ row", inspector duplicate; 新增人工补充行 in their places only in allowed', async (state) => {
    await mount('grid', withBlock({ ...BLOCK, state, ...(state === 'unavailable' ? { reason: 'lock_missing' } : {}) }))
    expect(captured.MetaToolbar!['can-create-record']).toBe(false)
    expect(captured.MetaGridTable!['can-create']).toBe(false)
    expect(captured.MetaRecordInspector!['can-create']).toBe(false)
    expect(captured.MetaToolbar!['manual-row-create']).toBe(state === 'allowed')
    expect(captured.MetaGridTable!['manual-row-create']).toBe(state === 'allowed')
    expect(note(), 'the manual-rows note takes the R68 note\'s place').not.toBeNull()
  })

  it.each([
    ['kanban', 'MetaKanbanView'],
    ['gallery', 'MetaGalleryView'],
    ['calendar', 'MetaCalendarView'],
    ['timeline', 'MetaTimelineView'],
    ['gantt', 'MetaGanttView'],
    ['hierarchy', 'MetaHierarchyView'],
  ])('%s create: off with the block present, on without it (ADR §3.7 「全部通用新建入口」); the toolbar\'s in-place 新增人工补充行 reaches this view too', async (viewType, stub) => {
    await mount(viewType, withBlock())
    expect(captured[stub], `${stub} rendered`).toBeTruthy()
    expect(captured[stub]!['can-create']).toBe(false)
    expect(captured.MetaToolbar!['manual-row-create']).toBe(true)
    unmount()
    for (const key of Object.keys(captured)) captured[key] = null
    await mount(viewType, { ...WRITER_CAPS })
    expect(captured[stub]!['can-create']).toBe(true)
    expect(captured.MetaToolbar!['manual-row-create']).toBe(false)
  })

  it('OQ7 「表单不改」: a new form-view submission (the form route) keeps its pre-B3 gate — open on an unlocked registered sheet, closed by R68 on a locked one', async () => {
    await mount('form', withBlock({ ...BLOCK, state: 'unavailable', reason: 'lock_missing' }))
    expect(captured.MetaFormView!['read-only']).toBe(false)
    await (captured.MetaFormView!.onSubmit as (data: Record<string, unknown>) => Promise<void>)({ [F.notes]: 'x' })
    expect(workbenchMock.client.submitForm).toHaveBeenCalledTimes(1)
    unmount()
    await mount('form', withBlock(BLOCK, { ...WRITER_CAPS, recordCreateBlockedByLock: true }))
    expect(captured.MetaFormView!['read-only']).toBe(true)
  })

  it('the R68 note gives way to the manual-rows note on a locked P_reg sheet', async () => {
    await mount('grid', withBlock(BLOCK, { ...WRITER_CAPS, recordCreateBlockedByLock: true }))
    expect(container!.querySelector('[data-testid="record-create-locked-note"]')).toBeNull()
    expect(note()?.getAttribute('data-manual-rows-state')).toBe('allowed')
  })
})

describe('W-02 the note per state (zh)', () => {
  beforeEach(() => useLocale().setLocale('zh-CN'))

  it('allowed: the §3.1 text pointing to 「新增人工补充行」; no button of its own (the toolbar\'s place, right under it, holds one)', async () => {
    await mount('grid', withBlock())
    expect(note()?.textContent?.trim()).toBe('备料项目表上请用「新增人工补充行」新增行；PLM 行由拉取写入。')
    expect(note()!.querySelector('button')).toBeNull()
    expect(createButton()).toBeNull()
    expect(captured.MetaToolbar!['manual-row-create']).toBe(true)
  })

  it.each([
    [{ state: 'disabled' }, null, '本项目表已关闭「允许人工补充行」，不能新增行；如需新增请联系备料管理员。'],
    [{ state: 'unavailable', reason: 'lock_missing' }, '需管理员修复本表', '本表的 PLM 列锁还没有补齐，暂时不能新增行；请联系管理员修复本表。'],
    [{ state: 'unavailable', reason: 'project_archived' }, null, '本项目的备料表已归档，不能新增行。'],
    [{ state: 'unavailable', reason: 'project_sheets_off' }, null, '「一个项目一张备料表」功能未开启，不能在这张表上新增行。'],
    [{ state: 'unavailable', reason: 'contract_mismatch' }, null, '本表结构与备料模板不一致，暂时不能新增行；请联系管理员核对本表。'],
    [{ state: 'unavailable', reason: 'registry_unreadable' }, null, '暂时读不到项目登记信息，请稍后重试；仍不行请联系管理员。'],
  ])('%j: no entry, the reason', async (partial, headline, text) => {
    await mount('grid', withBlock({ ...BLOCK, ...partial }))
    expect(createButton()).toBeNull()
    expect(note()!.querySelector('button')).toBeNull()
    expect(captured.MetaToolbar!['manual-row-create']).toBe(false)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(false)
    expect(container!.querySelector('[data-testid="manual-rows-reason"]')?.textContent?.trim()).toBe(text)
    const headlineEl = container!.querySelector('[data-testid="manual-rows-reason-headline"]')
    if (headline) expect(headlineEl?.textContent?.trim()).toBe(headline)
    else expect(headlineEl).toBeNull()
    expect(captured.MetaRecordInspector!['manual-copy-available']).toBe(false)
  })
})

describe('W-03 block absent: the old entries, and the row mark alone enables nothing (N2)', () => {
  it('generic create follows canCreateRecord; no note; no manual cells; no 复制为新行; the resolver answers /patch', async () => {
    await mount('grid', { ...WRITER_CAPS })
    expect(captured.MetaToolbar!['can-create-record']).toBe(true)
    expect(captured.MetaGridTable!['can-create']).toBe(true)
    expect(captured.MetaToolbar!['manual-row-create']).toBe(false)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(false)
    expect(note()).toBeNull()
    // The page still holds a row the server marked `manualSupplement` (the host registry says so) — but no block.
    expect(captured.MetaGridTable!['manual-row-record-ids']).toEqual([])
    expect(captured.MetaGridTable!['manual-row-field-ids']).toEqual([])
    expect(captured.MetaRecordInspector!['manual-copy-available']).toBe(false)
    expect(capturedGridOptions!.resolveManualCellWrite!('rec_wb_manual', F.spec)).toBeNull()
  })

  it('with the MARKED row selected: still no 复制为新行, no lifted column, no manual route (the mark is a label only)', async () => {
    await mount('grid', { ...WRITER_CAPS })
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    await flushUi()
    expect((captured.MetaRecordInspector!.record as { id: string } | null)?.id).toBe('rec_wb_manual')
    expect(captured.MetaRecordInspector!['manual-copy-available']).toBe(false)
    const perms = captured.MetaRecordInspector!['field-permissions'] as Record<string, { readOnly: boolean }>
    expect(perms[F.spec].readOnly).toBe(true)
    expect(capturedGridOptions!.resolveManualCellWrite!('rec_wb_manual', F.name)).toBeNull()
  })
})

describe('W-04 an actor who cannot create', () => {
  it('gets no note and no manual entry (an editor still edits manual rows)', async () => {
    await mount('grid', withBlock(BLOCK, { ...WRITER_CAPS, canCreateRecord: false }))
    expect(note()).toBeNull()
    expect(captured.MetaToolbar!['manual-row-create']).toBe(false)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(false)
    expect(captured.MetaRecordInspector!['manual-copy-available']).toBe(false)
    expect(capturedGridOptions!.resolveManualCellWrite!('rec_wb_manual', F.spec)).toEqual({ required: false })
  })
})

describe('W-05 a stale generic-create emit on a P_reg sheet', () => {
  it('is refused with the note\'s text; the grid\'s create / duplicate are never called', async () => {
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onCreateRecord as () => Promise<void>)()
    await (captured.MetaGridTable!.onDuplicateRecord as (id: string) => Promise<void>)('rec_wb_plm')
    expect(gridMock.createRecord).not.toHaveBeenCalled()
    expect(gridMock.duplicateRecord).not.toHaveBeenCalled()
    const text = manualRowLabel('notice.useManualRow', false)
    expect(showErrorSpy).toHaveBeenCalledWith(text)
  })
})

describe('W-06 the 新增人工补充行 dialog', () => {
  beforeEach(() => useLocale().setLocale('zh-CN'))

  async function openDialog(): Promise<void> {
    await mount('grid', withBlock())
    await openFromToolbarEntry()
    expect(dialog()).not.toBeNull()
  }
  const input = (fieldId: string) => document.body.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)
  const submit = () => document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!

  it('shows 名称* and 总用量* first, the optional columns after, 项目号 read-only (filled by the server)', async () => {
    await openDialog()
    const rows = Array.from(document.body.querySelectorAll<HTMLElement>('[data-manual-row-field]'))
    expect(rows.map((row) => row.getAttribute('data-manual-row-field'))).toEqual([F.name, F.total, F.code, F.spec, F.raw, F.notes])
    expect(rows[0].textContent).toContain('名称 *')
    expect(rows[1].textContent).toContain('总用量 *')
    expect(rows[2].textContent).not.toContain('*')
    expect(document.body.querySelector('[data-testid="manual-row-dialog-project-no"]')?.textContent).toContain('由系统按本表的项目自动填写')
    expect(document.body.querySelector(`[data-manual-row-field="${F.key}"]`)).toBeNull()
  })

  it('a required column left empty is refused in the dialog (nothing sent)', async () => {
    await openDialog()
    input(F.total)!.value = '3'
    input(F.total)!.dispatchEvent(new Event('input', { bubbles: true }))
    submit().click()
    await flushUi()
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
    expect(document.body.querySelector(`[data-manual-row-field-error="${F.name}"]`)?.textContent).toBe('请填写「名称」')
  })

  it('submits the filled columns to POST /sheets/:sheetId/manual-rows, reloads, and opens the new row', async () => {
    await openDialog()
    workbenchMock.client.createManualRow.mockResolvedValue({ record: { id: 'rec_wb_new', version: 1, data: {} } })
    workbenchMock.client.getRecord.mockResolvedValue({ record: { id: 'rec_wb_new', version: 1, data: {} }, rowActions: MANUAL_ACTIONS })
    for (const [fieldId, value] of [[F.name, 'Synthetic manual part'], [F.total, '4'], [F.spec, 'SPEC-M']] as const) {
      input(fieldId)!.value = value
      input(fieldId)!.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    submit().click()
    await flushUi(10)
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb', { [F.name]: 'Synthetic manual part', [F.total]: 4, [F.spec]: 'SPEC-M' })
    expect(gridMock.loadViewData).toHaveBeenCalled()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith('rec_wb_new', expect.objectContaining({ sheetId: 'sheet_wb' }))
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(dialog()).toBeNull()
    expect(showSuccessSpy.mock.calls.map((call) => call[0])).toContain('已新增人工补充行')
  })

  it('a row saved just before a move to another sheet is not looked up there', async () => {
    await openDialog()
    workbenchMock.client.createManualRow.mockResolvedValue({ record: { id: 'rec_wb_new', version: 1, data: {} } })
    gridMock.loadViewData.mockImplementationOnce(async () => { workbenchMock.activeSheetId.value = 'sheet_other' })
    for (const [fieldId, value] of [[F.name, 'Synthetic manual part'], [F.total, '4']] as const) {
      input(fieldId)!.value = value
      input(fieldId)!.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    submit().click()
    await flushUi(10)
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
    expect(showSuccessSpy.mock.calls.map((call) => call[0])).toContain('已新增人工补充行')
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
  })

  it('a server refusal stays in the dialog with its message and the per-field errors', async () => {
    await openDialog()
    workbenchMock.client.createManualRow.mockRejectedValue(Object.assign(new Error('Record validation failed'), { status: 422, fieldErrors: { [F.total]: '总用量 is required' } }))
    input(F.name)!.value = 'X'
    input(F.name)!.dispatchEvent(new Event('input', { bubbles: true }))
    input(F.total)!.value = '1'
    input(F.total)!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    submit().click()
    await flushUi(10)
    expect(dialog()).not.toBeNull()
    expect(document.body.querySelector('[data-testid="manual-row-dialog-error"]')?.textContent?.trim()).toBe('Record validation failed')
    expect(document.body.querySelector(`[data-manual-row-field-error="${F.total}"]`)?.textContent).toBe('总用量 is required')
  })

  it.each([
    [0, undefined, true], [502, undefined, true], [408, undefined, true], [403, 'GATEWAY_INTERFERENCE', true],
    [403, 'FORBIDDEN', false], [409, undefined, false], [422, undefined, false],
  ])('a save that fails with status %s (%s): says the row may exist and reads the grid again: %s', async (status, code, uncertain) => {
    await openDialog()
    workbenchMock.client.createManualRow.mockRejectedValue(Object.assign(new Error('原因'), { status, code }))
    for (const [fieldId, value] of [[F.name, 'X'], [F.total, '1']] as const) {
      input(fieldId)!.value = value
      input(fieldId)!.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    gridMock.loadViewData.mockClear()
    submit().click()
    await flushUi(10)
    expect(document.body.querySelector('[data-testid="manual-row-dialog-error"]')?.textContent?.trim())
      .toBe(uncertain ? '不确定这一行是否已新增，请先在表中核对，避免重复新增。 原因' : '原因')
    expect(gridMock.loadViewData).toHaveBeenCalledTimes(uncertain ? 1 : 0)
    // The draft stays: the user decides after looking.
    expect(input(F.name)!.value).toBe('X')
    expect(submit().disabled).toBe(false)
  })
})

describe('W-07 N5: the actor\'s field permissions narrow the block\'s lists', () => {
  it('a column hidden for the actor is not editable on manual rows and not offered by the dialog', async () => {
    gridMock.fieldPermissions.value = { ...PERMS, [F.spec]: { visible: false, readOnly: true } }
    await mount('grid', withBlock())
    expect(captured.MetaGridTable!['manual-row-field-ids']).toEqual([F.code, F.name, F.raw, F.total])
    expect(capturedGridOptions!.resolveManualCellWrite!('rec_wb_manual', F.spec)).toBeNull()
    await openFromToolbarEntry()
    expect(document.body.querySelector(`[data-manual-row-field="${F.spec}"]`)).toBeNull()
    expect(document.body.querySelector(`[data-manual-row-field="${F.name}"]`)).not.toBeNull()
  })

  it('a required column the actor may not see blocks the dialog (counted, not named)', async () => {
    gridMock.fieldPermissions.value = { ...PERMS, [F.name]: { visible: false, readOnly: true } }
    await mount('grid', withBlock())
    await openFromToolbarEntry()
    expect(document.body.querySelector('[data-testid="manual-row-dialog-blocked"]')).not.toBeNull()
    expect(document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!.disabled).toBe(true)
  })
})

describe('W-08 复制为新行', () => {
  it('uses the manual copy route for the selected workbench grid row', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(captured.MetaGridTable!['can-copy-as-new-row']).toBe(true)
    type CopyResponse = { record: { id: string; version: number; data: Record<string, unknown> } }
    let resolveCopy!: (response: CopyResponse) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise<CopyResponse>(resolve => { resolveCopy = resolve }))
    const copy = captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>
    const first = copy('rec_wb_plm')
    await flushUi()
    expect(captured.MetaGridTable!['can-copy-as-new-row']).toBe(false)
    await copy('rec_wb_plm')
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledTimes(1)
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_plm', { sheetId: 'sheet_wb', expectedVersion: 5 })
    resolveCopy({ record: { id: 'rec_wb_copy', version: 1, data: {} } })
    await first
    await flushUi()
    expect(captured.MetaGridTable!['can-copy-as-new-row']).toBe(true)
  })

  it.each(['success', 'failure'])('ignores a copy %s that arrives after switching sheets', async (outcome) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    const record = { id: 'rec_wb_copy', version: 1, data: {} }
    let finishCopy!: () => void
    const response = new Promise<{ record: typeof record }>((resolve, reject) => {
      finishCopy = outcome === 'success' ? () => resolve({ record }) : () => reject(new Error('Copy failed'))
    })
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(response)
    const copy = (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_plm', { sheetId: 'sheet_wb', expectedVersion: 5 })

    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    gridMock.loadViewData.mockClear()
    finishCopy()
    await copy

    expect(gridMock.loadViewData).not.toHaveBeenCalled()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(showSuccessSpy).not.toHaveBeenCalled()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps a copied record out of the inspector after switching views during its lookup', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    const record = { id: 'rec_wb_copy', version: 1, data: {} }
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record })
    let finishLookup!: () => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise(resolve => {
      finishLookup = () => resolve({ record, rowActions: MANUAL_ACTIONS })
    }))
    const copy = (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith('rec_wb_copy', { sheetId: 'sheet_wb', viewId: 'view_wb' })

    workbenchMock.activeViewId.value = 'view_other'
    await flushUi()
    finishLookup()
    await copy
    await flushUi()

    expect((captured.MetaRecordInspector!.record as { id: string } | null)?.id).not.toBe('rec_wb_copy')
  })

  it('asks, calls POST /records/:recordId/manual-copy for the selected row, and opens the new row', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(captured.MetaRecordInspector!['manual-copy-available']).toBe(true)
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: { id: 'rec_wb_copy', version: 1, data: {} } })
    workbenchMock.client.getRecord.mockResolvedValue({ record: { id: 'rec_wb_copy', version: 1, data: {} }, rowActions: MANUAL_ACTIONS })
    await (captured.MetaRecordInspector!.onManualCopy as () => Promise<void>)()
    await flushUi(10)
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_plm', { sheetId: 'sheet_wb', expectedVersion: 5 })
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith('rec_wb_copy', expect.objectContaining({ sheetId: 'sheet_wb' }))
    expect((captured.MetaRecordInspector!.record as { id: string } | null)?.id).toBe('rec_wb_copy')
  })

  it('declining the question sends nothing; outside state `allowed` a stale emit is refused with the reason', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await (captured.MetaRecordInspector!.onManualCopy as () => Promise<void>)()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    unmount()
    await mount('grid', withBlock({ ...BLOCK, state: 'disabled' }))
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await (captured.MetaRecordInspector!.onManualCopy as () => Promise<void>)()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('reason.disabled', false))
  })
})

describe('「复制为新行」 of one row on an ordinary sheet', () => {
  const clone = { id: 'rec_clone', version: 1, data: {} }
  const shownId = () => (captured.MetaRecordInspector!.record as { id: string } | null)?.id ?? null
  const select = (id: string) => (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)(id)
  beforeEach(() => {
    useLocale().setLocale('zh-CN')
    vi.spyOn(window, 'confirm').mockReturnValue(true)
  })

  it.each(['the row menu', 'the drawer'])('from %s: a new row that is not on the loaded page opens in the drawer', async (source) => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    gridMock.duplicateRecord.mockResolvedValue(clone.id)
    if (source === 'the row menu') await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    else {
      await select('rec_wb_plm')
      await (captured.MetaRecordInspector!.onDuplicate as () => Promise<void>)()
    }
    await flushUi()
    expect(gridMock.duplicateRecord).toHaveBeenCalledWith('rec_wb_plm')
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(shownId()).toBe(clone.id)
    expect(showSuccessSpy.mock.calls.map(([text]) => text)).toEqual(['已新增 1 条复制的记录'])
  })

  const leave: Array<[string, string, () => void]> = [
    ['another sheet', '「Sheet」：', () => {
      workbenchMock.activeSheetId.value = 'sheet_other'
      // Another base: its sheets replace the list.
      workbenchMock.sheets.value = [{ id: 'sheet_other', name: 'Other' }]
    }],
    ['another view', '', () => { workbenchMock.activeViewId.value = 'view_other' }],
    ['another sheet and back', '', () => {
      workbenchMock.activeSheetId.value = 'sheet_other'
      workbenchMock.activeSheetId.value = 'sheet_wb'
    }],
  ]
  it.each(leave)('an answer after moving to %s is announced; the record open there stays', async (_label, prefix, move) => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    let finish!: (id: string | null) => void
    gridMock.duplicateRecord.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const copy = (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    move()
    await flushUi()
    await select('rec_wb_manual')
    finish(clone.id)
    await copy
    await flushUi()
    expect(showSuccessSpy.mock.calls.map(([text]) => text)).toEqual([`${prefix}已新增 1 条复制的记录`])
    expect(shownId()).toBe('rec_wb_manual')
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
  })

  it.each(['a copy', 'a new record', 'a delete'])('another record opened while %s is out stays open', async (write) => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    let finish!: (value: never) => void
    const sent = new Promise<never>(resolve => { finish = resolve })
    let pending: Promise<void>
    if (write === 'a copy') {
      gridMock.duplicateRecord.mockReturnValueOnce(sent)
      pending = (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    } else if (write === 'a new record') {
      gridMock.createRecord.mockReturnValueOnce(sent)
      pending = (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
    } else {
      await select('rec_wb_plm')
      gridMock.deleteRecord.mockReturnValueOnce(sent)
      pending = (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    }
    await flushUi()
    await select('rec_wb_manual')
    finish((write === 'a delete' ? true : clone.id) as never)
    await pending
    await flushUi()
    expect(shownId()).toBe('rec_wb_manual')
    expect(showSuccessSpy.mock.calls.map(([text]) => text))
      .toEqual([{ 'a copy': '已新增 1 条复制的记录', 'a new record': '已新增 1 行', 'a delete': '记录已删除' }[write]])
  })

  it('a move to another sheet closes the record of the sheet left, also one that is not on its page', async () => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    gridMock.duplicateRecord.mockResolvedValue(clone.id)
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(shownId()).toBe(clone.id)
    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    expect(shownId()).toBeNull()
    await (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    expect(gridMock.deleteRecord).not.toHaveBeenCalled()
  })

  it.each([
    [503, '服务暂时不可用', '服务暂时不可用'], [0, '网络连接不可用', '网络连接不可用'], [404, 'Not found', '未找到记录：rec_clone'],
  ])('the new row cannot be read (%s): the message says why', async (status, message, shown) => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.duplicateRecord.mockResolvedValue(clone.id)
    workbenchMock.client.getRecord.mockRejectedValue(Object.assign(new Error(message), { status }))
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(showErrorSpy.mock.calls).toEqual([[shown]])
  })

  it.each([
    ['read', false], ['refused', false], ['read', true], ['refused', true],
  ])('a record from the notification bell whose read is %s after a move to another sheet is not opened (come back since: %s)', async (answer, back) => {
    await mount('grid', { ...WRITER_CAPS })
    let settle!: () => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => (answer === 'read' ? resolve({ record: clone }) : reject(Object.assign(new Error('Not found'), { status: 404 })))
    }))
    const open = (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: clone.id })
    await flushUi()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledOnce()
    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    if (back) {
      workbenchMock.activeSheetId.value = 'sheet_wb'
      await flushUi()
    }
    settle()
    await open
    await flushUi()
    expect(shownId()).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['add', 'saving'], ['add', 'opening'], ['copy', 'saving'], ['copy', 'opening'],
  ] as const)('keeps a later notification pending while %s is %s', async (action, phase) => {
    await mount('grid', { ...WRITER_CAPS })
    let finishRow!: () => void
    const wait = new Promise<void>(resolve => { finishRow = resolve })
    const write = action === 'add' ? gridMock.createRecord : gridMock.duplicateRecord
    write.mockReturnValueOnce(phase === 'saving' ? wait.then(() => clone.id) : Promise.resolve(clone.id))
    const client = workbenchMock.client
    client.getRecord.mockResolvedValue({ record: clone })
    if (phase === 'opening') client.getRecord.mockReturnValueOnce(wait.then(() => ({ record: clone })))
    const running = action === 'add'
      ? (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
      : (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    expect(write).toHaveBeenCalledOnce()
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 1 : 0)

    let finishBell!: () => void
    client.getRecord.mockReturnValueOnce(new Promise(resolve => {
      finishBell = () => resolve({ record: { ...clone, id: 'rec_bell' } })
    }))
    const open = (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: 'rec_bell' })
    await flushUi()
    expect(client.getRecord).toHaveBeenLastCalledWith('rec_bell', { sheetId: 'sheet_wb', viewId: 'view_wb' })
    finishRow()
    await running
    await flushUi()
    expect(shownId()).toBeNull()
    finishBell()
    await open
    await flushUi()
    expect(shownId()).toBe('rec_bell')
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 2 : 1)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a record of another sheet than the one shown is not opened', async () => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.getRecord.mockResolvedValueOnce({ sheet: { id: 'sheet_other' }, record: clone })
    await (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: clone.id })
    await flushUi()
    expect(shownId()).toBeNull()
  })

  it('a form read answered after a move to another sheet does not put its record in the drawer there', async () => {
    let settle!: () => void
    const load = new Promise((resolve) => { settle = () => resolve({ record: clone }) })
    await mount('form', { ...WRITER_CAPS })
    workbenchMock.client.loadFormContext.mockReturnValue(load)
    workbenchMock.activeViewId.value = 'view_wb_2'
    workbenchMock.views.value = [{ id: 'view_wb_2', sheetId: 'sheet_wb', name: 'Form', type: 'form', hiddenFieldIds: [] }, { id: 'view_other', sheetId: 'sheet_other', name: 'Other', type: 'grid', hiddenFieldIds: [] }]
    await flushUi()
    expect(workbenchMock.client.loadFormContext).toHaveBeenCalled()
    workbenchMock.activeSheetId.value = 'sheet_other'
    workbenchMock.activeViewId.value = 'view_other'
    await flushUi()
    await select('rec_wb_plm')
    settle()
    await flushUi()
    expect(shownId()).toBe('rec_wb_plm')
  })

  it('a route to a record of another sheet reads it there, once the sheet is open', async () => {
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
    await mount('grid', { ...WRITER_CAPS })
    let land!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise((resolve) => {
      land = () => {
        workbenchMock.activeSheetId.value = 'sheet_other'
        workbenchMock.activeViewId.value = 'view_other'
        resolve(true)
      }
    }))
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    routeProps.value = { sheetId: 'sheet_other', viewId: 'view_other', recordId: clone.id }
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    land()
    await flushUi()
    expect(workbenchMock.client.getRecord.mock.calls).toEqual([[clone.id, { sheetId: 'sheet_other', viewId: 'view_other' }]])
    expect(shownId()).toBe(clone.id)
  })

  it('a record in the rows of the sheet left is not opened on the next one', async () => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    workbenchMock.client.getRecord.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }))
    await (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_other', recordId: 'rec_wb_plm' })
    await flushUi()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith('rec_wb_plm', expect.objectContaining({ sheetId: 'sheet_other' }))
    expect(shownId()).toBeNull()
  })

  it.each(['a realtime read', 'the read after a refused delete'])('%s answered after the sheet was left and opened again changes nothing', async (what) => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.mergeRemoteRecord = vi.fn(() => true)
    const open = async (version: number) => {
      workbenchMock.client.getRecord.mockResolvedValueOnce({ record: { ...clone, version } })
      await (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: clone.id })
      await flushUi()
    }
    await open(2)
    let settle!: () => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise((resolve) => { settle = () => resolve({ record: { ...clone, version: 2 } }) }))
    gridMock.deleteRecord.mockResolvedValueOnce(false)
    const read = what === 'a realtime read'
      ? (vi.mocked(useMultitableSheetRealtime).mock.calls.at(-1)![0] as unknown as { mergeRemoteRecord: (id: string) => Promise<boolean> }).mergeRemoteRecord(clone.id)
      : (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    await flushUi()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledTimes(2)
    for (const sheetId of ['sheet_other', 'sheet_wb']) {
      workbenchMock.activeSheetId.value = sheetId
      await flushUi()
    }
    await open(3)
    settle()
    const handled = await read
    await flushUi()
    expect((captured.MetaRecordInspector!.record as { version: number }).version).toBe(3)
    expect(gridMock.mergeRemoteRecord).not.toHaveBeenCalled()
    // Answered as handled: a realtime event would otherwise reload the whole view.
    if (what === 'a realtime read') expect(handled).toBe(true)
  })

  it.each(['saved', 'refused'])('a form %s after a move to another sheet leaves the drawer there alone', async (answer) => {
    await mount('form', { ...WRITER_CAPS })
    workbenchMock.views.value = [...workbenchMock.views.value, { id: 'view_other', sheetId: 'sheet_other', name: 'Other', type: 'form', hiddenFieldIds: [] }]
    let settle!: () => void
    workbenchMock.client.submitForm.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => (answer === 'saved' ? resolve({ record: clone, mode: 'create' }) : reject(Object.assign(new Error('Refused'), { fieldErrors: { [F.notes]: 'Bad' } })))
    }))
    const submitting = (captured.MetaFormView!.onSubmit as (data: Record<string, unknown>) => Promise<void>)({ [F.notes]: 'x' })
    workbenchMock.activeSheetId.value = 'sheet_other'
    workbenchMock.activeViewId.value = 'view_other'
    await flushUi()
    settle()
    await submitting
    await flushUi()
    expect(shownId()).toBeNull()
    expect(showSuccessSpy).toHaveBeenCalledTimes(answer === 'saved' ? 1 : 0)
    expect(showErrorSpy.mock.calls).toEqual(answer === 'saved' ? [] : [['Refused']])
    expect(captured.MetaFormView!['error-message']).toBeNull()
    expect(captured.MetaFormView!['field-errors']).toEqual({})
  })

  it('the next record of the route is read on the sheet of the route, also after the sidebar opened another one', async () => {
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
    await mount('grid', { ...WRITER_CAPS })
    ;(captured.MetaSheetViewRail!.onSelectSheet as (id: string) => void)('sheet_other')
    await flushUi()
    expect(workbenchMock.activeSheetId.value).toBe('sheet_other')
    workbenchMock.syncExternalContext.mockImplementationOnce(async (to: { sheetId: string }) => {
      workbenchMock.activeSheetId.value = to.sheetId
      return true
    })
    workbenchMock.client.getRecord.mockResolvedValue({ record: clone })
    routeProps.value = { ...routeProps.value, recordId: clone.id }
    await flushUi(10)
    expect(workbenchMock.client.getRecord.mock.calls).toEqual([[clone.id, expect.objectContaining({ sheetId: 'sheet_wb' })]])
    expect(shownId()).toBe(clone.id)
  })

  it.each(['success', 'failure'])('keeps the newer notification after a late route %s', async (answer) => {
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
    await mount('grid', { ...WRITER_CAPS })
    const client = workbenchMock.client
    let settle!: () => void
    client.getRecord.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => answer === 'failure' ? reject(new Error('stale')) : resolve({ record: clone })
    }))
    routeProps.value = { ...routeProps.value, recordId: clone.id }
    await flushUi()
    expect(client.getRecord).toHaveBeenCalledOnce()
    client.getRecord.mockResolvedValueOnce({ record: { ...clone, id: 'rec_bell' } })
    await (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: 'rec_bell' })
    await flushUi()
    expect(shownId()).toBe('rec_bell')
    settle()
    await flushUi()
    expect(shownId()).toBe('rec_bell')
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps the notification opened while the route is finishing its sheet change', async () => {
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
    await mount('grid', { ...WRITER_CAPS })
    let land!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      workbenchMock.activeSheetId.value = 'sheet_other'
      workbenchMock.activeViewId.value = 'view_other'
      land = () => resolve(true)
    }))
    routeProps.value = { sheetId: 'sheet_other', viewId: 'view_other', recordId: clone.id }
    await flushUi()
    const client = workbenchMock.client
    expect(client.getRecord).not.toHaveBeenCalled()
    client.getRecord.mockResolvedValueOnce({ record: { ...clone, id: 'rec_bell' } }).mockResolvedValueOnce({ record: clone })
    await (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_other', recordId: 'rec_bell' })
    await flushUi()
    expect(shownId()).toBe('rec_bell')
    land()
    await flushUi()
    expect(shownId()).toBe('rec_bell')
    expect(client.getRecord).toHaveBeenCalledOnce()
  })

  it('a route record answered after the route named another one does not replace it', async () => {
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
    await mount('grid', { ...WRITER_CAPS })
    let settle!: () => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise((resolve) => { settle = () => resolve({ record: { id: 'rec_first', version: 1, data: {} } }) }))
    routeProps.value = { ...routeProps.value, recordId: 'rec_first' }
    await flushUi()
    workbenchMock.client.getRecord.mockResolvedValueOnce({ record: clone })
    routeProps.value = { ...routeProps.value, recordId: clone.id }
    await flushUi()
    expect(shownId()).toBe(clone.id)
    settle()
    await flushUi()
    expect(shownId()).toBe(clone.id)
  })

  it('a route that moves on while the first record is read opens its own record, not the first', async () => {
    routeProps.value = { baseId: 'base_wb', sheetId: 'sheet_wb', viewId: 'view_wb', recordId: 'rec_first' }
    const prepared = createWorkbenchMock('grid', { ...WRITER_CAPS })
    let settle!: () => void
    prepared.client.getRecord.mockReturnValueOnce(new Promise((resolve) => { settle = () => resolve({ record: { id: 'rec_first', version: 1, data: {} } }) }))
    prepared.client.getRecord.mockResolvedValue({ record: clone })
    prepared.syncExternalContext.mockImplementationOnce(async (to: { sheetId: string; viewId: string }) => {
      prepared.activeSheetId.value = to.sheetId
      prepared.activeViewId.value = to.viewId
      return true
    })
    await mount('grid', { ...WRITER_CAPS }, prepared)
    await flushUi()
    expect(prepared.client.getRecord).toHaveBeenCalledTimes(1)
    routeProps.value = { baseId: 'base_wb', sheetId: 'sheet_other', viewId: 'view_other', recordId: clone.id }
    await flushUi()
    settle()
    await flushUi(12)
    expect(prepared.client.getRecord.mock.calls.at(-1)).toEqual([clone.id, { sheetId: 'sheet_other', viewId: 'view_other' }])
    expect(prepared.client.getRecord).toHaveBeenCalledTimes(2)
    expect(shownId()).toBe(clone.id)
  })

  it.each(['query', 'hash'])('a route that moves to another sheet while the first one loads opens its record there (%s)', async (link) => {
    routeProps.value = { baseId: 'base_wb', sheetId: 'sheet_wb', viewId: 'view_wb', ...(link === 'query' ? { recordId: 'rec_first' } : {}) }
    let land!: () => void
    const prepared = createWorkbenchMock('grid', { ...WRITER_CAPS })
    prepared.loadBaseContext.mockReturnValueOnce(new Promise((resolve) => { land = () => resolve(true) }))
    prepared.syncExternalContext.mockImplementationOnce(async (to: { sheetId: string; viewId: string }) => {
      prepared.activeSheetId.value = to.sheetId
      prepared.activeViewId.value = to.viewId
      return true
    })
    prepared.client.getRecord.mockResolvedValue({ record: clone })
    await mount('grid', { ...WRITER_CAPS }, prepared)
    if (link === 'hash') window.history.replaceState(null, '', `#recordId=${clone.id}`)
    routeProps.value = { baseId: 'base_wb', sheetId: 'sheet_other', viewId: 'view_other', ...(link === 'query' ? { recordId: clone.id } : {}) }
    await flushUi()
    expect(prepared.client.getRecord).not.toHaveBeenCalled()
    land()
    await flushUi(12)
    expect(prepared.client.getRecord.mock.calls).toEqual([[clone.id, { sheetId: 'sheet_other', viewId: 'view_other' }]])
    expect(shownId()).toBe(clone.id)
  })

  describe('while a move to another sheet is under way', () => {
    const closed = () => captured.MetaRecordInspector!['comment-composer-disabled']
    const pickBase = (id: string) => (captured.MetaBasePicker!.onSelect as (id: string) => Promise<void>)(id)
    const pending = (mock: ReturnType<typeof vi.fn>, value: unknown) => {
      let settle!: () => void
      mock.mockImplementationOnce(() => new Promise((resolve) => { settle = () => resolve(value) }))
      return () => settle()
    }

    it('no comment can be begun, and nothing says that one is being sent', async () => {
      routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb' }
      await mount('grid', { ...WRITER_CAPS })
      await select('rec_wb_plm')
      const fail = pending(workbenchMock.syncExternalContext, false)
      expect(closed()).toBe(false)
      routeProps.value = { sheetId: 'sheet_other', viewId: 'view_other' }
      await flushUi()
      expect(closed()).toBe(true)
      expect(captured.MetaRecordInspector!['comment-submitting']).toBe(false)
      fail()
      await flushUi()
      expect(closed()).toBe(false)
    })

    it('nor while the open sheet is being deleted and the next one loads', async () => {
      await mount('grid', { ...WRITER_CAPS, canDeleteSheet: true })
      await select('rec_wb_plm')
      const deleted = pending(workbenchMock.client.deleteSheet, undefined)
      const loaded = pending(workbenchMock.loadBaseContext, true)
      const deleting = (captured.MetaSheetViewRail!.onDeleteSheet as (id: string) => Promise<void>)('sheet_wb')
      await flushUi()
      expect(closed()).toBe(true)
      deleted()
      await flushUi()
      expect(closed()).toBe(true)
      loaded()
      await deleting
      await flushUi()
      expect(closed()).toBe(false)
    })

    it('nor when the open base is chosen again while the open sheet is being deleted', async () => {
      await mount('grid', { ...WRITER_CAPS, canDeleteSheet: true })
      await select('rec_wb_plm')
      const deleted = pending(workbenchMock.client.deleteSheet, undefined)
      const deleting = (captured.MetaSheetViewRail!.onDeleteSheet as (id: string) => Promise<void>)('sheet_wb')
      await flushUi()
      await pickBase('base_wb')
      await flushUi()
      expect(closed()).toBe(true)
      deleted()
      await deleting
      await flushUi()
      expect(closed()).toBe(false)
    })

    it('a switch cancelled by choosing the open base again, or overtaken by another sheet, closes nothing any more', async () => {
      await mount('grid', { ...WRITER_CAPS })
      await select('rec_wb_plm')
      const late = [pending(workbenchMock.switchBase, false)]
      void pickBase('base_other')
      await flushUi()
      expect(closed()).toBe(true)
      await pickBase('base_wb')
      await flushUi()
      expect(closed()).toBe(false)

      late.push(pending(workbenchMock.switchBase, false))
      void pickBase('base_other')
      await flushUi()
      expect(closed()).toBe(true)
      workbenchMock.activeSheetId.value = 'sheet_other'
      await flushUi()
      expect(closed()).toBe(false)

      await select('rec_wb_plm')
      // A newer switch that fails leaves nothing behind either.
      late.push(pending(workbenchMock.switchBase, false))
      void pickBase('base_other')
      workbenchMock.switchBase.mockResolvedValueOnce(false)
      await pickBase('base_third')
      await flushUi()
      expect(closed()).toBe(false)

      // The unanswered requests do not open the box during the next move either.
      const next = pending(workbenchMock.switchBase, false)
      workbenchMock.loading.value = true
      void pickBase('base_other')
      late.forEach(settle => settle())
      await flushUi()
      expect(closed()).toBe(true)
      workbenchMock.loading.value = false
      next()
      await flushUi()
      expect(closed()).toBe(false)
    })

    it('a repeated request that needs no move does not open the box while the base is still being switched', async () => {
      await mount('grid', { ...WRITER_CAPS })
      await select('rec_wb_plm')
      const switched = pending(workbenchMock.switchBase, false)
      workbenchMock.loading.value = true
      void pickBase('base_other')
      await flushUi()
      workbenchMock.syncExternalContext.mockResolvedValueOnce(true)
      await workbenchRef.value!.requestExternalContextSync({ baseId: 'base_wb', sheetId: 'sheet_wb', viewId: 'view_gone' })
      await flushUi()
      expect(workbenchMock.syncExternalContext).toHaveBeenCalledOnce()
      expect(closed()).toBe(true)
      workbenchMock.loading.value = false
      switched()
      await flushUi()
      expect(closed()).toBe(false)
    })
  })

  it('a comment draft goes with the record that a move to another sheet closes', async () => {
    await mount('grid', { ...WRITER_CAPS })
    await select('rec_wb_plm')
    ;(captured.MetaRecordInspector!['onUpdate:commentDraft'] as (text: string) => void)('draft')
    await flushUi()
    expect(workbenchRef.value!.getEmbedHostState().hasUnsavedDrafts).toBe(true)
    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    expect(workbenchRef.value!.getEmbedHostState().hasUnsavedDrafts).toBe(false)
  })

  it('a new record announced after a move to another sheet names the sheet it is on', async () => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.createRecord.mockImplementationOnce(async () => {
      workbenchMock.activeSheetId.value = 'sheet_other'
      return clone.id
    })
    await (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
    expect(showSuccessSpy.mock.calls.map(([text]) => text)).toEqual(['「Sheet」：已新增 1 行'])
  })

  it.each(['the user moves on', 'it fails'])('a new record is announced when its read is out and %s', async (what) => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.createRecord.mockResolvedValueOnce(clone.id)
    workbenchMock.client.getRecord.mockImplementationOnce(async () => {
      if (what === 'it fails') throw new TypeError('terminated')
      workbenchMock.activeSheetId.value = 'sheet_other'
      return { record: clone }
    })
    await (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
    expect(showSuccessSpy.mock.calls.map(([text]) => text)).toEqual([what === 'it fails' ? '已新增 1 行' : '「Sheet」：已新增 1 行'])
    expect(showErrorSpy.mock.calls.map(([text]) => text)).toEqual(what === 'it fails' ? [linkPickerLabel('linkPicker.errorLoad', true)] : [])
  })

  it('a new record that opened is not announced again when its comments answer late', async () => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.createRecord.mockResolvedValueOnce(clone.id)
    workbenchMock.client.getRecord.mockResolvedValueOnce({ record: clone })
    let answer!: () => void
    loadCommentsSpy.mockReturnValueOnce(new Promise<void>((resolve) => { answer = resolve }))
    const adding = (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
    await flushUi()
    expect(shownId()).toBe(clone.id)
    await select('rec_wb_plm')
    answer()
    await adding
    expect(showSuccessSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['drawer', 'a page'], ['drawer', 'more rows'], ['drawer', 'nothing'],
    ['row menu', 'a page'], ['row menu', 'more rows'], ['row menu', 'nothing'],
  ] as const)('a refused delete from the %s reads the page again, unless a page has been asked for meanwhile (%s)', async (source, asked) => {
    await mount('grid', { ...WRITER_CAPS })
    await select('rec_wb_plm')
    gridMock.deleteRecord.mockImplementationOnce(async () => {
      gridMock.loading.value = asked === 'a page'
      gridMock.loadingMore.value = asked === 'more rows'
      gridMock.error.value = 'Changed elsewhere'
      return false
    })
    if (source === 'drawer') await (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    else await (captured.MetaGridTable!.onBulkDelete as (ids: string[]) => Promise<void>)(['rec_wb_plm'])
    expect(showErrorSpy).toHaveBeenCalledWith('Changed elsewhere')
    expect(gridMock.reloadCurrentPage).toHaveBeenCalledTimes(asked === 'a page' ? 0 : 1)
  })

  it('a failure after moving to another sheet names the sheet it is about', async () => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.duplicateRecord.mockImplementationOnce(async () => {
      workbenchMock.activeSheetId.value = 'sheet_other'
      gridMock.error.value = '原因'
      return null
    })
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    expect(showErrorSpy.mock.calls).toEqual([['「Sheet」：原因']])
  })
})

describe('bringing selected values into a manual supplementary row form', () => {
  const input = (fieldId: string) => dialog()?.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)
  const submit = () => dialog()?.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')
  const status = () => dialog()?.querySelector('[data-testid="manual-row-dialog-prefill"]')?.textContent?.trim()
  const prefill = (recordId: string) => (captured.MetaGridTable!.onPrefillManualRow as (id: string) => Promise<void>)(recordId)

  beforeEach(async () => {
    useLocale().setLocale('zh-CN')
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
  })

  it('loads typed values without a write and creates once only after confirmation', async () => {
    expect(captured.MetaGridTable!['can-prefill-manual-row']).toBe(true)
    workbenchMock.client.getManualRowCopyPreview.mockResolvedValue({ data: {
      [F.name]: 'Synthetic source', [F.total]: 4.5, [F.raw]: 0, [F.notes]: 'Not a core template field', [F.key]: 'old-source-key',
    } })
    workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
    await prefill('rec_wb_plm')
    await flushUi()
    expect(workbenchMock.client.getManualRowCopyPreview).toHaveBeenCalledWith('sheet_wb', 'rec_wb_plm')
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    expect(status()).toContain('已带入')
    expect(input(F.name)?.value).toBe('Synthetic source')
    expect(input(F.total)?.value).toBe('4.5')
    expect(input(F.raw)?.value).toBe('0')
    expect(input(F.notes)?.value).toBe('')
    expect(input(F.key)).toBeNull()
    input(F.name)!.value = 'Synthetic revised'
    input(F.name)!.dispatchEvent(new Event('input', { bubbles: true }))
    submit()?.click()
    submit()?.click()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb', { [F.name]: 'Synthetic revised', [F.total]: 4.5, [F.raw]: 0 })
  })

  it('keeps the form blank and editable if the server refuses the source', async () => {
    workbenchMock.client.getManualRowCopyPreview.mockRejectedValue(new Error('Source unavailable'))
    await prefill('rec_wb_plm')
    await flushUi()
    expect(status()).toContain('无法读取所选行的内容')
    expect(input(F.name)?.value).toBe('')
    expect(input(F.name)?.disabled).toBe(false)
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
  })

  async function submitPrefilledRow(result: Promise<unknown>) {
    workbenchMock.client.getManualRowCopyPreview.mockResolvedValue({ data: { [F.name]: 'Synthetic source', [F.total]: 4 } })
    workbenchMock.client.createManualRow.mockReturnValueOnce(result)
    await prefill('rec_wb_plm')
    await flushUi()
    submit()!.click()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
  }

  async function submitToolbarRow(result: Promise<unknown>) {
    workbenchMock.client.createManualRow.mockReturnValueOnce(result)
    await openFromToolbarEntry()
    for (const [field, value] of [[F.name, 'Synthetic'], [F.total, '4']] as const) {
      input(field)!.value = value
      input(field)!.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    submit()!.click()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
  }

  it.each([
    ['copy', 'reload'], ['copy', 'opening'],
    ['submit', 'reload'], ['submit', 'opening'],
    ['prefill', 'reload'], ['prefill', 'opening'],
  ] as const)('keeps the notification chosen during manual %s %s', async (action, phase) => {
    const client = workbenchMock.client
    const saved = { record: { id: 'rec_saved', version: 1, data: {} } }
    let finish!: () => void
    const hold = new Promise<void>(resolve => { finish = resolve })
    if (phase === 'reload') gridMock.loadViewData.mockReturnValueOnce(hold.then(() => true))
    client.getRecord.mockResolvedValue(saved)
    if (phase === 'opening') client.getRecord.mockReturnValueOnce(hold.then(() => saved))
    if (action === 'copy') {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      client.copyAsManualRow.mockResolvedValueOnce(saved)
      void (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    } else if (action === 'prefill') {
      await submitPrefilledRow(Promise.resolve(saved))
    } else {
      client.createManualRow.mockResolvedValueOnce(saved)
      await openFromToolbarEntry()
      for (const [field, value] of [[F.name, 'Synthetic'], [F.total, '4']] as const) {
        input(field)!.value = value
        input(field)!.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await flushUi()
      submit()!.click()
    }
    await flushUi()
    expect(action === 'copy' ? client.copyAsManualRow : client.createManualRow).toHaveBeenCalledOnce()
    expect(dialog()).toBeNull()
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 1 : 0)

    let finishNotification!: () => void
    client.getRecord.mockReturnValueOnce(new Promise(resolve => {
      finishNotification = () => resolve({ record: { ...saved.record, id: 'rec_notification' } })
    }))
    const open = (captured.MetaNotificationBell!.onNavigate as (to: { sheetId: string; recordId: string }) => Promise<void>)({ sheetId: 'sheet_wb', recordId: 'rec_notification' })
    await flushUi()
    expect(client.getRecord).toHaveBeenLastCalledWith('rec_notification', { sheetId: 'sheet_wb', viewId: 'view_wb' })
    finish()
    await flushUi()
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_wb_plm' })
    finishNotification()
    await open
    await flushUi()
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_notification' })
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 2 : 1)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  const nextContext = { baseId: 'base_wb', sheetId: 'other-sheet', viewId: 'other-view' }

  it.each([
    ['prefill', 'succeeds'], ['prefill', 'fails'], ['prefill', 'rejects'],
    ['toolbar', 'succeeds'], ['toolbar', 'fails'], ['toolbar', 'rejects'],
  ] as const)('holds the saved row after %s save when a direct switch %s', async (source, outcome) => {
    const record = { id: `rec_wb_${source}_navigation`, version: 1, data: {} }
    let finishCreate!: () => void
    const created = new Promise(resolve => { finishCreate = () => resolve({ record }) })
    if (source === 'prefill') await submitPrefilledRow(created)
    else await submitToolbarRow(created)
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    let finishSourceRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishSourceRefresh = resolve }))
    finishCreate()
    await flushUi()
    expect(showSuccessSpy).toHaveBeenCalledWith(manualRowLabel('toast.created', true), undefined)
    expect(dialog()).toBeNull()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()

    let finishNavigation!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce((context: typeof nextContext) => new Promise((resolve, reject) => {
      finishNavigation = () => {
        if (outcome === 'rejects') {
          reject(new Error('Navigation rejected'))
          return
        }
        if (outcome === 'succeeds') {
          workbenchMock.activeSheetId.value = context.sheetId
          workbenchMock.activeViewId.value = context.viewId
        }
        resolve(outcome === 'succeeds')
      }
    }))
    const host = workbenchRef.value!
    expect(host.getEmbedHostState()).toMatchObject({ busy: false, pendingContext: null })
    const navigation = host.requestExternalContextSync(nextContext, { requestId: 'after-save' })
    const navigationRejection = outcome === 'rejects' ? expect(navigation).rejects.toThrow('Navigation rejected') : null
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(nextContext)
    expect(host.getEmbedHostState()).toMatchObject({ pendingContext: null, currentContext: { sheetId: 'sheet_wb' } })

    finishSourceRefresh()
    await flushUi()
    const earlyLookup = workbenchMock.client.getRecord.mock.calls.length
    const earlyInspector = (captured.MetaRecordInspector!.record as { id?: string } | null)?.id
    finishNavigation()
    if (navigationRejection) await navigationRejection
    else expect(await navigation).toMatchObject({ status: outcome === 'succeeds' ? 'applied' : 'failed' })
    await flushUi()

    expect({ earlyLookup, openedSavedRow: earlyInspector === record.id })
      .toEqual({ earlyLookup: 0, openedSavedRow: false })
    if (outcome === 'fails') {
      expect(workbenchMock.client.getRecord.mock.calls).toEqual([[record.id, { sheetId: 'sheet_wb', viewId: 'view_wb' }]])
      expect(captured.MetaRecordInspector!.record).toMatchObject(record)
    } else {
      expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
      if (outcome === 'succeeds') expect(host.getEmbedHostState().currentContext).toEqual(nextContext)
    }
  })

  it.each(['succeeds', 'fails'] as const)('waits for replay A after direct B fails when replay A %s', async (replayOutcome) => {
    const record = { id: 'rec_wb_concurrent_navigation', version: 1, data: {} }
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record }) }))
    const host = workbenchRef.value!
    let finishReplay!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      finishReplay = () => {
        if (replayOutcome === 'succeeds') {
          workbenchMock.activeSheetId.value = nextContext.sheetId
          workbenchMock.activeViewId.value = nextContext.viewId
        }
        resolve(replayOutcome === 'succeeds')
      }
    }))
    expect(await host.requestExternalContextSync(nextContext)).toMatchObject({ status: 'deferred' })
    let finishSourceRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishSourceRefresh = resolve }))
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    finishCreate()
    await flushUi()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledOnce()

    const directContext = { baseId: 'base_wb', sheetId: 'direct-sheet', viewId: 'direct-view' }
    let finishDirect!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      finishDirect = () => resolve(false)
    }))
    const direct = host.requestExternalContextSync(directContext)
    finishSourceRefresh()
    await flushUi()
    finishDirect()
    expect(await direct).toMatchObject({ status: 'failed' })
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()

    finishReplay()
    await flushUi(10)
    if (replayOutcome === 'fails') {
      expect(workbenchMock.client.getRecord).toHaveBeenCalledWith(record.id, { sheetId: 'sheet_wb', viewId: 'view_wb' })
      expect(captured.MetaRecordInspector!.record).toMatchObject(record)
    } else {
      expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
      expect(captured.MetaRecordInspector!.record).toBeNull()
    }
  })

  it.each(['prefill', 'toolbar'] as const)('does not open the saved row once another base was chosen (%s)', async (source) => {
    const record = { id: `rec_wb_${source}_base`, version: 1, data: {} }
    let finishCreate!: () => void
    const created = new Promise(resolve => { finishCreate = () => resolve({ record }) })
    if (source === 'prefill') await submitPrefilledRow(created)
    else await submitToolbarRow(created)
    let finishSourceRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishSourceRefresh = resolve }))
    finishCreate()
    await flushUi()
    let finishSwitch!: () => void
    workbenchMock.switchBase.mockImplementationOnce(() => new Promise<boolean>(resolve => { finishSwitch = () => resolve(true) }))
    const switching = (captured.MetaBasePicker!.onSelect as (id: string) => Promise<void>)('base_other')
    await flushUi()
    expect(workbenchMock.switchBase).toHaveBeenCalledWith('base_other')
    finishSourceRefresh()
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    finishSwitch()
    await switching
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
  })

  it('keeps a newer row selection after navigation fails', async () => {
    const record = { id: 'rec_wb_selection_changed', version: 1, data: {} }
    let finishSourceRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishSourceRefresh = resolve }))
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    await submitPrefilledRow(Promise.resolve({ record }))
    let finishNavigation!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      finishNavigation = () => resolve(false)
    }))
    const navigation = workbenchRef.value!.requestExternalContextSync(nextContext)
    finishSourceRefresh()
    await flushUi()
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    finishNavigation()
    expect(await navigation).toMatchObject({ status: 'failed' })
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_wb_manual' })
  })

  it('opens the saved row when no sheet switch follows', async () => {
    const record = { id: 'rec_wb_saved_in_place', version: 1, data: {} }
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    await submitPrefilledRow(Promise.resolve({ record }))
    await flushUi(10)
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith(record.id, { sheetId: 'sheet_wb', viewId: 'view_wb' })
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(captured.MetaRecordInspector!.record).toMatchObject(record)
  })

  it.each(['on the page', 'off the page'] as const)('closes the saved row %s when the rail switches sheets', async (position) => {
    const record = { id: 'rec_wb_source_new', version: 1, data: { [F.name]: 'Synthetic new part', [F.total]: 4 } }
    const recordHash = `#recordId=${record.id}`
    if (position === 'on the page') gridMock.rows.value = [...ROWS(), record]
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    await submitPrefilledRow(Promise.resolve({ record }))
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(captured.MetaRecordInspector!.record).toMatchObject(record)
    expect(window.location.hash).toBe(recordHash)

    const selectView = captured.MetaSheetViewRail!.onSelectView as (id: string) => void
    const selectSheet = captured.MetaSheetViewRail!.onSelectSheet as (id: string) => boolean
    selectView('another-view-on-source')
    await flushUi()
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(captured.MetaRecordInspector!.record).toMatchObject(record)
    expect(window.location.hash).toBe(recordHash)

    expect(selectSheet(nextContext.sheetId)).toBe(true)
    gridMock.rows.value = []
    await flushUi()
    expect({
      visible: captured.MetaRecordInspector!.visible,
      record: captured.MetaRecordInspector!.record,
      hash: window.location.hash,
    }).toEqual({ visible: false, record: null, hash: '' })

    expect(selectSheet('sheet_wb')).toBe(true)
    selectView('view_wb')
    gridMock.rows.value = [...ROWS(), record]
    await flushUi()
    expect(captured.MetaRecordInspector!.visible).toBe(false)
    expect(window.location.hash).toBe('')
    ;(captured.MetaGridTable!.onExpandRecord as (id: string) => void)(record.id)
    await flushUi()
    expect(captured.MetaRecordInspector!.visible).toBe(true)
    expect(captured.MetaRecordInspector!.record).toMatchObject(record)
    expect(window.location.hash).toBe(recordHash)
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
  })

  it('handles a slow save refresh when switching away and back', async () => {
    const record = { id: 'rec_wb_slow_refresh', version: 1, data: {} }
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record }) }))
    let finishSourceRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishSourceRefresh = resolve }))
    finishCreate()
    await flushUi()

    const host = workbenchRef.value!
    let finishAway!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce((context: typeof nextContext) => new Promise(resolve => {
      workbenchMock.activeSheetId.value = context.sheetId
      workbenchMock.activeViewId.value = context.viewId
      finishAway = () => resolve(true)
    }))
    const away = host.requestExternalContextSync(nextContext)
    await flushUi()
    expect(workbenchMock.activeSheetId.value).toBe(nextContext.sheetId)

    const sourceContext = { baseId: 'base_wb', sheetId: 'sheet_wb', viewId: 'view_wb' }
    workbenchMock.syncExternalContext.mockImplementationOnce(async (context: typeof sourceContext) => {
      workbenchMock.activeSheetId.value = context.sheetId
      workbenchMock.activeViewId.value = context.viewId
      return true
    })
    expect(await host.requestExternalContextSync(sourceContext)).toMatchObject({ status: 'applied' })
    finishAway()
    await away
    finishSourceRefresh()
    await flushUi()

    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(captured.MetaRecordInspector!.record).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('keeps the saving sheet through the POST and confirms success before replaying host navigation', async () => {
    const record = { id: 'rec_wb_new', version: 1, data: {} }
    workbenchMock.syncExternalContext.mockImplementation(async (context: typeof nextContext) => {
      workbenchMock.activeSheetId.value = context.sheetId
      workbenchMock.activeViewId.value = context.viewId
      return true
    })
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record }) }))
    const host = workbenchRef.value!
    expect(await host.requestExternalContextSync(nextContext, { confirmIfBlocked: true, requestId: 'switch' }))
      .toMatchObject({ status: 'deferred', reason: 'busy', requestId: 'switch' })
    expect(host.getEmbedHostState()).toMatchObject({ busy: true, pendingContext: nextContext })
    expect(workbenchMock.syncExternalContext).not.toHaveBeenCalled()

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    expect(host.confirmPageLeave()).toBe(false)
    expect(confirm).toHaveBeenCalledOnce()
    const unload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    const selectSheet = captured.MetaSheetViewRail!.onSelectSheet as (id: string) => void
    const selectView = captured.MetaSheetViewRail!.onSelectView as (id: string) => void
    selectSheet(nextContext.sheetId)
    selectView(nextContext.viewId)
    expect(workbenchMock.selectSheet).not.toHaveBeenCalled()
    expect(workbenchMock.selectView).not.toHaveBeenCalled()

    let finishRefresh!: () => void
    let refreshedSheet: string | undefined
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => {
      refreshedSheet = workbenchMock.activeSheetId.value
      finishRefresh = resolve
    }))
    finishCreate()
    await flushUi()
    expect(showSuccessSpy).toHaveBeenCalledWith(manualRowLabel('toast.created', true), undefined)
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(refreshedSheet).toBe('sheet_wb')
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledOnce()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(nextContext)
    expect(showSuccessSpy.mock.invocationCallOrder[0]).toBeLessThan(workbenchMock.syncExternalContext.mock.invocationCallOrder[0])
    expect(host.getEmbedHostState()).toMatchObject({ busy: false, pendingContext: null, currentContext: nextContext })
    expect(dialog()).toBeNull()
    finishRefresh()
    await flushUi()
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
  })

  it.each(['before', 'after'] as const)('opens the created row on the source sheet when deferred navigation fails %s the refresh', async (timing) => {
    const record = { id: 'rec_wb_new', version: 1, data: {} }
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record }) }))
    let failSwitch!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      failSwitch = () => resolve(false)
    }))
    expect(await workbenchRef.value!.requestExternalContextSync(nextContext)).toMatchObject({ status: 'deferred' })
    let finishRefresh!: () => void
    gridMock.loadViewData.mockImplementationOnce(() => new Promise<void>(resolve => { finishRefresh = resolve }))
    workbenchMock.client.getRecord.mockResolvedValueOnce({ record, rowActions: MANUAL_ACTIONS })
    finishCreate()
    await flushUi()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(nextContext)
    expect(workbenchRef.value!.getEmbedHostState()).toMatchObject({ busy: false, pendingContext: null })
    expect(finishRefresh).toBeTypeOf('function')
    if (timing === 'before') failSwitch()
    finishRefresh()
    await flushUi()
    if (timing === 'after') {
      expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
      failSwitch()
      await flushUi()
    }
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith(record.id, expect.objectContaining({ sheetId: 'sheet_wb', viewId: 'view_wb' }))
    expect(captured.MetaRecordInspector!.record).toMatchObject(record)
  })

  it('keeps the rejected save editable in its original sheet until the user dismisses it', async () => {
    let rejectCreate!: (reason: Error) => void
    await submitPrefilledRow(new Promise((_resolve, reject) => { rejectCreate = reject }))
    const host = workbenchRef.value!
    expect(await host.requestExternalContextSync(nextContext)).toMatchObject({ status: 'deferred', reason: 'busy' })
    rejectCreate(Object.assign(new Error('Record validation failed'), { status: 422, fieldErrors: { [F.total]: 'Invalid quantity' } }))
    await flushUi()
    expect(host.getEmbedHostState()).toMatchObject({ busy: false, hasUnsavedDrafts: true, pendingContext: nextContext })
    expect(workbenchMock.syncExternalContext).not.toHaveBeenCalled()
    expect(dialog()?.querySelector('[data-testid="manual-row-dialog-error"]')?.textContent).toBe('Record validation failed')
    expect(dialog()?.querySelector(`[data-manual-row-field-error="${F.total}"]`)?.textContent).toBe('Invalid quantity')
    expect(input(F.name)?.value).toBe('Synthetic source')
    expect(submit()?.disabled).toBe(false)
    dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushUi()
    expect(dialog()).toBeNull()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledOnce()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(nextContext)
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
  })

  it.each(['success', 'failure', 'before bell response'])('keeps the newer bell selection after late deferred route %s', async (outcome) => {
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record: null }) }))
    workbenchMock.syncExternalContext.mockImplementationOnce(async () => {
      workbenchMock.activeSheetId.value = nextContext.sheetId
      workbenchMock.activeViewId.value = nextContext.viewId
      return true
    })
    const client = workbenchMock.client
    const result = (id: string) => ({ record: { id, version: 1, data: {} } })
    let finishRoute!: () => void
    let finishBell!: () => void
    client.getRecord.mockReturnValueOnce(new Promise((resolve, reject) => {
      finishRoute = () => outcome === 'failure' ? reject(new Error('stale')) : resolve(result('rec_route'))
    })).mockReturnValueOnce(new Promise(resolve => {
      finishBell = () => resolve(result('rec_bell'))
    }))
    routeProps.value = { ...nextContext, recordId: 'rec_route' }
    await flushUi()
    expect(workbenchRef.value!.getEmbedHostState().pendingContext).toMatchObject(nextContext)
    expect(client.getRecord).not.toHaveBeenCalled()
    finishCreate()
    await flushUi()
    const destination = { sheetId: nextContext.sheetId, viewId: nextContext.viewId }
    expect(client.getRecord.mock.calls).toEqual([['rec_route', destination]])
    client.getRecordSubscriptionUnreadCount = vi.fn().mockResolvedValue(0)
    client.listRecordSubscriptionNotifications = vi.fn().mockResolvedValue([{
      id: 'notification', sheetId: nextContext.sheetId, recordId: 'rec_bell', userId: 'synthetic',
      eventType: 'notification.sent', actorId: null, revisionId: null, commentId: null, message: 'Reminder',
      createdAt: '2026-06-16T00:00:00Z', readAt: '2026-06-16T00:01:00Z',
    }])
    await openBellItem()
    expect(client.getRecord.mock.calls).toEqual([['rec_route', destination], ['rec_bell', destination]])
    const previousRecord = captured.MetaRecordInspector?.record
    showErrorSpy.mockClear()
    if (outcome === 'before bell response') {
      finishRoute()
      await flushUi()
      expect(captured.MetaRecordInspector?.record).toEqual(previousRecord)
      finishBell()
    } else {
      finishBell()
      await flushUi()
      expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_bell' })
      finishRoute()
    }
    await flushUi()
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_bell' })
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it.each(['updated anchor', 'repeated request'] as const)('resolves the route record only in the deferred destination after %s', async (change) => {
    let finishCreate!: () => void
    await submitPrefilledRow(new Promise(resolve => { finishCreate = () => resolve({ record: null }) }))
    let finishSwitch!: () => void
    workbenchMock.syncExternalContext.mockImplementationOnce(() => new Promise(resolve => {
      finishSwitch = () => {
        workbenchMock.activeSheetId.value = nextContext.sheetId
        workbenchMock.activeViewId.value = nextContext.viewId
        resolve(true)
      }
    }))
    workbenchMock.client.getRecord.mockImplementation(async (id: string) => ({ record: { id, version: 1, data: {} } }))
    routeProps.value = { ...nextContext, recordId: 'rec_destination' }
    await flushUi()
    expect(workbenchRef.value!.getEmbedHostState().pendingContext).toMatchObject(nextContext)
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    if (change === 'repeated request') {
      expect(await workbenchRef.value!.requestExternalContextSync(nextContext))
        .toMatchObject({ status: 'deferred', reason: 'busy' })
    }

    finishCreate()
    await flushUi()
    expect(workbenchMock.syncExternalContext).toHaveBeenCalledWith(nextContext)
    let expectedRecordId = 'rec_destination'
    if (change === 'updated anchor') {
      expectedRecordId = 'rec_latest'
      routeProps.value = { ...nextContext, recordId: expectedRecordId }
      await flushUi()
    }
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    finishSwitch()
    await flushUi()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledOnce()
    expect(workbenchMock.client.getRecord).toHaveBeenCalledWith(expectedRecordId, { sheetId: nextContext.sheetId, viewId: nextContext.viewId })
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: expectedRecordId })
  })

  it.each(['cancel', 'sheet change'])('discards an in-flight prefill after %s', async (change) => {
    let resolvePreview!: () => void
    workbenchMock.client.getManualRowCopyPreview.mockReturnValueOnce(new Promise(resolve => {
      resolvePreview = () => resolve({ data: { [F.name]: 'Stale source' } })
    }))
    const load = prefill('rec_wb_plm')
    await flushUi()
    expect(status()).toContain('正在读取')
    expect(document.activeElement).toBe(dialog())
    expect(input(F.name)?.disabled).toBe(true)
    expect(submit()?.disabled).toBe(true)
    if (change === 'cancel') dialog()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    else workbenchMock.activeSheetId.value = 'other-sheet'
    await flushUi()
    expect(dialog()).toBeNull()

    resolvePreview()
    await load
    await flushUi()
    expect(dialog()).toBeNull()
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
  })

  it('keeps focus off the old grid trigger after the selected row changes within the same view', async () => {
    const trigger = document.createElement('button')
    container!.appendChild(trigger)
    trigger.focus()
    workbenchMock.client.getManualRowCopyPreview.mockResolvedValue({ data: {} })
    await prefill('rec_wb_plm')
    await flushUi()
    expect(document.activeElement).toBe(dialog())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushUi()
    expect(dialog()).toBeNull()
    expect(document.activeElement).not.toBe(trigger)
  })
})

describe('W-09 the grid\'s route resolver and props', () => {
  it('a fillable column of a manual row → manual-fields (名称 / 总用量 required); a PLM row, 备注 or 唯一键 → /patch', async () => {
    await mount('grid', withBlock())
    const resolve = capturedGridOptions!.resolveManualCellWrite!
    expect(resolve('rec_wb_manual', F.spec)).toEqual({ required: false })
    expect(resolve('rec_wb_manual', F.name)).toEqual({ required: true })
    expect(resolve('rec_wb_manual', F.total)).toEqual({ required: true })
    expect(resolve('rec_wb_plm', F.spec)).toBeNull()
    expect(resolve('rec_wb_manual', F.notes)).toBeNull()
    expect(resolve('rec_wb_manual', F.key)).toBeNull()
    expect(captured.MetaGridTable!['manual-row-record-ids']).toEqual(['rec_wb_manual'])
    expect(captured.MetaGridTable!['manual-row-field-ids']).toEqual([F.code, F.name, F.spec, F.raw, F.total])
  })

  it.each([
    [{ state: 'disabled' }, true],
    [{ state: 'unavailable', reason: 'project_archived' }, true],
    [{ state: 'unavailable', reason: 'project_sheets_off' }, true],
    [{ state: 'unavailable', reason: 'lock_missing' }, false],
    [{ state: 'unavailable', reason: 'contract_mismatch' }, false],
    [{ state: 'unavailable', reason: 'registry_unreadable' }, false],
  ])('%j: editing manual rows stays %s', async (partial, editable) => {
    await mount('grid', withBlock({ ...BLOCK, ...partial }))
    expect(capturedGridOptions!.resolveManualCellWrite!('rec_wb_manual', F.spec) !== null).toBe(editable)
    expect((captured.MetaGridTable!['manual-row-record-ids'] as string[]).length > 0).toBe(editable)
  })
})

describe('W-10 the drawer on a manual row', () => {
  it('lifts the fillable columns\' read-only (and only those) for the selected manual row; a PLM row keeps every lock', async () => {
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    await flushUi()
    const lifted = captured.MetaRecordInspector!['field-permissions'] as Record<string, { readOnly: boolean }>
    for (const id of [F.code, F.name, F.spec, F.raw, F.total]) expect(lifted[id].readOnly, id).toBe(false)
    expect(lifted[F.key].readOnly).toBe(true)
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    const plain = captured.MetaRecordInspector!['field-permissions'] as Record<string, { readOnly: boolean }>
    expect(plain[F.spec].readOnly).toBe(true)
  })

  it('on the page, two saves both go to the grid at once, on the row\'s version; the grid sends them one at a time (ADR §3.4)', async () => {
    // The grid's `patchCell` sends a record's writes one at a time, the second with the version the first returned
    // (multitable-grid-manual-rows.spec.ts R-07 and W-10R below, on the real composable). The drawer does not hold the
    // second back, so a later grid edit of the cell cannot go out before it.
    await mount('grid', withBlock())
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    await flushUi()
    let releaseFirst: () => void = () => {}
    const calls: unknown[][] = []
    gridMock.patchCell.mockImplementation(async (...args: unknown[]) => {
      calls.push(args)
      if (calls.length === 1) await new Promise<void>((resolve) => { releaseFirst = resolve })
      return null
    })
    const onPatch = captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown) => Promise<void>
    const first = onPatch(F.spec, 'SPEC-B')
    const second = onPatch(F.notes, 'note')
    await flushUi()
    expect(calls).toEqual([['rec_wb_manual', F.spec, 'SPEC-B', 3, ROW_SAVE], ['rec_wb_manual', F.notes, 'note', 3, ROW_SAVE]])
    releaseFirst()
    await first
    await second
  })

  it('an ordinary row\'s drawer saves are not chained (unchanged)', async () => {
    await mount('grid', { ...WRITER_CAPS })
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    const onPatch = captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown) => Promise<void>
    await onPatch(F.notes, 'note')
    expect(gridMock.patchCell).toHaveBeenCalledWith('rec_wb_plm', F.notes, 'note', 5, ROW_SAVE)
  })

  // A drawer write that names its record (an attachment write that ended after the drawer moved on) takes that
  // record's route: the manual row's one-at-a-time route, or a PLM row's plain /patch, whichever row is shown.
  async function selectThen(first: string, second: string): Promise<(fieldId: string, value: unknown, recordId?: string) => Promise<void>> {
    await mount('grid', withBlock())
    const select = captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>
    await select(first)
    await flushUi()
    await select(second)
    await flushUi()
    expect((captured.MetaRecordInspector!.record as { id: string } | null)?.id).toBe(second)
    return captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown, recordId?: string) => Promise<void>
  }

  it('the manual row\'s named write after a move to the PLM row goes to the manual row, at its version (the grid picks its route)', async () => {
    const onPatch = await selectThen('rec_wb_manual', 'rec_wb_plm')
    await onPatch(F.notes, 'late', 'rec_wb_manual')
    expect(gridMock.patchCell.mock.calls).toEqual([['rec_wb_manual', F.notes, 'late', 3, ROW_SAVE]])
  })

  it('the reverse: the PLM row\'s named write while the manual row is shown is a plain /patch call for the PLM row', async () => {
    const onPatch = await selectThen('rec_wb_plm', 'rec_wb_manual')
    await onPatch(F.notes, 'late', 'rec_wb_plm')
    expect(gridMock.patchCell.mock.calls).toEqual([['rec_wb_plm', F.notes, 'late', 5, ROW_SAVE]])
  })

  // The drawer can hold a copy of a manual row (`deepLinkedRecord`): after a realtime merge of a row on the page, or for
  // a new row that is not on the loaded page (ADR §8 B3.3: 新增人工补充行 opens it through `getRecord`). On the page the
  // drawer shows the grid's row and the grid chains its saves; off the page the drawer shows the copy, which the grid
  // never chains, so the drawer's own rule above holds there. Either way two quick saves (two ArrowUp presses on 总用量,
  // or ADR §3.4's two steps) both store, the second with the version the first returned.
  describe('a manual row with a copy (a realtime merge on the page, or a new row off the page)', () => {
    /** The grid's `patchCell` and the server, by the real `patchCell`'s rule: a record's writes go one at a time, the
     *  version chained only for a record on the page, and its row shows the value at once; the server takes a write
     *  only at its current version and moves it one on, and `onCommitted` gets the new version. `overlapped` says, per
     *  call, whether an earlier call of the record was still unanswered (false: the drawer held it back). */
    function strictServer(versions: Record<string, number>) {
      const stored: Record<string, Record<string, unknown>> = {}
      const sent: Array<[string, unknown, number]> = []
      const overlapped: boolean[] = []
      let outstanding = 0
      const advanced = new Map<string, number>()
      const tails = new Map<string, Promise<unknown>>()
      gridMock.patchCell.mockImplementation((recordId: string, fieldId: string, value: unknown, version: number, options?: { onCommitted?: (v: number) => void }) => {
        const inPage = gridMock.rows.value.some((r: { id: string }) => r.id === recordId)
        overlapped.push(outstanding > 0)
        outstanding += 1
        const shownRow = gridMock.rows.value.find((r: { id: string }) => r.id === recordId)
        if (shownRow) shownRow.data[fieldId] = value
        const run = (tails.get(recordId) ?? Promise.resolve()).then(async () => {
          let expected = version
          if (inPage) {
            for (let next = advanced.get(`${recordId}@${expected}`); next !== undefined; next = advanced.get(`${recordId}@${expected}`)) expected = next
          }
          sent.push([fieldId, value, expected])
          await new Promise((resolve) => setTimeout(resolve, 0))
          outstanding -= 1
          if (expected !== versions[recordId]) {
            return { recordId, fieldId, attemptedValue: value, status: 409, code: 'VERSION_CONFLICT', message: 'Changed elsewhere' }
          }
          versions[recordId] += 1
          advanced.set(`${recordId}@${expected}`, versions[recordId])
          ;(stored[recordId] ??= {})[fieldId] = value
          const row = gridMock.rows.value.find((r: { id: string }) => r.id === recordId)
          if (row) row.version = versions[recordId]
          options?.onCommitted?.(versions[recordId])
          return null
        })
        tails.set(recordId, run.then(() => undefined, () => undefined))
        return run
      })
      return { stored, sent, overlapped }
    }
    async function settle(): Promise<void> {
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
      await flushUi()
    }
    const shownRecord = () => captured.MetaRecordInspector!.record as { id: string; version: number; data: Record<string, unknown> }
    const onPatch = () => captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown) => Promise<void>

    async function mergedCopyOfManualRow(): Promise<void> {
      await mount('grid', withBlock())
      await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
      await flushUi()
      gridMock.mergeRemoteRecord = vi.fn(() => true)
      workbenchMock.client.getRecord.mockResolvedValue({
        record: { id: 'rec_wb_manual', version: 3, data: { ...ROWS()[0].data, [F.total]: 5 } }, rowActions: MANUAL_ACTIONS,
        linkSummaries: {}, attachmentSummaries: {}, fieldPermissions: {}, viewPermissions: {},
        commentsScope: { targetType: 'meta_record', targetId: 'rec_wb_manual', containerType: 'meta_sheet', containerId: 'sheet_wb' },
      })
      const realtime = vi.mocked(useMultitableSheetRealtime).mock.calls.at(-1)![0] as unknown as { mergeRemoteRecord: (id: string) => Promise<boolean> }
      await realtime.mergeRemoteRecord('rec_wb_manual')
      await flushUi()
      const row = gridMock.rows.value.find((r: { id: string }) => r.id === 'rec_wb_manual')
      expect(shownRecord()).toBe(row) // the grid's row, though the drawer holds a copy
    }

    async function newManualRowOffThePage(): Promise<void> {
      useLocale().setLocale('zh-CN')
      await mount('grid', withBlock())
      await openFromToolbarEntry()
      workbenchMock.client.createManualRow.mockResolvedValue({ record: { id: 'rec_wb_new', version: 1, data: {} } })
      workbenchMock.client.getRecord.mockResolvedValue({
        record: { id: 'rec_wb_new', version: 1, data: { [F.name]: 'Synthetic manual part', [F.total]: 5 } }, rowActions: MANUAL_ACTIONS,
      })
      const input = (fieldId: string) => document.body.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)
      for (const [fieldId, value] of [[F.name, 'Synthetic manual part'], [F.total, '5']] as const) {
        input(fieldId)!.value = value
        input(fieldId)!.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await flushUi()
      document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!.click()
      await flushUi(10)
      expect(gridMock.rows.value.some((r: { id: string }) => r.id === 'rec_wb_new')).toBe(false)
      expect(shownRecord().id).toBe('rec_wb_new')
    }

    it('after a realtime merge of a row on the page: two quick saves of 总用量 (5 → 6 → 7) go to the grid at once and store 7, the second sent with the version the first returned', async () => {
      await mergedCopyOfManualRow()
      const { stored, sent, overlapped } = strictServer({ rec_wb_manual: 3 })
      await Promise.all([onPatch()(F.total, 6), onPatch()(F.total, 7)])
      await settle()
      expect(overlapped).toEqual([false, true])
      expect(sent).toEqual([[F.total, 6, 3], [F.total, 7, 4]])
      expect(stored.rec_wb_manual).toEqual({ [F.total]: 7 })
      expect(shownRecord()).toMatchObject({ version: 5, data: { [F.total]: 7 } })
      expect(showErrorSpy).not.toHaveBeenCalled()
    })

    it('after a realtime merge of a row on the page: ADR §3.4\'s two steps (规格 by the manual route, then 备注 by /patch) both store', async () => {
      await mergedCopyOfManualRow()
      const { stored, sent } = strictServer({ rec_wb_manual: 3 })
      await Promise.all([onPatch()(F.spec, 'SPEC-B'), onPatch()(F.notes, 'note')])
      await settle()
      expect(sent).toEqual([[F.spec, 'SPEC-B', 3], [F.notes, 'note', 4]])
      expect(stored.rec_wb_manual).toEqual({ [F.spec]: 'SPEC-B', [F.notes]: 'note' })
      expect(shownRecord()).toMatchObject({ version: 5, data: { [F.spec]: 'SPEC-B', [F.notes]: 'note' } })
      expect(showErrorSpy).not.toHaveBeenCalled()
    })

    it('a new row opened off the page (ADR §8 B3.3): two quick saves of 总用量 (5 → 6 → 7) store 7, the second held by the drawer and sent with the version the first returned', async () => {
      await newManualRowOffThePage()
      const { stored, sent, overlapped } = strictServer({ rec_wb_new: 1 })
      await Promise.all([onPatch()(F.total, 6), onPatch()(F.total, 7)])
      await settle()
      expect(overlapped).toEqual([false, false])
      expect(sent).toEqual([[F.total, 6, 1], [F.total, 7, 2]])
      expect(stored.rec_wb_new).toEqual({ [F.total]: 7 })
      expect(shownRecord()).toMatchObject({ version: 3, data: { [F.total]: 7 } })
      expect(showErrorSpy).not.toHaveBeenCalled()
    })

    it('on the page a save is the grid row\'s (chained by the grid), also after a realtime merge; off the page it is the copy\'s, sent as given', async () => {
      await mergedCopyOfManualRow()
      await onPatch()(F.total, 6)
      // The version returned is asked for, for the copy the drawer holds.
      expect(gridMock.patchCell.mock.calls).toEqual([['rec_wb_manual', F.total, 6, 3, ROW_SAVE]])
      gridMock.patchCell.mockClear()
      unmount()
      await newManualRowOffThePage()
      await onPatch()(F.total, 6)
      // With the value the copy held: the grid has no row to undo the save to.
      expect(gridMock.patchCell.mock.calls).toEqual([['rec_wb_new', F.total, 6, 1, { ...COPY_SAVE, previousValue: 5 }]])
    })

    it('a new row opened off the page: ADR §3.4\'s two steps (规格, then 备注) both store', async () => {
      await newManualRowOffThePage()
      const { stored, sent } = strictServer({ rec_wb_new: 1 })
      await Promise.all([onPatch()(F.spec, 'SPEC-B'), onPatch()(F.notes, 'note')])
      await settle()
      expect(sent).toEqual([[F.spec, 'SPEC-B', 1], [F.notes, 'note', 2]])
      expect(stored.rec_wb_new).toEqual({ [F.spec]: 'SPEC-B', [F.notes]: 'note' })
      expect(shownRecord()).toMatchObject({ version: 3, data: { [F.spec]: 'SPEC-B', [F.notes]: 'note' } })
      expect(showErrorSpy).not.toHaveBeenCalled()
    })
  })
})

// ── W-10R the drawer on the REAL grid composable ──────────────────────────────────────────────────────────────────────
// The workbench as in W-10, with the real `useMultitableGrid` on a stand-in server that checks every write against the
// record's version, moves it one on, and answers only when told. So the drawer's own one-at-a-time rule (a copy off the
// page) and the grid's per-record queue (`patchCell`) meet for real.

const sessionKeys = ['auth_token', 'jwt', 'devToken', 'tenantId', 'workspaceId', EXPLICIT_SESSION_ORG_KEY]
function setGridSession(account: string, serial = 1) {
  localStorage.setItem('auth_token', `test.${btoa(JSON.stringify({ sub: account, serial }))}.test`)
}
function currentAccount(): string {
  return String(JSON.parse(atob(localStorage.getItem('auth_token')!.split('.')[1])).sub)
}
const PARENT = { code: 'fld_wb_pcode', name: 'fld_wb_pname' }
const PARENT_FIELDS = [
  ...FIELDS,
  { id: PARENT.code, name: 'Parent code', type: 'string', property: { ...LOCK } },
  { id: PARENT.name, name: 'Parent name', type: 'string', property: { ...LOCK } },
]
const PARENT_BLOCK = { ...BLOCK, parentFieldIds: { ...PARENT }, componentCodeFieldId: F.code }

type SentWrite = { route: 'manual' | 'patch'; recordId: string; fieldId: string; value: unknown; at: number; outcome?: string; sentAs: string }

function versionCheckingServer(records: Array<{ id: string; version: number; data: Record<string, unknown> }>, page: string[], manual: string[]) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  const stored = new Map(records.map((r) => [r.id, { version: r.version, data: { ...r.data } }]))
  const state = { page: [...page], manual: [...manual], holdViews: false, fields: FIELDS, viewLoadsAs: [] as string[], personSummaries: {} as Record<string, unknown> }
  const heldViews: Array<() => void> = []
  const sent: SentWrite[] = []
  const waiting: Array<{ compute: () => Response; resolve: (response: Response) => void }> = []
  const held: Array<() => void> = []
  const fetchFn = vi.fn((input: string, init?: RequestInit) => {
    const method = String(init?.method ?? 'GET')
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const manualMatch = /\/api\/multitable\/records\/([^/]+)\/manual-fields$/.exec(input)
    if ((manualMatch && method === 'PATCH') || (input.startsWith('/api/multitable/patch') && method === 'POST')) {
      const change = manualMatch
        ? { recordId: decodeURIComponent(manualMatch[1]), fieldId: Object.keys(body.data)[0], value: Object.values(body.data)[0], expectedVersion: body.expectedVersion as number }
        : body.changes[0] as { recordId: string; fieldId: string; value: unknown; expectedVersion: number }
      const entry: SentWrite = { route: manualMatch ? 'manual' : 'patch', recordId: change.recordId, fieldId: change.fieldId, value: change.value, at: change.expectedVersion, sentAs: currentAccount() }
      sent.push(entry)
      return new Promise<Response>((resolve) => {
        waiting.push({
          resolve,
          compute: () => {
            const record = stored.get(change.recordId)!
            if (record.version !== change.expectedVersion) {
              entry.outcome = 'VERSION_CONFLICT'
              return json({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'Changed elsewhere', serverVersion: record.version } }, 409)
            }
            record.version += 1
            record.data[change.fieldId] = change.value
            entry.outcome = `stored v${record.version}`
            return json({ ok: true, data: { updated: [{ recordId: change.recordId, version: record.version }] } })
          },
        })
      })
    }
    if (input.startsWith('/api/multitable/view?') && method === 'GET') {
      state.viewLoadsAs.push(currentAccount())
      const rows = state.page.filter((id) => stored.has(id)).map((id) => ({ id, version: stored.get(id)!.version, data: { ...stored.get(id)!.data } }))
      const overrides = Object.fromEntries(state.manual.filter((id) => state.page.includes(id)).map((id) => [id, MANUAL_ACTIONS]))
      const viewBody = { ok: true, data: {
        fields: state.fields, rows, personSummaries: state.personSummaries, page: { offset: 0, limit: 50, total: rows.length, hasMore: false },
        meta: { permissions: { fieldPermissions: PERMS, rowActions: { canEdit: true, canDelete: true, canComment: true }, rowActionOverrides: overrides } },
      } }
      if (state.holdViews) return new Promise<Response>((resolve) => { heldViews.push(() => resolve(json(viewBody))) })
      return Promise.resolve(json(viewBody))
    }
    return Promise.resolve(json({ ok: true, data: {} }))
  })
  async function tick() {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    await flushUi()
  }
  return {
    stored, state, sent, fetchFn, tick,
    async releaseViews() {
      state.holdViews = false
      while (heldViews.length) heldViews.shift()!()
      await tick()
    },
    async answerAll() {
      await tick()
      while (waiting.length) {
        const w = waiting.shift()!
        w.resolve(w.compute())
        await tick()
      }
    },
    /** Store the oldest write now; its answer is on the way until `release`. */
    store() {
      const w = waiting.shift()!
      const response = w.compute()
      held.push(() => w.resolve(response))
    },
    async release() {
      held.shift()!()
      await tick()
    },
  }
}

describe('W-10R the drawer on the REAL grid composable (a stand-in server checks each write\'s version)', () => {
  let previousSession: Array<string | null>
  let server: ReturnType<typeof versionCheckingServer>
  const records = () => [
    { id: 'rec_wb_manual', version: 3, data: { [F.name]: 'Synthetic part', [F.spec]: 'SPEC-A', [F.notes]: '', [F.total]: 5 } },
    { id: 'rec_wb_plm', version: 5, data: { [F.name]: 'PLM part', [F.spec]: 'SPEC-P', [F.notes]: '' } },
    { id: 'rec_wb_new', version: 1, data: { [F.name]: 'Synthetic manual part', [F.total]: 5 } },
    { id: 'rec_wb_far', version: 8, data: { [F.name]: 'Far PLM part', [F.notes]: '', [F.code]: ['att_1', 'att_2'] } },
  ]
  const row = (id: string) => realGrid.rows.value.find((r: { id: string }) => r.id === id) as { id: string; version: number; data: Record<string, unknown> } | undefined
  const shown = () => captured.MetaRecordInspector?.record as { id: string; version: number; data: Record<string, unknown> } | null | undefined
  const onPatch = () => captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown) => Promise<void>
  const gridEdit = (recordId: string, fieldId: string, value: unknown) => (
    (captured.MetaGridTable!.onPatchCell as (recordId: string, fieldId: string, value: unknown, version: number) => Promise<void>)(recordId, fieldId, value, row(recordId)!.version)
  )
  const realtime = () => vi.mocked(useMultitableSheetRealtime).mock.calls.at(-1)![0] as unknown as {
    mergeRemoteRecord: (id: string) => Promise<boolean>
    reloadCurrentSheetPage: () => Promise<void>
    reloadSelectedRecordContext: (id: string) => Promise<void>
  }
  const writes = () => server.sent.map((e) => [e.fieldId, e.value, e.at, e.outcome])
  const step = () => flushUi(3)

  beforeEach(() => {
    previousSession = sessionKeys.map((key) => localStorage.getItem(key))
    sessionKeys.forEach((key) => localStorage.removeItem(key))
    setGridSession('account-a')
    server = versionCheckingServer(records(), ['rec_wb_manual', 'rec_wb_plm'], ['rec_wb_manual', 'rec_wb_new'])
    realGridClient = new MultitableApiClient({ fetchFn: server.fetchFn as unknown as typeof fetch })
    realGrid = null
  })
  afterEach(() => {
    realGridClient = null; realGrid = null
    sessionKeys.forEach((key, index) => {
      const value = previousSession[index]
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    })
  })

  function getRecordFromServer() {
    workbenchMock.client.getRecord.mockImplementation(async (recordId: string) => {
      const record = server.stored.get(recordId)!
      return {
        record: { id: recordId, version: record.version, data: { ...record.data } },
        rowActions: server.state.manual.includes(recordId) ? MANUAL_ACTIONS : { canEdit: true, canDelete: true, canComment: true },
        linkSummaries: {}, attachmentSummaries: {}, fieldPermissions: {}, viewPermissions: {},
        commentsScope: { targetType: 'meta_record', targetId: recordId, containerType: 'meta_sheet', containerId: 'sheet_wb' },
      }
    })
  }
  async function mountReal(block: Record<string, unknown> = BLOCK): Promise<void> {
    await mount('grid', withBlock(block))
    await vi.waitFor(() => expect(realGrid.rows.value).toHaveLength(2))
    await flushUi()
    getRecordFromServer()
  }
  async function onTheRow(id = 'rec_wb_manual'): Promise<void> {
    await mountReal()
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)(id)
    await flushUi()
    expect(shown()).toBe(row(id))
  }
  async function afterMerge(id = 'rec_wb_manual'): Promise<void> {
    await onTheRow(id)
    await realtime().mergeRemoteRecord(id)
    await flushUi()
    expect(shown()).toBe(row(id))
  }
  /** 新增人工补充行 whose new row is not on the loaded page: opened through getRecord (ADR §8 B3.3). */
  async function newRowOffThePage(): Promise<void> {
    useLocale().setLocale('zh-CN')
    await mountReal()
    await openFromToolbarEntry()
    workbenchMock.client.createManualRow.mockResolvedValue({ record: { id: 'rec_wb_new', version: 1, data: {} } })
    const input = (fieldId: string) => document.body.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)
    for (const [fieldId, value] of [[F.name, 'Synthetic manual part'], [F.total, '5']] as const) {
      input(fieldId)!.value = value
      input(fieldId)!.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
    document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!.click()
    await server.tick()
    await flushUi(10)
    expect(row('rec_wb_new')).toBeUndefined()
    expect(shown()!.id).toBe('rec_wb_new')
  }
  /** The record opened by its link at mount, the page's rows held back until the drawer shows it. */
  async function openedByLinkBeforeTheRows(recordId: string): Promise<void> {
    server.state.holdViews = true
    workbenchMock = createWorkbenchMock('grid', withBlock())
    getRecordFromServer()
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component, { recordId }) } })
    app = createApp(Host)
    app.mount(container!)
    await server.tick()
    await flushUi(10)
    expect(workbenchMock.client.getRecord).toHaveBeenCalled()
    await server.releaseViews()
    await vi.waitFor(() => expect(realGrid.rows.value).toHaveLength(2))
    await flushUi(10)
    expect(shown()).toBe(row(recordId))
  }

  it('a held drawer save is sent only as the account that made it', async () => {
    await newRowOffThePage()
    const first = onPatch()(F.total, 6)
    await step()
    const second = onPatch()(F.total, 7)
    await step()
    expect(server.sent).toHaveLength(1)
    setGridSession('account-b')
    await realtime().reloadCurrentSheetPage()
    await server.answerAll()
    await Promise.all([first, second])
    expect(server.state.viewLoadsAs.at(-1)).toBe('account-b')
    expect(server.sent.map((entry) => [entry.value, entry.sentAs])).toEqual([[6, 'account-a']])
    expect(server.stored.get('rec_wb_new')!.data[F.total]).toBe(6)
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', true))
  })

  it.each(['without', 'with'])('held drawer saves keep their order after a same-account reload %s a token refresh', async (refresh) => {
    await newRowOffThePage()
    const first = onPatch()(F.total, 6)
    await step()
    const second = onPatch()(F.total, 7)
    await step()
    if (refresh === 'with') setGridSession('account-a', 2)
    await realtime().reloadCurrentSheetPage()
    await server.answerAll()
    await Promise.all([first, second])
    expect(writes()).toEqual([[F.total, 6, 1, 'stored v2'], [F.total, 7, 2, 'stored v3']])
    expect(server.sent.map((entry) => entry.sentAs)).toEqual(['account-a', 'account-a'])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a held drawer save is refused after an account switch without a reload', async () => {
    await newRowOffThePage()
    const first = onPatch()(F.total, 6)
    await step()
    const second = onPatch()(F.total, 7)
    await step()
    setGridSession('account-b')
    await server.answerAll()
    await Promise.all([first, second])
    expect(server.sent.map((entry) => [entry.value, entry.sentAs])).toEqual([[6, 'account-a']])
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', true))
  })

  it.each([
    ['rec_wb_manual', F.total, 6, 7],
    ['rec_wb_plm', F.notes, 'a-title-1', 'a-title-2'],
  ] as Array<[string, string, unknown, unknown]>)('a queued drawer save of %s is refused after another account reloads the page', async (recordId, fieldId, firstValue, secondValue) => {
    await onTheRow(recordId)
    const first = onPatch()(fieldId, firstValue)
    await step()
    const second = onPatch()(fieldId, secondValue)
    await step()
    setGridSession('account-b')
    await realtime().reloadCurrentSheetPage()
    await server.answerAll()
    await Promise.all([first, second])
    expect(server.sent.map((entry) => [entry.value, entry.sentAs])).toEqual([[firstValue, 'account-a']])
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
  })

  async function onParentRow(): Promise<void> {
    server.state.fields = PARENT_FIELDS
    Object.assign(server.stored.get('rec_wb_manual')!.data, {
      [F.code]: 'PART-A', [PARENT.code]: 'PARENT-A', [PARENT.name]: 'Parent A',
    })
    await mountReal(PARENT_BLOCK)
    workbenchMock.fields.value = PARENT_FIELDS
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    await flushUi()
  }

  it.each(['drawer', 'grid', 'bulk'])('a %s edit cannot start a dependency check on rows of another organization', async (source) => {
    await onParentRow()
    localStorage.setItem('tenantId', 'org-b')
    if (source === 'drawer') await onPatch()(F.code, 'PART-B')
    else if (source === 'grid') await gridEdit('rec_wb_manual', F.code, 'PART-B')
    else await (captured.MetaGridTable!.onBulkDelete as (ids: string[]) => Promise<void>)(['rec_wb_manual'])
    expect(workbenchMock.client.countManualRowParentDependents).not.toHaveBeenCalled()
    expect(server.sent).toEqual([])
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
  })

  it('keeps the editor on token renewal and remounts it when the same rows move to another organization', async () => {
    await onTheRow()
    const table = captured.MetaGridTable
    setGridSession('account-a', 2)
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(captured.MetaGridTable).toBe(table)
    localStorage.setItem('tenantId', 'org-b')
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(captured.MetaGridTable).not.toBe(table)
    expect(shown() == null).toBe(true)
  })

  it.each(['drawer', 'grid'])('a %s code edit keeps its account while the dependent confirmation is open', async (source) => {
    await onParentRow()
    let resolveCount!: (value: { count: number }) => void
    workbenchMock.client.countManualRowParentDependents.mockReturnValue(new Promise((resolve) => { resolveCount = resolve }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const save = source === 'drawer' ? onPatch()(F.code, 'PART-B') : gridEdit('rec_wb_manual', F.code, 'PART-B')
    expect(workbenchMock.client.countManualRowParentDependents).toHaveBeenCalledWith('rec_wb_manual')
    setGridSession('account-b')
    await realtime().reloadCurrentSheetPage()
    resolveCount({ count: 2 })
    await server.answerAll()
    await save
    expect(server.sent).toHaveLength(0)
    expect(row('rec_wb_manual')!.data[F.code]).toBe('PART-A')
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
  })

  it.each(['single', 'bulk'])('a %s delete keeps its account while the dependent confirmation is open', async (source) => {
    await onParentRow()
    let resolveCount!: (value: { count: number }) => void
    workbenchMock.client.countManualRowParentDependents.mockReturnValue(new Promise((resolve) => { resolveCount = resolve }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const deletion = source === 'single'
      ? (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
      : (captured.MetaGridTable!.onBulkDelete as (ids: string[]) => Promise<void>)(['rec_wb_manual'])
    expect(workbenchMock.client.countManualRowParentDependents).toHaveBeenCalledWith('rec_wb_manual')
    setGridSession('account-b')
    await realtime().reloadCurrentSheetPage()
    resolveCount({ count: 2 })
    await deletion
    expect(server.fetchFn.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0)
    expect(row('rec_wb_manual')).toBeDefined()
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
  })

  const deletes = () => server.fetchFn.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url)

  it.each([
    ['single', 'a page read'], ['single', 'a realtime merge'],
    ['bulk', 'a page read'], ['bulk', 'a realtime merge'], ['bulk', 'a move to another sheet'],
  ])('a %s delete goes with the version seen before the dependents question, also after %s', async (source, meanwhile) => {
    await onParentRow()
    let resolveCount!: (value: { count: number }) => void
    workbenchMock.client.countManualRowParentDependents.mockReturnValue(new Promise((resolve) => { resolveCount = resolve }))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const deletion = source === 'single'
      ? (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
      : (captured.MetaGridTable!.onBulkDelete as (ids: string[]) => Promise<void>)(['rec_wb_manual', 'rec_wb_plm'])
    // Another user saves the row while the count is out.
    server.stored.get('rec_wb_manual')!.version = 4
    if (meanwhile === 'a page read') await realtime().reloadCurrentSheetPage()
    else if (meanwhile === 'a realtime merge') await realtime().mergeRemoteRecord('rec_wb_manual')
    else {
      server.state.page = []
      workbenchMock.activeSheetId.value = 'sheet_other'
      await server.tick()
    }
    expect(row('rec_wb_manual')?.version).toBe(meanwhile === 'a move to another sheet' ? undefined : 4)
    resolveCount({ count: 2 })
    await deletion
    expect(deletes()).toEqual([
      '/api/multitable/records/rec_wb_manual?expectedVersion=3',
      ...(source === 'bulk' ? ['/api/multitable/records/rec_wb_plm?expectedVersion=5'] : []),
    ])
  })

  it('a refused delete of a row on the page renews it for the next try', async () => {
    await onParentRow()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    workbenchMock.client.countManualRowParentDependents.mockResolvedValue({ count: 0 })
    server.stored.get('rec_wb_manual')!.version = 4
    const answer = server.fetchFn.getMockImplementation()!
    server.fetchFn.mockImplementation((input, init) => (init?.method === 'DELETE' && String(input).endsWith('expectedVersion=3')
      ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'Changed elsewhere' } }), { status: 409 }))
      : answer(input, init)))
    const remove = () => (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    await remove()
    expect(showErrorSpy).toHaveBeenCalledWith('Changed elsewhere')
    await remove()
    expect(deletes()).toEqual([
      '/api/multitable/records/rec_wb_manual?expectedVersion=3', '/api/multitable/records/rec_wb_manual?expectedVersion=4',
    ])
  })

  it('a row the drawer shows off the page is deleted at the version shown; a refusal renews it for the next try', async () => {
    await newRowOffThePage()
    server.stored.get('rec_wb_new')!.version = 2
    const answer = server.fetchFn.getMockImplementation()!
    server.fetchFn.mockImplementation((input, init) => (init?.method === 'DELETE' && String(input).endsWith('expectedVersion=1')
      ? Promise.resolve(new Response(JSON.stringify({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'Changed elsewhere' } }), { status: 409 }))
      : answer(input, init)))
    const remove = () => (captured.MetaRecordInspector!.onDelete as () => Promise<void>)()
    await remove()
    expect(showErrorSpy).toHaveBeenCalledWith('Changed elsewhere')
    expect(shown()).toMatchObject({ id: 'rec_wb_new', version: 2 })
    await remove()
    expect(deletes()).toEqual([
      '/api/multitable/records/rec_wb_new?expectedVersion=1', '/api/multitable/records/rec_wb_new?expectedVersion=2',
    ])
    expect(shown() == null).toBe(true)
  })

  it.each([
    ['新增人工补充行', 'account'], ['新增人工补充行', 'organization'], ['在此组件下新增子件', 'account'], ['带入新增表单', 'account'],
  ])('the %s form is not saved by the next user after a change of %s', async (entry, change) => {
    await openFilledForm(entry)
    if (change === 'account') setGridSession('account-b')
    else localStorage.setItem('tenantId', 'org-b')
    submitForm()
    await flushUi()
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
    expect(dialog()).toBeNull()
  })

  it('the same user with a renewed token saves the form', async () => {
    await openFilledForm('在此组件下新增子件')
    setGridSession('account-a', 2)
    workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
    submitForm()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledOnce()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  const submitForm = () => document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!.click()
  async function openFilledForm(entry: string): Promise<void> {
    server.state.fields = PARENT_FIELDS
    server.stored.get('rec_wb_plm')!.data[F.code] = 'PART-P'
    await mountReal({ ...PARENT_BLOCK, componentNameFieldId: F.name })
    if (entry === '在此组件下新增子件') (captured.MetaGridTable!.onAddManualChild as (id: string) => void)('rec_wb_plm')
    else if (entry === '带入新增表单') {
      workbenchMock.client.getManualRowCopyPreview.mockResolvedValue({ data: { [F.name]: 'PLM part' } })
      await (captured.MetaGridTable!.onPrefillManualRow as (id: string) => Promise<void>)('rec_wb_plm')
    } else await openFromToolbarEntry()
    await flushUi()
    for (const [fieldId, value] of [[F.name, 'Draft of account-a'], [F.total, '4']] as const) {
      const input = document.body.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    await flushUi()
  }

  it('a parent dialog submit keeps its account while a drawer save is pending', async () => {
    await onParentRow()
    const save = onPatch()(F.total, 6)
    await step()
    ;(captured.MetaRecordInspector!.onEditManualParent as () => void)()
    await flushUi()
    const modal = document.body.querySelector('[data-testid="manual-parent-dialog"]')!
    expect(modal).not.toBeNull()
    const remove = modal.querySelector<HTMLInputElement>('[data-manual-parent-mode="remove"]')!
    remove.checked = true
    remove.dispatchEvent(new Event('change'))
    await flushUi()
    modal.querySelector<HTMLButtonElement>('[data-action="manual-parent-dialog-submit"]')!.click()
    await step()
    expect(workbenchMock.client.patchManualRowFields).not.toHaveBeenCalled()
    setGridSession('account-b')
    await realtime().reloadCurrentSheetPage()
    await server.answerAll()
    await save
    await flushUi()
    expect(workbenchMock.client.patchManualRowFields).not.toHaveBeenCalled()
    expect(document.body.querySelector('[data-testid="manual-parent-dialog"]')).toBeNull()
    expect(showErrorSpy).toHaveBeenCalledWith(metaCoreLabel('grid.errorSessionChanged', false))
  })

  it('a refresh under another organization is handled without fetching a foreign record or triggering a reload', async () => {
    await afterMerge()
    const initial = { ...shown()!.data }
    workbenchMock.client.getRecord.mockClear()
    localStorage.setItem('tenantId', 'org-b')
    expect(await realtime().mergeRemoteRecord('rec_wb_manual')).toBe(true)
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(row('rec_wb_manual')!.data).toEqual(initial)
  })

  it.each(['success', 'failure'])('a late realtime %s cannot overwrite the new page or trigger a fallback reload', async (outcome) => {
    await afterMerge()
    let resolveRecord!: (value: unknown) => void
    let rejectRecord!: (value: unknown) => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise((resolve, reject) => {
      resolveRecord = resolve
      rejectRecord = reject
    }))
    const refresh = realtime().mergeRemoteRecord('rec_wb_manual')
    setGridSession('account-b')
    server.stored.get('rec_wb_manual')!.data[F.name] = 'Part B'
    await realtime().reloadCurrentSheetPage()
    if (outcome === 'failure') rejectRecord(new Error('Offline'))
    else resolveRecord({ record: { id: 'rec_wb_manual', version: 20, data: { [F.name]: 'Part A' } }, personSummaries: { people: [{ id: 'person-a', display: 'Person A' }] } })
    expect(await refresh).toBe(true)
    expect(row('rec_wb_manual')).toMatchObject({ version: 3, data: { [F.name]: 'Part B' } })
    await rowLeavesThePage('rec_wb_manual')
    expect(shown() == null).toBe(true)
    expect(captured.MetaRecordInspector?.['person-summaries-by-field'] ?? {}).not.toHaveProperty('people')
  })

  it('replacing the page under another organization retires an off-page copy and its pending refresh', async () => {
    await afterMerge()
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()?.id).toBe('rec_wb_manual')
    let release!: (value: unknown) => void
    workbenchMock.client.getRecord.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const read = realtime().reloadSelectedRecordContext('rec_wb_manual')
    localStorage.setItem('tenantId', 'org-b')
    await realtime().reloadCurrentSheetPage()
    release({ record: { id: 'rec_wb_manual', version: 20, data: { [F.name]: 'Prior' } } })
    await read
    await flushUi()
    expect(shown() == null).toBe(true)
  })

  it('a record refresh still merges after a same-account token refresh', async () => {
    await onTheRow()
    setGridSession('account-a', 2)
    server.stored.get('rec_wb_manual')!.data[F.name] = 'Part A'
    expect(await realtime().mergeRemoteRecord('rec_wb_manual')).toBe(true)
    expect(row('rec_wb_manual')!.data[F.name]).toBe('Part A')
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()!.data[F.name]).toBe('Part A')
  })

  it('a late person picker answer leaves summaries loaded by another account unchanged', async () => {
    const field = { id: 'fld_wb_people', name: 'People', type: 'person', property: {} }
    server.state.fields = [...FIELDS, field]
    await onTheRow('rec_wb_plm')
    ;(captured.MetaGridTable!.onOpenPersonPicker as (ctx: unknown) => void)({ recordId: 'rec_wb_plm', field })
    await flushUi()
    const save = (captured.MetaPersonPicker!.onConfirm as (value: unknown) => Promise<void>)({ userIds: ['person-a'], summaries: [{ id: 'person-a', display: 'Person A' }] })
    await step()
    expect(server.sent).toHaveLength(1)
    setGridSession('account-b')
    const summaries = { rec_wb_plm: { [field.id]: [{ id: 'person-b', display: 'Person B' }] } }
    server.state.personSummaries = summaries
    await realtime().reloadCurrentSheetPage()
    await server.answerAll()
    await save
    expect(realGrid.personSummaries.value).toEqual(summaries)
  })

  it('a manual row on the page: two drawer saves of 总用量, then a grid edit of the cell, all before the first answer: the newest value is stored, with no conflict', async () => {
    await onTheRow()
    const all = [onPatch()(F.total, 6)]
    await step()
    all.push(onPatch()(F.total, 7))
    await step()
    all.push(gridEdit('rec_wb_manual', F.total, 9))
    await step()
    await server.answerAll()
    await Promise.all(all)
    // The drawer's 7 waited in the grid's queue, where the grid's 9 replaced it.
    expect(writes()).toEqual([[F.total, 6, 3, 'stored v4'], [F.total, 9, 4, 'stored v5']])
    expect(server.stored.get('rec_wb_manual')!.data[F.total]).toBe(9)
    expect(realGrid.conflict.value).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('after a realtime merge of a manual row on the page: a drawer save, a grid edit of the row before its answer, then a later drawer save: all three are stored', async () => {
    await afterMerge()
    const all = [onPatch()(F.total, 6)]
    await step()
    all.push(gridEdit('rec_wb_manual', F.notes, 'g'))
    await step()
    await server.answerAll()
    await Promise.all(all)
    const later = onPatch()(F.total, 7)
    await step()
    await server.answerAll()
    await later
    expect(writes()).toEqual([[F.total, 6, 3, 'stored v4'], [F.notes, 'g', 4, 'stored v5'], [F.total, 7, 5, 'stored v6']])
    expect(realGrid.conflict.value).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['rec_wb_plm', F.notes, 'a', 'b', 5],
    ['rec_wb_manual', F.total, 6, 7, 3],
  ] as Array<[string, string, unknown, unknown, number]>)('%s opened by its link before the page\'s rows came: two quick saves both store', async (recordId, fieldId, first, second, at) => {
    await openedByLinkBeforeTheRows(recordId)
    const all = [onPatch()(fieldId, first)]
    await step()
    all.push(onPatch()(fieldId, second))
    await step()
    await server.answerAll()
    await Promise.all(all)
    expect(writes()).toEqual([[fieldId, first, at, `stored v${at + 1}`], [fieldId, second, at + 1, `stored v${at + 2}`]])
    expect(realGrid.conflict.value).toBeNull()
  })

  it('a new manual row off the page whose copy is refreshed from the server between the store and the answer of the first step: the second step carries the version returned', async () => {
    await newRowOffThePage()
    const first = onPatch()(F.total, 6)
    await step()
    const second = onPatch()(F.total, 7)
    await step()
    server.store()
    await realtime().reloadSelectedRecordContext('rec_wb_new')
    await flushUi()
    expect(shown()).toMatchObject({ version: 2, data: { [F.total]: 6 } })
    await server.release()
    await server.answerAll()
    await Promise.all([first, second])
    expect(writes()).toEqual([[F.total, 6, 1, 'stored v2'], [F.total, 7, 2, 'stored v3']])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a new manual row comes onto the page while the drawer still holds its second step: a third save waits behind it, so the three go out in the order made', async () => {
    await newRowOffThePage()
    const all = [onPatch()(F.total, 6)]
    await step()
    all.push(onPatch()(F.total, 7))
    await step()
    server.state.page.push('rec_wb_new')
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(row('rec_wb_new')).toBeTruthy()
    all.push(onPatch()(F.total, 8))
    await step()
    await server.answerAll()
    await Promise.all(all)
    expect(writes().map((write) => write[1])).toEqual([6, 7, 8])
    expect(server.stored.get('rec_wb_new')!.data[F.total]).toBe(8)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  async function rowComesOntoThePage(id: string): Promise<void> {
    server.state.page.push(id)
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(row(id)).toBeTruthy()
  }
  async function rowLeavesThePage(id: string): Promise<void> {
    server.state.page = server.state.page.filter((each) => each !== id)
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(row(id)).toBeUndefined()
  }

  it('a new manual row: drawer 6 (out), drawer 7 (held); the row comes onto the page; a grid edit of the cell to 9 (the newest): the grid\'s 9 is stored and the held 7, made on the copy, conflicts (as on main)', async () => {
    await newRowOffThePage()
    const all = [onPatch()(F.total, 6)]
    await step()
    all.push(onPatch()(F.total, 7))
    await step()
    await rowComesOntoThePage('rec_wb_new')
    all.push(gridEdit('rec_wb_new', F.total, 9))
    await step()
    await server.answerAll()
    await Promise.all(all)
    expect(writes()).toEqual([[F.total, 6, 1, 'stored v2'], [F.total, 9, 2, 'stored v3'], [F.total, 7, 2, 'VERSION_CONFLICT']])
    expect(server.stored.get('rec_wb_new')!.data[F.total]).toBe(9)
    expect(realGrid.conflict.value).toMatchObject({ fieldId: F.total, attemptedValue: 7 })
  })

  it('after a realtime merge of a manual row on the page: a drawer save (out); the row leaves the page; a second save, made on the copy, waits for the first and goes with the version it returned; then a third', async () => {
    await afterMerge()
    const all = [onPatch()(F.total, 6)]
    await step()
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()!.id).toBe('rec_wb_manual')
    all.push(onPatch()(F.total, 7))
    await step()
    await server.answerAll()
    await Promise.all(all)
    const third = onPatch()(F.total, 8)
    await step()
    await server.answerAll()
    await third
    expect(writes()).toEqual([[F.total, 6, 3, 'stored v4'], [F.total, 7, 4, 'stored v5'], [F.total, 8, 5, 'stored v6']])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('after a realtime merge of a manual row: a drawer save is stored, and another merge that read it lands before its answer: the copy keeps that merge\'s version (not one more), so later saves on the page and on the copy store', async () => {
    await afterMerge()
    const first = onPatch()(F.total, 6)
    await step()
    server.store()
    await realtime().mergeRemoteRecord('rec_wb_manual')
    await flushUi()
    await server.release()
    await first
    const onPage = onPatch()(F.total, 7)
    await step()
    await server.answerAll()
    await onPage
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()).toMatchObject({ id: 'rec_wb_manual', version: 5, data: { [F.total]: 7 } })
    const onCopy = onPatch()(F.total, 8)
    await step()
    await server.answerAll()
    await onCopy
    expect(writes()).toEqual([[F.total, 6, 3, 'stored v4'], [F.total, 7, 4, 'stored v5'], [F.total, 8, 5, 'stored v6']])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('after a realtime merge of a manual row: a grid edit of 备注 is stored, then a drawer save on the row: the copy, which lacks the grid edit, keeps its version; off the page a save of 备注 on it conflicts, not stored over the grid edit', async () => {
    await afterMerge()
    const edit = gridEdit('rec_wb_manual', F.notes, 'g')
    await step()
    await server.answerAll()
    await edit
    const save = onPatch()(F.total, 6)
    await step()
    await server.answerAll()
    await save
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()).toMatchObject({ id: 'rec_wb_manual', version: 3 })
    const onCopy = onPatch()(F.notes, 'mine')
    await step()
    await server.answerAll()
    await onCopy
    expect(writes()).toEqual([[F.notes, 'g', 3, 'stored v4'], [F.total, 6, 4, 'stored v5'], [F.notes, 'mine', 3, 'VERSION_CONFLICT']])
    expect(server.stored.get('rec_wb_manual')!.data[F.notes]).toBe('g')
  })

  /** A record the loaded page does not hold, opened by its link: the drawer shows its copy. */
  async function openedOffThePage(recordId: string): Promise<void> {
    workbenchMock = createWorkbenchMock('grid', withBlock())
    getRecordFromServer()
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component, { recordId }) } })
    app = createApp(Host)
    app.mount(container!)
    await server.tick()
    await vi.waitFor(() => expect(realGrid.rows.value).toHaveLength(2))
    await flushUi(10)
    expect(row(recordId)).toBeUndefined()
    expect(shown()!.id).toBe(recordId)
  }

  it('a record off the page: a save is stored, and an attachment removal is stored after it but answered first: the copy takes the save, then the removal, so the removal\'s patch is stored', async () => {
    await openedOffThePage('rec_wb_far')
    const save = onPatch()(F.notes, 'a')
    await step()
    server.store()
    workbenchMock.client.deleteAttachment = vi.fn(async () => {
      const record = server.stored.get('rec_wb_far')!
      record.version += 1
      record.data[F.code] = ['att_2']
      return { deleted: 'att_1' }
    })
    const remove = (captured.MetaRecordInspector!['delete-attachment-fn'] as (id: string, context: { recordId: string; fieldId: string }) => Promise<void>)('att_1', { recordId: 'rec_wb_far', fieldId: F.code })
    await step()
    await server.release()
    await save
    await remove
    expect(workbenchMock.client.deleteAttachment).toHaveBeenCalledWith('att_1', 'rec_wb_far')
    const patch = onPatch()(F.code, ['att_2'])
    await step()
    await server.answerAll()
    await patch
    expect(writes()).toEqual([[F.notes, 'a', 8, 'stored v9'], [F.code, ['att_2'], 10, 'stored v11']])
    expect(shown()).toMatchObject({ id: 'rec_wb_far', version: 11, data: { [F.notes]: 'a' } })
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a record off the page: an attachment removal is sent, a save made after it is stored first, and the removal is stored and answered first: the copy takes the save, then the removal, so the removal\'s patch and a later save are stored', async () => {
    await openedOffThePage('rec_wb_far')
    let answerDelete = () => {}
    workbenchMock.client.deleteAttachment = vi.fn(() => new Promise((resolve) => {
      answerDelete = () => {
        const record = server.stored.get('rec_wb_far')!
        record.version += 1
        record.data[F.code] = ['att_2']
        resolve({ deleted: 'att_1' })
      }
    }))
    const remove = (captured.MetaRecordInspector!['delete-attachment-fn'] as (id: string, context: { recordId: string; fieldId: string }) => Promise<void>)('att_1', { recordId: 'rec_wb_far', fieldId: F.code })
    await step()
    const save = onPatch()(F.notes, 'a')
    await step()
    server.store()
    answerDelete()
    await server.tick()
    await server.release()
    await save
    await remove
    const patch = onPatch()(F.code, ['att_2'])
    await step()
    await server.answerAll()
    await patch
    const later = onPatch()(F.notes, 'b')
    await step()
    await server.answerAll()
    await later
    expect(writes()).toEqual([[F.notes, 'a', 8, 'stored v9'], [F.code, ['att_2'], 10, 'stored v11'], [F.notes, 'b', 11, 'stored v12']])
    expect(shown()).toMatchObject({ id: 'rec_wb_far', version: 12, data: { [F.notes]: 'b', [F.code]: ['att_2'] } })
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  /** 备注 of a record off the page saved in the drawer as 'a', then as 'b'. */
  async function savedTwiceOffThePage(): Promise<void> {
    await openedOffThePage('rec_wb_far')
    for (const value of ['a', 'b']) {
      const save = onPatch()(F.notes, value)
      await step()
      await server.answerAll()
      await save
    }
    expect(shown()).toMatchObject({ id: 'rec_wb_far', version: 10, data: { [F.notes]: 'b' } })
  }
  async function pressed(key: 'undo' | 'redo'): Promise<void> {
    const replay = realGrid[key]()
    await step()
    await server.answerAll()
    await replay
    await step()
  }

  it('a record off the page: undo and redo show what they stored in the drawer, and the next edit is stored', async () => {
    await savedTwiceOffThePage()
    await pressed('undo')
    expect(shown()).toMatchObject({ version: 11, data: { [F.notes]: 'a' } })
    await pressed('undo')
    expect(shown()).toMatchObject({ version: 12, data: { [F.notes]: '' } })
    await pressed('redo')
    expect(shown()).toMatchObject({ version: 13, data: { [F.notes]: 'a' } })
    const later = onPatch()(F.notes, 'c')
    await step()
    await server.answerAll()
    await later
    expect(writes().at(-1)).toEqual([F.notes, 'c', 13, 'stored v14'])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a record off the page: an undo stored after someone else saved another field shows its value, and the next edit is refused, not written over theirs', async () => {
    await savedTwiceOffThePage()
    const record = server.stored.get('rec_wb_far')!
    record.version = 11
    record.data[F.name] = 'theirs'
    realGridClient!.listRecordHistory = vi.fn(async () => [{ version: 11, action: 'update', changedFieldIds: [F.name] }])
    await pressed('undo')
    expect(record).toMatchObject({ version: 12, data: { [F.notes]: 'a', [F.name]: 'theirs' } })
    expect(shown()).toMatchObject({ version: 10, data: { [F.notes]: 'a' } })
    const later = onPatch()(F.name, 'mine')
    await step()
    await server.answerAll()
    await later
    expect(writes().at(-1)).toEqual([F.name, 'mine', 10, 'VERSION_CONFLICT'])
    expect(record.data[F.name]).toBe('theirs')
  })

  it('a record off the page: a refused undo is told, and leaves the copy at its version', async () => {
    await savedTwiceOffThePage()
    const record = server.stored.get('rec_wb_far')!
    record.version = 11
    record.data[F.notes] = 'theirs'
    await pressed('undo')
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
    expect(shown()).toMatchObject({ version: 10, data: { [F.notes]: 'b' } })
    expect(record).toMatchObject({ version: 11, data: { [F.notes]: 'theirs' } })
  })

  it('an undo asks for no record: a read answered late could bring the copy past a save still waiting', async () => {
    await savedTwiceOffThePage()
    workbenchMock.client.getRecord.mockClear()
    await pressed('undo')
    await pressed('redo')
    expect(workbenchMock.client.getRecord).not.toHaveBeenCalled()
    expect(shown()).toMatchObject({ version: 12, data: { [F.notes]: 'b' } })
  })

  it.each([['in the grid'], ['in the drawer']])('a record on the page: a save is stored (its answer on the way), and an attachment removal is stored and answered: the page is reloaded at once, so a save of 规格 made %s meanwhile goes from the reloaded row and is stored', async (where) => {
    server.stored.get('rec_wb_plm')!.data[F.code] = ['att_1', 'att_2']
    await onTheRow('rec_wb_plm')
    const first = onPatch()(F.notes, 'a')
    await step()
    server.store()
    workbenchMock.client.deleteAttachment = vi.fn(async () => {
      const record = server.stored.get('rec_wb_plm')!
      record.version += 1
      record.data[F.code] = ['att_2']
      return { deleted: 'att_1' }
    })
    const remove = (captured.MetaRecordInspector!['delete-attachment-fn'] as (id: string, context: { recordId: string; fieldId: string }) => Promise<void>)('att_1', { recordId: 'rec_wb_plm', fieldId: F.code })
    await server.tick()
    expect(row('rec_wb_plm')).toMatchObject({ version: 7, data: { [F.code]: ['att_2'] } })
    const second = where === 'in the grid' ? gridEdit('rec_wb_plm', F.spec, 'X') : onPatch()(F.spec, 'X')
    await step()
    await server.release()
    await server.answerAll()
    await Promise.all([first, second, remove])
    const patch = onPatch()(F.code, ['att_2'])
    await step()
    await server.answerAll()
    await patch
    expect(writes()).toEqual([[F.notes, 'a', 5, 'stored v6'], [F.spec, 'X', 7, 'stored v8'], [F.code, ['att_2'], 8, 'stored v9']])
    expect(realGrid.conflict.value).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a save on the row, and a realtime merge that read before it was stored lands while it is out (the drawer now holds a copy): the copy takes the save, so once the row leaves the page a save on the copy is stored', async () => {
    await onTheRow('rec_wb_plm')
    const first = onPatch()(F.notes, 'a')
    await step()
    await realtime().mergeRemoteRecord('rec_wb_plm')
    await flushUi()
    await server.answerAll()
    await first
    await rowLeavesThePage('rec_wb_plm')
    expect(shown()).toMatchObject({ id: 'rec_wb_plm', version: 6, data: { [F.notes]: 'a' } })
    const onCopy = onPatch()(F.notes, 'b')
    await step()
    await server.answerAll()
    await onCopy
    expect(writes()).toEqual([[F.notes, 'a', 5, 'stored v6'], [F.notes, 'b', 6, 'stored v7']])
  })

  it('a write named for a record on the page that the drawer holds a copy of (the drawer moved on) goes with the row\'s version, not the older copy\'s', async () => {
    await afterMerge('rec_wb_plm')
    const edit = gridEdit('rec_wb_plm', F.spec, 'G')
    await step()
    await server.answerAll()
    await edit
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_manual')
    await flushUi()
    const named = (captured.MetaRecordInspector!.onPatch as (fieldId: string, value: unknown, recordId?: string) => Promise<void>)(F.notes, 'late', 'rec_wb_plm')
    await step()
    await server.answerAll()
    await named
    expect(writes().at(-1)).toEqual([F.notes, 'late', 6, 'stored v7'])
  })

  it('after a realtime merge of a manual row: a save is stored, another user changes the cell, and a merge reading their change lands before the answer: the copy keeps their value and version', async () => {
    await afterMerge()
    const save = onPatch()(F.total, 6)
    await step()
    server.store()
    const record = server.stored.get('rec_wb_manual')!
    record.version += 1
    record.data[F.total] = 9
    await realtime().mergeRemoteRecord('rec_wb_manual')
    await flushUi()
    await server.release()
    await save
    await rowLeavesThePage('rec_wb_manual')
    expect(shown()).toMatchObject({ id: 'rec_wb_manual', version: 5, data: { [F.total]: 9 } })
  })

  it.each([['kanban', 'MetaKanbanView'], ['calendar', 'MetaCalendarView']])('a %s view: after a realtime merge of the record shown the drawer shows the grid\'s row, and two quick saves both store', async (viewType, stub) => {
    await mount(viewType, withBlock())
    await vi.waitFor(() => expect(realGrid.rows.value).toHaveLength(2))
    await flushUi()
    getRecordFromServer()
    await (captured[stub]!.onSelectRecord as (id: string) => Promise<void>)('rec_wb_plm')
    await flushUi()
    await realtime().mergeRemoteRecord('rec_wb_plm')
    await flushUi()
    expect(shown()).toBe(row('rec_wb_plm'))
    const all = [onPatch()(F.notes, 'a')]
    await step()
    all.push(onPatch()(F.notes, 'b'))
    await step()
    await server.answerAll()
    await Promise.all(all)
    expect(writes()).toEqual([[F.notes, 'a', 5, 'stored v6'], [F.notes, 'b', 6, 'stored v7']])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('a new manual row comes onto the page, moved on by another user, while its first step is out: the next step, made on the copy, is sent on it as given and conflicts (as on main); the copy never claims a version past its data', async () => {
    await newRowOffThePage()
    const first = onPatch()(F.total, 6)
    await step()
    server.store()
    const record = server.stored.get('rec_wb_new')!
    record.version += 1
    record.data[F.notes] = 'theirs'
    server.state.page.push('rec_wb_new')
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(row('rec_wb_new')).toMatchObject({ version: 3 })
    const second = onPatch()(F.total, 7)
    await step()
    expect(server.sent).toHaveLength(1)
    await server.release()
    await server.answerAll()
    await Promise.all([first, second])
    expect(writes()).toEqual([[F.total, 6, 1, 'stored v2'], [F.total, 7, 2, 'VERSION_CONFLICT']])
    // Off the page again, the drawer shows the copy: the first step's version, never 'theirs' (v3) without its data.
    server.state.page = server.state.page.filter((id) => id !== 'rec_wb_new')
    await realtime().reloadCurrentSheetPage()
    await flushUi()
    expect(row('rec_wb_new')).toBeUndefined()
    expect(shown()).toMatchObject({ id: 'rec_wb_new', version: 2, data: { [F.total]: 6 } })
  })
})

// ── W-11 the create entry of the grid view ──────────────────────────────────────────────────────────────────────────
// Owner 2026-12-22: the grid's footer (R74: always on screen) holds the only entry. 「+ 新建记录」 on an ordinary sheet,
// 「+ 新增人工补充行」 on a registered project sheet in state `allowed`, nothing in any other state. The other view types
// have no footer, so the toolbar keeps its entry there.

const TOOLBAR_ENTRY = '[data-testid="toolbar-add-manual-row"]'
const FOOTER_ENTRY = '[data-testid="grid-footer-add-manual-row"]'
const FOOTER_GENERIC = '[data-testid="grid-footer-add-record"]'
const entryText = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
const createButtons = (root: ParentNode) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>('button')).filter((button) => /新建记录|新增人工补充行/.test(entryText(button)))

describe('W-11 the create entry (the real toolbar and grid, fed the workbench\'s own props)', () => {
  beforeEach(() => useLocale().setLocale('zh-CN'))

  it.each([['flat', false], ['grouped by 名称', true]])('allowed, %s: only the footer\'s 「+ 新增人工补充行」, which opens the dialog', async (_label, grouped) => {
    if (grouped) gridMock.groupFields.value = [FIELDS.find((field) => field.id === F.name)!]
    await mount('grid', withBlock())
    const toolbar = await mountReal('MetaToolbar')
    const gridRoot = await mountReal('MetaGridTable')
    const entry = gridRoot.querySelector<HTMLButtonElement>(FOOTER_ENTRY)!
    expect(createButtons(toolbar)).toEqual([])
    expect(createButtons(gridRoot)).toEqual([entry])
    expect(entryText(entry)).toBe('+ 新增人工补充行')
    expect(dialog()).toBeNull()
    entry.click()
    await flushUi()
    expect(dialog(), 'the same MetaManualRowDialog').not.toBeNull()
    const required = Array.from(document.body.querySelectorAll<HTMLElement>('[data-manual-row-field]'))
      .filter((row) => (row.textContent ?? '').includes('*'))
      .map((row) => row.getAttribute('data-manual-row-field'))
    expect(required, 'only 名称 and 总用量 are required').toEqual([F.name, F.total])
    expect(document.body.querySelector('[data-testid="manual-row-dialog-project-no"]'), '项目号 is shown').not.toBeNull()
    expect(document.body.querySelector('[data-testid="manual-row-dialog-project-no"] input'), '项目号 is read-only (filled by the server)').toBeNull()
    expect(gridMock.createRecord).not.toHaveBeenCalled()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('an ordinary sheet: only the footer\'s 「+ 新建记录」, which sends the generic create; import stays in the toolbar', async () => {
    await mount('grid', { ...WRITER_CAPS })
    const toolbar = await mountReal('MetaToolbar')
    const gridRoot = await mountReal('MetaGridTable')
    const entry = gridRoot.querySelector<HTMLButtonElement>(FOOTER_GENERIC)!
    expect(createButtons(toolbar)).toEqual([])
    expect(toolbar.querySelector('[aria-label="导入记录"]')).not.toBeNull()
    expect(createButtons(gridRoot)).toEqual([entry])
    entry.click()
    await flushUi()
    expect(gridMock.createRecord).toHaveBeenCalledTimes(1)
    expect(dialog()).toBeNull()
    expect(note()).toBeNull()
  })

  it('a record created while the page cannot be read again is still reported', async () => {
    await mount('grid', { ...WRITER_CAPS })
    gridMock.createRecord.mockImplementationOnce(async () => { capturedGridOptions!.onRowsOwnerChanged!(); return 'rec_new' })
    await (captured.MetaToolbar!.onAddRecord as () => Promise<void>)()
    expect(showSuccessSpy.mock.calls.map(call => call[0])).toEqual(['已新增 1 行'])
  })

  it('a grid that could not load has no footer: the toolbar keeps the entry', async () => {
    const saved = { rows: gridMock.rows.value, loadError: gridMock.loadError }
    try {
      gridMock.rows.value = []
      gridMock.loadError = ref({ kind: 'failed', message: 'x' })
      await mount('grid', { ...WRITER_CAPS })
      expect(captured.MetaToolbar!['create-in-footer']).toBe(false)
    } finally {
      gridMock.rows.value = saved.rows
      gridMock.loadError = saved.loadError
    }
  })

  it.each([
    ['ordinary', { ...WRITER_CAPS }, '+ 新建记录'],
    ['registered', withBlock(), '+ 新增人工补充行'],
  ] as const)('a kanban view (no footer), %s sheet: the toolbar keeps the entry', async (_label, caps, text) => {
    await mount('kanban', caps)
    expect(captured.MetaToolbar!['create-in-footer']).toBe(false)
    expect(createButtons(await mountReal('MetaToolbar')).map(entryText)).toEqual([text])
  })

  // Safari does not focus a clicked button, and neither does click() here. Ctrl+Z reaches no grid from the page itself.
  it.each([['grid', 'MetaGridTable', FOOTER_ENTRY], ['kanban', 'MetaToolbar', TOOLBAR_ENTRY]] as const)('%s: once the dialog is closed the focus is back on the clicked entry', async (viewType, component, selector) => {
    await mount(viewType, withBlock())
    const entry = (await mountReal(component)).querySelector<HTMLButtonElement>(selector)!
    expect(document.activeElement).toBe(document.body)
    entry.click()
    await flushUi()
    document.body.querySelector<HTMLElement>('[data-manual-row-field] input')!.focus()
    expect(document.activeElement).not.toBe(entry)
    document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-cancel"]')!.click()
    await flushUi()
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(entry)
  })

  it.each([
    ['lock_missing', { state: 'unavailable', reason: 'lock_missing' }, '需管理员修复本表', false],
    ['disabled', { state: 'disabled' }, null, false],
    ['lock_missing, grouped by 名称', { state: 'unavailable', reason: 'lock_missing' }, '需管理员修复本表', true],
    ['disabled, grouped by 名称', { state: 'disabled' }, null, true],
  ] as const)('%s: no create entry anywhere; the note gives the reason', async (_state, partial, headline, grouped) => {
    if (grouped) gridMock.groupFields.value = [FIELDS.find((field) => field.id === F.name)!]
    await mount('grid', withBlock({ ...BLOCK, ...partial }))
    const toolbar = await mountReal('MetaToolbar')
    const gridRoot = await mountReal('MetaGridTable')
    if (grouped) expect(gridRoot.querySelectorAll('[data-test="group-header"]').length, 'the grouped render path').toBeGreaterThan(0)
    expect(createButtons(toolbar)).toEqual([])
    expect(createButtons(gridRoot)).toEqual([])
    expect(container!.querySelector('[data-testid="manual-rows-reason"]')).not.toBeNull()
    const headlineEl = container!.querySelector('[data-testid="manual-rows-reason-headline"]')
    if (headline) expect(headlineEl?.textContent?.trim()).toBe(headline)
    else expect(headlineEl).toBeNull()
    expect(dialog()).toBeNull()
  })
})

describe('W-11b the entry follows the ACTIVE sheet\'s own /context (proposed MF-2)', () => {
  it('while the capabilities still belong to the previous sheet: no entry; after the active sheet\'s /context lands: the footer\'s', async () => {
    useLocale().setLocale('zh-CN')
    const capabilitiesSheetId = ref<string | null>('sheet_wb_previous')
    workbenchMock = { ...createWorkbenchMock('grid', withBlock()), capabilitiesSheetId }
    const Host = defineComponent({ setup() { return () => h(MultitableWorkbench as Component) } })
    app = createApp(Host)
    app.mount(container!)
    await flushUi()
    expect(captured.MetaToolbar!['manual-row-create']).toBe(false)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(false)
    expect(createButtons(await mountReal('MetaToolbar'))).toEqual([])
    expect(createButtons(await mountReal('MetaGridTable'))).toEqual([])
    while (realApps.length) realApps.pop()!.unmount()
    capabilitiesSheetId.value = 'sheet_wb'
    await flushUi()
    expect(captured.MetaToolbar!['manual-row-create']).toBe(true)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(true)
    expect((await mountReal('MetaToolbar')).querySelector(TOOLBAR_ENTRY)).toBeNull()
    expect((await mountReal('MetaGridTable')).querySelector(FOOTER_ENTRY)).not.toBeNull()
  })
})

describe('manual sibling and child commands of the row menu', () => {
  const pair = { code: 'parent_code', name: 'parent_name' }
  const block = { ...BLOCK, parentFieldIds: pair, componentCodeFieldId: F.code, componentNameFieldId: F.name }
  // Nothing is ever selected here: each command names its own row.
  const canCopySibling = () => captured.MetaGridTable!['can-copy-manual-sibling']
  const canAddChild = () => captured.MetaGridTable!['can-add-manual-child']
  const applicability = () => {
    const grid = captured.MetaGridTable!
    const fn = grid['manual-row-menu-applicability'] ?? grid.manualRowMenuApplicability
    expect(typeof fn).toBe('function')
    return fn as (recordId: string) => {
      sibling: { applicable: boolean; reason?: string | null }
      child: { applicable: boolean; reason?: string | null }
    }
  }
  const copySibling = (id = 'rec_wb_plm') => (captured.MetaGridTable!.onCopyManualSibling as (id: string) => Promise<void>)(id)
  const addChild = (id = 'rec_wb_plm') => (captured.MetaGridTable!.onAddManualChild as (id: string) => void)(id)
  async function start(caps = withBlock(block), ownCode = 'B-2', parentCode = ' A-1 ') {
    Object.assign(gridMock.rows.value[1].data, {
      [F.code]: ownCode, [F.name]: 'Assembly B', [pair.code]: parentCode, [pair.name]: 'Assembly A',
    })
    useLocale().setLocale('zh-CN')
    await mount('grid', caps)
  }
  function fill(fieldId: string, value: string) {
    const input = document.body.querySelector<HTMLInputElement>(`[data-manual-row-field="${fieldId}"] input`)!
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const save = () => document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-submit"]')!.click()

  it('confirms the source child’s stored parent, honors cancellation, then copies and opens the new row', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    await start()
    expect(canCopySibling()).toBe(true)
    const original = { ...gridMock.rows.value[1].data }
    void copySibling()
    expect(confirm.mock.calls[0][0]).toContain('将添加到：Assembly A ( A-1 )')
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    const record = { id: 'rec_sibling', version: 1, data: {} }
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record })
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    void copySibling()
    await flushUi(10)
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_plm', {
      sheetId: 'sheet_wb', expectedVersion: 5, expectedParent: { code: ' A-1 ', name: 'Assembly A' },
    })
    expect(gridMock.loadViewData).toHaveBeenCalled()
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: record.id })
    expect(gridMock.rows.value[1].data).toEqual(original)
  })

  it('adds under the selected component itself, validates self-parent and submits the pair', async () => {
    await start()
    addChild()
    await flushUi()
    expect(document.body.querySelector('[data-testid="manual-row-destination"]')?.textContent).toBe('将添加到：Assembly B (B-2)')
    fill(F.name, 'Child C')
    fill(F.total, '2')
    fill(F.code, 'B-2')
    save()
    await flushUi()
    expect(document.body.querySelector('[data-testid="manual-row-dialog-parent-error"]')?.textContent).toContain('自己的图号')
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
    const record = { id: 'rec_child', version: 1, data: {} }
    workbenchMock.client.createManualRow.mockResolvedValue({ record })
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    fill(F.code, 'C-3')
    save()
    await flushUi(10)
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb', {
      [F.name]: 'Child C', [F.total]: 2, [F.code]: 'C-3', [pair.code]: 'B-2', [pair.name]: 'Assembly B',
    })
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: record.id })
    await openFromToolbarEntry()
    expect(document.body.querySelector('[data-testid="manual-row-destination"]')).toBeNull()
    expect(document.body.querySelector('[data-manual-parent-mode="none"]:checked')).not.toBeNull()
  })

  it('keeps the child under the row the menu was opened on, whatever is selected before or during the form', async () => {
    await start()
    const select = captured.MetaGridTable!.onSelectRecord as (id: string) => void
    select('rec_wb_manual')
    await flushUi()
    addChild('rec_wb_plm')
    await flushUi()
    select('rec_wb_manual')
    fill(F.name, 'Child C')
    fill(F.total, '1')
    workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
    save()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb', {
      [F.name]: 'Child C', [F.total]: 1, [pair.code]: 'B-2', [pair.name]: 'Assembly B',
    })
  })

  describe('a PLM component is named as its PLM children name it (they store the unsplit name, its own row the first segment)', () => {
    const destination = () => document.body.querySelector('[data-testid="manual-row-destination"]')?.textContent
    const plmParent = (name: string | null, extra: Record<string, unknown> = {}) => ({ code: 'B-2', name, kind: 'parent', childCount: 2, ...extra })
    /** The server names the component it was asked about; the candidates beside it are never searched. */
    const named = (name: unknown, ...items: unknown[]) => ({ items, truncated: false, childParent: { code: 'B-2', name } })
    /** The server answers when the test lets it. */
    async function startMotor(caps = withBlock(block)) {
      await start(caps)
      gridMock.rows.value[1].data[F.name] = 'MOTOR'
      const answers: Array<{ resolve: (page: unknown) => void; reject: (error: Error) => void }> = []
      workbenchMock.client.listManualRowParentOptions = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })))
      workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
      return answers
    }
    async function answer(pending: { resolve: (page: unknown) => void }, page: unknown) {
      pending.resolve(page)
      await flushUi()
    }
    async function saveChild() {
      fill(F.name, 'Child C')
      fill(F.total, '1')
      save()
      await flushUi()
    }
    const sent = (name: string | null) => ['sheet_wb', { [F.name]: 'Child C', [F.total]: 1, [pair.code]: 'B-2', [pair.name]: name }]

    it.each(['MOTOR Y2-90', 'MOTOR  Y2-90 B5 ', 'MOTOR　Y2 90'])('shows and submits %j once the server names it, and the row is still checked by its own name', async (full) => {
      const answers = await startMotor()
      if (full.includes('　')) gridMock.rows.value[1].data[F.name] = 'MOTOR　Y2'
      addChild()
      await flushUi()
      expect(dialog(), 'the dialog does not wait').not.toBeNull()
      expect(destination()).toBe(`将添加到：${gridMock.rows.value[1].data[F.name]} (B-2)`)
      expect(workbenchMock.client.listManualRowParentOptions.mock.calls, 'asked by record, not by text').toEqual([['sheet_wb', { component: 'rec_wb_plm', limit: 1 }]])
      await answer(answers[0], named(full, plmParent('MOTOR other', { childCount: 9 })))
      expect(destination()).toBe(`将添加到：${full} (B-2)`)
      await saveChild()
      expect(workbenchMock.client.createManualRow.mock.calls).toEqual([sent(full)])
    })

    it.each([
      // A manual component with this 图号 and more children, a renamed parent, a list cut at its cap: none of them is read.
      ['an older server lists the unsplit name only among the candidates', { items: [plmParent('MOTOR Y2-90')], truncated: false }],
      ['the server is not sure', named(undefined, plmParent('MOTOR Y2-90'))],
      ['the answer is blank', named(' ')],
      ['the answer is no text', named(['MOTOR Y2-90'])],
      ['the answer is empty', null],
      ['the server says it for another 图号 than this page still shows', { items: [], truncated: false, childParent: { code: 'B-3', name: 'MOTOR Y2-90' } }],
    ])('keeps the component’s own name when %s', async (_label, page) => {
      const answers = await startMotor()
      addChild()
      await answer(answers[0], page)
      expect(destination()).toBe('将添加到：MOTOR (B-2)')
      await saveChild()
      expect(workbenchMock.client.createManualRow.mock.calls).toEqual([sent('MOTOR')])
    })

    it('keeps the own name when the read fails, and for a save that comes before the answer', async () => {
      const answers = await startMotor()
      addChild()
      answers[0].reject(new Error('offline'))
      await flushUi()
      expect(destination()).toBe('将添加到：MOTOR (B-2)')
      expect(showErrorSpy).not.toHaveBeenCalled()
      let refuse!: (error: Error) => void
      workbenchMock.client.createManualRow.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = reject }))
      addChild()
      await saveChild()
      await answer(answers[1], named('MOTOR Y2-90'))
      expect(destination(), 'not renamed while it is being saved').toBe('将添加到：MOTOR (B-2)')
      expect(workbenchMock.client.createManualRow.mock.calls).toEqual([sent('MOTOR')])
      refuse(Object.assign(new Error('refused'), { status: 422 }))
      await flushUi()
      expect(destination()).toBe('将添加到：MOTOR (B-2)')
    })

    it('drops a late answer: the dialog was closed, opened for another row, or the sheet changed', async () => {
      const answers = await startMotor()
      const cancel = () => document.body.querySelector<HTMLButtonElement>('[data-action="manual-row-dialog-cancel"]')!.click()
      addChild()
      await flushUi()
      cancel()
      await openFromToolbarEntry()
      await answer(answers[0], named('MOTOR Y2-90'))
      expect(destination(), 'an ordinary new row names no parent').toBeUndefined()
      cancel()
      Object.assign(gridMock.rows.value[0].data, { [F.code]: 'M-1', [F.name]: 'MOTOR' })
      gridMock.rowActionOverrides.value = {}
      addChild()
      cancel()
      addChild('rec_wb_manual')
      await answer(answers[1], named('MOTOR Y2-90'))
      expect(destination()).toBe('将添加到：MOTOR (M-1)')
      workbenchMock.activeSheetId.value = 'sheet_other'
      await answer(answers[2], named('MOTOR Y2-90'))
      expect(destination() ?? '').not.toContain('Y2-90')
    })

    it('never shows the next user a name that was fetched for the one before', async () => {
      const answers = await startMotor()
      addChild()
      await flushUi()
      const before = gridMock.isWriteIdentityCurrent
      gridMock.isWriteIdentityCurrent = () => false
      try {
        // The name is in the candidates too, so only the identity decides.
        await answer(answers[0], named('MOTOR Y2-90', plmParent('MOTOR Y2-90')))
        expect(destination()).toBe('将添加到：MOTOR (B-2)')
      } finally {
        gridMock.isWriteIdentityCurrent = before
      }
      // The same user again: nothing arrives a second time, and the save still names the component as its row does.
      await saveChild()
      expect(workbenchMock.client.createManualRow.mock.calls).toEqual([sent('MOTOR')])
    })

    it('closes when the rows get another owner: the name already shown was read for the user before', async () => {
      const answers = await startMotor()
      addChild()
      await answer(answers[0], named('MOTOR Y2-90'))
      expect(destination()).toBe('将添加到：MOTOR Y2-90 (B-2)')
      capturedGridOptions!.onRowsOwnerChanged!()
      await flushUi()
      expect(destination()).toBeUndefined()
      // An ordinary new row shows nothing of the sheet and stays open.
      await openFromToolbarEntry()
      const open = () => document.body.querySelector('[data-action="manual-row-dialog-cancel"]')
      expect(open()).not.toBeNull()
      capturedGridOptions!.onRowsOwnerChanged!()
      await flushUi()
      expect(open()).not.toBeNull()
    })

    it.each([true, false])('never renames a manual component (linked parents: %s): its name is not split', async (linked) => {
      await startMotor(withBlock({ ...block, ...(linked ? { stableParentOptions: true } : {}) }))
      Object.assign(gridMock.rows.value[0].data, { [F.code]: 'B-2', [F.name]: 'MOTOR' })
      addChild('rec_wb_manual')
      await flushUi()
      expect(workbenchMock.client.listManualRowParentOptions).not.toHaveBeenCalled()
      await saveChild()
      expect(workbenchMock.client.createManualRow.mock.calls).toEqual([[...sent('MOTOR'), ...(linked ? [{ kind: 'record', id: 'rec_wb_manual' }] : [])]])
    })
  })

  it('submits the selected drawingless manual material by record id only when its sheet opted in', async () => {
    await start(withBlock({ ...block, allowUnnumberedParents: true, stableParentOptions: true }))
    expect(applicability()('rec_wb_manual').child.applicable).toBe(true)
    addChild('rec_wb_manual')
    await flushUi()
    expect(document.body.querySelector('[data-testid="manual-row-destination"]')?.textContent).toContain('Synthetic part')
    fill(F.name, '子件')
    fill(F.total, '1')
    workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
    save()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb',
      { [F.name]: '子件', [F.total]: 1, [pair.code]: '', [pair.name]: 'Synthetic part' },
      { kind: 'record', id: 'rec_wb_manual' })
  })

  it('submits a new parent without a drawing number only after receiving its name', async () => {
    await start(withBlock({ ...block, allowUnnumberedParents: true, stableParentOptions: true }))
    await openFromToolbarEntry()
    fill(F.name, '物料一')
    fill(F.total, '2')
    document.body.querySelector<HTMLInputElement>('[data-manual-parent-mode="new"]')!.click()
    await flushUi()
    save()
    await flushUi()
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
    const parentName = document.body.querySelector<HTMLInputElement>('[data-testid="manual-parent-new-name"]')!
    parentName.value = '共同显示名称'
    parentName.dispatchEvent(new Event('input', { bubbles: true }))
    workbenchMock.client.createManualRow.mockResolvedValue({ record: null })
    save()
    await flushUi()
    expect(workbenchMock.client.createManualRow).toHaveBeenCalledWith('sheet_wb',
      { [F.name]: '物料一', [F.total]: 2, [pair.code]: '', [pair.name]: '共同显示名称' }, { kind: 'new' })
  })

  it('asks to reselect if a source has only a parent name or a component lacks a drawing number', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    await start(withBlock(block), ' ', '')
    void copySibling()
    addChild()
    expect(confirm).not.toHaveBeenCalled()
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.selectChild', true))
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.selectComponent', true))
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
  })

  it('supports a source with a confirmed parent code and no stored parent name', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await start()
    delete gridMock.rows.value[1].data[pair.name]
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    void copySibling()
    await flushUi()
    expect(confirm.mock.calls[0][0]).toContain('将添加到： A-1 ')
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_plm', {
      sheetId: 'sheet_wb', expectedVersion: 5, expectedParent: { code: ' A-1 ', name: null },
    })
  })

  it('omits the child action if the readable component name column is missing or points at its parent', async () => {
    await start(withBlock({ ...block, componentNameFieldId: pair.name }))
    expect(canAddChild()).toBe(false)
    expect(canCopySibling()).toBe(true)
  })

  it('shows a localized reselect prompt on server parent mismatch', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await start()
    workbenchMock.client.copyAsManualRow.mockRejectedValue(Object.assign(new Error('Parent changed'), { code: 'STALE_MANUAL_ROW_PARENT' }))
    void copySibling()
    await flushUi()
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.changed', true))
    expect(showSuccessSpy).not.toHaveBeenCalled()
  })

  it('refuses a child save if the selected component changed while the form was open', async () => {
    await start()
    addChild()
    await flushUi()
    fill(F.name, 'Child C')
    fill(F.total, '1')
    gridMock.rows.value[1].data[F.code] = 'B-3'
    save()
    await flushUi()
    expect(document.body.querySelector('[data-testid="manual-row-dialog-error"]')?.textContent).toBe(manualRowLabel('parent.selectComponent', true))
    expect(workbenchMock.client.createManualRow).not.toHaveBeenCalled()
  })

  it.each([
    ['reader', withBlock(block, { ...WRITER_CAPS, canCreateRecord: false })],
    ['disabled project', withBlock({ ...block, state: 'disabled' })],
    ['parent pair permission missing', withBlock(BLOCK)],
  ] as const)('%s cannot open either shortcut', async (_label, caps) => {
    await start(caps)
    expect(canCopySibling()).toBe(false)
    expect(canAddChild()).toBe(false)
    await copySibling()
    addChild()
    expect(dialog()).toBeNull()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
  })

  it('judges the named row, not the selected one, and the click uses that same decision', async () => {
    await start()
    const ask = applicability()
    const select = captured.MetaGridTable!.onSelectRecord as (id: string) => void
    select('rec_wb_plm')
    await flushUi()
    expect(ask('rec_wb_plm')).toMatchObject({
      sibling: { applicable: true },
      child: { applicable: true },
    })
    expect(ask('rec_wb_manual')).toEqual({
      sibling: { applicable: false, reason: manualRowLabel('reason.menuSibling', true) },
      child: { applicable: false, reason: manualRowLabel('reason.menuChild', true) },
    })
    void copySibling('rec_wb_manual')
    addChild('rec_wb_manual')
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.selectChild', true))
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.selectComponent', true))
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()

    select('rec_wb_manual')
    await flushUi()
    expect(ask('rec_wb_plm').sibling.applicable).toBe(true)
    useLocale().setLocale('en')
    expect(ask('rec_wb_manual').child.reason).toBe(manualRowLabel('reason.menuChild', false))
    expect(ask('rec_wb_manual').sibling.reason).toBe(manualRowLabel('reason.menuSibling', false))
  })

  it.each([
    ['the view', 'grid'], ['the view', 'activeView'], ['a permission', null],
  ] as const)('a column hidden by %s (%s): the commands stay unless it is a permission', async (_by, source) => {
    const ids = [F.name, F.code, pair.name, pair.code]
    gridMock.fieldPermissions.value = { ...PERMS, ...Object.fromEntries(ids.map((id) => [id, { visible: false, readOnly: true }])) }
    await start()
    if (source === 'grid') gridMock.hiddenFieldIds.value = ids
    else if (source === 'activeView') workbenchMock.views.value = [{ ...workbenchMock.views.value[0], hiddenFieldIds: ids }]
    const state = applicability()('rec_wb_plm')
    expect([state.sibling.applicable, state.child.applicable]).toEqual(source ? [true, true] : [false, false])
  })

  it('a sibling of a row whose parent is only a name: a refusal also says that the link may be lost, and how to set it again', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await start(withBlock({ ...block, allowUnnumberedParents: true, stableParentOptions: true }))
    Object.assign(gridMock.rows.value[0].data, { [pair.code]: null, [pair.name]: 'Assembly' })
    workbenchMock.client.copyAsManualRow.mockRejectedValue(Object.assign(new Error('changed'), { status: 409, code: 'STALE_MANUAL_ROW_PARENT' }))
    await copySibling('rec_wb_manual')
    // The parent stays named here: without it the server would add the copy without a parent, which is no sibling.
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledWith('rec_wb_manual', {
      sheetId: 'sheet_wb', expectedVersion: 3, expectedParent: { code: '', name: 'Assembly' },
    })
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.unlinked', true))
    expect(manualRowLabel('parent.unlinked', true)).toContain('修改父组件')
    expect(manualRowLabel('parent.unlinked', false)).toContain(manualRowLabel('parent.edit.entry', false))
  })

  it('a row that is its own parent can take a child, but not a sibling copy', async () => {
    await start(withBlock(block), 'B-2', 'B-2')
    const state = applicability()('rec_wb_plm')
    expect(state.sibling).toEqual({ applicable: false, reason: manualRowLabel('reason.menuSibling', true) })
    expect(state.child.applicable).toBe(true)
    void copySibling()
    expect(showErrorSpy).toHaveBeenCalledWith(manualRowLabel('parent.selectChild', true))
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    addChild()
    await flushUi()
    expect(document.body.querySelector('[data-testid="manual-row-destination"]')?.textContent).toContain('Assembly B')
  })
})

describe('row clipboard: 复制此行 / 粘贴为新行', () => {
  const pasteCount = () => captured.MetaGridTable!['paste-row-count']
  const copyRows = async (ids: string[]) => { (captured.MetaGridTable!.onCopyRows as (ids: string[]) => void)(ids); await flushUi() }
  const pasteRows = async (source = 'menu') => { await (captured.MetaGridTable!.onPasteRows as (source: string) => Promise<void>)(source); await flushUi() }
  beforeEach(() => useLocale().setLocale('zh-CN'))
  const guard = expect.any(Function)

  it('one row from the menu: no question, the manual-copy route, then the new row opens', async () => {
    const confirm = vi.spyOn(window, 'confirm')
    await mount('grid', withBlock())
    expect(pasteCount()).toBe(0)
    await copyRows(['rec_wb_plm'])
    expect(pasteCount()).toBe(1)
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    const record = { id: 'rec_new', version: 1, data: {} }
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record })
    workbenchMock.client.getRecord.mockResolvedValue({ record, rowActions: MANUAL_ACTIONS })
    await pasteRows()
    expect(confirm).not.toHaveBeenCalled()
    expect(workbenchMock.client.copyAsManualRow.mock.calls).toEqual([['rec_wb_plm', { sheetId: 'sheet_wb', expectedVersion: 5 }, guard]])
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_new' })
    expect(pasteCount()).toBe(1)
  })

  it.each(['saving', 'opening', 'notification pending'])('keeps the newer notification when pasting a row (%s)', async (phase) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['rec_wb_plm'])
    const client = workbenchMock.client
    const row = (id: string) => ({ record: { id, version: 1, data: {} }, rowActions: MANUAL_ACTIONS })
    let finishPaste!: () => void
    const deferred = new Promise(resolve => { finishPaste = () => resolve(row('rec_new')) })
    client.copyAsManualRow.mockReturnValueOnce(phase === 'opening' ? Promise.resolve(row('rec_new')) : deferred)
    client.getRecord.mockResolvedValue(row('rec_new'))
    if (phase === 'opening') client.getRecord.mockReturnValueOnce(deferred)
    const running = pasteRows('keyboard')
    await flushUi()
    expect(client.copyAsManualRow).toHaveBeenCalledOnce()
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 1 : 0)

    let finishBell!: () => void
    client.getRecord.mockReturnValueOnce(new Promise(resolve => { finishBell = () => resolve(row('rec_bell')) }))
    client.getRecordSubscriptionUnreadCount = vi.fn().mockResolvedValue(0)
    client.listRecordSubscriptionNotifications = vi.fn().mockResolvedValue([{
      id: 'notification', sheetId: 'sheet_wb', recordId: 'rec_bell', userId: 'synthetic',
      eventType: 'notification.sent', actorId: null, revisionId: null, commentId: null, message: 'Reminder',
      createdAt: '2026-06-16T00:00:00Z', readAt: '2026-06-16T00:01:00Z',
    }])
    await openBellItem()
    expect(client.getRecord).toHaveBeenLastCalledWith('rec_bell', { sheetId: 'sheet_wb', viewId: 'view_wb' })
    if (phase !== 'notification pending') {
      finishBell()
      await flushUi()
      expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_bell' })
    }
    finishPaste()
    await running
    if (phase === 'notification pending') {
      finishBell()
      await flushUi()
    }
    expect(client.getRecord).toHaveBeenCalledTimes(phase === 'opening' ? 2 : 1)
    expect(captured.MetaRecordInspector!.record).toMatchObject({ id: 'rec_bell' })
    expect(showSuccessSpy.mock.calls.map(([text]) => text)).toEqual(['已新增 1 行'])
  })

  it('an ordinary sheet uses the duplicate route', async () => {
    await mount('grid', { ...WRITER_CAPS })
    workbenchMock.client.duplicateRecord = vi.fn().mockResolvedValue({ record: null })
    await copyRows(['rec_wb_plm'])
    await pasteRows()
    expect(workbenchMock.client.duplicateRecord.mock.calls).toEqual([['rec_wb_plm', { sheetId: 'sheet_wb' }, guard]])
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
  })

  it.each([['several rows', ['rec_wb_plm', 'rec_wb_manual'], 'menu'], ['the keyboard', ['rec_wb_plm'], 'keyboard']])('%s: asks first, and a refusal adds nothing', async (_label, ids, source) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await mount('grid', withBlock())
    await copyRows(ids)
    await pasteRows(source)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
  })

  const refusal = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, code })

  it('skips a row the server refuses, adds the others, and keeps only the refused one', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a', 'gone', 'c'])
    workbenchMock.client.copyAsManualRow
      .mockResolvedValueOnce({ record: null })
      .mockRejectedValueOnce(refusal(404, '源行已删除'))
      .mockResolvedValueOnce({ record: null })
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow.mock.calls.map(([id]: [string]) => id)).toEqual(['a', 'gone', 'c'])
    expect(showErrorSpy).toHaveBeenCalledWith('已新增 2 行，1 行未新增。原因：源行已删除')
    expect(showSuccessSpy).not.toHaveBeenCalled()
    expect(pasteCount()).toBe(1)
  })

  it.each([
    ['a dropped connection', new Error('网络中断')],
    ['no answer at all (status 0)', refusal(0, '无法连接', 'NETWORK_UNAVAILABLE')],
    ['an answer a gateway rewrote', refusal(403, '网关改写', 'GATEWAY_INTERFERENCE')],
    ['a gateway error', refusal(502, '网关错误')],
  ])('%s: stops, never offers the unconfirmed row again, keeps the rest', async (_label, error) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a', 'b', 'c'])
    workbenchMock.client.copyAsManualRow.mockResolvedValueOnce({ record: null }).mockRejectedValueOnce(error)
    await pasteRows()
    expect(showErrorSpy.mock.calls[0][0]).toContain('已新增 1 行，1 行未新增，1 行结果不明，请先在表中核对')
    expect(gridMock.loadViewData).toHaveBeenCalled()
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow.mock.calls.map(([id]: [string]) => id)).toEqual(['a', 'b', 'c'])
  })

  it('备料: sends the parent as copied, says it comes along, and reports a parent that changed since', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const pair = { code: 'parent_code', name: 'parent_name' }
    Object.assign(gridMock.rows.value[1].data, { [pair.code]: 'A-1', [pair.name]: 'Assembly A' })
    await mount('grid', withBlock({ ...BLOCK, parentFieldIds: pair, componentCodeFieldId: F.code, componentNameFieldId: F.name }))
    const plm = gridMock.rows.value[1].id
    const other = gridMock.rows.value[0].id
    await copyRows([plm, other])
    gridMock.rows.value[1].data[pair.code] = 'A-2'
    workbenchMock.client.copyAsManualRow
      .mockRejectedValueOnce(refusal(409, 'changed', 'STALE_MANUAL_ROW_PARENT')).mockResolvedValueOnce({ record: null })
    await pasteRows()
    expect(confirm.mock.calls[0][0]).toContain('进度与回复、PLM 身份列不复制），父组件能带上的一并带上')
    expect(workbenchMock.client.copyAsManualRow.mock.calls).toEqual([
      [plm, { sheetId: 'sheet_wb', expectedVersion: 5, expectedParent: { code: 'A-1', name: 'Assembly A' } }, guard],
      // Copied while it had none: said too, so that it is not added under a parent it gets before the paste.
      [other, { sheetId: 'sheet_wb', expectedVersion: 3, expectedParent: null }, guard],
    ])
    expect(showErrorSpy.mock.calls[0][0]).toContain(manualRowLabel('parent.changed', true))
  })

  it('「复制为新行（N 行）」 asks once, adds the checked rows in order, and leaves rows copied earlier waiting', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['earlier'])
    const run = async () => { await (captured.MetaGridTable!.onCopyAsNewRows as (ids: string[]) => Promise<void>)(['a', 'b']); await flushUi() }
    await run()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
    expect(pasteCount()).toBe(1)
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    await run()
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(workbenchMock.client.copyAsManualRow.mock.calls.map(([id]: [string]) => id)).toEqual(['a', 'b'])
    expect(pasteCount()).toBe(1)
    workbenchMock.client.copyAsManualRow.mockReset().mockRejectedValueOnce(refusal(404, '源行已删除')).mockResolvedValue({ record: null })
    await run()
    expect(showErrorSpy).toHaveBeenCalledWith('已新增 1 行，1 行未新增。原因：源行已删除')
    // The refused row is not put on the clipboard: the system clipboard still holds the text of 「earlier」.
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow.mock.calls.map(([id]: [string]) => id)).toEqual(['a', 'b', 'earlier'])
  })

  it('an empty copy (a cell was copied since) withdraws the waiting rows', async () => {
    await mount('grid', withBlock())
    await copyRows(['a'])
    await copyRows([])
    expect(pasteCount()).toBe(0)
  })

  it('leaving the sheet mid-paste stops the remaining rows; the clipboard is not offered on another sheet', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a', 'b'])
    let finish!: (value: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const running = pasteRows()
    await flushUi()
    await pasteRows()
    workbenchMock.activeSheetId.value = 'sheet_other'
    await flushUi()
    finish({ record: { id: 'a2', version: 1, data: {} } })
    await running
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledTimes(1)
    expect(pasteCount()).toBe(0)
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledTimes(1)
  })

  it('leaving the view mid-paste stops the rest, also when the user is back before the answer', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a', 'b'])
    let finish!: (value: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const running = pasteRows()
    await flushUi()
    const view = workbenchMock.activeViewId.value
    workbenchMock.activeViewId.value = 'view_other'
    workbenchMock.activeViewId.value = view
    finish({ record: null })
    await running
    expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).toHaveBeenCalledWith('已新增 1 行，1 行未新增。')
    expect(pasteCount()).toBe(1)
  })

  it('a last row added while the user left and came back is reported and shown', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a'])
    let finish!: (value: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const running = pasteRows()
    await flushUi()
    const view = workbenchMock.activeViewId.value
    workbenchMock.activeViewId.value = 'view_other'
    workbenchMock.activeViewId.value = view
    await flushUi()
    gridMock.loadViewData.mockClear()
    finish({ record: { id: 'a2', version: 1, data: {} } })
    await running
    expect(gridMock.loadViewData).toHaveBeenCalled()
    expect(showSuccessSpy.mock.calls.map(call => call[0])).toEqual(['已新增 1 行'])
  })

  const pasteThenFinish = async (meanwhile: () => void) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a'])
    let finish!: (value: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const running = pasteRows()
    await flushUi()
    meanwhile()
    await flushUi()
    gridMock.loadViewData.mockClear()
    finish({ record: null })
    await flushUi()
    return { running }
  }
  const said = () => showSuccessSpy.mock.calls.map(call => call[0])

  it('the rows are read again also while sort/filter edits are staged: a read does not save them', async () => {
    try {
      await (await pasteThenFinish(() => { gridMock.sortFilterDirty.value = true })).running
      expect(gridMock.loadViewData).toHaveBeenCalledTimes(1)
      expect(said()).toEqual(['已新增 1 行'])
    } finally { gridMock.sortFilterDirty.value = false }
  })

  it('a page requested meanwhile arrives before the refresh, which then reads that page', async () => {
    const page = gridMock.page.value
    try {
      const { running } = await pasteThenFinish(() => { gridMock.loading.value = true })
      expect(gridMock.loadViewData).not.toHaveBeenCalled()
      // The result does not wait for that page, however slow it is.
      expect(said()).toEqual(['已新增 1 行'])
      gridMock.page.value = { ...page, offset: 50 }
      gridMock.loading.value = false
      await running
      expect(gridMock.loadViewData.mock.calls).toEqual([[50]])
    } finally { gridMock.page.value = page; gridMock.loading.value = false }
  })

  it('a paste that ends on another sheet names the sheet that got the row', async () => {
    let name = ''
    await (await pasteThenFinish(() => {
      name = workbenchMock.sheets.value.find((sheet: { id: string }) => sheet.id === 'sheet_wb').name
      workbenchMock.activeSheetId.value = 'sheet_other'
      // Another base: its sheets replace the list.
      workbenchMock.sheets.value = [{ id: 'sheet_other', name: 'Other' }]
    })).running
    expect(said()).toEqual([`「${name}」：已新增 1 行`])
  })

  it.each([[0, true], [502, true], [404, false]])('「复制为新行」 of one row, status %s: warns that the row may exist: %s', async (status, warns) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    workbenchMock.client.copyAsManualRow.mockRejectedValueOnce(refusal(status, '原因'))
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)('rec_wb_plm')
    expect(showErrorSpy).toHaveBeenCalledWith(warns ? '不确定这一行是否已新增，请先在表中核对，避免重复。 原因' : '原因')
  })

  it('a one-step copy that ends after the account changed leaves nothing behind for the next user', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    let fail!: (error: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
    const running = (captured.MetaGridTable!.onCopyAsNewRows as (ids: string[]) => Promise<void>)(['a', 'b'])
    await flushUi()
    const assertSession = workbenchMock.client.copyAsManualRow.mock.calls[0][2] as () => void
    expect(assertSession).not.toThrow()
    const before = gridMock.isWriteIdentityCurrent
    gridMock.isWriteIdentityCurrent = () => false
    try {
      expect(assertSession).toThrow()
      fail(refusal(404, '旧账号的提示'))
      await running
      expect(workbenchMock.client.copyAsManualRow).toHaveBeenCalledTimes(1)
      expect(showErrorSpy).not.toHaveBeenCalled()
      expect(pasteCount()).toBe(0)
    } finally {
      gridMock.isWriteIdentityCurrent = before
    }
  })

  it('「复制为新行」 of one row names its parent and has the server check it', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const pair = { code: 'parent_code', name: 'parent_name' }
    Object.assign(gridMock.rows.value[1].data, { [pair.code]: 'A-1', [pair.name]: 'Assembly A' })
    await mount('grid', withBlock({ ...BLOCK, parentFieldIds: pair, componentCodeFieldId: F.code, componentNameFieldId: F.name }))
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    const id = gridMock.rows.value[1].id
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)(id)
    expect(confirm.mock.calls[0][0]).toContain('Assembly A')
    expect(workbenchMock.client.copyAsManualRow.mock.calls).toEqual([[id, { sheetId: 'sheet_wb', expectedVersion: 5, expectedParent: { code: 'A-1', name: 'Assembly A' } }]])
  })

  it('备料: a parent without a 图号 is not named, only the version: a restored row keeps its name but no longer its link', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const pair = { code: 'parent_code', name: 'parent_name' }
    Object.assign(gridMock.rows.value[0].data, { [pair.code]: null, [pair.name]: 'Assembly' })
    await mount('grid', withBlock({ ...BLOCK, parentFieldIds: pair, componentCodeFieldId: F.code, componentNameFieldId: F.name,
      allowUnnumberedParents: true, stableParentOptions: true }))
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    const id = 'rec_wb_manual'
    await (captured.MetaGridTable!.onCopyAsNewRow as (id: string) => Promise<void>)(id)
    await (captured.MetaGridTable!.onCopyAsNewRows as (ids: string[]) => Promise<void>)([id])
    await copyRows([id])
    await pasteRows()
    await (captured.MetaGridTable!.onSelectRecord as (id: string) => Promise<void>)(id)
    await (captured.MetaRecordInspector!.onManualCopy as () => Promise<void>)()
    expect(workbenchMock.client.copyAsManualRow.mock.calls.map(([source, sent]: [string, unknown]) => [source, sent]))
      .toEqual(Array.from({ length: 4 }, () => [id, { sheetId: 'sheet_wb', expectedVersion: 3 }]))
  })

  it('备料: the row version is sent as copied: parents can share both texts, so the pair does not tell them apart', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const pair = { code: 'parent_code', name: 'parent_name' }
    const row = gridMock.rows.value.find((r: { id: string }) => r.id === 'rec_wb_manual')
    Object.assign(row.data, { [pair.code]: 'A-1', [pair.name]: 'Assembly' })
    await mount('grid', withBlock({ ...BLOCK, parentFieldIds: pair, componentCodeFieldId: F.code, componentNameFieldId: F.name,
      allowUnnumberedParents: true, stableParentOptions: true }))
    await copyRows([row.id])
    const copied = row.version
    row.version++
    workbenchMock.client.copyAsManualRow.mockResolvedValue({ record: null })
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow.mock.calls).toEqual([
      [row.id, { sheetId: 'sheet_wb', expectedParent: { code: 'A-1', name: 'Assembly' }, expectedVersion: copied }, guard],
    ])
  })

  it('a parent changed since is said first: that row must be copied again', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock())
    await copyRows(['a', 'b'])
    workbenchMock.client.copyAsManualRow.mockRejectedValueOnce(refusal(404, '源行已删除'))
      .mockRejectedValueOnce(refusal(409, 'changed', 'STALE_MANUAL_ROW_PARENT'))
    await pasteRows()
    expect(showErrorSpy.mock.calls.at(-1)![0]).toContain(manualRowLabel('parent.changed', true))
  })

  it('shows the checkboxes to someone who may only copy, also while a copy runs', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    await mount('grid', withBlock(BLOCK, { canEditRecord: false, canDeleteRecord: false }))
    expect(captured.MetaGridTable!['enable-multi-select']).toBe(true)
    let finish!: (value: unknown) => void
    workbenchMock.client.copyAsManualRow.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await copyRows(['a'])
    const running = pasteRows()
    await flushUi()
    expect(captured.MetaGridTable!['can-copy-as-new-row']).toBe(false)
    expect(captured.MetaGridTable!['enable-multi-select']).toBe(true)
    finish({ record: null })
    await running
  })

  it('refuses when adding rows is not allowed', async () => {
    await mount('grid', withBlock({ ...BLOCK, state: 'disabled' }))
    await copyRows(['rec_wb_plm'])
    await pasteRows()
    expect(workbenchMock.client.copyAsManualRow).not.toHaveBeenCalled()
  })

  it('deleting from the menu asks first', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    gridMock.deleteRecord = vi.fn().mockResolvedValue(true)
    await mount('grid', withBlock())
    const remove = captured.MetaGridTable!.onDeleteRows as (ids: string[]) => Promise<void>
    await remove(['rec_wb_manual'])
    expect(confirm).toHaveBeenCalledWith('确定删除 1 行吗？')
    await (remove as (ids: string[], selected: number) => Promise<void>)(['rec_wb_manual'], 2)
    expect(confirm).toHaveBeenLastCalledWith('选中的 2 行里有 1 行可以删除，其余保留。确定删除这 1 行吗？')
    expect(gridMock.deleteRecord).not.toHaveBeenCalled()
  })
})

describe('Workbench manual rows filter', () => {
  it('offers read-only filtering independently of the write capability and scopes the footer totals', async () => {
    const readerCaps = { ...WRITER_CAPS, canCreateRecord: false, canEditRecord: false, canDeleteRecord: false }
    await mount('grid', { ...readerCaps, stockPreparationManualRowsFilter: true })
    workbenchMock.views.value[0].config = { aggregations: { [F.total]: 'sum' } }
    await flushUi()

    expect(captured.MetaGridTable!['manual-row-filter-available']).toBe(true)
    expect(captured.MetaGridTable!['manual-row-create']).toBe(false)
    const toggleFilter = captured.MetaGridTable!.onToggleManualRowFilter as () => void
    toggleFilter()
    await flushUi()
    expect(gridMock.setManualRowsOnly).toHaveBeenCalledWith(true)
    expect(captured.MetaGridTable!['manual-rows-only']).toBe(true)
    expect(captured.MetaGridTable!['infinite-scroll']).toBe(false)
    expect(workbenchMock.client.aggregateView).toHaveBeenLastCalledWith(expect.objectContaining({ manualRowsOnly: true }))

    workbenchMock.capabilities.value = readerCaps
    await flushUi()
    expect(gridMock.setManualRowsOnly).toHaveBeenLastCalledWith(false)
    expect(captured.MetaGridTable!['manual-row-filter-available']).toBe(false)
    expect(workbenchMock.client.aggregateView).toHaveBeenLastCalledWith(expect.objectContaining({ manualRowsOnly: undefined }))
  })
})

describe('Workbench batch rows', () => {
  const banner = () => container!.querySelector('[data-testid="batch-rows-banner"]')
  it('scopes the grid, the footer totals and the banner to the linked batch until the whole table is asked for', async () => {
    useLocale().setLocale('zh-CN')
    routeProps.value = { sheetId: 'sheet_wb', viewId: 'view_wb', batchRows: 'instance-1' }
    Object.assign(gridMock, { batchRowsTotal: ref(3), loadError: ref(null) })
    await mount('grid', WRITER_CAPS)
    workbenchMock.views.value[0].config = { aggregations: { [F.total]: 'sum' } }
    await flushUi()
    const scope = (capturedGridOptions as unknown as { batchRows: { value: string | undefined } }).batchRows
    expect(scope.value).toBe('instance-1')
    expect(banner()?.textContent).toContain('本批 3 条，当前显示 2 条')
    expect(banner()?.textContent).toContain('其余 1 条')
    expect(workbenchMock.client.aggregateView).toHaveBeenLastCalledWith(expect.objectContaining({ batchRows: 'instance-1' }))

    ;(gridMock as unknown as { loadError: { value: unknown } }).loadError.value = { kind: 'failed', batchRows: true }
    await flushUi()
    expect(banner()?.getAttribute('role')).toBe('alert')
    expect(banner()?.textContent).toContain('无法只显示本批记录')
    expect(container!.querySelector('[data-testid="workbench-view-load-error"]')).toBeNull()

    container!.querySelector<HTMLButtonElement>('[data-testid="batch-rows-show-all"]')!.click()
    await flushUi()
    expect(scope.value).toBeUndefined()
    expect(banner()).toBeNull()
    expect(workbenchMock.client.aggregateView).toHaveBeenLastCalledWith(expect.objectContaining({ batchRows: undefined }))
  })
})

describe('Workbench stock-prep effective demand dates', () => {
  it('loads only for a registered project reader and invalidates dates on edits, paging and access loss', async () => {
    const reader = { ...WRITER_CAPS, canCreateRecord: false, canEditRecord: false }
    await mount('grid', reader)
    const readDates = workbenchMock.client.getStockPrepDemandDates
    const projection = () => captured.MetaGridTable!['effective-demand-dates'] as GridDemandDates | null
    expect(readDates).not.toHaveBeenCalled()
    workbenchMock.capabilities.value = { ...reader, stockPreparationManualRowsFilter: true }
    await flushUi()
    expect(readDates).toHaveBeenLastCalledWith('sheet_wb', ['rec_wb_manual', 'rec_wb_plm'], expect.any(AbortSignal))
    expect(projection()!.byRecord.size).toBe(2)

    const readsBeforeEdit = readDates.mock.calls.length
    readDates.mockResolvedValueOnce({
      available: true, manualDateFieldId: F.notes,
      dates: [{ recordId: 'rec_wb_plm', effectiveDemandDate: '2026-12-17', status: 'calculated', valid: true }],
    })
    gridMock.rows.value[0].version += 1
    await flushUi()
    expect(readDates.mock.calls.length).toBe(readsBeforeEdit + 1)
    expect(projection()!.byRecord.get('rec_wb_plm')?.effectiveDemandDate).toBe('2026-12-17')

    gridMock.rows.value = [gridMock.rows.value[1]]
    await flushUi()
    expect([...projection()!.byRecord.keys()]).toEqual(['rec_wb_plm'])
    workbenchMock.viewPermissions.value = { view_wb: { canAccess: false } }
    await flushUi()
    expect(projection()).toBeNull()

    workbenchMock.capabilities.value = reader
    workbenchMock.activeSheetId.value = 'ordinary-sheet'
    await flushUi()
    expect(readDates.mock.calls.map((call: unknown[]) => call[0])).not.toContain('ordinary-sheet')
  })
})
