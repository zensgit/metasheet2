/**
 * 客户反馈 2026-09-24 #5 (裁定见 PR #6074 §2 「5 新视图与 All Records 不一致」) — the REAL create-view entry point.
 *
 * The customer created the new view from 视图管理 → 新建视图. MultitableWorkbench.vue onCreateView does
 * `workbench.selectView(res.view.id)` and then, in the SAME tick, `await grid.loadViewData(...)`. That explicit
 * load runs BEFORE useMultitableGrid's (pre-flush) view-switch watcher resets the toolbar state, so if the
 * user had STAGED a sort/filter edit in the previous view without clicking 应用 (sortFilterDirty = true), the
 * load's "persist dirty sort/filter first" step used to PATCH the previous view's rules into the brand-new view
 * — the exact 排序 3 / ▼ 唯一键 symptom, now stored in the DB.
 *
 * Unlike multitable-view-switch-sort-filter.spec.ts (which drives the composable directly), this spec mounts
 * the real MultitableWorkbench with the REAL useMultitableGrid, the REAL MetaToolbar and the REAL MetaViewManager,
 * and creates the view by typing a name into the add-view row and clicking 添加. Only the workbench data
 * composable, the realtime/comment plumbing and unrelated child views are stubbed; the grid's HTTP client
 * (the shared `multitableClient`) is backed by an in-memory view store that mimics PATCH /views/:id.
 *
 * #6075 review round 2 adds the other real workbench entry points of the same leak class (second describe):
 *  - a 视图管理 config save and a 配置历史 revert of the CURRENT view discard the toolbar's staged, unapplied
 *    sort/filter edits instead of PATCHing them over what the dialog / revert just wrote;
 *  - in personal mode, a column drag while the view's load is in flight writes no personal column order.
 * The MetaGridTable stub renders the sortRules the workbench hands it (data-sort-rules), so every staged edit is
 * asserted to have really happened before the step that must not persist it.
 *
 * #6075 review round 3 (third describe): a rejected toolbar write shows the values-free toast (S2); the 视图管理 save and
 * the 配置历史 revert discard BEFORE their write, so a realtime reload inside that window PATCHes nothing, discard again
 * after it succeeded, and put the staged edit back when it fails (S3); only a save of the CURRENT view that carries
 * sortInfo / filterInfo discards (N4). The realtime reload is the one the workbench hands the (mocked)
 * useMultitableSheetRealtime.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computed, createApp, defineComponent, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { compileStyle, parse } from 'vue/compiler-sfc'

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: vi.fn().mockResolvedValue(undefined) }),
  }
})

function stubComponent(name: string) {
  return defineComponent({
    name,
    render() {
      return h('div', { [`data-stub-${name}`]: 'true' })
    },
  })
}

let workbenchMock: any
let canManageViews = true

vi.mock('../src/multitable/composables/useMultitableWorkbench', () => ({
  useMultitableWorkbench: () => workbenchMock,
}))

vi.mock('../src/multitable/composables/useMultitableCapabilities', () => ({
  useMultitableCapabilities: () => ({
    canRead: ref(true),
    canCreateRecord: ref(true),
    canEditRecord: ref(true),
    canDeleteRecord: ref(true),
    canManageFields: ref(true),
    canManageSheetAccess: ref(true),
    canManageViews: ref(canManageViews),
    canComment: ref(true),
    canManageAutomation: ref(false), canExport: ref(true),
  }),
}))

vi.mock('../src/multitable/composables/useMultitableComments', () => ({
  useMultitableComments: () => ({
    comments: ref([]),
    loading: ref(false),
    submitting: ref(false),
    resolvingIds: ref<string[]>([]),
    updatingIds: ref<string[]>([]),
    deletingIds: ref<string[]>([]),
    reactingKeys: ref<string[]>([]),
    error: ref<string | null>(null),
    loadComments: vi.fn(),
    addComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
    resolveComment: vi.fn(),
    addReaction: vi.fn(),
    removeReaction: vi.fn(),
  }),
}))

vi.mock('../src/multitable/composables/useMultitableCommentInbox', () => ({
  useMultitableCommentInbox: () => ({
    unreadCount: ref(0),
    refreshUnreadCount: vi.fn().mockResolvedValue(0),
  }),
}))

vi.mock('../src/multitable/composables/useMultitableCommentRealtime', () => ({
  useMultitableCommentRealtime: vi.fn(),
}))

vi.mock('../src/multitable/composables/useMultitableSheetRealtime', () => ({
  useMultitableSheetRealtime: vi.fn(),
}))

vi.mock('../src/multitable/import/bulk-import', () => ({
  bulkImportRecords: vi.fn(),
}))

// NOT mocked on purpose: useMultitableGrid, MetaToolbar.vue, MetaViewManager.vue.
vi.mock('../src/multitable/components/MetaSheetViewRail.vue', () => ({ default: stubComponent('MetaSheetViewRail') }))
// MetaGridTable stub that renders the sortRules (and the view-settings lock) the workbench hands it and can emit
// reorder-field and the header / footer events that write view settings.
const gridTableProbe = vi.hoisted(() => ({
  emitReorder: null as null | ((fromId: string, toId: string) => void),
  emit: null as null | ((event: 'toggle-sort' | 'set-frozen' | 'set-frozen-rows' | 'set-aggregation' | 'resize-column' | 'toggle-group' | 'set-page-size', ...args: unknown[]) => void),
}))
vi.mock('../src/multitable/components/MetaGridTable.vue', () => ({
  default: defineComponent({
    name: 'MetaGridTable',
    props: {
      sortRules: { type: Array, default: () => [] },
      sortLocked: { type: Boolean, default: false },
      viewSettingsLockedHint: { type: String, default: null },
      rowDensity: { type: String, default: '' },
      collapsedGroupKeys: { type: Array, default: () => [] },
      columnWidths: { type: Object, default: () => ({}) },
      visibleFields: { type: Array, default: () => [] },
    },
    emits: ['reorder-field', 'toggle-sort', 'set-frozen', 'set-frozen-rows', 'set-aggregation', 'resize-column', 'toggle-group', 'set-page-size'],
    setup(props, { emit }) {
      gridTableProbe.emitReorder = (fromId: string, toId: string) => emit('reorder-field', fromId, toId)
      gridTableProbe.emit = (event, ...args) => emit(event, ...args)
      return () => h('div', {
        'data-stub-MetaGridTable': 'true', 'data-sort-rules': JSON.stringify(props.sortRules),
        'data-sort-locked': String(props.sortLocked), 'data-view-locked-hint': props.viewSettingsLockedHint ?? '',
        'data-row-density': props.rowDensity, 'data-collapsed': JSON.stringify(props.collapsedGroupKeys),
        'data-widths': JSON.stringify(props.columnWidths),
        'data-columns': (props.visibleFields as Array<{ id: string }>).map((field) => field.id).join(' '),
      })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaFormView.vue', () => ({ default: stubComponent('MetaFormView') }))
vi.mock('../src/multitable/components/MetaRecordInspector.vue', () => ({ default: stubComponent('MetaRecordInspector') }))
vi.mock('../src/multitable/components/MetaCommentsDrawer.vue', () => ({ default: stubComponent('MetaCommentsDrawer') }))
vi.mock('../src/multitable/components/MetaLinkPicker.vue', () => ({ default: stubComponent('MetaLinkPicker') }))
const fieldManagerProbe = vi.hoisted(() => ({
  fields: [] as string[],
  move: null as null | ((id: string, takePlaceOf: string) => void),
  saveFormula: null as null | ((id: string, expression: string) => void),
}))
vi.mock('../src/multitable/components/MetaFieldManager.vue', () => ({
  default: defineComponent({
    name: 'MetaFieldManager',
    props: { fields: { type: Array, default: () => [] } },
    emits: ['update-field'],
    setup(props, { emit }) {
      fieldManagerProbe.move = (id, takePlaceOf) => emit('update-field', id, { takePlaceOf })
      fieldManagerProbe.saveFormula = (id, expression) => emit('update-field', id, { property: { expression } })
      return () => {
        fieldManagerProbe.fields = (props.fields as Array<{ id: string }>).map((field) => field.id)
        return h('div', { 'data-stub-MetaFieldManager': 'true' })
      }
    },
  }),
}))
vi.mock('../src/multitable/components/MetaKanbanView.vue', () => ({ default: stubComponent('MetaKanbanView') }))
// MetaGalleryView stub that renders what the workbench hands every in-place-settings view (the active view's id and
// stored config, the lock hint, the refused-write count) and can emit update-view-config.
const galleryProbe = vi.hoisted(() => ({ emitConfig: null as null | ((config: Record<string, unknown>) => void) }))
vi.mock('../src/multitable/components/MetaGalleryView.vue', () => ({
  default: defineComponent({
    name: 'MetaGalleryView',
    props: {
      viewId: { type: String, default: '' },
      viewConfig: { type: Object, default: null },
      viewSettingsLockedHint: { type: String, default: null },
      viewConfigRefusals: { type: Number, default: -1 },
    },
    emits: ['update-view-config'],
    setup(props, { emit }) {
      galleryProbe.emitConfig = (config) => emit('update-view-config', { config })
      return () => h('div', {
        'data-stub-MetaGalleryView': 'true', 'data-view-id': props.viewId, 'data-view-config': JSON.stringify(props.viewConfig),
        'data-view-locked-hint': props.viewSettingsLockedHint ?? '', 'data-refusals': String(props.viewConfigRefusals),
      })
    },
  }),
}))
vi.mock('../src/multitable/components/MetaCalendarView.vue', () => ({ default: stubComponent('MetaCalendarView') }))
vi.mock('../src/multitable/components/MetaTimelineView.vue', () => ({ default: stubComponent('MetaTimelineView') }))
vi.mock('../src/multitable/components/MetaImportModal.vue', () => ({ default: stubComponent('MetaImportModal') }))
vi.mock('../src/multitable/components/MetaBasePicker.vue', () => ({ default: stubComponent('MetaBasePicker') }))

const showErrorSpy = vi.fn()
const showToastSpy = vi.fn()
vi.mock('../src/multitable/components/MetaToast.vue', () => ({
  default: defineComponent({
    name: 'MetaToast',
    setup(_, { expose }) {
      expose({ show: showToastSpy, showError: showErrorSpy, showSuccess: vi.fn() })
      return () => h('div', { 'data-toast': 'true' })
    },
  }),
}))

import MultitableWorkbench from '../src/multitable/views/MultitableWorkbench.vue'
import MetaToolbar from '../src/multitable/components/MetaToolbar.vue'
import { multitableClient } from '../src/multitable/api/client'
import { useMultitableSheetRealtime } from '../src/multitable/composables/useMultitableSheetRealtime'
import { useLocale } from '../src/composables/useLocale'

type StoredView = {
  id: string
  sheetId: string
  name: string
  type: string
  sortInfo: Record<string, unknown>
  filterInfo: Record<string, unknown>
  groupInfo: Record<string, unknown>
  hiddenFieldIds: string[]
  config?: Record<string, unknown>
}

const FIELDS = [
  { id: 'fld_title', name: 'Title', type: 'string' },
  { id: 'fld_key', name: '唯一键', type: 'string' },
  { id: 'fld_owner', name: 'Owner', type: 'string' },
]

// The customer's All Records: 3 sort rules (▼ on 唯一键) + 1 filter condition.
function allRecords(): StoredView {
  return {
    id: 'view_grid',
    sheetId: 'sheet_orders',
    name: 'All Records',
    type: 'grid',
    sortInfo: { rules: [
      { fieldId: 'fld_title', desc: false },
      { fieldId: 'fld_key', desc: true },
      { fieldId: 'fld_owner', desc: false },
    ] },
    filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_owner', operator: 'contains', value: 'ops' }] },
    groupInfo: {},
    hiddenFieldIds: [],
  }
}

async function flushUi(cycles = 8): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

// A second grid view with its own hidden column — only present in the personal-mode setup.
function otherView(): StoredView {
  return {
    id: 'view_other', sheetId: 'sheet_orders', name: 'Ops view', type: 'grid',
    sortInfo: {}, filterInfo: {}, groupInfo: {}, hiddenFieldIds: ['fld_key'],
  }
}

// `readOnlyViews` (owner decision 2026-12-24): the server annotated these views `canConfigure: false` for this member —
// a read grant on a view of a sheet where they hold view management.
// `galleries`: two more views, both galleries with their own stored config. `viewPermissions`: the sheet context's
// annotation, as given. `loadedViewPermissions`: what GET /view answers for a view once its data arrives.
type ViewPermission = { canAccess: boolean; canConfigure: boolean; canDelete: boolean }
function setup(opts: {
  personal?: boolean; extraView?: boolean; readOnlyViews?: string[]; galleries?: boolean
  viewPermissions?: Record<string, ViewPermission>; loadedViewPermissions?: Record<string, ViewPermission>
  fields?: typeof FIELDS
} = {}) {
  // In-memory view store behind the grid's client (POST /views stores `{}` facets for a blank create).
  const store: Record<string, StoredView> = opts.personal || opts.extraView
    ? { view_grid: allRecords(), view_other: otherView() }
    : { view_grid: allRecords() }
  if (opts.galleries) {
    store.view_gal_a = { ...otherView(), id: 'view_gal_a', name: 'Gallery A', type: 'gallery', hiddenFieldIds: [], config: { columns: 2 } }
    store.view_gal_b = { ...otherView(), id: 'view_gal_b', name: 'Gallery B', type: 'gallery', hiddenFieldIds: [], config: { columns: 4 } }
  }
  // #6075 round 3 knobs. `forbiddenUpdates`: a view id here answers the grid's AND the workbench's PATCHes with a 403
  // (a viewer without canManageViews), shaped like the MultitableApiError client.ts throws. `parkWorkbenchUpdates` /
  // `parkRestore`: the workbench's own PATCH (视图管理 save) / the config-restore execute is parked until the test lands
  // it; `failRestore`: the execute answers 403.
  const forbiddenUpdates = new Set<string>()
  const forbidden = () => Object.assign(new Error('Forbidden'), { name: 'MultitableApiError', status: 403, code: 'FORBIDDEN' })
  const control = { parkWorkbenchUpdates: false, parkRestore: false, failRestore: false }
  const parked: Array<() => void> = []
  const landParked = () => {
    const next = parked.shift()
    if (!next) throw new Error('nothing is parked')
    next()
  }
  // A view id here makes its loads WAIT until release() — a slow network.
  let held: { viewId: string; gate: Promise<void> } | null = null
  const holdLoadsFor = (viewId: string) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    held = { viewId, gate }
    return () => { held = null; release() }
  }
  const loadView = vi.spyOn(multitableClient, 'loadView').mockImplementation(async (params) => {
    const vid = params.viewId ?? ''
    if (held && held.viewId === vid) await held.gate
    const view = store[vid]
    return {
      fields: opts.fields ?? FIELDS,
      rows: [],
      view: view ? JSON.parse(JSON.stringify(view)) : undefined,
      page: { offset: 0, limit: 50, total: 0, hasMore: false },
      ...(opts.loadedViewPermissions?.[vid] ? { meta: { permissions: { viewPermissions: { [vid]: opts.loadedViewPermissions[vid] } } } } : {}),
    } as never
  })
  // Mimics PATCH /views/:id: JSON drops `undefined`, and a key absent from the body KEEPS the stored value.
  const applyPatch = (viewId: string, input: unknown) => {
    const body = JSON.parse(JSON.stringify(input ?? {})) as Partial<StoredView>
    const current = store[viewId]
    if (current) {
      if (body.sortInfo !== undefined) current.sortInfo = body.sortInfo
      if (body.filterInfo !== undefined) current.filterInfo = body.filterInfo
      if (body.groupInfo !== undefined) current.groupInfo = body.groupInfo
      if (body.hiddenFieldIds !== undefined) current.hiddenFieldIds = body.hiddenFieldIds
      if (body.config !== undefined) current.config = body.config
    }
  }
  // The GRID's writes (toolbar / header click / hidden columns) go through the shared multitableClient…
  const updateView = vi.spyOn(multitableClient, 'updateView').mockImplementation(async (viewId, input) => {
    if (forbiddenUpdates.has(viewId)) throw forbidden()
    applyPatch(viewId, input)
    return {} as never
  })
  // …the workbench's own writes (视图管理 save, display prefs) through workbench.client — same server.
  const workbenchUpdateView = vi.fn(async (viewId: string, input: unknown) => {
    if (forbiddenUpdates.has(viewId)) throw forbidden()
    if (control.parkWorkbenchUpdates) {
      await new Promise<void>((resolve) => { parked.push(() => { applyPatch(viewId, input); resolve() }) })
    } else {
      applyPatch(viewId, input)
    }
    return {}
  })

  const activeSheetId = ref('sheet_orders')
  const activeViewId = ref('view_grid')
  // The view list carries each view's stored facets (what /meta returns), so 视图管理 hydrates its drafts from them.
  const listEntry = (view: StoredView) => JSON.parse(JSON.stringify(view)) as StoredView
  const views = ref<StoredView[]>(Object.values(store).map(listEntry))
  const createView = vi.fn(async (input: { sheetId: string; name: string; type: string }) => {
    const created: StoredView = {
      id: 'view_created', sheetId: input.sheetId, name: input.name, type: input.type,
      sortInfo: {}, filterInfo: {}, groupInfo: {}, hiddenFieldIds: [],
    }
    store[created.id] = created
    views.value = [...views.value, listEntry(created)]
    return { view: { ...created } }
  })
  // 配置历史: one revision of All Records' sort; executing its revert restores `{ rules: [Owner ▼] }`.
  const revertedSort = { rules: [{ fieldId: 'fld_owner', desc: true }] }
  const getConfigHistory = vi.fn(async () => [{
    id: 'rev_sort', entityType: 'view', entityId: 'view_grid', action: 'update',
    before: { sortInfo: revertedSort }, after: { sortInfo: allRecords().sortInfo },
    changedKeys: ['sortInfo'], batchId: null, actorId: 'u1', createdAt: '2026-09-24T00:00:00Z',
  }])
  const getConfigRestorePreview = vi.fn(async () => ({
    revisionId: 'rev_sort', entityType: 'view', entityId: 'view_grid', changedKeys: ['sortInfo'],
    current: { sortInfo: allRecords().sortInfo }, target: { sortInfo: revertedSort },
    driftConflict: false, opKind: 'safe', baselineHash: 'h1', previewToken: 'tok_sort',
  }))
  const executeConfigRestore = vi.fn(async () => {
    if (control.failRestore) throw forbidden()
    const apply = () => { store.view_grid.sortInfo = JSON.parse(JSON.stringify(revertedSort)) }
    if (control.parkRestore) await new Promise<void>((resolve) => { parked.push(() => { apply(); resolve() }) })
    else apply()
    return {}
  })
  const deleteView = vi.fn(async () => ({}))
  // Personal column order (only reached in the personal-mode setup).
  const getPersonalViewConfig = vi.fn(async () => ({ viewId: 'view_other', config: null, updatedAt: null }))
  const putPersonalViewConfig = vi.fn(async () => ({ viewId: 'view_other', config: {}, updatedAt: null }))
  workbenchMock = {
    client: {
      listBases: vi.fn().mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] }),
      updateView: workbenchUpdateView,
      getConfigHistory,
      getConfigRestorePreview,
      executeConfigRestore,
      getPersonalViewConfig,
      putPersonalViewConfig,
      loadFormContext: vi.fn(),
      getRecord: vi.fn(),
      createSheet: vi.fn(),
      createBase: vi.fn(),
      createField: vi.fn(),
      preparePersonField: vi.fn(),
      updateField: vi.fn(),
      listFields: vi.fn(async () => ({ fields: opts.fields ?? FIELDS })),
      deleteField: vi.fn(),
      createView,
      deleteView,
      patchRecords: vi.fn(),
      submitForm: vi.fn(),
    },
    sheets: ref([{ id: 'sheet_orders', baseId: 'base_ops', name: 'Orders', description: null }]),
    fields: ref(opts.fields ?? FIELDS),
    views,
    activeBaseId: ref('base_ops'),
    activeSheetId,
    activeViewId,
    capabilities: ref({
      canRead: true, canCreateRecord: true, canEditRecord: true, canDeleteRecord: true, canManageFields: true,
      canManageSheetAccess: true, canManageViews: true, canComment: true, canManageAutomation: false, canExport: true,
      ...(opts.personal ? { personalViewsEnabled: true } : {}),
    }),
    // Personal-mode setup: the actor already has a personal row for view_other ⇒ its toggle is ON.
    ...(opts.personal ? { personalOverrideViewIds: ref(['view_other']) } : {}),
    capabilityOrigin: ref(null),
    fieldPermissions: ref({}),
    viewPermissions: ref({
      ...Object.fromEntries((opts.readOnlyViews ?? []).map((id) => [id, { canAccess: true, canConfigure: false, canDelete: false }])),
      ...opts.viewPermissions,
    }),
    activeView: computed(() => views.value.find((view) => view.id === activeViewId.value) ?? null),
    loading: ref(false),
    error: ref<string | null>(null),
    loadSheets: vi.fn().mockResolvedValue(true),
    loadBaseContext: vi.fn().mockResolvedValue(true),
    // Like the real /meta reload: the view list re-reads each view's stored facets.
    loadSheetMeta: vi.fn(async () => {
      views.value = views.value.map((view) => (store[view.id] ? listEntry(store[view.id]) : view))
      return true
    }),
    switchBase: vi.fn().mockResolvedValue(true),
    syncExternalContext: vi.fn().mockResolvedValue(true),
    selectBase: vi.fn(),
    selectSheet: vi.fn((sheetId: string) => { activeSheetId.value = sheetId }),
    selectView: vi.fn((viewId: string) => { activeViewId.value = viewId }),
  }
  return {
    store, loadView, updateView, workbenchUpdateView, createView, deleteView, activeViewId, holdLoadsFor, revertedSort,
    getConfigHistory, getConfigRestorePreview, executeConfigRestore, getPersonalViewConfig, putPersonalViewConfig,
    forbiddenUpdates, control, landParked, parkedCount: () => parked.length,
  }
}

// The toolbar's sort rules, staged edits included. (The grid table is handed the applied ones.)
const gridSortRules = (root: HTMLElement) => JSON.parse(JSON.stringify(
  (root.querySelector('.meta-toolbar') as HTMLElement & { __vueParentComponent: { props: { sortRules: unknown } } }).__vueParentComponent.props.sortRules,
))
// Remove every rule from the toolbar's sort panel — staged, NOT applied (MetaToolbar remove-sort → grid.removeSortRule).
async function stageRemoveAllSorts(root: HTMLElement) {
  sortTrigger(root).click()
  await flushUi()
  for (let guard = 0; guard < 10; guard += 1) {
    const remove = document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__sort-rule .meta-toolbar__remove') as HTMLButtonElement | null
    if (!remove) break
    remove.click()
    await flushUi()
  }
}

const sortTrigger = (root: HTMLElement) => root.querySelector('.meta-toolbar button[title="Sort"]') as HTMLButtonElement
const filterTrigger = (root: HTMLElement) => root.querySelector('.meta-toolbar button[title="Filter"]') as HTMLButtonElement
const badgeOf = (btn: HTMLElement | null) => btn?.querySelector('.meta-toolbar__badge')?.textContent?.trim() ?? null

describe('MultitableWorkbench 视图管理 → 新建视图: the previous view\'s sort/filter never reaches the new view', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    document.body.innerHTML = ''
    showErrorSpy.mockReset()
    vi.restoreAllMocks()
  })

  it('a STAGED (unapplied) sort edit in All Records is not PATCHed into the view created next', async () => {
    const env = setup()
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component) }))
    app.mount(container!)
    await flushUi()

    // Sanity: All Records shows its 3 sorts + 1 filter through the real grid + real toolbar.
    expect(badgeOf(sortTrigger(container!))).toBe('3')
    expect(badgeOf(filterTrigger(container!))).toBe('1')

    // Stage an edit WITHOUT 应用: flip the 唯一键 rule to ascending in the sort panel (workbench onUpdateSort).
    sortTrigger(container!).click()
    await flushUi()
    const dirSelect = document.querySelectorAll('.meta-toolbar__sort-panel .meta-toolbar__sort-rule')[1]
      .querySelectorAll('select')[1] as HTMLSelectElement
    dirSelect.value = 'asc'
    dirSelect.dispatchEvent(new Event('change'))
    await flushUi()
    // Precondition (#6075 round 2 nit 4): the staged edit really reached the grid state — 唯一键 is now ascending —
    // so the "nothing was written" assertions below cannot pass vacuously on an edit that never happened.
    expect(gridSortRules(container!)).toEqual([
      { fieldId: 'fld_title', direction: 'asc' },
      { fieldId: 'fld_key', direction: 'asc' },
      { fieldId: 'fld_owner', direction: 'asc' },
    ])
    expect(env.updateView).not.toHaveBeenCalled()

    // 视图管理 → type a name in the add-view row → 添加 (MetaViewManager emits create-view → onCreateView).
    ;(Array.from(container!.querySelectorAll('.mt-workbench__mgr-btn')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Views'))!.click()
    await flushUi()
    const nameInput = document.querySelector('.meta-view-mgr__add-row .meta-view-mgr__input') as HTMLInputElement
    expect(nameInput).not.toBeNull()
    nameInput.value = '新视图'
    nameInput.dispatchEvent(new Event('input'))
    await flushUi()
    ;(document.querySelector('.meta-view-mgr__add-row .meta-view-mgr__btn-add') as HTMLButtonElement).click()
    await flushUi()

    expect(env.createView).toHaveBeenCalledTimes(1)
    expect(env.activeViewId.value).toBe('view_created')
    // The new view was never written to — it is still exactly the blank view POST /views created…
    expect(env.updateView.mock.calls.filter(([viewId]) => viewId === 'view_created')).toEqual([])
    expect(env.store.view_created.sortInfo).toEqual({})
    expect(env.store.view_created.filterInfo).toEqual({})
    // …All Records did not receive the discarded staged edit either…
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid).toEqual(allRecords())
    // …and the new view shows blank: no 排序 / 筛选 badge.
    expect(badgeOf(sortTrigger(container!))).toBeNull()
    expect(badgeOf(filterTrigger(container!))).toBeNull()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })
})

describe('MultitableWorkbench #6075 round 2: a 视图管理 save / 配置历史 revert wins over the toolbar\'s unapplied edits', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    document.body.innerHTML = ''
    showErrorSpy.mockReset()
    vi.restoreAllMocks()
  })

  async function mountWorkbench(opts: { personal?: boolean } = {}) {
    const env = setup(opts)
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component) }))
    app.mount(container!)
    await flushUi()
    return env
  }

  it('视图管理 → 配置 → 保存 of the current view: the staged "remove every sort rule" is discarded, not PATCHed over the saved sort', async () => {
    const env = await mountWorkbench()
    expect(badgeOf(sortTrigger(container!))).toBe('3')

    // Staged, NOT applied: remove all 3 rules in the toolbar (the next load would send an explicit `{ rules: [] }`).
    await stageRemoveAllSorts(container!)
    expect(gridSortRules(container!)).toEqual([])
    expect(env.updateView).not.toHaveBeenCalled()

    // 视图管理 → ⚙ All Records → drop the dialog's FIRST sort rule → 保存视图设置.
    ;(Array.from(container!.querySelectorAll('.mt-workbench__mgr-btn')) as HTMLButtonElement[])
      .find((button) => button.textContent?.includes('Views'))!.click()
    await flushUi()
    ;(document.querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement).click()
    await flushUi()
    const sortSection = (document.querySelector('[data-sort-add="true"]') as HTMLElement).closest('.meta-view-mgr__field') as HTMLElement
    const dialogRules = sortSection.querySelectorAll('.meta-view-mgr__rule-row')
    // The dialog hydrated All Records' stored 3 rules (not the toolbar's staged edit).
    expect(dialogRules.length).toBe(3)
    ;(dialogRules[0].querySelector('.meta-view-mgr__action--danger') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('.meta-view-mgr__config-actions .meta-view-mgr__btn-add') as HTMLButtonElement).click()
    await flushUi()

    const savedSort = { rules: [{ fieldId: 'fld_key', desc: true }, { fieldId: 'fld_owner', desc: false }] }
    // The dialog's save went out…
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(env.workbenchUpdateView.mock.calls[0][0]).toBe('view_grid')
    expect((env.workbenchUpdateView.mock.calls[0][1] as { sortInfo?: unknown }).sortInfo).toEqual(savedSort)
    // …the grid wrote NOTHING after it (no `{ rules: [] }` wiping the saved sort)…
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(savedSort)
    // …and the toolbar re-synced from the saved view.
    expect(badgeOf(sortTrigger(container!))).toBe('2')
    expect(gridSortRules(container!)).toEqual([
      { fieldId: 'fld_key', direction: 'desc' },
      { fieldId: 'fld_owner', direction: 'asc' },
    ])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it('配置历史 → 撤销 (revert) restoring the current view\'s sort: the staged toolbar edit is discarded, not PATCHed over it', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    expect(gridSortRules(container!)).toEqual([])
    expect(env.updateView).not.toHaveBeenCalled()

    ;(container!.querySelector('[data-action="open-config-history"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-history-revert"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-restore-confirm-btn"]') as HTMLButtonElement).click()
    await flushUi(12)

    expect(env.executeConfigRestore).toHaveBeenCalledTimes(1)
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(env.revertedSort)
    expect(badgeOf(sortTrigger(container!))).toBe('1')
    expect(gridSortRules(container!)).toEqual([{ fieldId: 'fld_owner', direction: 'desc' }])
  })

  it('personal mode: a column drag while the view\'s load is IN FLIGHT writes no personal column order; once loaded it does', async () => {
    const env = await mountWorkbench({ personal: true })
    const release = env.holdLoadsFor('view_other')
    env.activeViewId.value = 'view_other'
    await flushUi()

    // view_other's hidden list / order are not known yet: an order built from them must not be written.
    gridTableProbe.emitReorder!('fld_owner', 'fld_title')
    await flushUi()
    expect(env.getPersonalViewConfig).not.toHaveBeenCalled()
    expect(env.putPersonalViewConfig).not.toHaveBeenCalled()

    release()
    await flushUi()
    // Loaded (view_other hides 唯一键): the same drag now writes view_other's personal order — so the drop above was
    // the load gate, not personal mode being off.
    gridTableProbe.emitReorder!('fld_owner', 'fld_title')
    await flushUi()
    expect(env.putPersonalViewConfig).toHaveBeenCalledTimes(1)
    expect(env.putPersonalViewConfig).toHaveBeenCalledWith('view_other', { fieldOrder: ['fld_owner', 'fld_title'] })
  })
})

// The workbench's realtime reload: useMultitableSheetRealtime is mocked, so call the reload the workbench handed it —
// what a peer's record edit triggers at any moment, e.g. while a 视图管理 save's PATCH is in flight.
async function realtimeReload(): Promise<void> {
  const options = vi.mocked(useMultitableSheetRealtime).mock.calls.at(-1)?.[0] as unknown as { reloadCurrentSheetPage: () => Promise<void> }
  await options.reloadCurrentSheetPage()
  await flushUi()
}
// Click 应用 in the toolbar's sort panel (opening it first if needed). The button must be there: it shows while rules
// exist or an edit is staged.
async function clickSortApply(root: HTMLElement): Promise<void> {
  let apply = document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__apply') as HTMLButtonElement | null
  if (!apply) {
    sortTrigger(root).click()
    await flushUi()
    apply = document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__apply') as HTMLButtonElement | null
  }
  expect(apply).not.toBeNull()
  apply!.click()
  await flushUi()
}
async function openViewManager(root: HTMLElement): Promise<void> {
  ;(Array.from(root.querySelectorAll('.mt-workbench__mgr-btn')) as HTMLButtonElement[])
    .find((button) => button.textContent?.includes('Views'))!.click()
  await flushUi()
}
const managerRow = (name: string) =>
  Array.from(document.querySelectorAll('.meta-view-mgr__row'))
    .find((row) => row.querySelector('.meta-view-mgr__name')?.textContent === name) as HTMLElement
// 视图管理 → ⚙ on the named view → drop the dialog's FIRST sort rule → 保存视图设置.
async function saveDialogDroppingFirstSortRule(root: HTMLElement, viewName: string): Promise<void> {
  await openViewManager(root)
  ;(managerRow(viewName).querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement).click()
  await flushUi()
  const sortSection = (document.querySelector('[data-sort-add="true"]') as HTMLElement).closest('.meta-view-mgr__field') as HTMLElement
  ;(sortSection.querySelector('.meta-view-mgr__rule-row .meta-view-mgr__action--danger') as HTMLButtonElement).click()
  await flushUi()
  ;(document.querySelector('.meta-view-mgr__config-actions .meta-view-mgr__btn-add') as HTMLButtonElement).click()
  await flushUi()
}
async function renameView(root: HTMLElement, viewName: string, nextName: string): Promise<void> {
  await openViewManager(root)
  ;(managerRow(viewName).querySelector('.meta-view-mgr__action[title="Rename"]') as HTMLButtonElement).click()
  await flushUi()
  const input = document.querySelector('.meta-view-mgr__rename') as HTMLInputElement
  input.value = nextName
  input.dispatchEvent(new Event('input'))
  await flushUi()
  ;(document.querySelector('.meta-view-mgr__action--ok') as HTMLButtonElement).click()
  await flushUi()
}
const DIALOG_SAVED_SORT = { rules: [{ fieldId: 'fld_key', desc: true }, { fieldId: 'fld_owner', desc: false }] }

describe('MultitableWorkbench #6075 round 3: rejected sort/filter writes are shown; the dialog-save / revert window; N4 scope', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    document.body.innerHTML = ''
    showErrorSpy.mockReset()
    vi.restoreAllMocks()
  })

  async function mountWorkbench(opts: { extraView?: boolean } = {}) {
    const env = setup(opts)
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component) }))
    app.mount(container!)
    await flushUi()
    return env
  }

  it('S2: 应用 answered 403 while the reload succeeds — a values-free toast says the sort was not saved', async () => {
    const env = await mountWorkbench()
    env.forbiddenUpdates.add('view_grid') // a viewer without canManageViews
    await stageRemoveAllSorts(container!)
    await clickSortApply(container!)

    expect(env.updateView.mock.calls).toEqual([['view_grid', { sortInfo: { rules: [] } }]])
    expect(env.store.view_grid).toEqual(allRecords())
    // The reload re-synced the stored rules over the rejected edit…
    expect(badgeOf(sortTrigger(container!))).toBe('3')
    // …and the user is told — with the fixed label only (not the server's text, no rule / field names).
    expect(showErrorSpy.mock.calls).toEqual([['Sort/filter could not be saved to the view']])
  })

  it('S3: a realtime reload while the 视图管理 save is IN FLIGHT does not PATCH the staged toolbar edit over it', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    expect(gridSortRules(container!)).toEqual([])

    env.control.parkWorkbenchUpdates = true
    await saveDialogDroppingFirstSortRule(container!, 'All Records')
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(env.parkedCount()).toBe(1)

    // The dialog's PATCH is still in flight: a peer's edit triggers a realtime reload now.
    await realtimeReload()
    expect(env.updateView).not.toHaveBeenCalled()

    env.landParked()
    await flushUi()
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(DIALOG_SAVED_SORT)
    expect(badgeOf(sortTrigger(container!))).toBe('2')
  })

  it('S3: an edit staged WHILE the 视图管理 save is in flight (after a realtime re-sync) is not PATCHed over it either', async () => {
    const env = await mountWorkbench()
    env.control.parkWorkbenchUpdates = true
    await saveDialogDroppingFirstSortRule(container!, 'All Records')
    expect(env.parkedCount()).toBe(1)
    // A realtime reload re-syncs the toolbar to the PRE-save rules (and baseline)…
    await realtimeReload()
    expect(badgeOf(sortTrigger(container!))).toBe('3')
    // …and an edit is staged against them before the save returns.
    await stageRemoveAllSorts(container!)
    expect(gridSortRules(container!)).toEqual([])

    env.landParked()
    await flushUi()
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(DIALOG_SAVED_SORT)
    expect(badgeOf(sortTrigger(container!))).toBe('2')
  })

  it('S3: an edit staged WHILE the 配置历史 revert is in flight (after a realtime re-sync) is not PATCHed over it either', async () => {
    const env = await mountWorkbench()
    env.control.parkRestore = true
    ;(container!.querySelector('[data-action="open-config-history"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-history-revert"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-restore-confirm-btn"]') as HTMLButtonElement).click()
    await flushUi()
    expect(env.parkedCount()).toBe(1)
    await realtimeReload()
    expect(badgeOf(sortTrigger(container!))).toBe('3')
    await stageRemoveAllSorts(container!)
    expect(gridSortRules(container!)).toEqual([])

    env.landParked()
    await flushUi(12)
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(env.revertedSort)
    expect(gridSortRules(container!)).toEqual([{ fieldId: 'fld_owner', direction: 'desc' }])
  })

  it('S3: a FAILED 视图管理 save puts the staged toolbar edit back (应用 still applies it)', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    env.forbiddenUpdates.add('view_grid')
    await saveDialogDroppingFirstSortRule(container!, 'All Records')
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).toHaveBeenCalledWith('The change could not be saved to the view')
    expect(env.store.view_grid).toEqual(allRecords())
    expect(gridSortRules(container!)).toEqual([])

    // Restored: the staged removal is still an applicable edit against All Records' real rules.
    env.forbiddenUpdates.clear()
    await clickSortApply(container!)
    expect(env.updateView.mock.calls).toEqual([['view_grid', { sortInfo: { rules: [] } }]])
    expect(env.store.view_grid.sortInfo).toEqual({ rules: [] })
  })

  it('S3: a realtime reload while the 配置历史 revert is IN FLIGHT does not PATCH the staged toolbar edit over it', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    env.control.parkRestore = true

    ;(container!.querySelector('[data-action="open-config-history"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-history-revert"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-restore-confirm-btn"]') as HTMLButtonElement).click()
    await flushUi()
    expect(env.executeConfigRestore).toHaveBeenCalledTimes(1)
    expect(env.parkedCount()).toBe(1)

    await realtimeReload()
    expect(env.updateView).not.toHaveBeenCalled()

    env.landParked()
    await flushUi(12)
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.store.view_grid.sortInfo).toEqual(env.revertedSort)
    expect(gridSortRules(container!)).toEqual([{ fieldId: 'fld_owner', direction: 'desc' }])
  })

  it('S3: a FAILED 配置历史 revert puts the staged toolbar edit back (应用 still applies it)', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    env.control.failRestore = true

    ;(container!.querySelector('[data-action="open-config-history"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-history-revert"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-test="config-restore-confirm-btn"]') as HTMLButtonElement).click()
    await flushUi()
    expect(env.executeConfigRestore).toHaveBeenCalledTimes(1)
    expect(env.store.view_grid).toEqual(allRecords())

    await clickSortApply(container!)
    expect(env.updateView.mock.calls).toEqual([['view_grid', { sortInfo: { rules: [] } }]])
  })

  // N4: only a save that rewrites the CURRENT view's sort/filter discards the toolbar's staged edits. Otherwise the
  // save's reload keeps them staged, unsaved, until 应用. A discard would instead have re-synced the toolbar to All Records' 3 stored rules.
  it('N4: renaming the CURRENT view (no sort/filter in the save) keeps the staged toolbar edit', async () => {
    const env = await mountWorkbench()
    await stageRemoveAllSorts(container!)
    await renameView(container!, 'All Records', 'All Records 2')

    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_grid', { name: 'All Records 2' }]])
    expect(gridSortRules(container!)).toEqual([])
    expect(env.updateView).not.toHaveBeenCalled()
    await clickSortApply(container!)
    expect(env.updateView.mock.calls).toEqual([['view_grid', { sortInfo: { rules: [] } }]])
  })

  it('N4: a 视图管理 sort save of ANOTHER view keeps the current view\'s staged toolbar edit', async () => {
    const env = await mountWorkbench({ extraView: true })
    await stageRemoveAllSorts(container!)
    await openViewManager(container!)
    ;(managerRow('Ops view').querySelector('.meta-view-mgr__action[title="Configure"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('[data-sort-add="true"]') as HTMLButtonElement).click()
    await flushUi()
    ;(document.querySelector('.meta-view-mgr__config-actions .meta-view-mgr__btn-add') as HTMLButtonElement).click()
    await flushUi()

    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_other', { sortInfo: { rules: [{ fieldId: 'fld_title', desc: false }] } }]])
    expect(gridSortRules(container!)).toEqual([])
    expect(env.updateView).not.toHaveBeenCalled()
    await clickSortApply(container!)
    expect(env.updateView.mock.calls).toEqual([['view_grid', { sortInfo: { rules: [] } }]])
    expect(env.store.view_other.sortInfo).toEqual({ rules: [{ fieldId: 'fld_title', desc: false }] })
  })

  it('N4: a plain rename of ANOTHER view keeps the current view\'s staged toolbar edit', async () => {
    const env = await mountWorkbench({ extraView: true })
    await stageRemoveAllSorts(container!)
    await renameView(container!, 'Ops view', 'Ops view 2')

    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_other', { name: 'Ops view 2' }]])
    expect(gridSortRules(container!)).toEqual([])
  })
})

// Owner decision 2026-12-24: the server refuses a change to a view's shared settings from a member whose grant on that
// view is read only (PATCH / DELETE /views/:viewId → 403). The workbench stops offering those changes as if they were
// saved: nothing is sent, the controls are read-only, and one hint says why. Everyone else is covered by the suites
// above, which all run without the annotation (and so with every control live).
describe('MultitableWorkbench: a view whose shared settings this member may not change (owner decision 2026-12-24)', () => {
  const HINT_EN = 'Only people with edit rights on this view can change its settings.'
  const HINT_ZH = '此视图的设置只能由对它有编辑权限的人修改。'
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    document.body.innerHTML = ''
    showErrorSpy.mockReset()
    canManageViews = true
    window.history.replaceState(null, '', window.location.pathname) // an opened record stays in the address
    useLocale().setLocale('en')
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  async function mountWorkbench(opts: Parameters<typeof setup>[0] = {}) {
    const env = setup(opts)
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component) }))
    app.mount(container!)
    await flushUi()
    return env
  }
  const gridStub = (root: HTMLElement) => root.querySelector('[data-stub-MetaGridTable]') as HTMLElement
  const toolbarHint = () => document.querySelector('[data-testid="meta-toolbar-view-locked"]')?.textContent ?? null

  it('read-only member: the toolbar panels are read-only under the hint, the grid is told, and nothing is PATCHed', async () => {
    const env = await mountWorkbench({ readOnlyViews: ['view_grid'] })
    // The stored rules are still shown.
    expect(badgeOf(sortTrigger(container!))).toBe('3')
    expect(badgeOf(filterTrigger(container!))).toBe('1')
    expect(gridStub(container!).dataset.sortLocked).toBe('true')
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_EN)

    sortTrigger(container!).click()
    await flushUi()
    const panel = document.querySelector('.meta-toolbar__sort-panel') as HTMLFieldSetElement
    expect(panel.tagName).toBe('FIELDSET')
    expect(panel.disabled).toBe(true)
    expect(toolbarHint()).toBe(HINT_EN)
    for (const control of Array.from(panel.querySelectorAll('button, select')) as HTMLElement[]) {
      expect(control.matches(':disabled')).toBe(true)
      control.click()
    }
    await flushUi()

    // A header click that reaches the workbench anyway is dropped; so are the pin, the footer aggregation and a resize.
    vi.useFakeTimers()
    gridTableProbe.emit!('toggle-sort', 'fld_owner')
    gridTableProbe.emit!('resize-column', 'fld_title', 240)
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    await flushUi()
    expect(showErrorSpy).not.toHaveBeenCalled()
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    gridTableProbe.emit!('set-frozen-rows', 1)
    gridTableProbe.emit!('set-aggregation', { fieldId: 'fld_title', fn: 'count' })
    await flushUi()

    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
    expect(env.store.view_grid).toEqual(allRecords())
    expect(gridSortRules(container!)).toHaveLength(3)
    // The three settings edits each say why, with the fixed text only.
    expect(showErrorSpy.mock.calls).toEqual([[HINT_EN], [HINT_EN], [HINT_EN]])
  })

  it('read-only member, zh: the hint is in Chinese', async () => {
    useLocale().setLocale('zh-CN')
    await mountWorkbench({ readOnlyViews: ['view_grid'] })
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_ZH)
    ;(container!.querySelector('.meta-toolbar button[title="排序"]') as HTMLButtonElement).click()
    await flushUi()
    expect(toolbarHint()).toBe(HINT_ZH)
  })

  it('where personal views are on, the hint points to 「个人视图」; in personal mode the toolbar is not locked', async () => {
    // The grid reads / writes the personal config through the shared client.
    vi.spyOn(multitableClient, 'getPersonalViewConfig').mockResolvedValue({ viewId: 'view_other', config: {} as never, updatedAt: null })
    const putPersonal = vi.spyOn(multitableClient, 'putPersonalViewConfig').mockResolvedValue({ viewId: 'view_other', config: {} as never, updatedAt: null })
    const env = await mountWorkbench({ personal: true, readOnlyViews: ['view_grid', 'view_other'] })
    // view_grid: personal views are on for the sheet, this member has not turned theirs on for this view.
    sortTrigger(container!).click()
    await flushUi()
    expect(toolbarHint()).toBe(`${HINT_EN} To filter, sort, group or hide columns for yourself, turn on "My view".`)
    expect(gridStub(container!).dataset.sortLocked).toBe('true')
    sortTrigger(container!).click()
    await flushUi()

    // view_other: this member's personal view is ON — filter / sort / group / hidden columns are their own.
    env.activeViewId.value = 'view_other'
    await flushUi()
    expect(gridStub(container!).dataset.sortLocked).toBe('false')
    sortTrigger(container!).click()
    await flushUi()
    expect((document.querySelector('.meta-toolbar__sort-panel') as HTMLElement).tagName).toBe('DIV')
    expect(toolbarHint()).toBeNull()
    gridTableProbe.emit!('toggle-sort', 'fld_owner')
    await flushUi()
    expect(putPersonal.mock.calls.map(([viewId]) => viewId)).toEqual(['view_other'])
    // Frozen columns live only in the shared config, so the pin stays locked in personal mode too.
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_EN)
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    await flushUi()
    expect(env.updateView).not.toHaveBeenCalled()
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
  })

  it('视图管理 opened from another view: the read-only view\'s row is locked, the member\'s own view still saves', async () => {
    const env = await mountWorkbench({ extraView: true, readOnlyViews: ['view_grid'] })
    env.activeViewId.value = 'view_other'
    await flushUi()
    expect(gridStub(container!).dataset.sortLocked).toBe('false')
    expect(gridStub(container!).dataset.viewLockedHint).toBe('')

    await openViewManager(container!)
    const lockedActions = Array.from(managerRow('All Records').querySelectorAll('.meta-view-mgr__action')) as HTMLButtonElement[]
    expect(lockedActions).toHaveLength(5)
    expect(lockedActions.every((button) => button.disabled)).toBe(true)
    for (const button of lockedActions) button.click()
    await flushUi()
    expect(document.querySelector('.meta-view-mgr__config')).toBeNull()
    expect(document.querySelector('[data-testid="view-mgr-locked-note"]')?.textContent).toBe(HINT_EN)
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
    expect(env.deleteView).not.toHaveBeenCalled()

    await renameView(container!, 'Ops view', 'Ops view 2')
    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_other', { name: 'Ops view 2' }]])
  })

  it('everyone else is unchanged: with canConfigure true nothing is locked and the same edits are sent', async () => {
    const env = await mountWorkbench()
    expect(gridStub(container!).dataset.sortLocked).toBe('false')
    expect(gridStub(container!).dataset.viewLockedHint).toBe('')
    sortTrigger(container!).click()
    await flushUi()
    expect((document.querySelector('.meta-toolbar__sort-panel') as HTMLElement).tagName).toBe('DIV')
    expect(toolbarHint()).toBeNull()

    gridTableProbe.emit!('toggle-sort', 'fld_owner')
    await flushUi()
    expect(env.updateView).toHaveBeenCalledTimes(1)
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    await flushUi()
    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_grid', { config: { frozenLeftColumnIds: ['fld_title'] } }]])
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  // ---- Follow-up (review of the change above) ----
  const galleryStub = (root: HTMLElement) => root.querySelector('[data-stub-MetaGalleryView]') as HTMLElement
  const toolbarEmit = (root: HTMLElement, event: string, ...args: unknown[]) =>
    (root.querySelector('.meta-toolbar') as HTMLElement & { __vueParentComponent: { emit: (event: string, ...args: unknown[]) => void } })
      .__vueParentComponent.emit(event, ...args)

  it('a view that edits its settings in place (gallery) is told the view, the lock and every refused write', async () => {
    const env = await mountWorkbench({ galleries: true, readOnlyViews: ['view_gal_a'] })
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    expect(galleryStub(container!).dataset).toMatchObject({ viewId: 'view_gal_a', viewLockedHint: HINT_EN, refusals: '0', viewConfig: '{"columns":2}' })
    // An edit that reaches the workbench anyway: refused here, said why, and the view is told so it drops its draft.
    galleryProbe.emitConfig!({ columns: 1 })
    await flushUi()
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
    expect(showErrorSpy.mock.calls).toEqual([[HINT_EN]])
    expect(galleryStub(container!).dataset.refusals).toBe('1')

    // Straight to a gallery this member may configure: its own id and config, no lock, and its edit is saved.
    env.activeViewId.value = 'view_gal_b'
    await flushUi()
    expect(galleryStub(container!).dataset).toMatchObject({ viewId: 'view_gal_b', viewLockedHint: '', refusals: '1', viewConfig: '{"columns":4}' })
    galleryProbe.emitConfig!({ columns: 3 })
    await flushUi()
    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_gal_b', { config: { columns: 3 } }]])
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '1', viewConfig: '{"columns":3}' })

    // A write the server refuses for any other reason counts too.
    env.forbiddenUpdates.add('view_gal_b')
    galleryProbe.emitConfig!({ columns: 1 })
    await flushUi()
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '2', viewConfig: '{"columns":3}' })
  })

  it('a late refusal does not reset a newer edit: of the view switched to, or of the same view', async () => {
    const env = await mountWorkbench({ galleries: true })
    const refuse: Array<() => void> = []
    const park = () => env.workbenchUpdateView.mockImplementationOnce(() => new Promise<never>((_resolve, reject) => {
      refuse.push(() => reject(new Error('Forbidden')))
    }))
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    park(); galleryProbe.emitConfig!({ columns: 1 })
    env.activeViewId.value = 'view_gal_b'
    await flushUi()
    park(); galleryProbe.emitConfig!({ columns: 3 })
    refuse[0]()
    await flushUi()
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
    expect(galleryStub(container!).dataset.refusals).toBe('0') // gallery B keeps its draft
    park(); galleryProbe.emitConfig!({ columns: 3, cardSize: 'large' })
    refuse[1]()
    await flushUi()
    expect(galleryStub(container!).dataset.refusals).toBe('0') // replaced by the newer edit, which sends the whole config
    refuse[2]()
    await flushUi()
    expect(galleryStub(container!).dataset.refusals).toBe('1')
    expect(showErrorSpy).toHaveBeenCalledTimes(3)
    // Refused after its view was left: nothing on screen belongs to it.
    park(); galleryProbe.emitConfig!({ columns: 1 })
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    refuse[3]()
    await flushUi()
    expect(galleryStub(container!).dataset.refusals).toBe('1')
  })

  it('a refusal while an older edit is still on its way resets the draft only once that one is answered, to what it saved', async () => {
    const env = await mountWorkbench({ galleries: true })
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    env.control.parkWorkbenchUpdates = true
    galleryProbe.emitConfig!({ columns: 3 })
    env.control.parkWorkbenchUpdates = false
    env.workbenchUpdateView.mockImplementationOnce(async () => { throw new Error('Forbidden') })
    galleryProbe.emitConfig!({ columns: 3, cardSize: 'large' })
    await flushUi()
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '0', viewConfig: '{"columns":2}' })
    env.landParked()
    await flushUi()
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '1', viewConfig: '{"columns":3}' })
  })

  it('an accepted edit that could not be read back: a refusal keeps the draft, the settings shown here are older than the stored ones', async () => {
    const env = await mountWorkbench({ galleries: true })
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    workbenchMock.loadSheetMeta.mockResolvedValueOnce(false)
    galleryProbe.emitConfig!({ columns: 3 })
    await flushUi()
    env.workbenchUpdateView.mockImplementationOnce(async () => { throw new Error('Forbidden') })
    galleryProbe.emitConfig!({ columns: 3, cardSize: 'large' })
    await flushUi()
    expect(env.store.view_gal_a.config).toEqual({ columns: 3 })
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '0', viewConfig: '{"columns":2}' })
    // Read back again: the next refusal shows the stored settings.
    galleryProbe.emitConfig!({ columns: 4 })
    await flushUi()
    env.workbenchUpdateView.mockImplementationOnce(async () => { throw new Error('Forbidden') })
    galleryProbe.emitConfig!({ columns: 1 })
    await flushUi()
    expect(galleryStub(container!).dataset).toMatchObject({ refusals: '1', viewConfig: '{"columns":4}' })
  })

  it('on a view switch the lock follows the ACTIVE view at once, not the view whose data is still on screen', async () => {
    const FULL = { canAccess: true, canConfigure: true, canDelete: true }
    const READ = { canAccess: true, canConfigure: false, canDelete: false }
    const env = await mountWorkbench({
      extraView: true, readOnlyViews: ['view_other'], loadedViewPermissions: { view_grid: FULL, view_other: READ },
    })
    expect(gridStub(container!).dataset.viewLockedHint).toBe('')

    // Writable → read-only, the read-only view's data not here yet: already locked, and nothing is PATCHed into it.
    let release = env.holdLoadsFor('view_other')
    env.activeViewId.value = 'view_other'
    await flushUi()
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_EN)
    expect(gridStub(container!).dataset.sortLocked).toBe('true')
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    await flushUi()
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
    release()
    await flushUi()
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_EN)

    // Read-only → writable, the writable view's data not here yet: not locked by the previous view's answer.
    showErrorSpy.mockReset()
    release = env.holdLoadsFor('view_grid')
    env.activeViewId.value = 'view_grid'
    await flushUi()
    expect(gridStub(container!).dataset.viewLockedHint).toBe('')
    expect(gridStub(container!).dataset.sortLocked).toBe('false')
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    await flushUi()
    expect(env.workbenchUpdateView.mock.calls).toEqual([['view_grid', { config: { frozenLeftColumnIds: ['fld_title'] } }]])
    expect(showErrorSpy).not.toHaveBeenCalled()
    release()
    await flushUi()
  })

  it('read-only member: row density and collapsed groups are local and survive a reload of the same view', async () => {
    const env = await mountWorkbench({ extraView: true, readOnlyViews: ['view_grid'] })
    toolbarEmit(container!, 'set-row-density', 'compact')
    gridTableProbe.emit!('toggle-group', 'group_a')
    await flushUi()
    expect(gridStub(container!).dataset).toMatchObject({ rowDensity: 'compact', collapsed: '["group_a"]' })
    const loads = env.loadView.mock.calls.length
    await realtimeReload()
    await flushUi()
    expect(env.loadView.mock.calls.length).toBeGreaterThan(loads)
    expect(gridStub(container!).dataset).toMatchObject({ rowDensity: 'compact', collapsed: '["group_a"]' })
    expect(env.workbenchUpdateView).not.toHaveBeenCalled()
    // Another view starts from its own stored prefs.
    env.activeViewId.value = 'view_other'
    await flushUi()
    expect(gridStub(container!).dataset).toMatchObject({ rowDensity: 'normal', collapsed: '[]' })
  })

  it('the hint names 「个人视图」 only where the rail offers that toggle for the active view', async () => {
    // Personal views are on, but this view is left out of the rail (no access annotation): the short hint.
    await mountWorkbench({ personal: true, viewPermissions: { view_grid: { canAccess: false, canConfigure: false, canDelete: false } } })
    sortTrigger(container!).click()
    await flushUi()
    expect(toolbarHint()).toBe(HINT_EN)
  })

  it('a gallery takes no grouping from the toolbar, so the hint does not promise it there', async () => {
    const env = await mountWorkbench({ personal: true, galleries: true, readOnlyViews: ['view_gal_a'] })
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    sortTrigger(container!).click()
    await flushUi()
    expect(toolbarHint()).toBe(HINT_EN)
  })

  it('the buttons of a locked panel look disabled, those of its child components too', async () => {
    // The styles are not loaded in jsdom: apply the component's own.
    const { descriptor } = parse(readFileSync(join(__dirname, '../src/multitable/components/MetaToolbar.vue'), 'utf8'))
    const style = document.createElement('style')
    style.textContent = compileStyle({
      source: descriptor.styles[0].content, filename: 'MetaToolbar.vue', scoped: true,
      id: (MetaToolbar as unknown as { __scopeId: string }).__scopeId,
    }).code
    document.head.appendChild(style)
    const buttonLooks = async (opts: Parameters<typeof setup>[0]) => {
      await mountWorkbench(opts)
      filterTrigger(container!).click()
      await flushUi()
      const buttons = Array.from(document.querySelectorAll('.meta-toolbar__filter-panel button'))
      const looks = buttons.map((button) => [button.textContent?.trim(), getComputedStyle(button).opacity, getComputedStyle(button).pointerEvents])
      app!.unmount()
      app = null
      return looks
    }
    try {
      const names = ['×', '+ Add filter', '+ Add condition group', 'Clear all', 'Apply filters']
      expect(await buttonLooks({ readOnlyViews: ['view_grid'] })).toEqual(names.map((name) => [name, '0.45', 'none']))
      expect((await buttonLooks({})).map(([, opacity]) => opacity)).not.toContain('0.45')
    } finally {
      style.remove()
    }
  })

  // The grant is lowered while the view is open: the page still offers the settings, the server refuses them.
  async function mountThenLowerGrant(viewId = 'view_grid', fields = FIELDS) {
    const FULL = { canAccess: true, canConfigure: true, canDelete: true }
    const loadedViewPermissions = { view_grid: FULL, view_gal_a: FULL }
    const env = await mountWorkbench({ galleries: true, fields, loadedViewPermissions })
    env.activeViewId.value = viewId
    await flushUi()
    expect(gridStub(container!)?.dataset.viewLockedHint ?? '').toBe('')
    env.forbiddenUpdates.add(viewId)
    loadedViewPermissions[viewId as 'view_grid'] = { canAccess: true, canConfigure: false, canDelete: false }
    return env
  }
  async function resizeTitle(width: number) {
    vi.useFakeTimers()
    gridTableProbe.emit!('resize-column', 'fld_title', width)
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    await flushUi()
  }

  it.each(['en', 'zh-CN'])('a refused width or density change says why, shows the stored value and locks the view (%s)', async (locale) => {
    useLocale().setLocale(locale as 'en')
    const hint = locale === 'en' ? HINT_EN : HINT_ZH
    const env = await mountThenLowerGrant()
    await resizeTitle(280)
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(showErrorSpy.mock.calls).toEqual([[hint]])
    expect(gridStub(container!).dataset).toMatchObject({ widths: '{}', viewLockedHint: hint })
    // From here on the member is a read-only one: the width is their own, nothing is sent and nothing is said.
    await resizeTitle(300)
    expect(gridStub(container!).dataset.widths).toBe('{"fld_title":300}')
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
  })

  it('the grant a record opened earlier brought along does not outlive the refusal', async () => {
    const env = await mountThenLowerGrant()
    workbenchMock.client.getRecord.mockResolvedValue({
      record: { id: 'rec_far', version: 1, data: {} },
      viewPermissions: { view_grid: { canAccess: true, canConfigure: true, canDelete: true } },
    })
    app!.unmount()
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component, { recordId: 'rec_far' }) }))
    app.mount(container!)
    await flushUi(20)
    expect(workbenchMock.client.getRecord).toHaveBeenCalled()
    expect(gridStub(container!).dataset.viewLockedHint).toBe('') // the record's copy says the settings may be saved
    await resizeTitle(280)
    expect(showErrorSpy.mock.calls).toEqual([[HINT_EN]])
    expect(gridStub(container!).dataset.viewLockedHint).toBe(HINT_EN)
    await resizeTitle(300)
    expect(gridStub(container!).dataset.widths).toBe('{"fld_title":300}')
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
  })

  it('a refusal that arrives after an earlier one was undone leaves the choices made since alone', async () => {
    const env = await mountThenLowerGrant()
    const refuse: Array<() => void> = []
    env.workbenchUpdateView.mockImplementation(() => new Promise((_resolve, reject) => {
      refuse.push(() => reject(Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' })))
    }))
    toolbarEmit(container!, 'set-row-density', 'expanded')
    await resizeTitle(280)
    expect(refuse).toHaveLength(2)
    refuse[1]()
    await flushUi()
    expect(gridStub(container!).dataset).toMatchObject({ widths: '{}', rowDensity: 'normal', viewLockedHint: HINT_EN })
    await resizeTitle(300)
    toolbarEmit(container!, 'set-row-density', 'compact')
    await flushUi()
    refuse[0]()
    await flushUi()
    expect(gridStub(container!).dataset).toMatchObject({ widths: '{"fld_title":300}', rowDensity: 'compact' })
    expect(showErrorSpy).toHaveBeenCalledTimes(1)
  })

  it('a refused density change goes back to the stored density', async () => {
    const env = await mountThenLowerGrant()
    toolbarEmit(container!, 'set-row-density', 'expanded')
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
    await flushUi()
    expect(showErrorSpy.mock.calls).toEqual([[HINT_EN]])
    expect(gridStub(container!).dataset).toMatchObject({ rowDensity: 'normal', viewLockedHint: HINT_EN })
  })

  it('a member who never could save them keeps a local width and density, silently', async () => {
    canManageViews = false
    const env = await mountWorkbench()
    env.forbiddenUpdates.add('view_grid')
    const loads = env.loadView.mock.calls.length
    await resizeTitle(280)
    toolbarEmit(container!, 'set-row-density', 'expanded')
    await flushUi()
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(2)
    expect(gridStub(container!).dataset).toMatchObject({ widths: '{"fld_title":280}', rowDensity: 'expanded' })
    expect(showErrorSpy).not.toHaveBeenCalled()
    expect(env.loadView).toHaveBeenCalledTimes(loads)
  })

  it('a refused column pin or gallery setting is reported in the interface language, not with the server text', async () => {
    useLocale().setLocale('zh-CN')
    const env = await mountThenLowerGrant()
    gridTableProbe.emit!('set-frozen', ['fld_title'])
    await flushUi()
    env.forbiddenUpdates.add('view_gal_a')
    env.activeViewId.value = 'view_gal_a'
    await flushUi()
    galleryProbe.emitConfig!({ columns: 1 })
    await flushUi()
    expect(env.workbenchUpdateView).toHaveBeenCalledTimes(2)
    expect(showErrorSpy.mock.calls).toEqual([['更改未能保存到视图'], ['更改未能保存到视图']])
  })

  it('allows page size changes after the shared view locks without applying an invalid date', async () => {
    const invalidCopy = 'Correct the invalid date or time before applying filters.'
    const existingKeys = new Set(Object.keys(localStorage))
    try {
      const env = await mountThenLowerGrant('view_grid', [...FIELDS, { id: 'fld_due', name: 'Due', type: 'date' }])
      filterTrigger(container!).click()
      await flushUi()
      const fieldSelect = document.querySelector('.meta-toolbar__filter-panel select[aria-label="Filter field"]') as HTMLSelectElement
      fieldSelect.value = 'fld_due'
      fieldSelect.dispatchEvent(new Event('change'))
      await flushUi()
      const typed = document.querySelector('.meta-toolbar__filter-panel [data-ms-date] input') as HTMLInputElement
      typed.value = '2027-02-29'
      typed.dispatchEvent(new Event('input', { bubbles: true }))
      await flushUi()
      expect(typed.getAttribute('aria-invalid')).toBe('true')
      expect(document.querySelector('.meta-toolbar__filter-invalid')?.textContent?.trim()).toBe(invalidCopy)
      filterTrigger(container!).click()
      await flushUi()
      expect(document.querySelector('.meta-toolbar__filter-panel')).toBeNull()

      const readsWhileEditable = env.loadView.mock.calls.length
      gridTableProbe.emit!('set-page-size', 100)
      await flushUi()
      expect(env.loadView).toHaveBeenCalledTimes(readsWhileEditable)
      expect(env.updateView).not.toHaveBeenCalled()
      expect(env.workbenchUpdateView).not.toHaveBeenCalled()

      await resizeTitle(280)
      expect(showErrorSpy.mock.calls).toEqual([[HINT_EN]])
      expect(gridStub(container!).dataset).toMatchObject({ sortLocked: 'true', viewLockedHint: HINT_EN })
      expect(env.loadView.mock.calls.at(-1)?.[0]).toMatchObject({ viewId: 'view_grid', sheetId: 'sheet_orders' })
      expect(env.updateView).not.toHaveBeenCalled()
      expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
      expect(env.store.view_grid.filterInfo).toEqual(allRecords().filterInfo)

      filterTrigger(container!).click()
      await flushUi()
      const panel = document.querySelector('.meta-toolbar__filter-panel') as HTMLFieldSetElement | null
      const kept = panel?.querySelector('[data-ms-date] input') as HTMLInputElement | null
      expect(panel?.tagName).toBe('FIELDSET')
      expect(panel?.disabled).toBe(true)
      expect(toolbarHint()).toBe(HINT_EN)
      expect(kept?.value).toBe('2027-02-29')
      expect(kept?.getAttribute('aria-invalid')).toBe('true')
      expect(panel?.querySelector('.meta-toolbar__filter-invalid')?.textContent?.trim()).toBe(invalidCopy)

      const readsWhileLocked = env.loadView.mock.calls.length
      gridTableProbe.emit!('set-page-size', 200)
      await flushUi()
      expect(env.loadView).toHaveBeenCalledTimes(readsWhileLocked + 1)
      expect(env.loadView.mock.calls.at(-1)?.[0]).toMatchObject({
        sheetId: 'sheet_orders', viewId: 'view_grid', offset: 0, limit: 200,
      })
      expect(env.updateView).not.toHaveBeenCalled()
      expect(env.workbenchUpdateView).toHaveBeenCalledTimes(1)
      expect(env.store.view_grid.filterInfo).toEqual(allRecords().filterInfo)
      expect(kept?.isConnected).toBe(true)
      expect(kept?.value).toBe('2027-02-29')
      expect(kept?.getAttribute('aria-invalid')).toBe('true')
      expect(panel?.querySelector('.meta-toolbar__filter-invalid')?.textContent?.trim()).toBe(invalidCopy)
    } finally {
      for (const key of Object.keys(localStorage)) {
        if (!existingKeys.has(key) && key.startsWith('metasheet:multitable:grid-page-size:') && key.endsWith(':sheet_orders')) localStorage.removeItem(key)
      }
    }
  })
})

describe('MultitableWorkbench: formula re-save', () => {
  it.each([
    ['zh-CN', true, 0, '公式已保存，重算未完成。请刷新页面，核对当前公式后重新保存。'],
    ['en', true, 1, 'Formula saved. Recalculation did not finish. Refresh and check the current formula before saving again.'],
    ['zh-CN', false, 2, '公式已保存，2 条记录保留了原值。请确认有权读取相关数据后重新保存。'],
    ['en', false, 1, 'Formula saved. 1 row kept its previous value. Check your read access to the source data before saving again.'],
    ['en', false, 0, ''],
    ['en', undefined, 0, ''],
  ] as const)('refreshes the grid and reports only incomplete work (%s, failed=%s, skipped=%s)', async (locale, failed, skipped, message) => {
    useLocale().setLocale(locale)
    const field = { id: 'fld_total', name: 'Total', type: 'formula' }
    const env = setup({ fields: [...FIELDS, field] })
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp(MultitableWorkbench as Component)
    try {
      app.mount(container)
      await flushUi()
      const loads = env.loadView.mock.calls.length
      const expression = 'RELSUMIF("fld_link","fld_amount","fld_status","is","paid")'
      const bulkRecompute = failed === undefined ? undefined : {
        attempted: 3, recomputed: failed ? 0 : 3 - skipped, taintSkipped: skipped, failed,
        ...(failed ? { error: 'BULK_RECOMPUTE_FAILED' } : {}),
      }
      workbenchMock.client.updateField.mockResolvedValueOnce({ field, bulkRecompute })
      fieldManagerProbe.saveFormula!(field.id, expression)
      await flushUi()
      expect(workbenchMock.client.updateField.mock.calls).toEqual([[field.id, { property: { expression } }]])
      expect(env.loadView.mock.calls.length).toBeGreaterThan(loads)
      expect(showToastSpy.mock.calls).toEqual(message ? [[message, failed ? 'error' : 'info', expect.any(Number)]] : [])
      expect(showErrorSpy).not.toHaveBeenCalled()
    } finally {
      app.unmount()
      container.remove()
      document.body.innerHTML = ''
      useLocale().setLocale('en')
      showToastSpy.mockReset()
      showErrorSpy.mockReset()
      vi.restoreAllMocks()
    }
  })
})

describe('MultitableWorkbench: a column drag that moves the shared field order', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
    document.body.innerHTML = ''
    showErrorSpy.mockReset()
    localStorage.removeItem('auth_token')
    useLocale().setLocale('en')
    vi.restoreAllMocks()
  })

  const refused = () => Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' })
  const drag = (fromId: string, toId: string) => gridTableProbe.emitReorder!(fromId, toId)

  // A server that keeps the order of the sheet's fields. PATCH /fields/:id waits until the test answers it: `stores`
  // says whether the move happened, `error` what the page is told.
  async function mountDrag(opts: Parameters<typeof setup>[0] = {}) {
    const env = setup(opts)
    let stored = FIELDS.map((field) => field.id)
    const listed = () => stored.map((id, order) => ({ ...FIELDS.find((field) => field.id === id)!, order }))
    const loadView = env.loadView.getMockImplementation()!
    env.loadView.mockImplementation(async (params) => {
      const fields = listed() // read now, delivered when `loadView` lets go
      return { ...await loadView(params), fields } as never
    })
    const listFields = workbenchMock.client.listFields as ReturnType<typeof vi.fn>
    listFields.mockImplementation(async () => ({ fields: listed() }))
    const loadSheetMeta = workbenchMock.loadSheetMeta.getMockImplementation()!
    workbenchMock.loadSheetMeta.mockImplementation(async () => {
      workbenchMock.fields.value = listed()
      return loadSheetMeta()
    })
    const answers: Array<(error?: Error, stores?: boolean) => void> = []
    workbenchMock.client.updateField.mockImplementation((id: string, { takePlaceOf }: { takePlaceOf: string }) => new Promise<void>((resolve, reject) => {
      answers.push((error, stores = !error) => {
        if (stores) {
          const next = [...stored]
          next.splice(stored.indexOf(takePlaceOf), 0, ...next.splice(stored.indexOf(id), 1))
          stored = next
        }
        if (error) reject(error)
        else resolve()
      })
    }))
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(defineComponent({ setup: () => () => h(MultitableWorkbench as Component) }))
    app.mount(container)
    await flushUi()
    const columns = () => (container!.querySelector('[data-stub-MetaGridTable]') as HTMLElement).dataset.columns
    expect(columns()).toBe('fld_title fld_key fld_owner')
    const loads = env.loadView.mock.calls.length
    return {
      env, answers, columns, listFields,
      calls: () => workbenchMock.client.updateField.mock.calls as Array<[string, { takePlaceOf: string }]>,
      /** The page of rows was not read again: paging, ticked rows and the scroll position stay. */
      expectNoReload: () => expect(env.loadView).toHaveBeenCalledTimes(loads),
      moveStored: (ids: string[]) => { stored = ids },
    }
  }

  it('one request names the field it was dropped on, then the stored order is read once', async () => {
    const { answers, columns, calls, listFields, expectNoReload, moveStored } = await mountDrag()
    drag('fld_owner', 'fld_title')
    await flushUi()
    expect(columns()).toBe('fld_owner fld_title fld_key')
    expect(calls()).toEqual([['fld_owner', { takePlaceOf: 'fld_title' }]])
    expect(listFields).not.toHaveBeenCalled()
    moveStored(['fld_key', 'fld_title', 'fld_owner']) // another member was faster
    answers[0]()
    await flushUi()
    expect(columns()).toBe('fld_key fld_owner fld_title')
    expect(listFields.mock.calls).toEqual([['sheet_orders']])
    expectNoReload()
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['zh-CN', 'refused', '列顺序未能保存'],
    ['en', 'refused', 'The column order could not be saved'],
    ['zh-CN', 'unanswered', '未能确认列顺序是否已保存'],
    ['en', 'unanswered', 'Could not confirm that the column order was saved'],
  ])('%s: a move that was %s is reported and the stored order is shown', async (locale, how, message) => {
    useLocale().setLocale(locale as 'en')
    const { answers, columns, expectNoReload } = await mountDrag()
    drag('fld_owner', 'fld_title')
    await flushUi()
    // Without an answer the move may have been stored all the same.
    if (how === 'refused') answers[0](refused())
    else answers[0](new TypeError('Failed to fetch'), true)
    await flushUi()
    expect(showErrorSpy.mock.calls).toEqual([[message]])
    expect(columns()).toBe(how === 'refused' ? 'fld_title fld_key fld_owner' : 'fld_owner fld_title fld_key')
    expectNoReload()
  })

  it('the fields cannot be read either: a refused move is taken back, a stored one stays', async () => {
    const { answers, columns, listFields } = await mountDrag()
    listFields.mockRejectedValue(new Error('offline'))
    drag('fld_owner', 'fld_title')
    await flushUi()
    answers[0]()
    await flushUi()
    expect(columns()).toBe('fld_owner fld_title fld_key')
    drag('fld_key', 'fld_owner')
    await flushUi()
    answers[1](refused())
    await flushUi()
    expect(columns()).toBe('fld_owner fld_title fld_key')
  })

  it('quick drags are shown at once and sent one after another', async () => {
    const { answers, columns, calls, listFields } = await mountDrag()
    drag('fld_owner', 'fld_title')
    drag('fld_key', 'fld_title')
    await flushUi()
    expect(columns()).toBe('fld_owner fld_key fld_title')
    expect(calls()).toEqual([['fld_owner', { takePlaceOf: 'fld_title' }]])
    answers[0]()
    await flushUi()
    expect(columns()).toBe('fld_owner fld_key fld_title')
    expect(calls().slice(1)).toEqual([['fld_key', { takePlaceOf: 'fld_title' }]])
    expect(listFields).not.toHaveBeenCalled()
    answers[1]()
    await flushUi()
    expect(columns()).toBe('fld_owner fld_key fld_title')
    expect(listFields).toHaveBeenCalledTimes(1)
    expect(showErrorSpy).not.toHaveBeenCalled()
  })

  it.each([[[1, 0]], [[0, 1]]])('a field list read before a newer drag does not undo it, answered in the order %j', async (order) => {
    const { answers, columns, listFields } = await mountDrag()
    const read = listFields.getMockImplementation()!
    const lists: Array<() => void> = []
    listFields.mockImplementation(async () => {
      const answer = await read()
      await new Promise<void>((resolve) => lists.push(resolve))
      return answer
    })
    drag('fld_owner', 'fld_title')
    await flushUi()
    answers[0]()
    await flushUi()
    drag('fld_key', 'fld_owner')
    await flushUi()
    answers[1]()
    await flushUi()
    expect(lists).toHaveLength(2)
    for (const index of order) {
      lists[index]()
      await flushUi()
      expect(columns()).toBe('fld_key fld_owner fld_title')
    }
  })

  it('text dropped on a header moves nothing and lets no drag overtake the one before it', async () => {
    const { answers, columns, calls } = await mountDrag()
    drag('fld_owner', 'fld_title')
    drag('some text', 'fld_key')
    drag('fld_key', 'fld_title')
    await flushUi()
    expect(columns()).toBe('fld_owner fld_key fld_title')
    expect(calls()).toHaveLength(1)
    answers[0]()
    await flushUi()
    expect(calls().slice(1)).toEqual([['fld_key', { takePlaceOf: 'fld_title' }]])
  })

  it('a reload already under way that read the old order does not bring it back', async () => {
    const { env, answers, columns, listFields } = await mountDrag()
    const release = env.holdLoadsFor('view_grid')
    void realtimeReload()
    await flushUi()
    drag('fld_owner', 'fld_title')
    await flushUi()
    answers[0]()
    await flushUi()
    expect(listFields).not.toHaveBeenCalled()
    release()
    await flushUi(20)
    expect(columns()).toBe('fld_owner fld_title fld_key')
    expect(listFields).toHaveBeenCalledTimes(1)
  })

  it.each(['the sheet', 'the account', 'the mode'])('a waiting drag is dropped once %s changed', async (what) => {
    const { answers, calls, columns } = await mountDrag({ personal: true })
    drag('fld_owner', 'fld_title')
    drag('fld_key', 'fld_title')
    await flushUi()
    if (what === 'the sheet') workbenchMock.activeSheetId.value = 'sheet_other'
    if (what === 'the account') localStorage.setItem('auth_token', 'synthetic-session-b')
    if (what === 'the mode') workbenchMock.personalOverrideViewIds.value = ['view_grid']
    await flushUi()
    answers[0]()
    await flushUi()
    expect(calls()).toEqual([['fld_owner', { takePlaceOf: 'fld_title' }]])
    if (what === 'the mode') expect(columns()).toBe('fld_owner fld_title fld_key')
  })

  it('field manager: a second click on the arrow starts from the order the first one left', async () => {
    const { answers, columns, calls } = await mountDrag()
    fieldManagerProbe.move!('fld_owner', 'fld_key')
    await nextTick()
    expect(fieldManagerProbe.fields).toEqual(['fld_title', 'fld_owner', 'fld_key'])
    fieldManagerProbe.move!('fld_owner', 'fld_title')
    await flushUi()
    answers[0]()
    await flushUi()
    expect(calls()).toEqual([['fld_owner', { takePlaceOf: 'fld_key' }], ['fld_owner', { takePlaceOf: 'fld_title' }]])
    expect(fieldManagerProbe.fields).toEqual(['fld_owner', 'fld_title', 'fld_key'])
    answers[1]()
    await flushUi()
    expect(fieldManagerProbe.fields).toEqual(['fld_owner', 'fld_title', 'fld_key'])
    expect(columns()).toBe('fld_owner fld_title fld_key')
  })

  describe('in personal mode', () => {
    /** view_other hides 唯一键: two columns. Each PUT of the personal order waits for its answer. */
    async function mountPersonal() {
      const page = await mountDrag({ personal: true })
      const puts: Array<(error?: Error) => void> = []
      page.env.putPersonalViewConfig.mockImplementation((() => new Promise<void>((resolve, reject) => {
        puts.push((error) => (error ? reject(error) : resolve()))
      })) as never)
      page.env.activeViewId.value = 'view_other'
      await flushUi()
      expect(page.columns()).toBe('fld_title fld_owner')
      return { ...page, puts }
    }

    it('a drag is saved at once, never waits, and never moves the shared order, not even after a reset to shared', async () => {
      const { env, puts, columns, calls } = await mountPersonal()
      drag('fld_owner', 'fld_title')
      drag('fld_title', 'fld_owner')
      await flushUi()
      expect(env.putPersonalViewConfig.mock.calls).toEqual([
        ['view_other', { fieldOrder: ['fld_owner', 'fld_title'] }],
        ['view_other', { fieldOrder: ['fld_title', 'fld_owner'] }],
      ])
      workbenchMock.personalOverrideViewIds.value = []
      await flushUi()
      puts.forEach((answer) => answer())
      await flushUi()
      expect(columns()).toBe('fld_title fld_owner')
      expect(calls()).toEqual([])
      expect(showErrorSpy).not.toHaveBeenCalled()
    })

    it('a failure is reported and the last order that was not refused is shown again', async () => {
      const { puts, columns } = await mountPersonal()
      drag('fld_owner', 'fld_title')
      await flushUi()
      puts[0](refused())
      await flushUi()
      expect(columns()).toBe('fld_title fld_owner')
      expect(showErrorSpy.mock.calls).toEqual([['The column order could not be saved']])
      // Two in a row, neither saved, answered in either order.
      for (const [first, second] of [[1, 2], [4, 3]]) {
        drag('fld_owner', 'fld_title')
        drag('fld_owner', 'fld_title')
        await flushUi()
        puts[first](refused())
        await flushUi()
        puts[second](refused())
        await flushUi()
        expect(columns()).toBe('fld_title fld_owner')
      }
    })
  })
})
