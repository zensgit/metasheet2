/**
 * 客户反馈 2026-09-24 #5 (裁定见 PR #6074 §2 「5 新视图与 All Records 不一致」).
 *
 * A newly created (blank) view showed a different row order than All Records, while its toolbar said 排序 3
 * and the 唯一键 header carried a ▼. Root cause: `syncFromView` only overwrote the sort/filter state when the
 * incoming view HAD rules, and the view-switch watcher only cleared the dirty flag — so the previous view's
 * rules stayed in the new view's toolbar/header state, and the next header click / 应用 / 清除筛选 PERSISTED
 * them into the new view (persistSortFilter always sends sortInfo together with filterInfo). Separately,
 * clearing the LAST rule was never saved: the empty list serialised to `undefined`, which the PATCH drops.
 *
 * Review round 1 of #6075 added three fail-closed properties, all covered below:
 *  - sort/filter state is persisted ONLY into the view it was loaded from. The create-view path switches the
 *    view and calls loadViewData in the same tick, BEFORE the (pre-flush) view-switch watcher resets — a
 *    staged, unapplied toolbar edit of the previous view must not be written into the new view.
 *  - "not loaded yet" is not "empty": while the new view's load is in flight or has failed, a header click /
 *    应用 must not write anything (an explicit empty would wipe the view's stored filter and sort).
 *  - only the facet the user changed is sent; a sort edit never rewrites the stored filter and vice versa.
 *
 * Review round 2 added (describe block at the end, PATCHes parked with `heldUpdateViews`):
 *  - in-flight writes: the baseline moves to what was SENT before the await, so a 应用 pressed meanwhile diffs
 *    against the pending write (a re-add of the rule being removed is sent, last write wins); writes to one view
 *    are serialised; a reload never reads a view while a write to it is in flight; a failed write is rolled back
 *    compare-and-set, and neither a late success nor a late failure for A touches B's state.
 *  - a 视图管理 save / config revert discards the toolbar's unapplied edits (discardUnappliedSortFilterEdits).
 *  - hidden columns / grouping / column order get the same "only into the view they were loaded from" gate, and a
 *    view switch resets them (the new view shows all columns until — and unless — its own load lands).
 *
 * Review round 3 added (describe block before the MetaViewManager one):
 *  - S1: a load waits at most SORT_FILTER_WRITE_WAIT_MS for writes it did not send (a stalled PATCH no longer freezes
 *    the view's later loads), still awaits its own write in full, and a late success / failure after the bound does
 *    not touch the state that load installed (fake timers drive the bound).
 *  - S2: every rejected write reaches the onSortFilterWriteFailed callback (view id only), incl. PATCH 403 + GET OK.
 *  - S3: discardUnappliedSortFilterEdits returns a restore that puts a failed save's staged edit back, and is a no-op
 *    once a load re-synced or a view switch reset the state.
 *
 * This spec drives the REAL composable (useMultitableGrid) + the REAL MetaToolbar / MetaGridTable against a
 * MultitableApiClient whose loadView/updateView are backed by an in-memory view store that mimics the
 * server's PATCH merge (a key that is absent from the body keeps the stored value). The real workbench
 * create-view entry point is covered in multitable-workbench-create-view-sort-filter.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App, type Ref } from 'vue'
import MetaToolbar from '../src/multitable/components/MetaToolbar.vue'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import MetaViewManager from '../src/multitable/components/MetaViewManager.vue'
import { useMultitableGrid, SORT_FILTER_WRITE_WAIT_MS, type SortRule } from '../src/multitable/composables/useMultitableGrid'
import { MultitableApiClient } from '../src/multitable/api/client'
import { useLocale } from '../src/composables/useLocale'
import type { MetaField } from '../src/multitable/types'

type StoredView = {
  id: string
  sheetId: string
  name: string
  type: string
  sortInfo: Record<string, unknown>
  filterInfo: Record<string, unknown>
  groupInfo: Record<string, unknown>
  hiddenFieldIds: string[]
}

const FIELDS: MetaField[] = [
  { id: 'fld_key', name: '唯一键', type: 'string' },
  { id: 'fld_proj', name: '项目号', type: 'string' },
  { id: 'fld_qty', name: '数量', type: 'number' },
]

const DATE_FIELDS: MetaField[] = [...FIELDS, { id: 'due', name: 'Due', type: 'date' }]

// View A = the customer's All Records: 3 sort rules (one of them ▼ on 唯一键) + 1 filter condition.
function viewA(): StoredView {
  return {
    id: 'view_all',
    sheetId: 'sheet_1',
    name: 'All Records',
    type: 'grid',
    sortInfo: { rules: [
      { fieldId: 'fld_proj', desc: false },
      { fieldId: 'fld_key', desc: true },
      { fieldId: 'fld_qty', desc: false },
    ] },
    filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_proj', operator: 'contains', value: '2025' }] },
    groupInfo: {},
    hiddenFieldIds: [],
  }
}

// View B = a freshly created view — exactly what POST /views stores for a blank create (`{}` facets).
function viewB(): StoredView {
  return { id: 'view_new', sheetId: 'sheet_1', name: '新视图', type: 'grid', sortInfo: {}, filterInfo: {}, groupInfo: {}, hiddenFieldIds: [] }
}

// View S = an existing view with its OWN saved sort (数量 ▼) and filter (唯一键 not empty) — the one whose
// stored rules a write made before its state is known would wipe.
function viewSaved(): StoredView {
  return {
    id: 'view_saved',
    sheetId: 'sheet_1',
    name: '已保存视图',
    type: 'grid',
    sortInfo: { rules: [{ fieldId: 'fld_qty', desc: true }] },
    filterInfo: { conjunction: 'and', conditions: [{ fieldId: 'fld_key', operator: 'isNotEmpty' }] },
    groupInfo: {},
    hiddenFieldIds: [],
  }
}

// Two views with their OWN hidden columns and grouping (#6075 round 2) — the whole-list facets a write made while
// the incoming view is not loaded yet would replace.
function viewColsA(): StoredView {
  return {
    id: 'view_cols_a', sheetId: 'sheet_1', name: '列视图 A', type: 'grid', sortInfo: {}, filterInfo: {},
    groupInfo: { fieldIds: ['fld_proj'], fieldId: 'fld_proj' }, hiddenFieldIds: ['fld_qty'],
  }
}
function viewColsB(): StoredView {
  return {
    id: 'view_cols_b', sheetId: 'sheet_1', name: '列视图 B', type: 'grid', sortInfo: {}, filterInfo: {},
    groupInfo: { fieldIds: ['fld_qty'], fieldId: 'fld_qty' }, hiddenFieldIds: ['fld_key'],
  }
}

function makeServer(opts: { failLoadFor?: string; withoutViewFor?: string; fields?: MetaField[] } = {}) {
  const store: Record<string, StoredView> = {
    view_all: viewA(), view_new: viewB(), view_saved: viewSaved(), view_cols_a: viewColsA(), view_cols_b: viewColsB(),
  }
  const client = new MultitableApiClient({ fetchFn: vi.fn(async () => new Response('{}', { status: 200 })) })
  // Mutable so a test can make a view's load fail, then recover.
  const failingLoads = new Set<string>(opts.failLoadFor ? [opts.failLoadFor] : [])
  // A view id here makes its loads WAIT until release() — a slow network.
  let held: { viewId: string; gate: Promise<void>; release: () => void } | null = null
  const holdLoadsFor = (viewId: string) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    held = { viewId, gate, release: () => { held = null; release() } }
    return held.release
  }
  // Mutable: a view id here answers WITHOUT a `view` object.
  const viewlessLoads = new Set<string>(opts.withoutViewFor ? [opts.withoutViewFor] : [])
  const loadView = vi.spyOn(client, 'loadView').mockImplementation(async (params) => {
    const vid = params.viewId ?? ''
    if (held && held.viewId === vid) await held.gate
    if (failingLoads.has(vid)) throw new Error('network down')
    const view = store[vid]
    return {
      fields: opts.fields ?? FIELDS,
      rows: [],
      ...(viewlessLoads.has(vid) ? {} : { view: view ? JSON.parse(JSON.stringify(view)) : undefined }),
      page: { offset: 0, limit: 50, total: 0, hasMore: false },
    } as never
  })
  // Mimics PATCH /views/:id: JSON drops `undefined`, and a key absent from the body KEEPS the stored value.
  const applyPatch = (viewId: string, body: Partial<StoredView>) => {
    const current = store[viewId]
    if (!current) return
    if (body.sortInfo !== undefined) current.sortInfo = body.sortInfo
    if (body.filterInfo !== undefined) current.filterInfo = body.filterInfo
    if (body.hiddenFieldIds !== undefined) current.hiddenFieldIds = body.hiddenFieldIds
    if (body.groupInfo !== undefined) current.groupInfo = body.groupInfo
  }
  // A view id in `heldUpdateViews` PARKS its PATCHes (a slow network) until the test lands or fails them, oldest
  // first. The store changes only when a PATCH LANDS — exactly when the server would apply it.
  const heldUpdateViews = new Set<string>()
  // A view id in `forbiddenUpdates` answers every PATCH with a 403 (a viewer without canManageViews), shaped like the
  // MultitableApiError client.ts parseJson throws. The store is not touched.
  const forbiddenUpdates = new Set<string>()
  const parked: Array<{ land: () => void; fail: () => void }> = []
  const updateView = vi.spyOn(client, 'updateView').mockImplementation(async (viewId, input) => {
    const body = JSON.parse(JSON.stringify(input ?? {})) as Partial<StoredView>
    if (forbiddenUpdates.has(viewId)) {
      throw Object.assign(new Error('Forbidden'), { name: 'MultitableApiError', status: 403, code: 'FORBIDDEN' })
    }
    if (heldUpdateViews.has(viewId)) {
      await new Promise<void>((resolve, reject) => {
        parked.push({
          land: () => { applyPatch(viewId, body); resolve() },
          fail: () => reject(new Error('PATCH failed')),
        })
      })
    } else {
      applyPatch(viewId, body)
    }
    return {} as never
  })
  const nextParked = (index = 0) => {
    const [next] = parked.splice(index, 1)
    if (!next) throw new Error('no PATCH is parked')
    return next
  }
  const landUpdate = () => nextParked().land()
  const failUpdate = (index?: number) => nextParked(index).fail()
  const parkedCount = () => parked.length
  return {
    client, store, loadView, updateView, failingLoads, holdLoadsFor, viewlessLoads, heldUpdateViews, forbiddenUpdates,
    landUpdate, failUpdate, parkedCount,
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

// ---- harness: real toolbar + real grid header, wired the way MultitableWorkbench.vue wires them ----

const mounts: Array<{ app: App<Element>; container: HTMLDivElement }> = []

function mountHarness(
  server: ReturnType<typeof makeServer>,
  initialViewId = 'view_all',
  isPersonalMode?: () => boolean,
  onSortFilterWriteFailed?: (viewId: string, facet?: 'hiddenFields' | 'group') => void,
  sessionEpoch = ref(0),
  // Owner decision 2026-12-24: non-null ⇒ wired the way the workbench wires a view whose shared settings this member
  // may not change (the hint to the toolbar and the grid, the lock to the composable, no header-click sort).
  lockedHint: Ref<string | null> = ref(null),
  // Wired by the workbench as `caps.canManageViews`: true ⇒ a hide-column / grouping edit that was not saved is undone
  // and reported. Absent ⇒ a viewer without view management (the edit stays local, silently).
  canSaveViewState?: () => boolean,
) {
  const viewId = ref(initialViewId)
  let grid!: ReturnType<typeof useMultitableGrid>
  const Harness = defineComponent({
    setup() {
      grid = useMultitableGrid({
        sheetId: ref('sheet_1'), viewId, client: server.client, isPersonalMode, onSortFilterWriteFailed, sessionEpoch,
        isSharedViewConfigLocked: () => lockedHint.value !== null, canSaveViewState,
      })
      // Same call sequence as MultitableWorkbench.vue onToggleSort (header click) / onUpdateSort / onClearFilters.
      function onToggleSort(fieldId: string) {
        if (lockedHint.value || grid.filterInvalid.value) return
        const ex = grid.appliedSortRules.value.find((r) => r.fieldId === fieldId)
        if (!ex) grid.addSortRule({ fieldId, direction: 'asc' })
        else if (ex.direction === 'asc') grid.addSortRule({ fieldId, direction: 'desc' })
        else grid.removeSortRule(fieldId)
        grid.applySortFilter()
      }
      function onUpdateSort(index: number, rule: SortRule) {
        grid.sortRules.value[index] = rule; grid.sortFilterDirty.value = true
      }
      function onClearFilters() { grid.clearFilters(); grid.applySortFilter() }
      return () => h('div', [
        h(MetaToolbar, {
          fields: grid.fields.value, hiddenFieldIds: grid.hiddenFieldIds.value,
          onFilterInvalid: grid.setFilterInvalid,
          sortRules: grid.sortRules.value, filterRules: grid.filterRules.value,
          filterGroups: grid.filterGroups.value, filterConjunction: grid.filterConjunction.value,
          sortFilterDirty: grid.sortFilterDirty.value,
          canCreateRecord: true, canExport: true, canUndo: false, canRedo: false,
          onAddSort: grid.addSortRule, onRemoveSort: grid.removeSortRule, onUpdateSort,
          onAddFilter: grid.addFilterRule, onUpdateFilter: grid.updateFilterRule, onRemoveFilter: grid.removeFilterRule,
          onClearFilters, onApplySortFilter: grid.applySortFilter,
          groupFieldIds: grid.groupFieldIds.value, onToggleField: grid.toggleFieldVisibility, onSetGroupFields: grid.setGroupFields,
          viewSettingsLockedHint: lockedHint.value,
        }),
        h(MetaGridTable, {
          rows: grid.rows.value, visibleFields: FIELDS, sortRules: grid.appliedSortRules.value, loading: false,
          currentPage: 1, totalPages: 1, startIndex: 0, canEdit: true, searchText: '', rowDensity: 'normal',
          enableMultiSelect: false,
          sortLocked: lockedHint.value !== null, viewSettingsLockedHint: lockedHint.value,
          onToggleSort,
        }),
      ])
    },
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp(Harness)
  app.mount(container)
  mounts.push({ app, container })
  return { container, viewId, grid: () => grid }
}

const sortTrigger = (root: HTMLElement) => root.querySelector('button[title="Sort"]') as HTMLButtonElement
const filterTrigger = (root: HTMLElement) => root.querySelector('button[title="Filter"]') as HTMLButtonElement
const badgeOf = (btn: HTMLElement) => btn.querySelector('.meta-toolbar__badge')?.textContent?.trim() ?? null
const headerArrows = (root: HTMLElement) =>
  Array.from(root.querySelectorAll('.meta-field-header')).map((th) => th.querySelector('.meta-field-header__sort')?.textContent?.trim() ?? null)
const headerByName = (root: HTMLElement, name: string) =>
  Array.from(root.querySelectorAll('.meta-field-header')).find((th) => th.querySelector('.meta-field-header__name')?.textContent === name) as HTMLElement

beforeEach(() => { useLocale().setLocale('en') })
afterEach(() => {
  while (mounts.length) {
    const m = mounts.pop()!
    m.app.unmount()
    m.container.remove()
  }
  document.body.innerHTML = ''
  useLocale().setLocale('en')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('view switch: the loaded view is authoritative for sort + filter (客户反馈 2026-09-24 #5)', () => {
  it('A (3 sorts + 1 filter) → blank B: no 排序/筛选 badge, no header arrows, empty composable state', async () => {
    const server = makeServer()
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    // Sanity: view A really shows its 3 sorts (▼ on 唯一键) and 1 filter.
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(badgeOf(filterTrigger(container))).toBe('1')
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])

    viewId.value = 'view_new'
    await flush()

    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(badgeOf(filterTrigger(container))).toBeNull()
    expect(headerArrows(container)).toEqual([null, null, null])
    expect(grid().sortRules.value).toEqual([])
    expect(grid().filterRules.value).toEqual([])
    expect(grid().filterGroups.value).toEqual([])
    expect(grid().nestedFilterNodes.value).toBeNull()
    expect(grid().filterConjunction.value).toBe('and')
    expect(grid().sortFilterDirty.value).toBe(false)
    // Switching views alone never writes anything.
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('B\'s load FAILS: the toolbar is cleared, and a header click writes NOTHING (B\'s saved filter + sort survive)', async () => {
    const server = makeServer({ failLoadFor: 'view_saved' })
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    expect(grid().sortRules.value).toHaveLength(3)

    viewId.value = 'view_saved'
    await flush()

    expect(grid().error.value).toBe('network down')
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(headerArrows(container)).toEqual([null, null, null])
    // B's state is NOT KNOWN (its load failed). An empty toolbar here means "not loaded", not "no rules":
    // a header click must neither smuggle A's 3 rules into B nor send an empty filter that wipes B's own.
    headerByName(container, '数量').click()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_saved).toEqual(viewSaved())
    expect(server.store.view_all).toEqual(viewA())

    // The network comes back: B shows exactly its own saved sort + filter — the dropped click left no trace.
    server.failingLoads.clear()
    await grid().loadViewData(0)
    await flush()
    expect(grid().error.value).toBeNull()
    expect(badgeOf(sortTrigger(container))).toBe('1')
    expect(badgeOf(filterTrigger(container))).toBe('1')
    expect(headerArrows(container)).toEqual([null, null, '▼'])
    expect(server.updateView).not.toHaveBeenCalled()

    // Now that B is known, a header click saves ONLY the sort facet — B's stored filter is left alone.
    headerByName(container, '唯一键').click()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_saved', {
      sortInfo: { rules: [{ fieldId: 'fld_qty', desc: true }, { fieldId: 'fld_key', desc: false }] },
    })
    expect(server.store.view_saved.filterInfo).toEqual(viewSaved().filterInfo)
  })

  it('B\'s load is still IN FLIGHT: + 添加排序 → 应用 writes nothing; B then shows its own saved rules', async () => {
    const server = makeServer()
    const { container, viewId } = mountHarness(server)
    await flush()

    const release = server.holdLoadsFor('view_saved')
    viewId.value = 'view_saved'
    await flush()
    expect(badgeOf(sortTrigger(container))).toBeNull()

    // The toolbar is usable during the load (the grid's loading overlay does not cover it).
    sortTrigger(container).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__add') as HTMLButtonElement).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__apply') as HTMLButtonElement).click()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    // The dropped rule is not left on screen pretending to be applied while B is still loading.
    expect(badgeOf(sortTrigger(container))).toBeNull()

    release()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_saved).toEqual(viewSaved())
    expect(badgeOf(sortTrigger(container))).toBe('1')
    expect(badgeOf(filterTrigger(container))).toBe('1')
    expect(headerArrows(container)).toEqual([null, null, '▼'])
  })

  it('create-view path: a STAGED (unapplied) edit of A is never written into the new view', async () => {
    // MultitableWorkbench.vue onCreateView: `workbench.selectView(res.view.id)` then, in the SAME tick,
    // `await grid.loadViewData(grid.page.value.offset)` — this runs BEFORE the pre-flush view-switch watcher
    // resets the toolbar, while the state (and the dirty flag) are still A's.
    const server = makeServer()
    const { container, viewId, grid } = mountHarness(server)
    await flush()

    // Stage an edit in A without 应用: change the direction of the 唯一键 rule in the sort panel (onUpdateSort).
    sortTrigger(container).click()
    await flush()
    const dirSelect = document.querySelectorAll('.meta-toolbar__sort-panel .meta-toolbar__sort-rule')[1]
      .querySelectorAll('select')[1] as HTMLSelectElement
    dirSelect.value = 'asc'
    dirSelect.dispatchEvent(new Event('change'))
    await flush()
    expect(grid().sortFilterDirty.value).toBe(true)

    server.store.view_created = { ...viewB(), id: 'view_created', name: '视图 2' }
    viewId.value = 'view_created'
    await grid().loadViewData(grid().page.value.offset)
    await flush()

    // Nothing was written anywhere: not A's staged rules into the new view, not the staged edit into A.
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_created.sortInfo).toEqual({})
    expect(server.store.view_created.filterInfo).toEqual({})
    expect(server.store.view_all).toEqual(viewA())
    // …and the new view shows as blank.
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(badgeOf(filterTrigger(container))).toBeNull()
    expect(headerArrows(container)).toEqual([null, null, null])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('a header click in B saves ONLY the clicked column\'s sort (never A\'s rules, and no filter key at all)', async () => {
    const server = makeServer()
    const { container, viewId } = mountHarness(server)
    await flush()
    viewId.value = 'view_new'
    await flush()

    headerByName(container, '数量').click()
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_new', {
      sortInfo: { rules: [{ fieldId: 'fld_qty', desc: false }] },
    })
    expect(server.store.view_new.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: false }] })
    expect(server.store.view_new.filterInfo).toEqual({})
    // After the reload B shows exactly its own single rule.
    expect(badgeOf(sortTrigger(container))).toBe('1')
    expect(headerArrows(container)).toEqual([null, null, '▲'])
    // A is untouched.
    expect(server.store.view_all).toEqual(viewA())
  })

  it('应用 in B (sort panel) persists only what B shows; 清除筛选 in B never carries A\'s filter', async () => {
    const server = makeServer()
    const { container, viewId } = mountHarness(server)
    await flush()
    viewId.value = 'view_new'
    await flush()

    sortTrigger(container).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__add') as HTMLButtonElement).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__apply') as HTMLButtonElement).click()
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_new', {
      sortInfo: { rules: [{ fieldId: 'fld_key', desc: false }] },
    })

    // 清除筛选 path (onClearFilters → clearFilters + applySortFilter) in B: add a condition, then clear it.
    // Net change against what B stores (no filter) is nothing — so nothing is written, least of all A's filter.
    server.updateView.mockClear()
    filterTrigger(container).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__filter-actions .meta-toolbar__add') as HTMLButtonElement).click()
    await flush()
    const clearAll = document.querySelector('.meta-toolbar__filter-actions .meta-toolbar__add--danger') as HTMLButtonElement | null
    expect(clearAll).not.toBeNull()
    clearAll!.click()
    await flush()

    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_new.filterInfo).toEqual({})
    expect(server.store.view_new.sortInfo).toEqual({ rules: [{ fieldId: 'fld_key', desc: false }] })
    // A is untouched throughout.
    expect(server.store.view_all).toEqual(viewA())
  })

  it('清除筛选 in A saves ONLY an explicit empty filter — A\'s 3 sort rules are not rewritten', async () => {
    const server = makeServer()
    const { container } = mountHarness(server)
    await flush()

    filterTrigger(container).click()
    await flush()
    ;(document.querySelector('.meta-toolbar__filter-actions .meta-toolbar__add--danger') as HTMLButtonElement).click()
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_all', {
      filterInfo: { conjunction: 'and', conditions: [] },
    })
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(badgeOf(filterTrigger(container))).toBeNull()
  })

  it('clearing the LAST sort rule from the toolbar is saved as an explicit empty sort, and stays cleared after reload', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()

    sortTrigger(container).click()
    await flush()
    for (let i = 0; i < 3; i += 1) {
      ;(document.querySelector('.meta-toolbar__sort-rule .meta-toolbar__remove') as HTMLButtonElement).click()
      await flush()
    }
    expect(grid().sortRules.value).toEqual([])
    // The Apply button must survive the removal of the last rule, or the clear could never be applied.
    const apply = document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__apply') as HTMLButtonElement | null
    expect(apply).not.toBeNull()
    apply!.click()
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    // Only the edited facet: the explicit empty sort. A's filter is not re-sent.
    expect(server.updateView).toHaveBeenCalledWith('view_all', { sortInfo: { rules: [] } })
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    expect(server.store.view_all.filterInfo).toEqual(viewA().filterInfo)
    // Reloaded from the store: still no sort (the old undefined payload left the 3 rules in place).
    expect(grid().sortRules.value).toEqual([])
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(badgeOf(filterTrigger(container))).toBe('1')
  })

  it('a saved edit becomes the new baseline even when the reload after it FAILS (re-adding the old rules is saved)', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()

    // Clear A's 3 sorts and apply; the PATCH lands but the reload fails.
    server.failingLoads.add('view_all')
    for (const rule of [...grid().sortRules.value]) grid().removeSortRule(rule.fieldId)
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    expect(grid().error.value).toBe('network down')

    // Put exactly the original 3 rules back: that differs from what is STORED now (no sort), so it must be sent
    // — diffing against the stale pre-save baseline would call it "unchanged" and silently skip the write.
    server.failingLoads.clear()
    grid().addSortRule({ fieldId: 'fld_proj', direction: 'asc' })
    grid().addSortRule({ fieldId: 'fld_key', direction: 'desc' })
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'asc' })
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_all', { sortInfo: viewA().sortInfo }])
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
  })

  it('keeps an invalid date draft through a refresh and never saves the preceding valid filter via sort or pagination', async () => {
    const server = makeServer({ fields: DATE_FIELDS })
    const { container, grid, viewId } = mountHarness(server, 'view_new')
    await flush()
    const rule = { fieldId: 'due', operator: 'is', value: '2026-12-25' }
    grid().addFilterRule(rule)
    filterTrigger(container).click()
    await flush()
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const reads = server.loadView.mock.calls.length
    grid().page.value = { offset: 0, limit: 50, total: 500, hasMore: true }
    headerByName(container, '项目号').click()
    grid().goToPage(2)
    grid().applySortFilter()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.loadView).toHaveBeenCalledTimes(reads)
    await grid().loadViewData()
    await flush()
    expect(server.loadView).toHaveBeenCalledTimes(reads + 1)
    expect(server.updateView).not.toHaveBeenCalled()
    expect(grid().filterRules.value).toEqual([rule])
    expect(grid().sortRules.value).toEqual([])
    expect(grid().sortFilterDirty.value).toBe(true)
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe('2027-02-29')
    input.value = '2028-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    grid().applySortFilter()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_new', {
      filterInfo: { conjunction: 'and', conditions: [{ ...rule, value: '2028-02-29' }] },
    }]])
    grid().setFilterInvalid(true)
    viewId.value = 'view_all'
    await flush()
    expect(grid().filterInvalid.value).toBe(false)
    expect(grid().filterRules.value).toEqual(viewA().filterInfo.conditions)
  })

  it.each([false, true])('drops an invalid date draft if the newly filtered field disappears (all fields revoked: %s)', async (allFieldsRevoked) => {
    const schema = { fields: allFieldsRevoked ? DATE_FIELDS.filter(field => field.id === 'due') : DATE_FIELDS }
    const server = makeServer(schema)
    const { container, grid } = mountHarness(server, 'view_new')
    await flush()
    grid().addFilterRule({ fieldId: 'due', operator: 'is', value: '2026-12-25' })
    filterTrigger(container).click()
    await flush()
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(input.getAttribute('aria-invalid')).toBe('true')

    expect(grid().filterInvalid.value).toBe(true)
    schema.fields = allFieldsRevoked ? [] : FIELDS
    await grid().loadViewData()
    await flush()
    expect(grid().filterInvalid.value).toBe(false)
    expect(grid().filterRules.value).toEqual([])
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(server.updateView).not.toHaveBeenCalled()

    const reads = server.loadView.mock.calls.length
    grid().page.value = { offset: 0, limit: 50, total: 500, hasMore: true }
    grid().goToPage(2)
    await flush()
    // The mock returns zero rows, so the second page falls back to the first.
    expect(server.loadView.mock.calls.slice(reads).map(([query]) => query.offset)).toEqual([50, 0])
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it.each([false, true])('does not overwrite a newer filter read during an invalid date edit (extra refresh after correction: %s)', async (refreshAfterCorrection) => {
    const server = makeServer({ fields: DATE_FIELDS })
    const due = { fieldId: 'due', operator: 'is', value: '2026-12-24' }
    const peer = { fieldId: 'fld_proj', operator: 'contains', value: 'new' }
    server.store.view_new.filterInfo = { conjunction: 'and', conditions: [due, { ...peer, value: 'old' }] }
    const failed = vi.fn()
    const { grid, container } = mountHarness(server, 'view_new', undefined, failed)
    await flush()
    filterTrigger(container).click()
    await flush()
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel [data-ms-date] input')!
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    server.store.view_new.filterInfo = { conjunction: 'and', conditions: [due, peer] }
    await grid().loadViewData()
    await flush()
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe('2027-02-29')
    input.value = '2028-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    if (refreshAfterCorrection) {
      await grid().loadViewData()
      await flush()
    }
    grid().applySortFilter()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(failed.mock.calls).toEqual([['view_new']])
    expect(grid().filterRules.value).toEqual([due, peer])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('+ 添加排序 adds the next unsorted column and leaves the rules already there alone', async () => {
    const server = makeServer()
    server.store.view_all.sortInfo = {}
    const { container, grid } = mountHarness(server)
    await flush()
    sortTrigger(container).click()
    await flush()
    const add = () => document.querySelector('.meta-toolbar__sort-panel .meta-toolbar__add') as HTMLButtonElement | null
    const selects = () => Array.from(document.querySelectorAll('.meta-toolbar__sort-rule select')) as HTMLSelectElement[]
    add()!.click()
    await flush()
    selects()[1].value = 'desc'
    selects()[1].dispatchEvent(new Event('change'))
    await flush()
    add()!.click()
    await flush()
    const rules = [{ fieldId: 'fld_key', direction: 'desc' }, { fieldId: 'fld_proj', direction: 'asc' }]
    expect(grid().sortRules.value).toEqual(rules)

    // A column another rule sorts by cannot be picked twice.
    const disabledIn = (select: HTMLSelectElement) => Array.from(select.options).filter((option) => option.disabled).map((option) => option.value)
    expect(disabledIn(selects()[0])).toEqual(['fld_proj'])
    expect(disabledIn(selects()[2])).toEqual(['fld_key'])

    // Once every column is sorted there is nothing left to add.
    add()!.click()
    await flush()
    expect(grid().sortRules.value).toEqual([...rules, { fieldId: 'fld_qty', direction: 'asc' }])
    expect(add()).toBeNull()
  })

  it('× removes one rule of a view stored with the same column twice, not both', async () => {
    const server = makeServer()
    server.store.view_all.sortInfo = { rules: [{ fieldId: 'fld_key', desc: true }, { fieldId: 'fld_key', desc: false }] }
    const { container, grid } = mountHarness(server)
    await flush()
    sortTrigger(container).click()
    await flush()
    ;(document.querySelectorAll('.meta-toolbar__sort-rule .meta-toolbar__remove')[1] as HTMLButtonElement).click()
    await flush()
    expect(grid().sortRules.value).toEqual([{ fieldId: 'fld_key', direction: 'desc' }])
  })

  it('removing the LAST filter condition (×) then 应用 saves an explicit empty filter', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()

    grid().removeFilterRule(0)
    await flush()
    filterTrigger(container).click()
    await flush()
    const apply = document.querySelector('.meta-toolbar__filter-panel .meta-toolbar__apply') as HTMLButtonElement | null
    expect(apply).not.toBeNull()
    apply!.click()
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    const [vid, body] = server.updateView.mock.calls[0]
    expect(vid).toBe('view_all')
    // Only the edited facet: the explicit empty filter. A's 3 sort rules are not re-sent.
    expect(body).toEqual({ filterInfo: { conjunction: 'and', conditions: [] } })
    expect(server.store.view_all.filterInfo).toEqual({ conjunction: 'and', conditions: [] })
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(grid().filterRules.value).toEqual([])
    expect(badgeOf(filterTrigger(container))).toBeNull()
  })

  it('a view-settings save of `{}` (MetaViewManager clear) is honoured on reload instead of keeping stale rules', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    expect(grid().sortRules.value).toHaveLength(3)

    // MetaViewManager.buildCommonViewPayload sends `{}` for a cleared facet; the workbench then reloads.
    server.store.view_all.sortInfo = {}
    server.store.view_all.filterInfo = {}
    await grid().loadViewData(0)
    await flush()

    expect(grid().sortRules.value).toEqual([])
    expect(grid().filterRules.value).toEqual([])
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(headerArrows(container)).toEqual([null, null, null])
  })

  it('a response with no view clears the sort/filter state (the server applied none) and allows no write', async () => {
    const server = makeServer({ withoutViewFor: 'view_new' })
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    expect(grid().sortRules.value).toHaveLength(3)
    viewId.value = 'view_new'
    await flush()
    // Re-populate the state AFTER the switch-reset so only the no-view branch of loadViewData can clear it.
    grid().sortRules.value = [{ fieldId: 'fld_key', direction: 'desc' }]
    grid().filterRules.value = [{ fieldId: 'fld_proj', operator: 'contains', value: 'x' }]
    await grid().loadViewData(0)
    await flush()
    expect(grid().sortRules.value).toEqual([])
    expect(grid().filterRules.value).toEqual([])
    // With no view to compare against, the state stays "not known": a header click persists nothing.
    headerByName(container, '数量').click()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('personal mode: clearing the last sort writes an explicit empty sort into the merged overlay (no fall-back to shared)', async () => {
    const server = makeServer()
    const getPersonal = vi.spyOn(server.client, 'getPersonalViewConfig').mockResolvedValue({
      viewId: 'view_all', config: { sortInfo: { rules: [{ fieldId: 'fld_key', desc: true }] }, hiddenFieldIds: ['fld_qty'] } as never, updatedAt: null,
    })
    const putPersonal = vi.spyOn(server.client, 'putPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    const { grid } = mountHarness(server, 'view_all', () => true)
    await flush()

    for (const rule of [...grid().sortRules.value]) grid().removeSortRule(rule.fieldId)
    grid().applySortFilter()
    await flush()

    expect(getPersonal).toHaveBeenCalledWith('view_all')
    expect(putPersonal).toHaveBeenCalledTimes(1)
    const [vid, overlay] = putPersonal.mock.calls[0]
    expect(vid).toBe('view_all')
    // The explicit empty survives the JSON boundary (an `undefined` facet would be dropped and the
    // server would fall back to the SHARED sort, silently undoing the user's clear). The untouched filter
    // facet is NOT written: it is not pinned into the overlay, so the user keeps inheriting the shared filter.
    expect(JSON.parse(JSON.stringify(overlay))).toEqual({
      sortInfo: { rules: [] },
      hiddenFieldIds: ['fld_qty'],
    })
    expect(server.updateView).not.toHaveBeenCalled()
  })
})

function initGridSession() {
  const keys = ['auth_token', 'jwt', 'devToken', 'tenantId', 'workspaceId', 'metasheet.explicitSessionOrg.v1']
  const saved = keys.map((key) => localStorage.getItem(key))
  const restore = () => keys.forEach((key, index) => {
    const value = saved[index]
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  })
  const token = (sub: string, claim: string) => `test.${btoa(JSON.stringify({ sub, tenantId: claim }))}.test`
  keys.forEach((key) => localStorage.removeItem(key))
  localStorage.setItem('auth_token', token('account-a', 'org-a'))
  localStorage.setItem('tenantId', 'org-a')
  return { token, restore }
}

it('reports a staged valid date filter refused after an account change without sessionEpoch', async () => {
  const { token, restore } = initGridSession()
  try {
    const server = makeServer({ fields: DATE_FIELDS })
    const onFailed = vi.fn()
    const { grid } = mountHarness(server, 'view_new', undefined, onFailed)
    await flush()
    const rule = { fieldId: 'due', operator: 'is', value: '2026-12-25' }
    grid().addFilterRule(rule)
    expect(grid().filterRules.value).toEqual([rule])
    expect(grid().filterInvalid.value).toBe(false)
    expect(grid().sortFilterDirty.value).toBe(true)

    localStorage.setItem('auth_token', token('account-b', 'org-a'))
    grid().applySortFilter()
    await flush()

    expect(onFailed.mock.calls).toEqual([['view_new']])
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_new.filterInfo).toEqual({})
    expect(grid().filterRules.value).toEqual([])
  } finally {
    restore()
  }
})

it.each([
  ['2026-06-01', 'account-b', 'org-a', 'org-a'],
  ['2026-12-25', 'account-a', 'org-a', 'org-a'],
  ['2026-12-25', 'account-a', 'org-b', 'org-a'],
  ['2026-12-25', 'account-a', 'org-a', 'org-b'],
] as const)('renders %s on the same view after account %s, claim %s, organization %s, and does not write', async (nextDate, account, tenantClaim, tenantHint) => {
  const sessionEpoch = ref(0)
  const { token, restore } = initGridSession()
  try {
    const server = makeServer({ fields: DATE_FIELDS })
    const failed = vi.fn()
    const rule = { fieldId: 'due', operator: 'is', value: '2026-12-25' }
    const { container, viewId, grid } = mountHarness(server, 'view_new', undefined, failed, sessionEpoch)
    await flush()
    grid().addFilterRule(rule)
    filterTrigger(container).click()
    await flush()
    const typed = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    typed.value = '2027-02-29'
    typed.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(typed.getAttribute('aria-invalid')).toBe('true')
    expect(grid().filterInvalid.value).toBe(true)
    expect(grid().sortFilterDirty.value).toBe(true)
    server.store.view_new.filterInfo = { conjunction: 'and', conditions: [{ ...rule, value: nextDate }] }
    localStorage.setItem('auth_token', token(account, tenantClaim))
    localStorage.setItem('tenantId', tenantHint)
    if (account === 'account-b') {
      sessionEpoch.value++
      await flush()
      expect(grid().filterRules.value).toEqual([])
      expect(grid().filterInvalid.value).toBe(false)
      expect(failed).not.toHaveBeenCalled()
    }
    if (account === 'account-a' && tenantClaim === 'org-a' && tenantHint === 'org-a') {
      server.loadView.mockRejectedValueOnce({ status: 403, code: 'FORBIDDEN' })
      await grid().loadViewData()
      await flush()
      expect(grid().filterRules.value).toEqual([])
      expect(grid().filterInvalid.value).toBe(false)
      expect(server.updateView).not.toHaveBeenCalled()
      expect(failed).not.toHaveBeenCalled()
      return
    }
    await grid().loadViewData()
    await flush()
    expect(viewId.value).toBe('view_new')
    if (!document.querySelector('.meta-toolbar__filter-panel input[aria-label="Filter value"]')) {
      filterTrigger(container).click()
      await flush()
    }
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    expect(server.updateView).not.toHaveBeenCalled()
    expect(grid().filterRules.value).toEqual([{ fieldId: 'due', operator: 'is', value: nextDate }])
    expect(grid().filterInvalid.value).toBe(false)
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(input.value).toBe(nextDate)
    expect(input.getAttribute('aria-invalid')).not.toBe('true')
    expect(failed).not.toHaveBeenCalled()
  } finally {
    restore()
  }
})

describe('#6075 round 2: in-flight writes, discarded edits, and the column / grouping state', () => {
  const removeAllSorts = (grid: ReturnType<typeof useMultitableGrid>) => {
    for (const rule of [...grid.sortRules.value]) grid.removeSortRule(rule.fieldId)
  }

  it('a rule RE-ADDED while the removal PATCH is in flight is sent — and wins (last write wins)', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')

    // 应用 #1: remove all of A's sort rules → PATCH #1 `{ rules: [] }` is in flight.
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_all', { sortInfo: { rules: [] } }]])

    // Meanwhile the user re-adds exactly the same 3 rules → 应用 #2. Against the stale pre-write baseline that is
    // "unchanged"; against the pending write (no sort) it is a real change and must be sent.
    grid().addSortRule({ fieldId: 'fld_proj', direction: 'asc' })
    grid().addSortRule({ fieldId: 'fld_key', direction: 'desc' })
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'asc' })
    grid().applySortFilter()
    await flush()

    server.landUpdate() // PATCH #1 lands
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_all', { sortInfo: viewA().sortInfo }])
    server.landUpdate() // PATCH #2 lands
    await flush()

    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('writes to one view are serialised: 应用 #2 is sent only after 应用 #1\'s PATCH has settled', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')

    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    grid().applySortFilter()
    await flush()
    // #2 waits behind #1 — two PATCHes racing to the server could be applied in either order.
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.parkedCount()).toBe(1)

    server.landUpdate()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_all', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: true }] } }])
    server.landUpdate()
    await flush()
    expect(server.store.view_all.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: true }] })
  })

  it('a reload never READS the view while a sort/filter write to it is in flight (no pre-write re-sync)', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')

    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    const loadsBefore = server.loadView.mock.calls.length
    // Any other reload meanwhile (a page change, a record-mutation reload, 应用 with nothing new).
    void grid().loadViewData(0)
    await flush()
    // A GET now would return A's 3 pre-write rules and re-sync the toolbar (and its baseline) to them.
    expect(server.loadView.mock.calls.length).toBe(loadsBefore)

    server.landUpdate()
    await flush()
    expect(server.loadView.mock.calls.length).toBeGreaterThan(loadsBefore)
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    // The grid shows what the view now stores.
    expect(grid().sortRules.value).toEqual([])
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(headerArrows(container)).toEqual([null, null, null])
  })

  // #6075 round 3 (S2) corrected this test's claim: the rollback keeps the edit staged for a retry only when the reload
  // after the failed PATCH ALSO fails (as here). When that reload succeeds, its re-sync replaces the edit — see the
  // round-3 "PATCH 403 + GET OK" test, which asserts the failure is surfaced instead.
  it('a FAILED write whose reload ALSO fails is rolled back: the edit stays staged and 应用 retries it', async () => {
    const server = makeServer()
    const onFailed = vi.fn()
    const { grid } = mountHarness(server, 'view_all', undefined, onFailed)
    await flush()
    server.heldUpdateViews.add('view_all')
    server.failingLoads.add('view_all') // the network is down: the reload after the failed PATCH fails too

    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    server.failUpdate()
    await flush()
    expect(onFailed.mock.calls).toEqual([['view_all']])
    expect(grid().error.value).toBe('network down')
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(grid().sortRules.value).toEqual([]) // the user's edit is still on screen…
    expect(grid().sortFilterDirty.value).toBe(true) // …and staged again

    // The network is back: a reload keeps the edit staged, and 应用 retries exactly the failed write.
    server.heldUpdateViews.clear()
    server.failingLoads.clear()
    await grid().loadViewData(0)
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(grid().sortRules.value).toEqual([])
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_all', { sortInfo: { rules: [] } }])
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
  })

  it('a slow write for A that SUCCEEDS after the switch to B leaves B\'s staged edit and dirty flag alone', async () => {
    const server = makeServer()
    const { viewId, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()

    viewId.value = 'view_new'
    await flush()
    // Stage an edit in B, without 应用.
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    expect(grid().sortFilterDirty.value).toBe(true)

    server.landUpdate() // A's PATCH finally lands
    await flush()
    expect(grid().sortFilterDirty.value).toBe(true)
    // …so 应用 still saves B's staged edit — into B only.
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_new', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: true }] } }])
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
  })

  it('a slow write for A that FAILS after the switch to B never rolls A\'s baseline / dirty flag back over B\'s', async () => {
    const server = makeServer()
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()

    viewId.value = 'view_new'
    await flush()
    server.failUpdate() // A's PATCH fails, with B on screen
    await flush()
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(badgeOf(sortTrigger(container))).toBeNull()

    // B's own baseline survived: a header click in B saves exactly B's new rule, into B.
    headerByName(container, '数量').click()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_new', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: false }] } }])
    expect(server.store.view_new.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: false }] })
    expect(server.store.view_all).toEqual(viewA())
  })

  it('a read never saves a staged edit: it stays staged, and only the facet not edited follows the server', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    removeAllSorts(grid())
    // Someone else changes the view's filter meanwhile.
    const theirs = { conjunction: 'and', conditions: [{ fieldId: 'fld_key', operator: 'is', value: 'K' }] }
    server.store.view_all.filterInfo = theirs
    await grid().loadViewData(0)
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(grid().sortRules.value).toEqual([])
    expect(grid().filterRules.value).toEqual([{ fieldId: 'fld_key', operator: 'is', value: 'K' }])
    expect(grid().sortFilterDirty.value).toBe(true)
    expect(badgeOf(sortTrigger(container))).toBeNull()

    grid().applySortFilter()
    await flush()
    // Only the edited facet goes out: the other person's filter is not written back.
    expect(server.updateView.mock.calls).toEqual([['view_all', { sortInfo: { rules: [] } }]])
    expect(server.store.view_all.filterInfo).toEqual(theirs)
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('an edit staged WHILE a page loads is still there, unsaved, when the page arrives', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()
    const loading = grid().loadViewData(0)
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'K' })
    await loading
    await flush()
    expect(grid().filterRules.value).toHaveLength(2)
    expect(grid().sortFilterDirty.value).toBe(true)
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('an edit staged while 应用 is being saved is not part of it, and stays staged', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'K' })
    server.landUpdate()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_all', { sortInfo: { rules: [] } }]])
    expect(grid().sortRules.value).toEqual([])
    expect(grid().filterRules.value).toHaveLength(2)
    expect(grid().sortFilterDirty.value).toBe(true)
  })

  it('the header shows the sort the rows were read with, and a click goes on from there', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    const shown = headerArrows(container)
    const applied = grid().appliedFilter.value
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'K' })
    await grid().loadViewData(0)
    await flush()
    // The toolbar replaces a rule in place (onUpdateSort).
    grid().sortRules.value[0] = { fieldId: 'fld_proj', direction: 'desc' }
    await flush()
    expect(headerArrows(container)).toEqual(shown)
    expect(grid().appliedFilter.value).toEqual(applied)
    grid().sortRules.value[0] = { fieldId: 'fld_proj', direction: 'asc' }
    expect(applied!.fieldIds).toEqual(['fld_proj'])
    grid().applySortFilter()
    await flush()
    expect(headerArrows(container)).toEqual(['▼', '▲', '▼'])
    expect(grid().appliedFilter.value!.fieldIds).toEqual(['fld_proj', 'fld_key'])
  })

  it('an edit staged by one account is not taken over by the next one reading the same view', async () => {
    const signIn = (sub: string) => localStorage.setItem('auth_token', `test.${btoa(JSON.stringify({ sub }))}.test`)
    signIn('user-a')
    try {
      const server = makeServer()
      const { grid } = mountHarness(server)
      await flush()
      grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'A only' })
      signIn('user-b')
      await grid().loadViewData(0)
      await flush()
      expect(grid().filterRules.value).toHaveLength(1)
      expect(grid().sortFilterDirty.value).toBe(false)
      expect(server.updateView).not.toHaveBeenCalled()
    } finally { localStorage.removeItem('auth_token') }
  })

  it.each(['reload', '应用'])('an edit staged on a personal config never reaches the shared view after a reset (%s)', async (next) => {
    const server = makeServer()
    let personal = true
    const { grid } = mountHarness(server, 'view_all', () => personal)
    await flush()
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'private' })
    personal = false
    if (next === 'reload') await grid().loadViewData(0)
    else grid().applySortFilter()
    await flush()
    expect(grid().filterRules.value).toHaveLength(1)
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('leaving personal mode drops what was staged in it at once, also when nothing was ever saved there', async () => {
    const server = makeServer()
    const personal = ref(false)
    const { grid } = mountHarness(server, 'view_all', () => personal.value)
    await flush()
    personal.value = true
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'private' })
    // A context refresh finds no saved override: back in shared mode, without a read of the rows.
    personal.value = false
    expect(grid().filterRules.value).toHaveLength(1)
    expect(grid().sortFilterDirty.value).toBe(false)
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(Object.keys(server.updateView.mock.calls[0][1] as object)).toEqual(['sortInfo'])
  })

  it('after leaving personal mode the shared rules are read, so the next header click is saved', async () => {
    const server = makeServer()
    const personal = ref(true)
    const { container, grid } = mountHarness(server, 'view_new', () => personal.value)
    await flush()
    personal.value = false
    await flush()
    headerByName(container, '数量').click()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_new', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: false }] } }]])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('a staged filter on a column deleted since is dropped, and does not block the next sort', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server, 'view_new')
    await flush()
    grid().addFilterRule({ fieldId: 'fld_gone', operator: 'isEmpty' })
    await grid().loadViewData(0)
    await flush()
    expect(grid().filterRules.value).toEqual([])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('a personal write still waiting when the view goes back to shared is not sent to it', async () => {
    const server = makeServer()
    const personal = ref(true)
    vi.spyOn(server.client, 'getPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    let land!: () => void
    const put = vi.spyOn(server.client, 'putPersonalViewConfig').mockReturnValueOnce(new Promise((resolve) => { land = () => resolve({} as never) }))
    const onFailed = vi.fn()
    const { grid } = mountHarness(server, 'view_all', () => personal.value, onFailed)
    await flush()
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'private' })
    grid().applySortFilter()
    await flush()
    personal.value = false
    land()
    await flush()
    expect(put).toHaveBeenCalledTimes(1)
    expect(server.updateView).not.toHaveBeenCalled()
    expect(onFailed).toHaveBeenCalledTimes(1)
  })

  it('another account whose read fails does not see the edits staged before it', async () => {
    const signIn = (sub: string) => localStorage.setItem('auth_token', `test.${btoa(JSON.stringify({ sub }))}.test`)
    signIn('user-a')
    try {
      const server = makeServer()
      const { grid } = mountHarness(server)
      await flush()
      grid().addFilterRule({ fieldId: 'fld_key', operator: 'is', value: 'A only' })
      signIn('user-b')
      server.failingLoads.add('view_all')
      await grid().loadViewData(0)
      await flush()
      expect(grid().filterRules.value).toEqual([])
      expect(grid().sortFilterDirty.value).toBe(false)
    } finally { localStorage.removeItem('auth_token') }
  })

  it('an 应用 that is refused gives way to the stored rules, also when another read lands instead of its own', async () => {
    const server = makeServer()
    const onFailed = vi.fn()
    const { container, grid } = mountHarness(server, 'view_all', undefined, onFailed)
    await flush()
    const shown = headerArrows(container)
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    const search = grid().loadViewData(0)
    server.failUpdate()
    await search
    await flush()
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(grid().sortRules.value).toHaveLength(3)
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(headerArrows(container)).toEqual(shown)
  })

  it.each(['after', 'before'])('undoing an 应用 stays staged when a read overtakes its write, which lands %s that read', async (lands) => {
    vi.useFakeTimers()
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()
    const stored = [...grid().sortRules.value]
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    for (const rule of stored) grid().addSortRule(rule)
    const old = JSON.parse(JSON.stringify(server.store.view_all))
    let answer!: () => void
    server.loadView.mockImplementationOnce(() => new Promise((resolve) => {
      answer = () => resolve({ fields: FIELDS, rows: [], view: old, page: { offset: 0, limit: 50, total: 0, hasMore: false } } as never)
    }))
    const search = grid().loadViewData(0)
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
    server.heldUpdateViews.clear()
    if (lands === 'before') { server.landUpdate(); await flush() }
    answer()
    await search
    expect(grid().sortFilterDirty.value).toBe(true)
    if (lands === 'after') { server.landUpdate(); await flush() }
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    grid().applySortFilter()
    await flush()
    expect(server.store.view_all.sortInfo).toEqual(viewA().sortInfo)
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('discardUnappliedSortFilterEdits (视图管理 save / revert): the reload re-syncs from the saved view and PATCHes nothing', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()

    // Staged in the toolbar, NOT applied: remove every sort rule (would go out as an explicit `{ rules: [] }`).
    removeAllSorts(grid())
    expect(grid().sortFilterDirty.value).toBe(true)
    expect(server.updateView).not.toHaveBeenCalled()

    // The dialog saves a different sort for the same view; the workbench then discards + reloads.
    server.store.view_all.sortInfo = { rules: [{ fieldId: 'fld_qty', desc: true }] }
    grid().discardUnappliedSortFilterEdits()
    // Discarded ⇒ no longer staged (the toolbar stops offering to apply it).
    expect(grid().sortFilterDirty.value).toBe(false)
    await grid().loadViewData(0)
    await flush()

    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_all.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: true }] })
    expect(badgeOf(sortTrigger(container))).toBe('1')
    expect(headerArrows(container)).toEqual([null, null, '▼'])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('discardUnappliedSortFilterEdits + the reload FAILS: the stale baseline is gone, so nothing is written', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()

    removeAllSorts(grid())
    server.store.view_all.sortInfo = { rules: [{ fieldId: 'fld_qty', desc: true }] }
    server.failingLoads.add('view_all')
    grid().discardUnappliedSortFilterEdits()
    await grid().loadViewData(0)
    await flush()
    expect(grid().error.value).toBe('network down')

    // The toolbar was never re-synced; diffing against the pre-save baseline would PATCH it over the saved sort.
    headerByName(container, '唯一键').click()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_all.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: true }] })
  })

  it('hidden columns / grouping: while B\'s load is IN FLIGHT the grid shows all columns and writes nothing into B', async () => {
    const server = makeServer()
    const { viewId, grid } = mountHarness(server, 'view_cols_a')
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty'])
    expect(grid().groupFieldIds.value).toEqual(['fld_proj'])

    const release = server.holdLoadsFor('view_cols_b')
    viewId.value = 'view_cols_b'
    await flush()
    // Not known yet ⇒ blank, as the 新视图 hint says: all columns, no grouping, entry order — not A's.
    expect(grid().hiddenFieldIds.value).toEqual([])
    expect(grid().groupFieldIds.value).toEqual([])
    expect(grid().fieldOrder.value).toEqual([])
    expect(grid().isViewStateLoadedFor('view_cols_b')).toBe(false)

    // Toggling a column / setting a group level now would PUT a whole list that is not B's.
    grid().toggleFieldVisibility('fld_proj')
    await grid().setGroupFields(['fld_proj'])
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_cols_b).toEqual(viewColsB())
    expect(server.store.view_cols_a).toEqual(viewColsA())

    release()
    await flush()
    // B shows exactly its own stored columns / grouping.
    expect(grid().hiddenFieldIds.value).toEqual(['fld_key'])
    expect(grid().groupFieldIds.value).toEqual(['fld_qty'])
    expect(grid().isViewStateLoadedFor('view_cols_b')).toBe(true)

    // Once known, a toggle writes B's own list plus the toggled column — nothing of A's.
    grid().toggleFieldVisibility('fld_proj')
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_cols_b', { hiddenFieldIds: ['fld_key', 'fld_proj'] })
  })

  it('hidden columns / grouping: when B\'s load FAILS nothing is written into B (its stored lists survive)', async () => {
    const server = makeServer({ failLoadFor: 'view_cols_b' })
    const { viewId, grid } = mountHarness(server, 'view_cols_a')
    await flush()

    viewId.value = 'view_cols_b'
    await flush()
    expect(grid().error.value).toBe('network down')
    expect(grid().hiddenFieldIds.value).toEqual([])

    grid().toggleFieldVisibility('fld_qty')
    await grid().setGroupFields([])
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_cols_b).toEqual(viewColsB())
  })

  it('a loaded view with no hidden list shows every column (the previous hidden list is not kept)', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server, 'view_cols_a')
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty'])

    delete (server.store.view_cols_a as Partial<StoredView>).hiddenFieldIds
    await grid().loadViewData(0)
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual([])
  })

  it('a reload that answers WITHOUT a view drops the column / grouping state and the right to write it', async () => {
    const server = makeServer()
    const { grid } = mountHarness(server, 'view_cols_a')
    await flush()
    expect(grid().isViewStateLoadedFor('view_cols_a')).toBe(true)

    server.viewlessLoads.add('view_cols_a')
    await grid().loadViewData(0)
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual([])
    expect(grid().groupFieldIds.value).toEqual([])
    expect(grid().isViewStateLoadedFor('view_cols_a')).toBe(false)
    grid().toggleFieldVisibility('fld_key')
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(server.store.view_cols_a).toEqual(viewColsA())
  })
})

describe('#6075 round 3: bounded read-after-write, surfaced write failures, discard + restore', () => {
  const removeAllSorts = (grid: ReturnType<typeof useMultitableGrid>) => {
    for (const rule of [...grid.sortRules.value]) grid.removeSortRule(rule.fieldId)
  }
  const loadsOf = (server: ReturnType<typeof makeServer>, viewId: string) =>
    server.loadView.mock.calls.filter(([params]) => params.viewId === viewId).length
  // Only the bound's timer is faked; promises / nextTick stay real.
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

  it('S1: a PATCH that never settles does not freeze the view — switching back reads it within SORT_FILTER_WRITE_WAIT_MS', async () => {
    fakeTimers()
    const server = makeServer()
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    // A's PATCH is parked and never landed nor failed: a stalled request (apiFetch has no timeout; the proxy's is 300 s).
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    expect(server.parkedCount()).toBe(1)

    viewId.value = 'view_new'
    await flush()
    expect(grid().isViewStateLoadedFor('view_new')).toBe(true)

    const before = loadsOf(server, 'view_all')
    viewId.value = 'view_all'
    await flush()
    // Still read-after-write: no GET of A while its write is in flight…
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS - 1)
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before)
    expect(grid().loading.value).toBe(true)
    // …but only up to the bound: then A loads anyway, while its PATCH is still stalled.
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before + 1)
    expect(grid().loading.value).toBe(false)
    expect(grid().isViewStateLoadedFor('view_all')).toBe(true)
    expect(server.parkedCount()).toBe(1)
    // It shows what A stores — the write never landed: its 3 rules.
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('S1: 应用 #2 queued behind a stalled PATCH reads the view within the bound; #2 is still sent once #1 settles', async () => {
    fakeTimers()
    const server = makeServer()
    const { grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter() // #1, stalled
    await flush()
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    grid().applySortFilter() // #2, queued behind #1
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)

    const before = loadsOf(server, 'view_all')
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS - 1)
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before + 1)
    expect(grid().loading.value).toBe(false)

    // The late writes still land, in order.
    server.landUpdate()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(server.updateView.mock.calls[1]).toEqual(['view_all', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: true }] } }])
    server.landUpdate()
    await flush()
    expect(server.store.view_all.sortInfo).toEqual({ rules: [{ fieldId: 'fld_qty', desc: true }] })
  })

  it('S1: an 应用 with nothing new to send still waits for the write in flight (read-after-write is not cut short)', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter() // PATCH #1 `{ rules: [] }` in flight
    await flush()
    // An edit that nets to nothing against the pending write: dirty, but no facet differs from what #1 sends.
    grid().addSortRule({ fieldId: 'fld_qty', direction: 'desc' })
    grid().removeSortRule('fld_qty')
    expect(grid().sortFilterDirty.value).toBe(true)
    const before = loadsOf(server, 'view_all')
    grid().applySortFilter()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1) // nothing new was sent…
    expect(loadsOf(server, 'view_all')).toBe(before) // …and the view is not read ahead of #1

    server.landUpdate()
    await flush()
    expect(loadsOf(server, 'view_all')).toBeGreaterThan(before)
    expect(badgeOf(sortTrigger(container))).toBeNull()
  })

  it('S1: a load\'s OWN write, sent at once, is still awaited in full — a slow 应用 reads what it wrote (unchanged from main)', async () => {
    fakeTimers()
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()

    const before = loadsOf(server, 'view_all')
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS * 3)
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before)
    expect(grid().loading.value).toBe(true)

    server.landUpdate()
    await flush()
    expect(loadsOf(server, 'view_all')).toBe(before + 1)
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(grid().loading.value).toBe(false)
  })

  it('S1: a write that FAILS after the bounded load read the view is reported, and does not roll back over that load\'s state', async () => {
    fakeTimers()
    const server = makeServer()
    const onFailed = vi.fn()
    const { container, grid } = mountHarness(server, 'view_all', undefined, onFailed)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    // Another load of A while the PATCH is stalled (a page change, a realtime reload…), past the bound.
    void grid().loadViewData(0)
    await flush()
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
    await flush()
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(grid().sortFilterDirty.value).toBe(false)

    server.failUpdate() // the late failure
    await flush()
    expect(onFailed.mock.calls).toEqual([['view_all']])
    // Compare-and-set: the bounded load installed a newer baseline, so nothing is rolled back or re-staged over it.
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(server.store.view_all).toEqual(viewA())
  })

  it('S1: a write that LANDS after the bounded load read the view leaves the grid state alone; the next load shows it', async () => {
    fakeTimers()
    const server = makeServer()
    const onFailed = vi.fn()
    const { container, grid } = mountHarness(server, 'view_all', undefined, onFailed)
    await flush()
    server.heldUpdateViews.add('view_all')
    removeAllSorts(grid())
    grid().applySortFilter()
    await flush()
    void grid().loadViewData(0)
    await flush()
    await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
    await flush()
    expect(badgeOf(sortTrigger(container))).toBe('3')

    server.landUpdate() // the late success
    await flush()
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
    expect(onFailed).not.toHaveBeenCalled()
    expect(grid().sortFilterDirty.value).toBe(false)
    // Known edge (PR body): the grid keeps showing what the bounded load read until the next load.
    expect(badgeOf(sortTrigger(container))).toBe('3')
    await grid().loadViewData(0)
    await flush()
    expect(badgeOf(sortTrigger(container))).toBeNull()
    expect(server.updateView).toHaveBeenCalledTimes(1)
  })

  it('S2: PATCH 403 + GET OK — the view\'s stored rules come back and the failure is reported once, values-free', async () => {
    const server = makeServer()
    const onFailed = vi.fn()
    const { container, grid } = mountHarness(server, 'view_all', undefined, onFailed)
    await flush()
    server.forbiddenUpdates.add('view_all') // a viewer without canManageViews

    headerByName(container, '数量').click() // 数量 ▲ → ▼
    await flush()

    expect(server.updateView).toHaveBeenCalledTimes(1)
    expect(server.updateView).toHaveBeenCalledWith('view_all', {
      sortInfo: { rules: [{ fieldId: 'fld_proj', desc: false }, { fieldId: 'fld_key', desc: true }, { fieldId: 'fld_qty', desc: true }] },
    })
    expect(server.store.view_all).toEqual(viewA())
    // The reload after it succeeded and re-synced A's stored rules over the rejected edit…
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])
    expect(grid().sortFilterDirty.value).toBe(false)
    // …not through the shared `error` ref (the load itself succeeded)…
    expect(grid().error.value).toBeNull()
    // …but through the failure callback: exactly once, with nothing but the view id.
    expect(onFailed.mock.calls).toEqual([['view_all']])
  })

  it('S3: restore() after a FAILED dialog save puts the staged edit back — 应用 PATCHes it as before', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    removeAllSorts(grid())
    await flush()
    expect(grid().sortFilterDirty.value).toBe(true)

    const restore = grid().discardUnappliedSortFilterEdits()
    expect(grid().sortFilterDirty.value).toBe(false)
    restore()
    expect(grid().sortFilterDirty.value).toBe(true)
    // The toolbar still shows the staged removal, and 应用 saves it into A — against A's real baseline.
    expect(badgeOf(sortTrigger(container))).toBeNull()
    grid().applySortFilter()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_all', { sortInfo: { rules: [] } }]])
    expect(server.store.view_all.sortInfo).toEqual({ rules: [] })
  })

  it('S3: restore() is a no-op once a load re-synced the toolbar meanwhile', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server)
    await flush()
    removeAllSorts(grid())
    const restore = grid().discardUnappliedSortFilterEdits()
    // E.g. a realtime reload during the dialog's PATCH: it re-syncs the toolbar from the server.
    await grid().loadViewData(0)
    await flush()
    expect(badgeOf(sortTrigger(container))).toBe('3')

    restore()
    expect(grid().sortFilterDirty.value).toBe(false)
    await grid().loadViewData(0)
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(badgeOf(sortTrigger(container))).toBe('3')
  })

  it('S3: restore() is a no-op after a view switch (even before the new view\'s load lands)', async () => {
    const server = makeServer()
    const { container, viewId, grid } = mountHarness(server)
    await flush()
    removeAllSorts(grid())
    const restore = grid().discardUnappliedSortFilterEdits()

    const release = server.holdLoadsFor('view_new')
    viewId.value = 'view_new'
    await flush()
    restore()
    // A's discarded baseline / dirty flag must not come back under B.
    expect(grid().sortFilterDirty.value).toBe(false)
    release()
    await flush()

    headerByName(container, '数量').click()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_new', { sortInfo: { rules: [{ fieldId: 'fld_qty', desc: false }] } }]])
    expect(server.store.view_all).toEqual(viewA())
  })
})

describe('MetaViewManager: the add-view row explains that a new view starts blank', () => {
  function mountManager() {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const app = createApp({
      render: () => h(MetaViewManager, {
        visible: true, sheetId: 'sheet_1', activeViewId: 'view_all', fields: FIELDS,
        views: [{ id: 'view_all', sheetId: 'sheet_1', name: 'All Records', type: 'grid' }],
      }),
    })
    app.mount(container)
    mounts.push({ app, container })
    return container
  }

  it('shows the zh hint under the add row', async () => {
    useLocale().setLocale('zh-CN')
    const root = mountManager()
    await flush()
    const hint = root.querySelector('.meta-view-mgr__add-section [data-new-view-blank-hint]')
    expect(hint?.textContent?.trim()).toBe('新视图从空白开始：显示全部列、按录入顺序、无筛选')
  })

  it('shows the en hint under the add row', async () => {
    const root = mountManager()
    await flush()
    const hint = root.querySelector('.meta-view-mgr__add-section [data-new-view-blank-hint]')
    expect(hint?.textContent?.trim()).toBe('New views start blank: all columns shown, in entry order, no filter.')
  })
})

// Owner decision 2026-12-24: a member whose grant on a view is read only may not change its shared settings. The
// server refuses the write (PATCH /views/:viewId → 403); the client stops offering it as if it were saved.
describe('view settings locked: a read-only member sends no PATCH and sees why (owner decision 2026-12-24)', () => {
  const HINT = 'Only people with edit rights on this view can change its settings.'
  const panelOf = (name: 'field' | 'sort' | 'filter' | 'group') => document.querySelector(`.meta-toolbar__${name}-panel`) as HTMLElement
  const controlsOf = (panel: HTMLElement) => Array.from(panel.querySelectorAll('button, select, input')) as Array<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>
  async function openPanel(root: HTMLElement, title: 'Fields' | 'Sort' | 'Filter' | 'Group') {
    ;(root.querySelector(`button[title="${title}"]`) as HTMLButtonElement).click()
    await flush()
  }

  it('toolbar: fields / sort / filter / group open read-only under the hint, and no click reaches the server', async () => {
    const server = makeServer()
    const { container, grid } = mountHarness(server, 'view_all', undefined, undefined, undefined, ref(HINT))
    await flush()
    // The stored rules stay visible: the badges and the header arrows are the view's own.
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(badgeOf(filterTrigger(container))).toBe('1')

    for (const [title, name] of [['Fields', 'field'], ['Sort', 'sort'], ['Filter', 'filter'], ['Group', 'group']] as const) {
      await openPanel(container, title)
      const panel = panelOf(name)
      expect(panel.tagName).toBe('FIELDSET')
      expect((panel as HTMLFieldSetElement).disabled).toBe(true)
      expect(panel.querySelector('[data-testid="meta-toolbar-view-locked"]')?.textContent).toBe(HINT)
      const controls = controlsOf(panel)
      expect(controls.length).toBeGreaterThan(0)
      // Natively disabled through the <fieldset>: a click on any of them does nothing.
      expect(controls.every((control) => control.matches(':disabled'))).toBe(true)
      for (const control of controls) control.click()
      await flush()
      await openPanel(container, title) // close it again
    }
    expect(server.updateView).not.toHaveBeenCalled()
    expect(grid().hiddenFieldIds.value).toEqual([])
    expect(grid().groupFieldIds.value).toEqual([])
    expect(grid().sortRules.value).toHaveLength(3)
    expect(grid().sortFilterDirty.value).toBe(false)
    expect(server.store.view_all).toEqual(viewA())
  })

  it('grid: a header click does not sort, and the column pin is disabled with the reason', async () => {
    const server = makeServer()
    const { container } = mountHarness(server, 'view_all', undefined, undefined, undefined, ref(HINT))
    await flush()
    const header = headerByName(container, '数量')
    expect(header.classList.contains('meta-field-header--sortable')).toBe(false)
    header.click()
    await flush()
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])
    const pin = header.querySelector('.meta-field-header__pin') as HTMLButtonElement
    expect(pin.disabled).toBe(true)
    expect(pin.title).toBe(HINT)
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('an edit that reaches the composable anyway is not sent: the "not saved" callback fires and the stored rules are shown again', async () => {
    const server = makeServer()
    const onFailed = vi.fn()
    const { container, grid } = mountHarness(server, 'view_all', undefined, onFailed, undefined, ref(HINT))
    await flush()
    grid().removeSortRule('fld_key')
    grid().applySortFilter()
    await flush()
    grid().toggleFieldVisibility('fld_qty')
    await grid().setGroupFields(['fld_proj'])
    await flush()

    expect(server.updateView).not.toHaveBeenCalled()
    expect(onFailed.mock.calls).toEqual([['view_all']])
    expect(badgeOf(sortTrigger(container))).toBe('3')
    expect(headerArrows(container)).toEqual(['▼', '▲', '▲'])
    expect(server.store.view_all).toEqual(viewA())
  })

  it('read-only and invalid-date guards act independently, then unlocking and correcting the input saves', async () => {
    const server = makeServer({ fields: DATE_FIELDS })
    const onFailed = vi.fn()
    const lockedHint = ref<string | null>(HINT)
    const { container, grid } = mountHarness(server, 'view_new', undefined, onFailed, undefined, lockedHint)
    await flush()
    const rule = { fieldId: 'due', operator: 'is', value: '2026-12-25' }

    grid().addFilterRule(rule)
    grid().applySortFilter()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(onFailed.mock.calls).toEqual([['view_new']])
    expect(grid().filterRules.value).toEqual([])
    expect(grid().sortFilterDirty.value).toBe(false)

    lockedHint.value = null
    grid().addFilterRule(rule)
    filterTrigger(container).click()
    await flush()
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(grid().filterInvalid.value).toBe(true)
    grid().applySortFilter()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(input.value).toBe('2027-02-29')
    expect(grid().sortFilterDirty.value).toBe(true)

    input.value = '2028-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(grid().filterInvalid.value).toBe(false)
    grid().applySortFilter()
    await flush()
    expect(server.updateView.mock.calls).toEqual([['view_new', {
      filterInfo: { conjunction: 'and', conditions: [{ ...rule, value: '2028-02-29' }] },
    }]])
    expect(server.store.view_new.filterInfo).toEqual({ conjunction: 'and', conditions: [{ ...rule, value: '2028-02-29' }] })
    expect(grid().sortFilterDirty.value).toBe(false)
  })

  it('losing shared view access keeps an invalid date pending but leaves paging read-only', async () => {
    const server = makeServer({ fields: DATE_FIELDS })
    const rule = { fieldId: 'due', operator: 'is', value: '2026-12-25' }
    server.store.view_new.filterInfo = { conjunction: 'and', conditions: [rule] }
    const lockedHint = ref<string | null>(null)
    const { container, grid } = mountHarness(server, 'view_new', undefined, undefined, undefined, lockedHint)
    await flush()
    filterTrigger(container).click()
    await flush()
    const input = document.querySelector<HTMLInputElement>('.meta-toolbar__filter-panel input[aria-label="Filter value"]')!
    input.value = '2027-02-29'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(grid().filterInvalid.value).toBe(true)

    filterTrigger(container).click()
    await flush()
    lockedHint.value = HINT
    await grid().loadViewData()
    await flush()

    await openPanel(container, 'Filter')
    const panel = panelOf('filter')
    expect(panel.tagName).toBe('FIELDSET')
    expect((panel as HTMLFieldSetElement).disabled).toBe(true)
    const lockedInput = panel.querySelector<HTMLInputElement>('input[aria-label="Filter value"]')!
    expect(lockedInput.value).toBe('2027-02-29')
    expect(lockedInput.getAttribute('aria-invalid')).toBe('true')
    expect(grid().filterInvalid.value).toBe(true)

    const reads = server.loadView.mock.calls.length
    grid().page.value = { offset: 0, limit: 50, total: 500, hasMore: true }
    grid().goToPage(2)
    await flush()
    // The mock returns zero rows, so the second page falls back to the first.
    expect(server.loadView.mock.calls.slice(reads).map(([query]) => query.offset)).toEqual([50, 0])
    expect(grid().filterInvalid.value).toBe(true)
    grid().applySortFilter()
    await flush()
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('personal mode is not locked: the same edit goes to the member\'s own config, never to the shared view', async () => {
    const server = makeServer()
    vi.spyOn(server.client, 'getPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    const putPersonal = vi.spyOn(server.client, 'putPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    // The workbench passes no toolbar hint in personal mode; the composable's lock stays on for shared writes.
    const lockedHint = ref<string | null>(null)
    const { grid } = mountHarness(server, 'view_all', () => true, undefined, undefined, lockedHint)
    await flush()
    lockedHint.value = HINT
    grid().removeSortRule('fld_key')
    grid().applySortFilter()
    await flush()
    expect(putPersonal).toHaveBeenCalledTimes(1)
    expect(server.updateView).not.toHaveBeenCalled()
  })

  it('personal mode: an invalid editable draft blocks paging and both save paths under the shared lock', async () => {
    const server = makeServer()
    vi.spyOn(server.client, 'getPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    const putPersonal = vi.spyOn(server.client, 'putPersonalViewConfig').mockResolvedValue({ viewId: 'view_all', config: {} as never, updatedAt: null })
    const lockedHint = ref<string | null>(null)
    const { grid } = mountHarness(server, 'view_all', () => true, undefined, undefined, lockedHint)
    await flush()
    lockedHint.value = HINT
    grid().setFilterInvalid(true)
    const reads = server.loadView.mock.calls.length
    grid().page.value = { offset: 0, limit: 50, total: 100, hasMore: true }
    grid().goToPage(2)
    await flush()
    expect(grid().filterInvalid.value).toBe(true)
    expect(server.loadView).toHaveBeenCalledTimes(reads)
    expect(server.updateView).not.toHaveBeenCalled()
    expect(putPersonal).not.toHaveBeenCalled()
  })

  it('everyone else is unchanged: without the hint the panels are the same <div>s and a header click is saved', async () => {
    const server = makeServer()
    const { container } = mountHarness(server)
    await flush()
    await openPanel(container, 'Sort')
    const panel = panelOf('sort')
    expect(panel.tagName).toBe('DIV')
    expect(panel.hasAttribute('disabled')).toBe(false)
    expect(document.querySelector('[data-testid="meta-toolbar-view-locked"]')).toBeNull()
    expect(controlsOf(panel).some((control) => control.matches(':disabled'))).toBe(false)
    const header = headerByName(container, '数量')
    expect(header.classList.contains('meta-field-header--sortable')).toBe(true)
    expect((header.querySelector('.meta-field-header__pin') as HTMLButtonElement).disabled).toBe(false)
    header.click()
    await flush()
    expect(server.updateView).toHaveBeenCalledTimes(1)
  })

  describe('MetaViewManager lists every view of the sheet, so it reads the annotation per view', () => {
    function mountManager(viewPermissions?: Record<string, { canAccess: boolean; canConfigure: boolean; canDelete: boolean }>) {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const emitted: string[] = []
      const record = (name: string) => () => { emitted.push(name) }
      const app = createApp({
        render: () => h(MetaViewManager, {
          visible: true, sheetId: 'sheet_1', activeViewId: 'view_new', fields: FIELDS,
          views: [
            { id: 'view_all', sheetId: 'sheet_1', name: 'All Records', type: 'grid' },
            { id: 'view_new', sheetId: 'sheet_1', name: 'Mine', type: 'grid' },
          ],
          viewPermissions,
          onUpdateView: record('update-view'), onDeleteView: record('delete-view'),
        }),
      })
      app.mount(container)
      mounts.push({ app, container })
      const actions = (viewName: string) => Array.from(
        (Array.from(container.querySelectorAll('.meta-view-mgr__row')).find((row) => row.querySelector('.meta-view-mgr__name')?.textContent === viewName) as HTMLElement)
          .querySelectorAll('.meta-view-mgr__action'),
      ) as HTMLButtonElement[]
      return { container, actions, emitted }
    }
    const READ_ONLY = { canAccess: true, canConfigure: false, canDelete: false }
    const FULL = { canAccess: true, canConfigure: true, canDelete: true }

    it('a view the member may not configure keeps its row with every action disabled, and the note says why (en + zh)', async () => {
      const { container, actions, emitted } = mountManager({ view_all: READ_ONLY, view_new: FULL })
      await flush()
      expect(actions('All Records')).toHaveLength(5)
      expect(actions('All Records').every((button) => button.disabled)).toBe(true)
      for (const button of actions('All Records')) button.click()
      await flush()
      expect(container.querySelector('.meta-view-mgr__config')).toBeNull()
      expect(container.querySelector('.meta-view-mgr__rename')).toBeNull()
      expect(emitted).toEqual([])
      expect(container.querySelector('[data-view-locked="true"]')?.textContent).toBe('Read only')
      expect(container.querySelector('[data-testid="view-mgr-locked-note"]')?.textContent).toBe(HINT)
      // The other view is untouched.
      expect(actions('Mine').every((button) => !button.disabled)).toBe(true)

      useLocale().setLocale('zh-CN')
      await flush()
      expect(container.querySelector('[data-view-locked="true"]')?.textContent).toBe('只读')
      expect(container.querySelector('[data-testid="view-mgr-locked-note"]')?.textContent).toBe('此视图的设置只能由对它有编辑权限的人修改。')
    })

    it('without the annotation (or with canConfigure true) nothing changes', async () => {
      for (const permissions of [undefined, { view_all: FULL, view_new: FULL }]) {
        const { container, actions } = mountManager(permissions)
        await flush()
        expect(actions('All Records').every((button) => !button.disabled)).toBe(true)
        expect(container.querySelector('[data-view-locked="true"]')).toBeNull()
        expect(container.querySelector('[data-testid="view-mgr-locked-note"]')).toBeNull()
      }
    })
  })
})

// Owner decision 2026-12-24 follow-up: a hide-column or grouping edit the server did not store must not stay on screen
// as if it were saved — for a member whose edits ARE saved to the view (view management on the sheet).
describe('hidden columns / grouping: a write that was not saved is undone and reported', () => {
  const asManager = () => true
  function mountCols(server: ReturnType<typeof makeServer>, canSaveViewState?: () => boolean) {
    const onFailed = vi.fn()
    return { ...mountHarness(server, 'view_cols_a', undefined, onFailed, undefined, undefined, canSaveViewState), onFailed }
  }

  it('403 on hide-column and on grouping: the stored lists are shown again, one "not saved" call each', async () => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    server.forbiddenUpdates.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key'])
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty'])
    await grid().setGroupFields(['fld_key'])
    await flush()
    expect(grid().groupFieldIds.value).toEqual(['fld_proj'])
    expect(server.updateView).toHaveBeenCalledTimes(2)
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields'], ['view_cols_a', 'group']])
    expect(server.store.view_cols_a).toEqual(viewColsA())
  })

  it('overlapping toggles: an older failure leaves the newer edit alone; a newer failure goes back to what the older one saved', async () => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    grid().toggleFieldVisibility('fld_proj')
    await flush()
    expect(server.parkedCount()).toBe(2)
    server.failUpdate() // the older one
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key', 'fld_proj'])
    expect(onFailed).not.toHaveBeenCalled()
    server.landUpdate() // the newer one carries the whole list
    await flush()
    expect(server.store.view_cols_a.hiddenFieldIds).toEqual(['fld_qty', 'fld_key', 'fld_proj'])
    expect(onFailed).not.toHaveBeenCalled()

    grid().toggleFieldVisibility('fld_proj')
    await flush()
    server.failUpdate()
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key', 'fld_proj'])
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields']])
  })

  it('a view switch while the write is in flight: the failure is reported, the view now shown keeps its own lists', async () => {
    const server = makeServer()
    const { grid, viewId, onFailed } = mountCols(server, asManager)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    void grid().setGroupFields(['fld_key'])
    await flush()
    viewId.value = 'view_cols_b'
    await flush()
    server.failUpdate()
    await flush()
    server.failUpdate()
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_key'])
    expect(grid().groupFieldIds.value).toEqual(['fld_qty'])
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields'], ['view_cols_a', 'group']])
    expect(server.store.view_cols_a).toEqual(viewColsA())
    expect(server.store.view_cols_b).toEqual(viewColsB())
  })

  it.each(['first', 'last'])('two overlapping toggles, the older one saved and the newer one failed (answered %s): the screen shows what the server stores', async (newer) => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    grid().toggleFieldVisibility('fld_proj')
    await flush()
    if (newer === 'first') server.failUpdate(1)
    else server.landUpdate()
    await flush()
    if (newer === 'first') server.landUpdate()
    else server.failUpdate()
    await flush()
    expect(server.store.view_cols_a.hiddenFieldIds).toEqual(['fld_qty', 'fld_key'])
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key'])
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields']])
  })

  it('a toggle made while an older one is still on its way contains it, also after the one between them was refused', async () => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    grid().toggleFieldVisibility('fld_proj')
    await flush()
    server.failUpdate(1)
    await flush()
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields']])
    grid().toggleFieldVisibility('fld_qty')
    await flush()
    server.landUpdate()
    await flush()
    server.landUpdate()
    await flush()
    // The whole list went out again, the refused column included — as before this change.
    expect(server.store.view_cols_a.hiddenFieldIds).toEqual(['fld_key', 'fld_proj'])
    expect(grid().hiddenFieldIds.value).toEqual(['fld_key', 'fld_proj'])
    expect(onFailed).toHaveBeenCalledTimes(1)
  })

  it.each(['saved', 'refused'])('a view read again before the answer: a late answer (%s) leaves what was read on screen', async (answer) => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    await flush()
    server.store.view_cols_a.hiddenFieldIds = ['fld_proj'] // the answer to the next read, e.g. another account's own view
    await grid().loadViewData(0)
    if (answer === 'saved') server.landUpdate()
    else server.failUpdate()
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_proj'])
    // …and a later refusal goes back to what was read, not to the earlier edit.
    server.forbiddenUpdates.add('view_cols_a')
    grid().toggleFieldVisibility('fld_qty')
    await flush()
    expect(grid().hiddenFieldIds.value).toEqual(['fld_proj'])
    expect(onFailed).toHaveBeenCalledTimes(answer === 'saved' ? 1 : 2)
  })

  it('the same settings edited in the next view do not replace the first view\'s edits: its failures are reported, the next view\'s edits stay', async () => {
    const server = makeServer()
    let canSave = true
    const { grid, viewId, onFailed } = mountCols(server, () => canSave)
    await flush()
    server.heldUpdateViews.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    void grid().setGroupFields(['fld_key'])
    await flush()
    viewId.value = 'view_cols_b'
    await flush()
    grid().toggleFieldVisibility('fld_proj')
    await grid().setGroupFields(['fld_proj'])
    await flush()
    canSave = false // decided when the edit was made, not when its answer arrives
    server.failUpdate()
    await flush()
    server.failUpdate()
    await flush()
    expect(onFailed.mock.calls).toEqual([['view_cols_a', 'hiddenFields'], ['view_cols_a', 'group']])
    expect(grid().hiddenFieldIds.value).toEqual(['fld_key', 'fld_proj'])
    expect(grid().groupFieldIds.value).toEqual(['fld_proj'])
    expect(server.store.view_cols_a).toEqual(viewColsA())
    expect(server.store.view_cols_b).toMatchObject({ hiddenFieldIds: ['fld_key', 'fld_proj'], groupInfo: { fieldIds: ['fld_proj'] } })
  })

  it('a viewer without view management is unchanged: the PATCH is still sent and refused, the edit stays local, nothing is reported', async () => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server)
    await flush()
    server.forbiddenUpdates.add('view_cols_a')
    grid().toggleFieldVisibility('fld_key')
    await grid().setGroupFields(['fld_key'])
    await flush()
    expect(server.updateView.mock.calls.map(([viewId]) => viewId)).toEqual(['view_cols_a', 'view_cols_a'])
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key'])
    expect(grid().groupFieldIds.value).toEqual(['fld_key'])
    expect(onFailed).not.toHaveBeenCalled()
  })

  it('a member whose writes are accepted sees and sends what they did before', async () => {
    const server = makeServer()
    const { grid, onFailed } = mountCols(server, asManager)
    await flush()
    grid().toggleFieldVisibility('fld_key')
    await grid().setGroupFields(['fld_key'])
    await flush()
    expect(server.updateView.mock.calls).toEqual([
      ['view_cols_a', { hiddenFieldIds: ['fld_qty', 'fld_key'] }],
      ['view_cols_a', { groupInfo: { fieldIds: ['fld_key'], fieldId: 'fld_key' } }],
    ])
    expect(grid().hiddenFieldIds.value).toEqual(['fld_qty', 'fld_key'])
    expect(grid().groupFieldIds.value).toEqual(['fld_key'])
    expect(onFailed).not.toHaveBeenCalled()
  })
})
