import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref, nextTick } from 'vue'
import { createGatewayInterferenceError } from '../src/utils/networkErrors'
import { useLocale } from '../src/composables/useLocale'
import {
  useMultitableGrid,
  buildSortInfo,
  buildFilterInfo,
  buildFilterInfoFromNodes,
  parseFilterTree,
  isFilterGroup,
  FILTER_OPERATORS_BY_TYPE,
  resolveCreateRecordContext,
  type SortRule,
  type FilterRule,
  type FilterNode,
  type FilterGroup,
} from '../src/multitable/composables/useMultitableGrid'
import type { MetaViewData } from '../src/multitable/types'
import { MultitableApiClient } from '../src/multitable/api/client'
import { bulkFailureReason } from '../src/multitable/utils/meta-bulk-edit-labels'

type PatchRequestBody = {
  partialSuccess?: boolean
  changes: Array<{
    recordId: string
    fieldId?: string
    value?: unknown
    expectedVersion?: number
  }>
}

function createMockClient() {
  return new MultitableApiClient({
    fetchFn: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })),
  })
}

describe('useMultitableGrid', () => {
  let client: MultitableApiClient

  beforeEach(() => {
    useLocale().setLocale('en')
    client = createMockClient()
  })

  it('initializes with empty state', () => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    expect(grid.rows.value).toEqual([])
    expect(grid.fields.value).toEqual([])
    expect(grid.loading.value).toBe(false)
    expect(grid.currentPage.value).toBe(1)
  })

  it('computes visible fields excluding hidden', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.fields.value = [{ id: 'f1', name: 'A', type: 'string' }, { id: 'f2', name: 'B', type: 'number' }, { id: 'f3', name: 'C', type: 'boolean' }]
    grid.hiddenFieldIds.value = ['f2']
    expect(grid.visibleFields.value.map((f) => f.id)).toEqual(['f1', 'f3'])
  })

  it('excludes fields hidden by scoped permissions from visible fields', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.fields.value = [{ id: 'f1', name: 'A', type: 'string' }, { id: 'f2', name: 'B', type: 'number' }]
    grid.fieldPermissions.value = {
      f1: { visible: true, readOnly: false },
      f2: { visible: false, readOnly: false },
    }

    expect(grid.visibleFields.value.map((f) => f.id)).toEqual(['f1'])
  })

  it('excludes property-hidden fields even when scoped permissions are missing', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.fields.value = [
      { id: 'f1', name: 'A', type: 'string' },
      { id: 'f2', name: 'Secret', type: 'string', property: { hidden: true } },
      { id: 'f3', name: 'View Hidden', type: 'string' },
    ]
    grid.hiddenFieldIds.value = ['f3']

    expect(grid.visibleFields.value.map((f) => f.id)).toEqual(['f1'])
  })

  it('loads initial view data when sheetId/viewId are preselected', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: true,
        data: {
          fields: [{ id: 'f1', name: 'Title', type: 'string' }],
          rows: [{ id: 'r1', version: 1, data: { f1: 'Ship pilot' } }],
          view: { id: 'v1', sheetId: 's1', name: 'Grid', type: 'grid', hiddenFieldIds: [] },
          meta: {
            capabilityOrigin: {
              source: 'sheet-scope',
              hasSheetAssignments: true,
            },
          },
          page: { offset: 0, limit: 50, total: 1, hasMore: false },
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref('s1'),
      viewId: ref('v1'),
      client: new MultitableApiClient({ fetchFn }),
    })

    await nextTick()
    await vi.waitFor(() => {
      expect(grid.rows.value).toHaveLength(1)
    })

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toContain('/api/multitable/view?sheetId=s1&viewId=v1')
    expect(grid.rows.value).toEqual([{ id: 'r1', version: 1, data: { f1: 'Ship pilot' } }])
    expect(grid.fields.value).toEqual([{ id: 'f1', name: 'Title', type: 'string' }])
    expect(grid.capabilityOrigin.value).toEqual({
      source: 'sheet-scope',
      hasSheetAssignments: true,
    })
  })

  it('ignores stale load responses and keeps the latest page data', async () => {
    let resolveFirst: ((value: Response) => void) | null = null
    let resolveSecond: ((value: Response) => void) | null = null
    const fetchFn = vi.fn((input: string) => {
      if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
      return new Promise<Response>((resolve) => {
        if (!resolveFirst) {
          resolveFirst = resolve
          return
        }
        resolveSecond = resolve
      })
    })

    const grid = useMultitableGrid({
      sheetId: ref('s1'),
      viewId: ref('v1'),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.loadViewData(50)

    resolveSecond?.(new Response(JSON.stringify({
      ok: true,
      data: {
        fields: [{ id: 'f1', name: 'Title', type: 'string' }],
        rows: [{ id: 'r2', version: 2, data: { f1: 'latest page' } }],
        page: { offset: 50, limit: 50, total: 100, hasMore: false },
      },
    }), { status: 200 }))
    await nextTick()
    await nextTick()

    resolveFirst?.(new Response(JSON.stringify({
      ok: true,
      data: {
        fields: [{ id: 'f1', name: 'Title', type: 'string' }],
        rows: [{ id: 'r1', version: 1, data: { f1: 'stale page' } }],
        page: { offset: 0, limit: 50, total: 100, hasMore: true },
      },
    }), { status: 200 }))
    await vi.waitFor(() => {
      expect(grid.rows.value).toEqual([{ id: 'r2', version: 2, data: { f1: 'latest page' } }])
    })

    expect(grid.page.value.offset).toBe(50)
  })

  it('toggle field visibility', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.toggleFieldVisibility('f1')
    expect(grid.hiddenFieldIds.value).toContain('f1')
    grid.toggleFieldVisibility('f1')
    expect(grid.hiddenFieldIds.value).not.toContain('f1')
  })

  it('manages sort rules (add/update/remove)', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.addSortRule({ fieldId: 'f1', direction: 'asc' })
    expect(grid.sortRules.value).toHaveLength(1)
    grid.addSortRule({ fieldId: 'f1', direction: 'desc' })
    expect(grid.sortRules.value).toHaveLength(1)
    expect(grid.sortRules.value[0].direction).toBe('desc')
    grid.removeSortRule('f1')
    expect(grid.sortRules.value).toHaveLength(0)
  })

  it('manages filter rules', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.addFilterRule({ fieldId: 'f1', operator: 'is', value: 'x' })
    expect(grid.filterRules.value).toHaveLength(1)
    grid.removeFilterRule(0)
    expect(grid.filterRules.value).toHaveLength(0)
  })

  it('computes pagination', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client, pageSize: 10 })
    grid.page.value = { offset: 20, limit: 10, total: 55, hasMore: true }
    expect(grid.currentPage.value).toBe(3)
    expect(grid.totalPages.value).toBe(6)
  })

  // ── A1 infinite-scroll accumulation (the ACTIVATION of the grid windowing) ─────────────────────────
  describe('A1 infinite-scroll accumulation (loadMore)', () => {
    // A paginated /view backend: `total` rows served in `pageSize` chunks keyed by the offset query
    // param. Returns a per-row link summary so we can assert the summary maps MERGE (never replace).
    function makePaginatedViewFetch(total: number, pageSize: number) {
      const calls: Array<{ offset: number; limit: number; search: string | null }> = []
      const fetchFn = vi.fn(async (input: string) => {
        if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
        const url = new URL(input, 'http://metasheet.local')
        const offset = Number(url.searchParams.get('offset') ?? '0')
        const limit = Number(url.searchParams.get('limit') ?? String(pageSize))
        const search = url.searchParams.get('search')
        calls.push({ offset, limit, search })
        const slice: Array<{ id: string; version: number; data: Record<string, unknown> }> = []
        const linkSummaries: Record<string, Record<string, Array<{ id: string; display: string }>>> = {}
        for (let i = offset; i < Math.min(offset + limit, total); i++) {
          slice.push({ id: `r${i}`, version: 1, data: { title: `Row ${i}` } })
          linkSummaries[`r${i}`] = { link: [{ id: `l${i}`, display: `Link ${i}` }] }
        }
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'title', name: 'Title', type: 'string' }],
            rows: slice,
            linkSummaries,
            view: { id: 'v1', sheetId: 's1', name: 'Grid', type: 'grid', hiddenFieldIds: [] },
            page: { offset, limit, total, hasMore: offset + slice.length < total },
          },
        }), { status: 200 })
      })
      return { fetchFn, calls }
    }

    it('appends the next page on loadMore (rows grow past one page → windowing can engage)', async () => {
      const { fetchFn, calls } = makePaginatedViewFetch(200, 50)
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })

      // initial page-1 load (offset 0, 50 rows)
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))
      expect(grid.page.value.hasMore).toBe(true)
      expect(grid.canLoadMore.value).toBe(true)
      // offset pinned at 0 on the infinite path (not bumped to 50) so row numbers + mutation reloads behave
      expect(grid.page.value.offset).toBe(0)

      // scroll-append → next page fetched at offset = accumulated count (50), APPENDED
      await grid.loadMore()
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(100))
      // crossed the 60-row windowing threshold → the grid now holds enough rows for the DOM windowing
      expect(grid.rows.value.length).toBeGreaterThan(60)
      expect(calls.map((c) => c.offset)).toEqual([0, 50])
      // earlier page's rows are still present (append, not replace)
      expect(grid.rows.value[0]?.id).toBe('r0')
      expect(grid.rows.value[99]?.id).toBe('r99')
      // summary maps MERGED across pages (page-1 + page-2 link summaries both present)
      expect(grid.linkSummaries.value.r0?.link?.[0]?.display).toBe('Link 0')
      expect(grid.linkSummaries.value.r99?.link?.[0]?.display).toBe('Link 99')
      expect(grid.page.value.offset).toBe(0) // still pinned
    })

    it('stops fetching at end-of-data (hasMore=false → loadMore is a no-op)', async () => {
      const { fetchFn, calls } = makePaginatedViewFetch(120, 50)
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))

      await grid.loadMore() // offset 50 → rows 50..99
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(100))
      await grid.loadMore() // offset 100 → rows 100..119 (last, short page)
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(120))
      expect(grid.page.value.hasMore).toBe(false)
      expect(grid.canLoadMore.value).toBe(false)

      // further loadMore does nothing (no fetch beyond the three pages)
      await grid.loadMore()
      await grid.loadMore()
      expect(calls.map((c) => c.offset)).toEqual([0, 50, 100])
      expect(grid.rows.value).toHaveLength(120)
    })

    it('dedups overlapping loadMore (rapid scroll) into a single fetch', async () => {
      // first /view load resolves immediately; subsequent (append) /view loads are gated so two rapid
      // loadMore() calls overlap in flight.
      let firstResolved = false
      let releaseAppend: (() => void) | null = null
      const appendFetches: number[] = []
      const fetchFn = vi.fn((input: string) => {
        const url = new URL(input, 'http://metasheet.local')
        const offset = Number(url.searchParams.get('offset') ?? '0')
        if (!firstResolved) {
          firstResolved = true
          return Promise.resolve(new Response(JSON.stringify({
            ok: true,
            data: {
              fields: [{ id: 'title', name: 'Title', type: 'string' }],
              rows: Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, version: 1, data: {} })),
              view: { id: 'v1', sheetId: 's1', name: 'Grid', type: 'grid', hiddenFieldIds: [] },
              page: { offset: 0, limit: 50, total: 500, hasMore: true },
            },
          }), { status: 200 }))
        }
        appendFetches.push(offset)
        return new Promise<Response>((resolve) => {
          releaseAppend = () => resolve(new Response(JSON.stringify({
            ok: true,
            data: {
              rows: Array.from({ length: 50 }, (_, i) => ({ id: `r${offset + i}`, version: 1, data: {} })),
              page: { offset, limit: 50, total: 500, hasMore: true },
            },
          }), { status: 200 }))
        })
      })
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))

      // fire two loadMore() back-to-back; the second must bail (loadingMore in-flight) → ONE append fetch
      const p1 = grid.loadMore()
      const p2 = grid.loadMore()
      expect(appendFetches).toHaveLength(1)
      expect(appendFetches[0]).toBe(50)
      releaseAppend?.()
      await Promise.all([p1, p2])
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(100))
      // still exactly one append fetch happened
      expect(appendFetches).toHaveLength(1)
    })

    it('a filter/sort change while an append is in flight RESETS (refetch offset 0, replace) and the stale append is dropped', async () => {
      let releaseAppend: ((rows: unknown[]) => void) | null = null
      const offsets: number[] = []
      const fetchFn = vi.fn((input: string) => {
        const url = new URL(input, 'http://metasheet.local')
        const offset = Number(url.searchParams.get('offset') ?? '0')
        const search = url.searchParams.get('search')
        offsets.push(offset)
        // The in-flight APPEND (offset 50, no search) is held until we release it AFTER the reset.
        if (offset === 50 && !search) {
          return new Promise<Response>((resolve) => {
            releaseAppend = (rows) => resolve(new Response(JSON.stringify({
              ok: true,
              data: { rows, page: { offset: 50, limit: 50, total: 500, hasMore: true } },
            }), { status: 200 }))
          })
        }
        // page-1 loads (offset 0): the initial one, and the post-filter RESET one (with search).
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'title', name: 'Title', type: 'string' }],
            rows: search
              ? [{ id: 'f0', version: 1, data: { title: 'filtered' } }] // reset result (1 filtered row)
              : Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, version: 1, data: {} })),
            view: { id: 'v1', sheetId: 's1', name: 'Grid', type: 'grid', hiddenFieldIds: [] },
            page: { offset: 0, limit: 50, total: search ? 1 : 500, hasMore: !search },
          },
        }), { status: 200 }))
      })
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))

      // start an append (held in flight at offset 50)
      const appendPromise = grid.loadMore()
      await vi.waitFor(() => expect(offsets).toContain(50))

      // ...meanwhile a search change RESETS: refetch offset 0 (with search) and REPLACE rows
      grid.setSearchQuery('zzz')
      await vi.waitFor(() => expect(grid.rows.value).toEqual([{ id: 'f0', version: 1, data: { title: 'filtered' } }]))

      // now release the STALE append; it must be DROPPED (post-await request-id guard) — never appended
      releaseAppend?.(Array.from({ length: 50 }, (_, i) => ({ id: `stale${i}`, version: 1, data: {} })))
      await appendPromise
      await nextTick()
      // the freshly-filtered single row stands; no cross-filter rows mixed in
      expect(grid.rows.value).toEqual([{ id: 'f0', version: 1, data: { title: 'filtered' } }])
      expect(grid.rows.value.some((r) => r.id.startsWith('stale'))).toBe(false)
    })

    it('caps accumulation at the ceiling and surfaces it (no silent truncation)', async () => {
      // total far exceeds the 5000 ceiling; drive loadMore until capped. Use a small page to keep it quick
      // but assert the cap behavior generically (capped flag set + hasMore forced false + warn logged).
      const { fetchFn } = makePaginatedViewFetch(6000, 1000)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }), pageSize: 1000 })
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(1000))
      for (let i = 0; i < 6 && grid.canLoadMore.value; i++) {
        await grid.loadMore()
        await nextTick()
      }
      expect(grid.rows.value.length).toBe(5000)
      expect(grid.accumulationCapped.value).toBe(true)
      expect(grid.canLoadMore.value).toBe(false)
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    it('a reset (loadViewData offset 0) clears the accumulation cap latch', async () => {
      const { fetchFn } = makePaginatedViewFetch(200, 50)
      const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))
      grid.accumulationCapped.value = true // simulate a prior cap
      await grid.loadViewData(0)
      await vi.waitFor(() => expect(grid.rows.value).toHaveLength(50))
      expect(grid.accumulationCapped.value).toBe(false)
    })
  })

  it('resolves record-create context from the multitable route when refs are temporarily blank', () => {
    expect(resolveCreateRecordContext({
      sheetId: '',
      viewId: '',
      pathname: '/multitable/sheet_standard_materials/view_grid',
    })).toEqual({
      sheetId: 'sheet_standard_materials',
      viewId: 'view_grid',
    })
  })

  it('resolves record-create context from a hash-backed multitable route', () => {
    expect(resolveCreateRecordContext({
      sheetId: '',
      viewId: '',
      hash: '#/multitable/sheet_hash_materials/view_hash_grid?baseId=base_legacy',
    })).toEqual({
      sheetId: 'sheet_hash_materials',
      viewId: 'view_hash_grid',
    })
  })

  it('resolves record-create context from sheet and view query parameters', () => {
    expect(resolveCreateRecordContext({
      sheetId: '',
      viewId: '',
      href: 'http://localhost/grid?sheetId=sheet_query_materials&viewId=view_query_grid',
    })).toEqual({
      sheetId: 'sheet_query_materials',
      viewId: 'view_query_grid',
    })
  })

  it('does not borrow public-form route ids for authenticated record creation', () => {
    expect(resolveCreateRecordContext({
      sheetId: '',
      viewId: '',
      pathname: '/multitable/public-form/sheet_public/view_public',
    })).toEqual({})
  })

  it('sends route-derived sheet and view ids when creating a record from a direct multitable URL', async () => {
    const originalPath = `${window.location.pathname}${window.location.search}${window.location.hash}`
    window.history.pushState({}, '', '/multitable/sheet_standard_materials/view_grid?baseId=base_legacy')
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/multitable/records') {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          sheetId: 'sheet_standard_materials',
          viewId: 'view_grid',
          data: {},
        })
        return new Response(JSON.stringify({
          ok: true,
          data: { record: { id: 'rec_1', version: 1, data: {} } },
        }), { status: 200 })
      }
      if (input.startsWith('/api/multitable/view')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [],
            rows: [],
            page: { offset: 0, limit: 50, total: 0, hasMore: false },
          },
        }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const sheetId = ref('')
    const viewId = ref('')
    const grid = useMultitableGrid({
      sheetId,
      viewId,
      client: new MultitableApiClient({ fetchFn }),
    })

    try {
      await grid.createRecord({})
    } finally {
      window.history.pushState({}, '', originalPath || '/')
    }

    expect(fetchFn).toHaveBeenCalledWith('/api/multitable/records', expect.objectContaining({ method: 'POST' }))
    expect(sheetId.value).toBe('sheet_standard_materials')
    expect(viewId.value).toBe('view_grid')
    expect(grid.error.value).toBeNull()
  })

  it('blocks record creation locally when no sheet or view context exists', async () => {
    const fetchFn = vi.fn()
    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    await grid.createRecord({})

    expect(fetchFn).not.toHaveBeenCalled()
    expect(grid.error.value).toBe('sheetId or viewId is required')
  })

  it('localizes local record-create context fallback in zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const fetchFn = vi.fn()
    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    await grid.createRecord({})

    expect(fetchFn).not.toHaveBeenCalled()
    expect(grid.error.value).toBe('需要 sheetId 或 viewId')
  })

  // 客户反馈 2026-10-27 (R74): the workbench opens the record it just created, so createRecord hands back its id
  // (after the reload, as before). Failure and a missing context hand back null with `error` set.
  it('createRecord returns the new record id after reloading the page', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (input === '/api/multitable/records') {
        return new Response(JSON.stringify({ ok: true, data: { record: { id: 'rec_new', version: 1, data: {} } } }), { status: 200 })
      }
      if (input.startsWith('/api/multitable/view')) {
        return new Response(JSON.stringify({
          ok: true,
          data: { fields: [], rows: [], page: { offset: 0, limit: 50, total: 0, hasMore: false } },
        }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client: new MultitableApiClient({ fetchFn }) })
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    const viewLoadsBefore = fetchFn.mock.calls.filter(([url]) => String(url).startsWith('/api/multitable/view')).length

    const id = await grid.createRecord()

    expect(id).toBe('rec_new')
    expect(grid.error.value).toBeNull()
    expect(fetchFn.mock.calls.filter(([url]) => String(url).startsWith('/api/multitable/view')).length).toBe(viewLoadsBefore + 1)
  })

  it('createRecord returns null and sets error when the server rejects the record, or when there is no context', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (input === '/api/multitable/records') {
        return new Response(JSON.stringify({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Title is required' } }), { status: 422 })
      }
      if (input.startsWith('/api/multitable/view')) {
        return new Response(JSON.stringify({
          ok: true,
          data: { fields: [], rows: [], page: { offset: 0, limit: 50, total: 0, hasMore: false } },
        }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client: new MultitableApiClient({ fetchFn }) })
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))

    await expect(grid.createRecord()).resolves.toBeNull()
    expect(grid.error.value).toBe('Title is required')

    const noContext = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn: vi.fn() }) })
    await expect(noContext.createRecord()).resolves.toBeNull()
    expect(noContext.error.value).toBe('sheetId or viewId is required')
  })

  it('falls back to the last non-empty page when a load lands beyond the new total', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
      const url = new URL(`http://localhost${input}`)
      const offset = Number(url.searchParams.get('offset') ?? '0')
      if (offset === 20) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'f1', name: 'Title', type: 'string' }],
            rows: [],
            page: { offset: 20, limit: 10, total: 15, hasMore: false },
          },
        }), { status: 200 })
      }
      if (offset === 10) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'f1', name: 'Title', type: 'string' }],
            rows: [{ id: 'r2', version: 2, data: { f1: 'last valid page' } }],
            page: { offset: 10, limit: 10, total: 15, hasMore: false },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        ok: true,
        data: {
          fields: [{ id: 'f1', name: 'Title', type: 'string' }],
          rows: [{ id: 'r0', version: 1, data: { f1: 'initial page' } }],
          page: { offset: 0, limit: 10, total: 15, hasMore: true },
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref('s1'),
      viewId: ref('v1'),
      pageSize: 10,
      client: new MultitableApiClient({ fetchFn }),
    })

    await vi.waitFor(() => {
      expect(grid.rows.value).toEqual([{ id: 'r0', version: 1, data: { f1: 'initial page' } }])
    })
    fetchFn.mockClear()

    await grid.loadViewData(20)

    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(fetchFn.mock.calls[0]?.[0]).toContain('offset=20')
    expect(fetchFn.mock.calls[1]?.[0]).toContain('offset=10')
    expect(grid.page.value.offset).toBe(10)
    expect(grid.rows.value).toEqual([{ id: 'r2', version: 2, data: { f1: 'last valid page' } }])
  })

  it('clamps goToPage to the current total page count', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
      const url = new URL(`http://localhost${input}`)
      const offset = Number(url.searchParams.get('offset') ?? '0')
      return new Response(JSON.stringify({
        ok: true,
        data: {
          fields: [{ id: 'f1', name: 'Title', type: 'string' }],
          rows: [],
          page: { offset, limit: 10, total: 23, hasMore: offset < 20 },
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref('s1'),
      viewId: ref('v1'),
      pageSize: 10,
      client: new MultitableApiClient({ fetchFn }),
    })

    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1)
    })
    fetchFn.mockClear()

    grid.page.value = { offset: 10, limit: 10, total: 23, hasMore: true }
    grid.goToPage(99)

    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1)
    })

    expect(fetchFn.mock.calls[0]?.[0]).toContain('offset=20')
  })

  it('does not refetch when goToPage resolves to the current offset', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: true,
        data: {
          fields: [{ id: 'f1', name: 'Title', type: 'string' }],
          rows: [{ id: 'r3', version: 1, data: { f1: 'page three' } }],
          page: { offset: 20, limit: 10, total: 23, hasMore: false },
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref('s1'),
      viewId: ref('v1'),
      pageSize: 10,
      client: new MultitableApiClient({ fetchFn }),
    })

    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1)
    })
    fetchFn.mockClear()

    grid.page.value = { offset: 20, limit: 10, total: 23, hasMore: false }
    grid.goToPage(3)

    await nextTick()

    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('does not refetch when the search query is unchanged', async () => {
    vi.useFakeTimers()
    try {
      const fetchFn = vi.fn(async (input: string) => {
        if (!input.startsWith('/api/multitable/view')) throw new Error(`Unexpected request: ${input}`)
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'f1', name: 'Title', type: 'string' }],
            rows: [{ id: 'r1', version: 1, data: { f1: 'Ship pilot' } }],
            page: { offset: 0, limit: 50, total: 1, hasMore: false },
          },
        }), { status: 200 })
      })

      const grid = useMultitableGrid({
        sheetId: ref('s1'),
        viewId: ref('v1'),
        client: new MultitableApiClient({ fetchFn }),
      })

      await vi.waitFor(() => {
        expect(fetchFn).toHaveBeenCalledTimes(1)
      })

      fetchFn.mockClear()
      grid.setSearchQuery('pilot')
      vi.advanceTimersByTime(150)
      await vi.waitFor(() => {
        expect(fetchFn).toHaveBeenCalledTimes(1)
      })
      expect(fetchFn.mock.calls[0]?.[0]).toContain('search=pilot')

      fetchFn.mockClear()
      grid.setSearchQuery('pilot')
      vi.advanceTimersByTime(150)
      await nextTick()

      expect(fetchFn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clearFilters resets all', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.addFilterRule({ fieldId: 'f1', operator: 'is', value: 'a' })
    grid.addFilterRule({ fieldId: 'f2', operator: 'greater', value: 5 })
    grid.filterConjunction.value = 'or'
    grid.clearFilters()
    expect(grid.filterRules.value).toHaveLength(0)
    expect(grid.filterConjunction.value).toBe('and')
  })

  it('updateFilterRule modifies in place', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.addFilterRule({ fieldId: 'f1', operator: 'is', value: 'a' })
    grid.updateFilterRule(0, { fieldId: 'f1', operator: 'contains', value: 'new' })
    expect(grid.filterRules.value[0].operator).toBe('contains')
    expect(grid.sortFilterDirty.value).toBe(true)
  })

  // Column width is no longer composable state (persist-display-prefs arc 2026-06-16): it moved to
  // workbench-owned local override + view.config persistence. See onSetColumnWidth assertions in
  // multitable-display-prefs-workbench.spec.ts.

  it('tracks undo/redo availability', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    expect(grid.canUndo.value).toBe(false)
    expect(grid.canRedo.value).toBe(false)
  })

  it('clearEditHistory resets stack', () => {
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f1', oldValue: 'a', newValue: 'b', version: 1 }]
    grid.historyIndex.value = 0
    grid.clearEditHistory()
    expect(grid.editHistory.value).toEqual([])
    expect(grid.historyIndex.value).toBe(-1)
  })

  it.each(['shortcut', 'remote'])('keeps the displayed material version when a %s patch skips a revision', (source) => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.rows.value = [{ id: 'r1', version: 7, data: { quantity: 10 } }]
    const apply = (version: number, note: string) => {
      if (source === 'remote') grid.applyRemoteRecordPatch('r1', { version, patch: { note } })
      else grid.applyPatchResult({
        updated: [{ recordId: 'r1', version }],
        records: [{ recordId: 'r1', data: { note } }],
      })
    }

    apply(9, 'done')
    expect(grid.rows.value[0]).toMatchObject({ version: 7, data: { quantity: 10, note: 'done' } })
    grid.mergeRemoteRecord({ id: 'r1', version: 9, data: { quantity: 20, note: 'done' } })
    apply(10, 'checked')
    expect(grid.rows.value[0]).toMatchObject({ version: 10, data: { quantity: 20, note: 'checked' } })
  })

  it('patchCell updates row version from backend response', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: true,
        data: {
          updated: [{ recordId: 'r1', version: 2 }],
          records: [{ recordId: 'r1', data: { f1: 'patched' } }],
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]

    await grid.patchCell('r1', 'f1', 'patched', 1)

    expect(grid.rows.value[0].data.f1).toBe('patched')
    expect(grid.rows.value[0].version).toBe(2)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(grid.error.value).toBeNull()
  })

  it('sends undo and redo of a person cell as ordinary edits', async () => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.fields.value = [{ id: 'owner', name: 'Owner', type: 'person' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { owner: ['first'] } }]
    let version = 1
    const write = vi.spyOn(client, 'patchRecords').mockImplementation(async () => ({
      updated: [{ recordId: 'r1', version: ++version }],
    }))

    await grid.patchCell('r1', 'owner', ['next'], 1)
    await grid.undo()
    await grid.redo()

    expect(write.mock.calls.map(([input]) => input)).toEqual([['next'], ['first'], ['next']].map((value, index) => (
      { changes: [{ recordId: 'r1', fieldId: 'owner', value, expectedVersion: index + 1 }] }
    )))
  })

  it('rejects patchCell when scoped rowActions disallow edits', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.fields.value = [{ id: 'f1', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.rowActions.value = {
      canEdit: false,
      canDelete: true,
      canComment: true,
    }

    await grid.patchCell('r1', 'f1', 'patched', 1)

    expect(fetchFn).not.toHaveBeenCalled()
    expect(grid.rows.value[0].data.f1).toBe('before')
    expect(grid.error.value).toBe('Record editing is not allowed for this row.')
  })

  it('localizes local row-action edit blocks in zh-CN', async () => {
    useLocale().setLocale('zh-CN')
    const fetchFn = vi.fn()
    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.fields.value = [{ id: 'f1', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.rowActions.value = {
      canEdit: false,
      canDelete: true,
      canComment: true,
    }

    await grid.patchCell('r1', 'f1', 'patched', 1)

    expect(fetchFn).not.toHaveBeenCalled()
    expect(grid.error.value).toBe('该行不允许编辑记录。')
  })

  it('allows patchCell when a record-scoped rowActionOverride grants edit access', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: true,
        data: {
          updated: [{ recordId: 'r1', version: 2 }],
          records: [{ recordId: 'r1', data: { f1: 'patched' } }],
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.fields.value = [{ id: 'f1', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.rowActions.value = {
      canEdit: false,
      canDelete: false,
      canComment: true,
    }
    grid.rowActionOverrides.value = {
      r1: {
        canEdit: true,
        canDelete: false,
        canComment: true,
      },
    }

    await grid.patchCell('r1', 'f1', 'patched', 1)

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(grid.rows.value[0].data.f1).toBe('patched')
    expect(grid.error.value).toBeNull()
  })

  // What follows a record document that stopped carrying an edit (the server said so, or it is
  // stopping): the text is saved the ordinary way, with the version the row has. That version may be
  // behind, because the last write made from the document moved the record on, and the server may
  // not be there. Either way the user has to see that the text was not saved.
  it('a cell save that carries a version the record has left behind is shown as a conflict, with the version the server has, and the cell shows its stored value again', async () => {
    const sent: Array<Record<string, unknown>> = []
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      sent.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'VERSION_CONFLICT', message: 'Row changed elsewhere', serverVersion: 8 },
      }), { status: 409 })
    })
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn }) })
    grid.fields.value = [{ id: 'fld_title', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'rec_1', version: 7, data: { fld_title: 'before' } }]

    const failure = await grid.patchCell('rec_1', 'fld_title', 'typed before the refusal', 7)

    expect(sent).toHaveLength(1)
    expect((sent[0].changes as Array<Record<string, unknown>>)[0]).toMatchObject({ recordId: 'rec_1', fieldId: 'fld_title', value: 'typed before the refusal', expectedVersion: 7 })
    expect(failure).toMatchObject({ recordId: 'rec_1', fieldId: 'fld_title', attemptedValue: 'typed before the refusal', code: 'VERSION_CONFLICT' })
    expect(grid.error.value).toBe('Row changed elsewhere')
    expect(grid.conflict.value).toMatchObject({ recordId: 'rec_1', fieldId: 'fld_title', attemptedValue: 'typed before the refusal', serverVersion: 8 })
    expect(grid.rows.value[0].data.fld_title).toBe('before')
    expect(grid.rows.value[0].version).toBe(7)
  })

  it.each([
    ['the server answers that it is not available', async () => new Response(JSON.stringify({ ok: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Server is shutting down' } }), { status: 503 })],
    ['nothing answers at all', async () => { throw new TypeError('Failed to fetch') }],
  ])('a cell save made while the server is stopping (%s) is shown as failed, and the cell shows its stored value again', async (_label, answer) => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return answer()
    })
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn }) })
    grid.fields.value = [{ id: 'fld_title', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'rec_1', version: 7, data: { fld_title: 'before' } }]

    const failure = await grid.patchCell('rec_1', 'fld_title', 'typed before the stop', 7)

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(failure).not.toBeNull()
    expect(failure).toMatchObject({ recordId: 'rec_1', fieldId: 'fld_title', attemptedValue: 'typed before the stop' })
    expect(typeof grid.error.value).toBe('string')
    expect(String(grid.error.value).length).toBeGreaterThan(0)
    expect(grid.conflict.value).toBeNull()
    expect(grid.rows.value[0].data.fld_title).toBe('before')
    expect(grid.rows.value[0].version).toBe(7)
  })

  it('captures VERSION_CONFLICT state and preserves optimistic rollback', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: false,
        error: {
          code: 'VERSION_CONFLICT',
          message: 'Row changed elsewhere',
          serverVersion: 8,
        },
      }), { status: 409 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.fields.value = [{ id: 'f1', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]

    await grid.patchCell('r1', 'f1', 'patched', 1)

    expect(grid.rows.value[0].data.f1).toBe('before')
    expect(grid.conflict.value).toEqual({
      recordId: 'r1',
      fieldId: 'f1',
      attemptedValue: 'patched',
      message: 'Row changed elsewhere',
      serverVersion: 8,
      previousLinkSummaries: undefined,
      nextLinkSummaries: undefined,
    })
    expect(grid.error.value).toBe('Row changed elsewhere')
  })

  it('bulkPatch sends one patchRecords request with expectedVersion per selected row', async () => {
    const patchCalls: Array<{ url: string; body: PatchRequestBody }> = []
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      patchCalls.push({ url: input, body: JSON.parse(init?.body as string) as PatchRequestBody })
      return new Response(JSON.stringify({
        ok: true,
        data: {
          updated: [
            { recordId: 'r1', version: 4 },
            { recordId: 'r2', version: 4 },
            { recordId: 'r3', version: 4 },
          ],
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [
      { id: 'r1', version: 3, data: { f1: 'a' } },
      { id: 'r2', version: 3, data: { f1: 'b' } },
      { id: 'r3', version: 3, data: { f1: 'c' } },
    ]

    const result = await grid.bulkPatch({
      fieldId: 'f1',
      value: 'set-by-bulk',
      recordIds: ['r1', 'r2', 'r3'],
    })

    expect(patchCalls).toHaveLength(1)
    expect(patchCalls[0].body.partialSuccess).toBe(true)
    expect(patchCalls[0].body.changes).toEqual([
      { recordId: 'r1', fieldId: 'f1', value: 'set-by-bulk', expectedVersion: 3 },
      { recordId: 'r2', fieldId: 'f1', value: 'set-by-bulk', expectedVersion: 3 },
      { recordId: 'r3', fieldId: 'f1', value: 'set-by-bulk', expectedVersion: 3 },
    ])
    expect(result.updated).toEqual(['r1', 'r2', 'r3'])
    expect(result.failed).toEqual([])
    for (const row of grid.rows.value) {
      expect(row.version).toBe(4)
      expect(row.data.f1).toBe('set-by-bulk')
    }
  })

  it.each([
    ['string', null], ['date', null], ['boolean', null], ['select', ''], ['multiSelect', []], ['person', []],
  ] as const)('bulkPatch clears %s in the grid even when the server returns only a version', async (type, empty) => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.fields.value = [{ id: 'f1', name: 'Field', type }]
    grid.rows.value = [{ id: 'r1', version: 3, data: { f1: 'before', other: 42 } }]
    const send = vi.spyOn(client, 'patchRecords').mockResolvedValue({ updated: [{ recordId: 'r1', version: 4 }] })
    await grid.bulkPatch({ recordIds: ['r1'], fieldId: 'f1', value: null, expectedVersions: new Map([['r1', 3]]) })
    expect(send.mock.calls[0][0].changes).toEqual([{ recordId: 'r1', fieldId: 'f1', value: empty, expectedVersion: 3 }])
    expect(grid.rows.value[0]).toEqual({ id: 'r1', version: 4, data: { f1: empty, other: 42 } })
  })

  it('bulk failures keep the reason the server gave for a refused value, but not for a version conflict', () => {
    expect(bulkFailureReason('VALIDATION_ERROR', false, 'Status is required')).toBe('Status is required')
    expect(bulkFailureReason('VALIDATION_ERROR', true)).toBe('修改未通过校验。')
    expect(bulkFailureReason('VERSION_CONFLICT', false, 'server detail')).not.toContain('server detail')
  })

  it('bulkPatch skips a missing snapshot and an in-flight edit, then follows only confirmed local versions', async () => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.rows.value = ['r1', 'r2', 'r3'].map(id => ({ id, version: 3, data: { f1: 'before' } }))
    const expectedVersions = new Map([['r1', 3], ['r2', 3]])
    const send = vi.spyOn(client, 'patchRecords')
      .mockResolvedValueOnce({ updated: [{ recordId: 'r1', version: 4 }] })
      .mockResolvedValueOnce({ updated: [{ recordId: 'r2', version: 4 }] })
      .mockResolvedValueOnce({ updated: [{ recordId: 'r1', version: 5 }] })
    const edit = grid.patchCell('r1', 'other', 'local', 3)
    const clear = { recordIds: ['r1', 'r2', 'r3'], fieldId: 'f1', value: null, expectedVersions }
    const first = await grid.bulkPatch(clear)
    await edit
    expect(send.mock.calls[1][0].changes).toEqual([{ recordId: 'r2', fieldId: 'f1', value: null, expectedVersion: 3 }])
    expect(first.failed.map(item => item.recordId)).toEqual(['r1', 'r3'])
    expect(first.failed[0].reason).toMatch(/saving/i)
    await grid.bulkPatch({ ...clear, recordIds: ['r1'] })
    expect(send.mock.calls[2][0].changes[0].expectedVersion).toBe(4)
    expect(grid.rows.value[0].data).toEqual({ f1: null, other: 'local' })
    expect(grid.rows.value[2].data.f1).toBe('before')
    expect(grid.canUndo.value).toBe(true)
  })

  it('bulkPatch does not advance an older page past a local edit it no longer shows', async () => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.rows.value = [{ id: 'r1', version: 3, data: { f1: 'before' } }]
    const send = vi.spyOn(client, 'patchRecords')
      .mockResolvedValueOnce({ updated: [{ recordId: 'r1', version: 4 }] })
      .mockResolvedValueOnce({ updated: [{ recordId: 'r1', version: 5 }] })
    await grid.patchCell('r1', 'other', 'local', 3)
    grid.rows.value = [{ id: 'r1', version: 3, data: { f1: 'before' } }]
    const result = await grid.bulkPatch({ recordIds: ['r1'], fieldId: 'f1', value: null, expectedVersions: new Map([['r1', 3]]) })
    expect(send.mock.calls.length).toBe(1)
    expect(result.failed.map(item => item.recordId)).toEqual(['r1'])
    expect(grid.rows.value[0].version).toBe(3)
  })

  it('bulkPatch never adopts a remote version or overwrites a newer update arriving during the request', async () => {
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client })
    grid.rows.value = ['r1', 'r2'].map(id => ({ id, version: 3, data: { f1: 'before' } }))
    const send = vi.spyOn(client, 'patchRecords')
      .mockResolvedValueOnce({ updated: [{ recordId: 'r1', version: 4 }] })
      .mockResolvedValueOnce({
        updated: [{ recordId: 'r2', version: 4 }],
        failed: [{ recordId: 'r1', code: 'VERSION_CONFLICT', message: 'private server detail', serverVersion: 5 }],
      })
    const expectedVersions = new Map([['r1', 3], ['r2', 3]])
    await grid.patchCell('r1', 'other', 'local', 3)
    grid.mergeRemoteRecord({ id: 'r1', version: 5, data: { f1: 'remote' } })
    const pending = grid.bulkPatch({ recordIds: ['r1', 'r2'], fieldId: 'f1', value: null, expectedVersions })
    grid.mergeRemoteRecord({ id: 'r2', version: 5, data: { f1: 'later' } })
    const result = await pending
    expect(send.mock.calls[1][0].changes[0].expectedVersion).toBe(4)
    expect(result.failed[0].reason).toMatch(/changed/i)
    expect(result.failed[0].reason).not.toContain('private server detail')
    expect(grid.rows.value).toEqual([
      { id: 'r1', version: 5, data: { f1: 'remote' } },
      { id: 'r2', version: 5, data: { f1: 'later' } },
    ])
  })

  it('bulkPatch propagates a VERSION_CONFLICT error so the caller can surface it', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: false,
        error: { code: 'VERSION_CONFLICT', message: 'Row changed elsewhere' },
      }), { status: 409 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [
      { id: 'r1', version: 3, data: { f1: 'a' } },
      { id: 'r2', version: 3, data: { f1: 'b' } },
    ]

    await expect(
      grid.bulkPatch({ fieldId: 'f1', value: 'x', recordIds: ['r1', 'r2'] }),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
  })

  it('bulkPatch applies successful rows and returns per-row failures from partialSuccess responses', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({
        ok: true,
        data: {
          updated: [{ recordId: 'r1', version: 4 }],
          records: [{ recordId: 'r1', data: { f1: 'patched' } }],
          failed: [{
            recordId: 'r2',
            code: 'VERSION_CONFLICT',
            message: 'Version conflict for r2',
            serverVersion: 8,
          }],
        },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [
      { id: 'r1', version: 3, data: { f1: 'a' } },
      { id: 'r2', version: 3, data: { f1: 'b' } },
    ]

    const result = await grid.bulkPatch({
      fieldId: 'f1',
      value: 'patched',
      recordIds: ['r1', 'r2'],
    })

    expect(result.updated).toEqual(['r1'])
    expect(result.failed).toEqual([{ recordId: 'r2', reason: 'Record changed. Refresh and review the latest values before reopening the dialog.' }])
    expect(grid.rows.value[0]).toMatchObject({ version: 4, data: { f1: 'patched' } })
    expect(grid.rows.value[1]).toMatchObject({ version: 3, data: { f1: 'b' } })
  })

  it('bulkPatch skips recordIds not present in rows.value (no version available)', async () => {
    const patchCalls: Array<{ body: PatchRequestBody }> = []
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (!input.startsWith('/api/multitable/patch')) throw new Error(`Unexpected request: ${input}`)
      patchCalls.push({ body: JSON.parse(init?.body as string) as PatchRequestBody })
      return new Response(JSON.stringify({
        ok: true,
        data: { updated: [{ recordId: 'r1', version: 4 }] },
      }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [{ id: 'r1', version: 3, data: { f1: 'a' } }]

    const result = await grid.bulkPatch({
      fieldId: 'f1',
      value: 'x',
      recordIds: ['r1', 'r2_offscreen'],
    })

    expect(patchCalls[0].body.partialSuccess).toBe(true)
    expect(patchCalls[0].body.changes.map((change) => change.recordId)).toEqual(['r1'])
    expect(result.updated).toEqual(['r1'])
  })

  it('rejects deleteRecord when scoped rowActions disallow deletes', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/records/')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.rowActions.value = {
      canEdit: true,
      canDelete: false,
      canComment: true,
    }

    await expect(grid.deleteRecord('r1')).resolves.toBe(false)

    expect(fetchFn).not.toHaveBeenCalled()
    expect(grid.error.value).toBe('Record deletion is not allowed for this row.')
  })

  it('allows deleteRecord when a record-scoped rowActionOverride grants delete access', async () => {
    const fetchFn = vi.fn(async (input: string) => {
      if (!input.startsWith('/api/multitable/records/')) throw new Error(`Unexpected request: ${input}`)
      return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 })
    })

    const grid = useMultitableGrid({
      sheetId: ref(''),
      viewId: ref(''),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.rowActions.value = {
      canEdit: false,
      canDelete: false,
      canComment: true,
    }
    grid.rowActionOverrides.value = {
      r1: {
        canEdit: false,
        canDelete: true,
        canComment: true,
      },
    }

    await expect(grid.deleteRecord('r1')).resolves.toBe(true)

    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(grid.error.value).toBeNull()
  })

  it.each([
    ['the loaded row\'s version when none is given', undefined, 4],
    ['the version given, not the newer one of the loaded row', 3, 3],
  ])('deleteRecord sends %s', async (_label, version, sent) => {
    const fetchFn = vi.fn(async (_input: string) => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }))
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn }) })
    grid.rows.value = [{ id: 'r1', version: 4, data: {} }]
    await expect(grid.deleteRecord('r1', version)).resolves.toBe(true)
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([`/api/multitable/records/r1?expectedVersion=${sent}`])
  })

  it('reloads and reapplies pending conflict edits', async () => {
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      if (input.startsWith('/api/multitable/view')) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            fields: [{ id: 'f1', name: 'Title', type: 'string' }],
            rows: [{ id: 'r1', version: 8, data: { f1: 'server latest' } }],
            page: { offset: 0, limit: 50, total: 1, hasMore: false },
          },
        }), { status: 200 })
      }
      if (input.startsWith('/api/multitable/patch')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        expect(body.changes?.[0]).toEqual({
          recordId: 'r1',
          fieldId: 'f1',
          value: 'patched again',
          expectedVersion: 8,
        })
        return new Response(JSON.stringify({
          ok: true,
          data: {
            updated: [{ recordId: 'r1', version: 9 }],
            records: [{ recordId: 'r1', data: { f1: 'patched again' } }],
          },
        }), { status: 200 })
      }
      throw new Error(`Unexpected request: ${input}`)
    })

    const grid = useMultitableGrid({
      sheetId: ref('sheet_1'),
      viewId: ref('view_1'),
      client: new MultitableApiClient({ fetchFn }),
    })

    grid.fields.value = [{ id: 'f1', name: 'Title', type: 'string' }]
    grid.rows.value = [{ id: 'r1', version: 1, data: { f1: 'before' } }]
    grid.conflict.value = {
      recordId: 'r1',
      fieldId: 'f1',
      attemptedValue: 'patched again',
      message: 'Row changed elsewhere',
      serverVersion: 8,
    }

    const retried = await grid.retryConflict()

    expect(retried).toBe(true)
    expect(grid.conflict.value).toBeNull()
    expect(grid.rows.value[0]).toEqual({ id: 'r1', version: 9, data: { f1: 'patched again' } })
  })

  it('mergeRemoteRecord preserves personSummaries from a realtime refetch', () => {
    // Regression (#3): the realtime full-context refetch merge must carry
    // personSummaries (alongside link/attachment) so native person fields keep
    // showing the resolved display instead of dropping back to the raw userId.
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.rows.value = [{ id: 'r1', version: 1, data: { fld_owner: ['u1'] } }]

    const merged = grid.mergeRemoteRecord(
      { id: 'r1', version: 2, data: { fld_owner: ['u2'] } },
      {
        linkSummaries: {},
        personSummaries: { fld_owner: [{ id: 'u2', display: 'Bob' }] },
        attachmentSummaries: {},
      },
    )

    expect(merged).toBe(true)
    expect(grid.rows.value[0]).toEqual({ id: 'r1', version: 2, data: { fld_owner: ['u2'] } })
    // The merged person summary is stored under the record, keyed by field id.
    expect(grid.personSummaries.value.r1).toEqual({ fld_owner: [{ id: 'u2', display: 'Bob' }] })
  })
})

describe('buildSortInfo', () => {
  it('returns undefined for empty rules', () => {
    expect(buildSortInfo([])).toBeUndefined()
  })

  it('serializes rules to backend format', () => {
    const rules: SortRule[] = [{ fieldId: 'f1', direction: 'asc' }, { fieldId: 'f2', direction: 'desc' }]
    expect(buildSortInfo(rules)).toEqual({ rules: [{ fieldId: 'f1', desc: false }, { fieldId: 'f2', desc: true }] })
  })
})

describe('buildFilterInfo', () => {
  it('returns undefined for empty rules', () => {
    expect(buildFilterInfo([])).toBeUndefined()
  })

  it('serializes with default AND conjunction', () => {
    const rules: FilterRule[] = [{ fieldId: 'f1', operator: 'is', value: 'hello' }]
    expect(buildFilterInfo(rules)).toEqual({ conjunction: 'and', conditions: [{ fieldId: 'f1', operator: 'is', value: 'hello' }] })
  })

  it('serializes with OR conjunction', () => {
    const rules: FilterRule[] = [{ fieldId: 'f1', operator: 'isEmpty' }, { fieldId: 'f2', operator: 'greater', value: 10 }]
    expect(buildFilterInfo(rules, 'or')).toEqual({
      conjunction: 'or',
      conditions: [{ fieldId: 'f1', operator: 'isEmpty', value: undefined }, { fieldId: 'f2', operator: 'greater', value: 10 }],
    })
  })
})

describe('nested filter groups (FE model) — parseFilterTree / buildFilterInfoFromNodes round-trip', () => {
  // The data-safety gate: a stored filter (flat OR nested, any depth the UI can't author) must hydrate and
  // re-serialize byte-faithfully, so loading + re-saving a view never silently flattens/corrupts its filter.
  const THREE_LEVEL = {
    conjunction: 'and' as const,
    conditions: [
      { fieldId: 'a', operator: 'is', value: 1 },
      {
        conjunction: 'or' as const,
        conditions: [
          { fieldId: 'b', operator: 'is', value: 2 },
          {
            conjunction: 'and' as const,
            conditions: [
              { fieldId: 'c', operator: 'is', value: 3 },
              { fieldId: 'd', operator: 'isNot', value: 4 },
            ],
          },
        ],
      },
    ],
  }

  it('round-trips a 3-level filter the flat UI cannot author (deep-equal)', () => {
    const tree = parseFilterTree(THREE_LEVEL)!
    expect(tree).not.toBeNull()
    expect(buildFilterInfoFromNodes(tree.nodes, tree.conjunction)).toEqual(THREE_LEVEL)
  })

  it('round-trips a flat filter and matches buildFilterInfo byte-for-byte', () => {
    const flat = { conjunction: 'or' as const, conditions: [{ fieldId: 'a', operator: 'is', value: 1 }, { fieldId: 'b', operator: 'greater', value: 2 }] }
    const tree = parseFilterTree(flat)!
    const built = buildFilterInfoFromNodes(tree.nodes, tree.conjunction)
    expect(built).toEqual(flat)
    expect(built).toEqual(buildFilterInfo(tree.nodes as FilterRule[], tree.conjunction)) // flat parity with the legacy serializer
  })

  it('drops malformed leaves, empty groups, ambiguous (group+leaf) nodes, and groups past the depth cap', () => {
    const parsed = parseFilterTree({
      conjunction: 'and',
      conditions: [
        { fieldId: 'a', operator: 'is', value: 1 },
        { operator: 'is' }, // no fieldId
        { conjunction: 'and', conditions: [] }, // empty group
        { fieldId: 'x', operator: 'is', conditions: [{ fieldId: 'y', operator: 'is' }] }, // ambiguous
      ],
    })
    expect(parsed?.nodes.map((n) => (isFilterGroup(n) ? 'group' : n.fieldId))).toEqual(['a'])

    // 7 levels of nesting → the over-deep subtree collapses, leaving only the shallow sibling.
    let deep: any = { fieldId: 'deep', operator: 'is', value: 1 }
    for (let i = 0; i < 7; i++) deep = { conjunction: 'and', conditions: [deep] }
    const cap = parseFilterTree({ conjunction: 'and', conditions: [{ fieldId: 's', operator: 'is', value: 1 }, deep] })
    expect(cap?.nodes.map((n) => (isFilterGroup(n) ? 'group' : n.fieldId))).toEqual(['s'])
  })

  it('parseFilterTree returns null for empty / non-filter input', () => {
    expect(parseFilterTree(null)).toBeNull()
    expect(parseFilterTree({})).toBeNull()
    expect(parseFilterTree({ conjunction: 'and', conditions: [] })).toBeNull()
  })

  it('syncFromView preserves nested groups and re-serializes faithfully; a flat edit flattens (commits to flat)', () => {
    const client = createMockClient()
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.syncFromView({ filterInfo: THREE_LEVEL })
    // flat toolbar still shows the top-level leaf conditions...
    expect(grid.filterRules.value.map((r) => r.fieldId)).toEqual(['a'])
    // ...while the full ordered tree is preserved for a faithful save.
    expect(grid.nestedFilterNodes.value).not.toBeNull()
    expect(buildFilterInfoFromNodes(grid.nestedFilterNodes.value as FilterNode[], grid.filterConjunction.value)).toEqual(THREE_LEVEL)
    // editing via the flat toolbar drops the preserved tree (flat becomes the source of truth)
    grid.addFilterRule({ fieldId: 'e', operator: 'is', value: 5 })
    expect(grid.nestedFilterNodes.value).toBeNull()
  })
})

describe('nested filter groups (FE authoring) — filterGroups edit ops + serialize', () => {
  const serialize = (grid: ReturnType<typeof useMultitableGrid>) =>
    buildFilterInfoFromNodes([...grid.filterRules.value, ...grid.filterGroups.value], grid.filterConjunction.value)

  it('syncFromView splits a stored filter into root leaves (filterRules) + groups (filterGroups)', () => {
    const client = createMockClient()
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.syncFromView({ filterInfo: { conjunction: 'and', conditions: [
      { fieldId: 'a', operator: 'is', value: 1 },
      { conjunction: 'or', conditions: [{ fieldId: 'b', operator: 'is', value: 2 }] },
    ] } })
    expect(grid.filterRules.value.map((r) => r.fieldId)).toEqual(['a'])
    expect(grid.filterGroups.value.length).toBe(1)
    expect(grid.filterGroups.value[0].conjunction).toBe('or')
  })

  it('addFilterGroup / updateFilterGroup / removeFilterGroup edit the root subgroups and mark dirty', () => {
    const client = createMockClient()
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    const g: FilterGroup = { conjunction: 'or', conditions: [{ fieldId: 'a', operator: 'is', value: 1 }] }
    grid.addFilterGroup(g)
    expect(grid.filterGroups.value.length).toBe(1)
    expect(grid.sortFilterDirty.value).toBe(true)

    grid.updateFilterGroup(0, { conjunction: 'and', conditions: [{ fieldId: 'a', operator: 'is', value: 1 }, { fieldId: 'b', operator: 'is', value: 2 }] })
    expect(grid.filterGroups.value[0].conjunction).toBe('and')
    expect(grid.filterGroups.value[0].conditions.length).toBe(2)

    grid.removeFilterGroup(0)
    expect(grid.filterGroups.value.length).toBe(0)
  })

  it('serializes root leaves + authored groups together (leaves then groups)', () => {
    const client = createMockClient()
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.addFilterRule({ fieldId: 'a', operator: 'is', value: 1 })
    grid.addFilterGroup({ conjunction: 'or', conditions: [{ fieldId: 'b', operator: 'is', value: 2 }, { fieldId: 'c', operator: 'is', value: 3 }] })
    expect(serialize(grid)).toEqual({
      conjunction: 'and',
      conditions: [
        { fieldId: 'a', operator: 'is', value: 1 },
        { conjunction: 'or', conditions: [{ fieldId: 'b', operator: 'is', value: 2 }, { fieldId: 'c', operator: 'is', value: 3 }] },
      ],
    })
  })

  it('a group authored on a hydrated nested view drops the untouched-faithful cache', () => {
    const client = createMockClient()
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })
    grid.syncFromView({ filterInfo: { conjunction: 'and', conditions: [
      { fieldId: 'a', operator: 'is', value: 1 },
      { conjunction: 'or', conditions: [{ fieldId: 'b', operator: 'is', value: 2 }] },
    ] } })
    expect(grid.nestedFilterNodes.value).not.toBeNull() // faithful passthrough until edited
    grid.addFilterGroup({ conjunction: 'and', conditions: [{ fieldId: 'c', operator: 'is', value: 3 }] })
    expect(grid.nestedFilterNodes.value).toBeNull() // edit → filterRules+filterGroups become the truth
  })
})

describe('FILTER_OPERATORS_BY_TYPE', () => {
  it('string has contains/is/isEmpty', () => {
    const ops = FILTER_OPERATORS_BY_TYPE.string.map((o) => o.value)
    expect(ops).toContain('is')
    expect(ops).toContain('contains')
    expect(ops).toContain('isEmpty')
  })

  it('number has comparison operators', () => {
    const ops = FILTER_OPERATORS_BY_TYPE.number.map((o) => o.value)
    expect(ops).toContain('greater')
    expect(ops).toContain('less')
    expect(ops).toContain('greaterEqual')
    expect(ops).toContain('lessEqual')
  })

  it('boolean has is/isNot', () => {
    const ops = FILTER_OPERATORS_BY_TYPE.boolean.map((o) => o.value)
    expect(ops).toContain('is')
    expect(ops).toContain('isNot')
  })

  it('select has is/isEmpty', () => {
    const ops = FILTER_OPERATORS_BY_TYPE.select.map((o) => o.value)
    expect(ops).toContain('is')
    expect(ops).toContain('isEmpty')
  })
})

describe('useMultitableGrid view read failures', () => {
  const results: MetaViewData = {
    id: 'view-a',
    fields: [],
    rows: [{ id: 'record-a', version: 1, data: {} }],
    page: { offset: 0, limit: 20, total: 100, hasMore: true },
    linkSummaries: { 'record-a': { link: [{ id: 'related-record', display: 'Related record' }] } },
    personSummaries: { 'record-a': { person: [{ id: 'person-id', display: 'Member' }] } },
    attachmentSummaries: {
      'record-a': {
        attachment: [{
          id: 'attachment-id', filename: 'example.txt', mimeType: 'text/plain', size: 10,
          url: '/example.txt', uploadedAt: '2026-01-01T00:00:00Z',
        }],
      },
    },
    meta: { permissions: { rowActionOverrides: { 'record-a': { canEdit: false, canDelete: false, canComment: false } } } },
  }
  const httpError = (status: number) => Object.assign(new Error('View read error'), { status })
  const deniedRead = () => Object.assign(httpError(403), { code: 'FORBIDDEN' })

  function setup() {
    const client = createMockClient()
    const read = vi.spyOn(client, 'loadView').mockResolvedValue(results)
    const sheetId = ref('')
    const viewId = ref('view-a')
    const grid = useMultitableGrid({ sheetId, viewId, client, pageSize: 20 })
    return { grid, client, read, sheetId, viewId }
  }

  async function loadFirst({ grid, sheetId }: ReturnType<typeof setup>) {
    sheetId.value = 'sheet-a'
    await nextTick()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
  }

  function expectOriginalRows(grid: ReturnType<typeof useMultitableGrid>) {
    expect(grid.rows.value).toEqual(results.rows)
    expect(grid.page.value).toEqual(results.page)
    expect(grid.canLoadMore.value).toBe(true)
    expect(grid.linkSummaries.value).toEqual(results.linkSummaries)
    expect(grid.personSummaries.value).toEqual(results.personSummaries)
    expect(grid.attachmentSummaries.value).toEqual(results.attachmentSummaries)
    expect(grid.rowActionOverrides.value).toEqual(results.meta?.permissions?.rowActionOverrides)
  }

  function expectClearedRows(grid: ReturnType<typeof useMultitableGrid>) {
    expect(grid.rows.value).toEqual([])
    expect(grid.page.value).toEqual({ offset: 0, limit: 20, total: 0, hasMore: false })
    expect(grid.canLoadMore.value).toBe(false)
    expect(grid.accumulationCapped.value).toBe(false)
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.personSummaries.value).toEqual({})
    expect(grid.attachmentSummaries.value).toEqual({})
    expect(grid.rowActionOverrides.value).toEqual({})
  }

  function heldRead() {
    let resolve!: (value: MetaViewData) => void
    let reject!: (reason: Error) => void
    const promise = new Promise<MetaViewData>((resolveRead, rejectRead) => {
      resolve = resolveRead
      reject = rejectRead
    })
    return { promise, resolve, reject }
  }

  it.each([
    { error: deniedRead(), kind: 'denied' },
    { error: httpError(401), kind: 'failed' },
    { error: httpError(500), kind: 'failed' },
    { error: new TypeError('Network error'), kind: 'failed' },
  ])('reports a first read failure as $kind and keeps the existing error', async ({ error, kind }) => {
    const test = setup()
    test.read.mockRejectedValueOnce(error)
    await loadFirst(test)
    expect(test.grid.loadError.value).toEqual({ kind })
    expect(test.grid.error.value).toBe(error.message)
    expectClearedRows(test.grid)
  })

  it.each([
    { target: 'view', status: 500, kind: 'failed' },
    { target: 'view', status: 403, kind: 'denied' },
    { target: 'sheet', status: 500, kind: 'failed' },
  ])('clears the previous rows when switching $target fails with $status', async ({ target, status, kind }) => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    test.grid.accumulationCapped.value = true
    test.read.mockRejectedValueOnce(kind === 'denied' ? deniedRead() : httpError(status))
    if (target === 'view') test.viewId.value = 'view-b'
    else test.sheetId.value = 'sheet-b'
    await vi.waitFor(() => expect(test.grid.loadError.value).toEqual({ kind }))
    expectClearedRows(test.grid)
  })

  it('keeps the last successful rows when the same view temporarily fails', async () => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    test.read.mockRejectedValueOnce(httpError(500))
    await test.grid.reloadCurrentPage()
    expect(test.grid.loadError.value).toEqual({ kind: 'failed' })
    expectOriginalRows(test.grid)
  })

  it.each([
    ['rewritten', createGatewayInterferenceError({ status: 403, reason: 'rewritten-error-page', requestId: 'view-read' })],
    ['password-change', Object.assign(httpError(403), { code: 'PASSWORD_CHANGE_REQUIRED' })],
    ['code-less', httpError(403)],
    ['empty-code', Object.assign(httpError(403), { code: '' })],
  ] as const)('treats the %s 403 as a failed read and keeps the rows', async (_, error) => {
    const test = setup()
    await loadFirst(test)
    test.read.mockRejectedValueOnce(error)
    await test.grid.reloadCurrentPage()
    expect(test.grid.loadError.value).toEqual({ kind: 'failed' })
    expectOriginalRows(test.grid)
  })

  async function loadWithHistoryAndConflict() {
    const test = setup()
    const { grid, client, read } = test
    read.mockResolvedValueOnce({
      id: 'view-a',
      fields: [{ id: 'title', name: 'Title', type: 'string' }],
      rows: [{ id: 'record-a', version: 1, data: { title: 'Original' } }],
    })
    await loadFirst(test)
    let version = 1
    const write = vi.spyOn(client, 'patchRecords').mockImplementation(async () => ({
      updated: [{ recordId: 'record-a', version: ++version }],
    }))
    await grid.patchCell('record-a', 'title', 'First', 1)
    await grid.patchCell('record-a', 'title', 'Second', 2)
    await grid.undo()
    expect(write).toHaveBeenCalledTimes(3)
    expect(grid.canUndo.value).toBe(true)
    expect(grid.canRedo.value).toBe(true)
    const conflict = {
      recordId: 'record-a', fieldId: 'title', attemptedValue: 'Third',
      message: 'Row changed elsewhere', serverVersion: 5,
    }
    grid.conflict.value = conflict
    return { grid, read, write, conflict }
  }

  it('clears the edit history and the conflict when a denied reload clears the rows', async () => {
    const { grid, read, write } = await loadWithHistoryAndConflict()
    read.mockRejectedValueOnce(deniedRead())
    await grid.reloadCurrentPage()
    expectClearedRows(grid)
    expect(grid.canUndo.value).toBe(false)
    expect(grid.canRedo.value).toBe(false)
    expect(grid.conflict.value).toBeNull()
    await grid.undo()
    await grid.redo()
    expect(write).toHaveBeenCalledTimes(3)
  })

  it('keeps the edit history and the conflict when the same view fails temporarily', async () => {
    const { grid, read, conflict } = await loadWithHistoryAndConflict()
    read.mockRejectedValueOnce(httpError(500))
    await grid.reloadCurrentPage()
    expect(grid.rows.value).toEqual([{ id: 'record-a', version: 4, data: { title: 'First' } }])
    expect(grid.canUndo.value).toBe(true)
    expect(grid.canRedo.value).toBe(true)
    expect(grid.conflict.value).toEqual(conflict)
  })

  it.each(['reload', 'page size'] as const)('clears rows when the same view denies a %s read', async (action) => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    test.read.mockRejectedValueOnce(deniedRead())
    if (action === 'reload') await test.grid.reloadCurrentPage()
    else await test.grid.setPageSize(50)
    expect(test.grid.loadError.value).toEqual({ kind: 'denied' })
    expect(test.grid.pageSize.value).toBe(20)
    expectClearedRows(test.grid)
  })

  it('clears the view when the automatic refresh after a successful create is denied', async () => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    vi.spyOn(test.client, 'createRecord').mockResolvedValue({ record: { id: 'new-record', version: 1, data: {} } })
    test.read.mockRejectedValueOnce(deniedRead())
    await expect(test.grid.createRecord()).resolves.toBe('new-record')
    expect(test.grid.loadError.value).toEqual({ kind: 'denied' })
    expectClearedRows(test.grid)
  })

  it('clears the error at the start of a retry and shows the result on success', async () => {
    const test = setup()
    test.read.mockRejectedValueOnce(httpError(500))
    await loadFirst(test)
    expect(test.grid.loadError.value).toEqual({ kind: 'failed' })
    const reply = heldRead()
    test.read.mockReturnValueOnce(reply.promise)
    const retry = test.grid.reloadCurrentPage()
    expect(test.grid.loading.value).toBe(true)
    expect(test.grid.loadError.value).toBeNull()
    reply.resolve(results)
    await retry
    expect(test.grid.loadError.value).toBeNull()
    expectOriginalRows(test.grid)
  })

  it('clears the error when no sheet is selected', async () => {
    const test = setup()
    test.read.mockRejectedValueOnce(httpError(500))
    await loadFirst(test)
    expect(test.grid.loadError.value).toEqual({ kind: 'failed' })
    test.sheetId.value = ''
    await nextTick()
    expect(test.grid.loadError.value).toBeNull()
  })

  it.each(['sheet', 'view'] as const)('clears the old denial synchronously on a %s switch', async (target) => {
    const test = setup()
    test.read.mockRejectedValueOnce(deniedRead())
    await loadFirst(test)
    expect(test.grid.loadError.value).toEqual({ kind: 'denied' })
    if (target === 'sheet') test.sheetId.value = 'sheet-b'
    else test.viewId.value = 'view-b'
    expect(test.grid.loadError.value).toBeNull()
    await nextTick()
    await vi.waitFor(() => expect(test.grid.rows.value).toEqual(results.rows))
  })

  it('leaves the load error unset for a successful empty view', async () => {
    const test = setup()
    test.read.mockResolvedValueOnce({ id: 'view-a', fields: [], rows: [] })
    await loadFirst(test)
    expect(test.grid.rows.value).toEqual([])
    expect(test.grid.loadError.value).toBeNull()
  })

  it('ignores an older failure after a newer view has loaded', async () => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    const oldReply = heldRead()
    test.read.mockReturnValueOnce(oldReply.promise)
    test.viewId.value = 'view-b'
    await nextTick()
    expect(test.read).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: 'view-b' }))
    const newRows = [{ id: 'record-c', version: 1, data: {} }]
    test.read.mockResolvedValueOnce({ ...results, rows: newRows })
    test.viewId.value = 'view-c'
    await vi.waitFor(() => expect(test.grid.rows.value).toEqual(newRows))
    oldReply.reject(deniedRead())
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(test.grid.loadError.value).toBeNull()
    expect(test.grid.rows.value).toEqual(newRows)
  })

  it('ignores an older success after a newer view has failed', async () => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    const oldReply = heldRead()
    test.read.mockReturnValueOnce(oldReply.promise)
    test.viewId.value = 'view-b'
    await nextTick()
    expect(test.read).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: 'view-b' }))
    test.read.mockRejectedValueOnce(httpError(500))
    test.viewId.value = 'view-c'
    await vi.waitFor(() => expect(test.grid.loadError.value).toEqual({ kind: 'failed' }))
    oldReply.resolve(results)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(test.grid.loadError.value).toEqual({ kind: 'failed' })
    expectClearedRows(test.grid)
  })

  it('keeps a failed append silent and preserves the existing rows', async () => {
    const test = setup()
    await loadFirst(test)
    expectOriginalRows(test.grid)
    test.read.mockRejectedValueOnce(deniedRead())
    await test.grid.loadMore()
    expect(test.read).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1 }))
    expect(test.grid.loadError.value).toBeNull()
    expectOriginalRows(test.grid)
  })
})
