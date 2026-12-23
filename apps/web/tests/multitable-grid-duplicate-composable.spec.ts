/**
 * Duplicate / clone record (design 2026-06-16) — useMultitableGrid.duplicateRecord.
 * The composable POSTs to /records/:id/duplicate, returns the NEW record id on success (so the workbench can
 * open the clone), reloads the page, and sets a localized fallback error on failure. There is NO front-end
 * permission mirror — the server owns the value-copy + field-mask.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { useMultitableGrid } from '../src/multitable/composables/useMultitableGrid'
import { MultitableApiClient } from '../src/multitable/api/client'

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

describe('useMultitableGrid.duplicateRecord', () => {
  beforeEach(() => {
    useLocale().setLocale('en')
  })
  afterEach(() => {
    useLocale().setLocale('en')
    vi.restoreAllMocks()
  })

  it('POSTs to the duplicate endpoint, returns the new record id, and clears error', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/duplicate')) return jsonResponse({ ok: true, data: { record: { id: 'rec_clone', version: 1, data: {} } } })
      return jsonResponse({ ok: true, data: { rows: [], page: { total: 0, offset: 0, limit: 50 } } })
    })
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })

    const newId = await grid.duplicateRecord('rec_source')

    expect(newId).toBe('rec_clone')
    expect(grid.error.value).toBeNull()
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/multitable/records/rec_source/duplicate',
      expect.objectContaining({ method: 'POST' }),
    )
    // body carries the sheet/view context so the server can resolve the source sheet
    const body = JSON.parse((fetchFn.mock.calls.find((c) => String(c[0]).includes('/duplicate'))![1] as any).body)
    expect(body.sheetId).toBe('s1')
    expect(body.viewId).toBe('v1')
  })

  it('reloads the current page after a successful duplicate', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/duplicate')) return jsonResponse({ ok: true, data: { record: { id: 'rec_clone', version: 1, data: {} } } })
      return jsonResponse({ ok: true, data: { rows: [], page: { total: 0, offset: 0, limit: 50 } } })
    })
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })

    await grid.duplicateRecord('rec_source')

    // a view-data reload happened (a GET that is not the duplicate POST)
    expect(fetchFn.mock.calls.some((c) => !String(c[0]).includes('/duplicate'))).toBe(true)
  })

  it('keeps a backend error message raw ahead of the localized fallback', async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url.includes('/duplicate')) return jsonResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'backend duplicate raw' } }, 403)
      return jsonResponse({ ok: true, data: { rows: [], page: { total: 0, offset: 0, limit: 50 } } })
    })
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client: new MultitableApiClient({ fetchFn }) })

    const newId = await grid.duplicateRecord('rec_source')

    expect(newId).toBeNull()
    expect(grid.error.value).toBe('backend duplicate raw')
  })

  it('returns null and sets the localized fallback error when the failure carries no message', async () => {
    useLocale().setLocale('zh-CN')
    const client = new MultitableApiClient({ fetchFn: vi.fn(async () => jsonResponse({ ok: true, data: { rows: [], page: { total: 0, offset: 0, limit: 50 } } })) })
    // A message-less rejection (e.g. a non-Error throw) — the only path that reaches the FE fallback,
    // since the client always sets `.message` on HTTP errors.
    vi.spyOn(client, 'duplicateRecord').mockRejectedValue({})
    const grid = useMultitableGrid({ sheetId: ref('s1'), viewId: ref('v1'), client })

    const newId = await grid.duplicateRecord('rec_source')

    expect(newId).toBeNull()
    expect(grid.error.value).toBe('不确定这一行是否已新增，请先在表中核对，避免重复。 复制记录失败')
  })
})

describe('the page read after a row was added or deleted', () => {
  afterEach(() => vi.restoreAllMocks())

  /** Three pages of 50 in every sheet; reads and the write are answered one by one. */
  async function mountPaged() {
    const reads: Array<{ at: string; answer: () => Promise<void> }> = []
    let answerWrite!: () => void
    const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve() }
    const client = new MultitableApiClient({ fetchFn: vi.fn() })
    vi.spyOn(client, 'loadView').mockImplementation((params) => new Promise((resolve) => {
      const offset = params.offset ?? 0
      reads.push({
        at: `${params.sheetId}/${params.viewId}@${offset}`,
        answer: async () => {
          resolve({
            id: 'x', fields: [], rows: [{ id: `${params.sheetId}_${offset}`, version: 1, data: {} }],
            page: { offset, limit: 50, total: 150, hasMore: offset < 100 },
          } as never)
          await settle()
        },
      })
    }))
    const write = new Promise<{ record: { id: string; version: number; data: object } }>((resolve) => {
      answerWrite = () => resolve({ record: { id: 'rec_new', version: 1, data: {} } })
    })
    vi.spyOn(client, 'createRecord').mockReturnValue(write as never)
    vi.spyOn(client, 'duplicateRecord').mockReturnValue(write as never)
    vi.spyOn(client, 'deleteRecord').mockReturnValue(write as never)
    const sheetId = ref('s1')
    const viewId = ref('v1')
    const grid = useMultitableGrid({ sheetId, viewId, client })
    await settle()
    if (!reads.length) void grid.loadViewData(0)
    while (reads.length) await reads.shift()!.answer()
    return { grid, reads, sheetId, viewId, settle, answerWrite: async () => { answerWrite(); await settle() } }
  }
  const send = (grid: ReturnType<typeof useMultitableGrid>, write: string) => (write === 'createRecord'
    ? grid.createRecord() : write === 'duplicateRecord' ? grid.duplicateRecord('s1_0') : grid.deleteRecord('s1_0'))

  it.each(['createRecord', 'duplicateRecord', 'deleteRecord'])('%s: the page asked for meanwhile is read first and stays', async (write) => {
    const { grid, reads, settle, answerWrite } = await mountPaged()
    const pending = send(grid, write)
    void grid.loadViewData(100)
    await settle()
    await answerWrite()
    expect(reads.map(({ at }) => at)).toEqual(['s1/v1@100'])
    await reads.shift()!.answer()
    // Read again: the first answer may be from before the write.
    expect(reads.map(({ at }) => at)).toEqual(['s1/v1@100'])
    await reads.shift()!.answer()
    expect(await pending).toBe(write === 'deleteRecord' ? true : 'rec_new')
    expect(grid.page.value.offset).toBe(100)
  })

  it.each(['createRecord', 'duplicateRecord', 'deleteRecord'])('%s: another sheet opened meanwhile keeps its own first page', async (write) => {
    const { grid, reads, sheetId, viewId, settle, answerWrite } = await mountPaged()
    void grid.loadViewData(100)
    await reads.shift()!.answer()
    const pending = send(grid, write)
    sheetId.value = 's2'
    viewId.value = 'v2'
    await settle()
    if (!reads.length) void grid.loadViewData(0)
    await answerWrite()
    expect(await pending).toBe(write === 'deleteRecord' ? true : 'rec_new')
    expect(reads.map(({ at }) => at)).toEqual(['s2/v2@0'])
    await reads.shift()!.answer()
    expect(reads).toEqual([])
    expect(grid.rows.value.map(({ id }) => id)).toEqual(['s2_0'])
  })
})
