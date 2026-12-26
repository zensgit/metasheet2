import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick, ref, watch } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { useMultitableGrid, SORT_FILTER_WRITE_WAIT_MS } from '../src/multitable/composables/useMultitableGrid'
import { MultitableApiClient } from '../src/multitable/api/client'
import { CELL_WRITE_SUPERSEDED } from '../src/multitable/utils/cell-write'
import type { MetaRecord } from '../src/multitable/types'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'
import { authHeaders } from '../src/utils/api'

// `patchCell` sends a record's writes one at a time. The stand-in answers the way the real `/patch` does
// (record-write-service): it checks every write that names a version against the record's and moves it one version
// on; a change that names no value stores nothing; its answer carries the new version and the link summaries of every
// link field of the record, never the field just written; a view load returns what it stores. The manual row route
// (PATCH …/manual-fields) is the same for one record, and refuses a save that names no field. It answers a write only
// when the test says so (a slow server); a record, and the history of its writes, it gives at once.

type Change = { recordId: string; fieldId: string; value: unknown; expectedVersion: number }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

const summary = (id: string) => ({ id, display: id.toUpperCase() })

type ServerOptions = {
  reject?: (change: Change) => boolean
  /** The version an accepted write moves the record to (the real server: one on). */
  nextVersion?: (version: number) => number
  /** What the server stores for a value written (it cleans some types up, and does not say so in its answer). */
  normalize?: (value: unknown) => unknown
}

function strictServer(records: MetaRecord[], pageIds: string[], options: ServerOptions = {}) {
  const stored = new Map(records.map((record) => [record.id, { version: record.version, data: { ...record.data } }]))
  const waiting: Array<() => Response> = []
  const resolvers: Array<(response: Response) => void> = []
  const held: Array<() => void> = []
  const sent: Array<Change & { sheetId?: string }> = []
  // What the record history lists: the fields each stored write named, by the version it moved the record to.
  const revisions = new Map<string, Array<{ version: number; changedFieldIds: string[] }>>()
  const revise = (recordId: string, version: number, changedFieldIds: string[]) => {
    revisions.set(recordId, [...(revisions.get(recordId) ?? []), { version, changedFieldIds }])
  }
  const fetchFn = vi.fn((input: string, init?: RequestInit) => {
    const method = String(init?.method ?? 'GET')
    const manual = method === 'PATCH' ? /^\/api\/multitable\/records\/([^/]+)\/manual-fields$/.exec(input) : null
    if (manual || (input.startsWith('/api/multitable/patch') && method === 'POST')) {
      const body = JSON.parse(String(init?.body))
      const changes: Change[] = manual
        ? Object.keys(body.data).map((fieldId) => ({ recordId: manual[1], fieldId, value: body.data[fieldId], expectedVersion: body.expectedVersion }))
        : body.changes
      const change = changes[0] ?? { recordId: manual![1], fieldId: '', value: undefined, expectedVersion: body.expectedVersion }
      sent.push({ ...change, sheetId: body.sheetId })
      return new Promise<Response>((resolve) => {
        resolvers.push(resolve)
        waiting.push(() => {
          const record = stored.get(change.recordId)!
          if (!changes.length) return json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'data must name at least one field' } }, 400)
          if (options.reject?.(change)) return json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Rejected' } }, 400)
          if (change.expectedVersion !== undefined && record.version !== change.expectedVersion) {
            return json({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'Changed elsewhere', serverVersion: record.version } }, 409)
          }
          record.version = options.nextVersion ? options.nextVersion(record.version) : record.version + 1
          for (const each of changes) {
            if ('value' in each) record.data[each.fieldId] = options.normalize ? options.normalize(each.value) : each.value
          }
          revise(change.recordId, record.version, changes.map((each) => each.fieldId))
          const links = Array.isArray(record.data.f_link) ? { [change.recordId]: { f_link: (record.data.f_link as string[]).map(summary) } } : undefined
          return json({ ok: true, data: { updated: [{ recordId: change.recordId, version: record.version }], ...(links ? { linkSummaries: links } : {}) } })
        })
      })
    }
    const history = /^\/api\/multitable\/sheets\/[^/]+\/records\/([^/]+)\/history/.exec(input)
    if (history) {
      const items = [...(revisions.get(history[1]) ?? [])].reverse()
        .map((revision) => ({ id: `rev_${history[1]}_${revision.version}`, sheetId: 'sheet_1', recordId: history[1], action: 'update', ...revision }))
      return Promise.resolve(json({ ok: true, data: { items } }))
    }
    const one = method === 'GET' ? /^\/api\/multitable\/records\/([^/?]+)(\?|$)/.exec(input) : null
    if (one) {
      const record = stored.get(one[1])!
      const links = Array.isArray(record.data.f_link) ? { f_link: (record.data.f_link as string[]).map(summary) } : undefined
      return Promise.resolve(json({ ok: true, data: { record: { id: one[1], version: record.version, data: { ...record.data } }, ...(links ? { linkSummaries: links } : {}) } }))
    }
    // A view load: what the server stores for the page's records (another sheet has none of them).
    const ids = input.includes('sheetId=sheet_2') ? [] : pageIds
    const rows = ids.map((id) => ({ id, version: stored.get(id)!.version, data: { ...stored.get(id)!.data } }))
    return Promise.resolve(json({ ok: true, data: { fields: FIELDS, rows, page: { offset: 0, limit: 50, total: rows.length, hasMore: false } } }))
  })
  async function tick() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return {
    stored,
    sent,
    fetchFn,
    tick,
    /** Someone else's save of the record: one version on, with the fields it named in the record's history. */
    other(recordId: string, data: Record<string, unknown>) {
      const record = stored.get(recordId)!
      record.version += 1
      Object.assign(record.data, data)
      revise(recordId, record.version, Object.keys(data))
    },
    /** Answer the oldest request. */
    async answer(answer?: Response) {
      expect(waiting.length).toBeGreaterThan(0)
      const makeResponse = waiting.shift()!
      const response = answer ?? makeResponse()
      resolvers.shift()!(response)
      await tick()
    },
    /** Answer every request, also those sent meanwhile. */
    async answerAll() {
      await tick()
      while (waiting.length) {
        const response = waiting.shift()!()
        resolvers.shift()!(response)
        await tick()
      }
    },
    /** Store the oldest request now; its answer is on the way until `release`. */
    store() {
      const response = waiting.shift()!()
      const resolve = resolvers.shift()!
      held.push(() => resolve(response))
    },
    async release(index = 0) {
      held.splice(index, 1)[0]!()
      await tick()
    },
  }
}

const FIELDS = [
  { id: 'f1', name: 'Title', type: 'string' as const },
  { id: 'f2', name: 'Notes', type: 'string' as const },
  { id: 'f3', name: 'Code', type: 'string' as const },
  { id: 'f_due', name: 'Due', type: 'date' as const },
  { id: 'f_qty', name: 'Qty', type: 'number' as const },
  { id: 'f_link', name: 'Parts', type: 'link' as const },
  { id: 'f_state', name: 'State', type: 'select' as const },
]

async function setup(records: MetaRecord[], options: ServerOptions & { server?: MetaRecord[] } = {}) {
  const server = strictServer(options.server ?? records, records.map((record) => record.id), options)
  const sheetId = ref('sheet_1')
  const viewId = ref('view_1')
  const client = new MultitableApiClient({ fetchFn: server.fetchFn })
  const grid = useMultitableGrid({ sheetId, viewId, client })
  await grid.loadViewData(0)
  expect(grid.rows.value.map((record) => record.id)).toEqual(records.map((record) => record.id))
  return { grid, server, sheetId, viewId, client }
}

const r1 = (): MetaRecord => ({ id: 'r1', version: 1, data: { f1: 'a', f2: 'x', f3: 'k', f_due: '2031-01-02', f_qty: 5, f_link: ['p_a'] } })
const r2 = (): MetaRecord => ({ id: 'r2', version: 7, data: { f1: 'other', f2: '' } })
const row = (grid: ReturnType<typeof useMultitableGrid>, id = 'r1') => grid.rows.value.find((record) => record.id === id)!

const REPLAY_CHANGED = 'This record changed after your edit. To avoid overwriting newer data, this step was not applied and was removed from the undo history.'
const REPLAY_NOT_DONE = 'This step could not be completed and was removed from the undo history.'

/** A grid whose undo history is made by real edits. `failed` is told every undo or redo that was not applied. */
async function setupHistory(records: MetaRecord[] = [r1(), r2()], options: ServerOptions & { pageIds?: string[] } = {}) {
  const server = strictServer(records, options.pageIds ?? records.map((record) => record.id), options)
  const failed = vi.fn()
  const sheetId = ref('sheet_1')
  // The cells that write through the manual row route, as the workbench decides them.
  const manualCells = ref<string[]>([])
  const client = new MultitableApiClient({ fetchFn: server.fetchFn })
  const grid = useMultitableGrid({
    sheetId, viewId: ref('view_1'), client, onHistoryReplayFailed: failed,
    resolveManualCellWrite: (recordId, fieldId) => manualCells.value.includes(`${recordId}:${fieldId}`) ? { required: false } : null,
  })
  await grid.loadViewData(0)
  /** A saved edit of a cell on the page. */
  async function edit(recordId: string, fieldId: string, value: unknown, writeOptions?: Parameters<typeof grid.patchCell>[4]) {
    const write = grid.patchCell(recordId, fieldId, value, row(grid, recordId).version, writeOptions)
    await server.answerAll()
    expect(await write).toBeNull()
  }
  /** An undo or redo, with every request it makes answered. */
  async function step(action: 'undo' | 'redo') {
    let done = false
    void grid[action]().then(() => { done = true })
    while (!done) await server.answerAll()
  }
  /** The realtime merge of the record, as the server stores it. */
  function merge(recordId: string) {
    const record = server.stored.get(recordId)!
    grid.mergeRemoteRecord({ id: recordId, version: record.version, data: { ...record.data } })
  }
  /** The writes sent since `from`. */
  const sentSince = (from: number) => server.sent.slice(from).map((change) => [change.recordId, change.fieldId, change.value, change.expectedVersion])
  return { grid, server, client, failed, sheetId, manualCells, edit, step, merge, sentSince }
}

describe('useMultitableGrid.patchCell — a record\'s writes go out one at a time', () => {
  beforeEach(() => {
    useLocale().setLocale('en')
  })

  it('merges a manual parent edit for each linked child unless a newer child version is already visible', async () => {
    const parent = { id: 'r1', version: 1, data: { f3: 'old code' } }
    const child = (id: string) => ({ id, version: 1, data: { f1: 'old name', f2: 'old code', f3: 'child' } })
    const { grid, server, manualCells } = await setupHistory([parent, child('linked'), child('newer'), child('text')])
    manualCells.value = ['r1:f3']
    const saving = grid.patchCell('r1', 'f3', 'new code', 1)
    const latest = { id: 'newer', version: 3, data: { f1: 'latest name', f2: 'latest code', f3: 'child' } }
    grid.mergeRemoteRecord(latest)
    const pair = { f1: 'parent name', f2: 'new code' }
    await server.answer(json({ ok: true, data: {
      updated: ['r1', 'linked', 'newer'].map(recordId => ({ recordId, version: 2 })),
      records: ['linked', 'newer'].map(recordId => ({ recordId, data: pair })),
    } }))
    expect(await saving).toBeNull()
    expect(row(grid, 'linked')).toMatchObject({ version: 2, data: { ...pair, f3: 'child' } })
    expect(row(grid, 'text')).toEqual(child('text'))
    expect(row(grid, 'newer')).toEqual(latest)
  })

  it('two fields of one record left in a row: the second goes once the first is answered, with the version it returned; both are stored', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    expect(server.sent).toHaveLength(1)
    // Both cells show their value at once.
    expect(row(grid).data).toMatchObject({ f1: 'b', f2: 'y' })
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toBeNull()
    expect(server.sent.map((change) => [change.fieldId, change.expectedVersion])).toEqual([['f1', 1], ['f2', 2]])
    expect(server.stored.get('r1')).toEqual({ version: 3, data: expect.objectContaining({ f1: 'b', f2: 'y' }) })
    expect(row(grid).version).toBe(3)
    expect(grid.conflict.value).toBeNull()
    expect(grid.error.value).toBeNull()
  })

  // The four cases measured against a slow server before this change, each stored wrong there.
  it.each([
    ['typing the day 15 (each part commits)', 'f_due', ['2031-01-01', '2031-01-15']],
    ['typing the year 2032', 'f_due', ['0002-01-02', '0020-01-02', '0203-01-02', '2032-01-02']],
    ['typing the day 09 (the half-typed day commits an empty date)', 'f_due', [null, '2031-01-09']],
    ['two arrow-up presses on 5', 'f_qty', [6, 7]],
  ] as const)('%s, faster than the server answers: the value typed last is stored, with no conflict', async (_name, fieldId, commits) => {
    const { grid, server } = await setup([r1()])
    const writes = commits.map((value) => grid.patchCell('r1', fieldId, value, row(grid).version))
    await server.answerAll()
    const last = commits[commits.length - 1]
    expect(server.stored.get('r1')!.data[fieldId]).toBe(last)
    expect(row(grid).data[fieldId]).toBe(last)
    expect(grid.conflict.value).toBeNull()
    // The first goes at once; of those made while it was out, only the newest is sent.
    expect(server.sent.map((change) => change.value)).toEqual(commits.length > 1 ? [commits[0], last] : [last])
    const outcomes = await Promise.all(writes)
    expect(outcomes.filter((outcome) => outcome === CELL_WRITE_SUPERSEDED)).toHaveLength(Math.max(0, commits.length - 2))
    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(Math.min(2, commits.length))
  })

  it('three fields of one record left within one answer, all on the version shown: each goes with the version the one before returned, and all are stored', async () => {
    const { grid, server } = await setup([r1()])
    const writes = [grid.patchCell('r1', 'f1', 'b', 1), grid.patchCell('r1', 'f2', 'y', 1), grid.patchCell('r1', 'f3', 'z', 1)]
    await server.answerAll()
    expect(await Promise.all(writes)).toEqual([null, null, null])
    expect(server.sent.map((change) => [change.fieldId, change.expectedVersion])).toEqual([['f1', 1], ['f2', 2], ['f3', 3]])
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'b', f2: 'y', f3: 'z' })
    expect(grid.conflict.value).toBeNull()
  })

  it('a write made on the version the first answer returned, while the second is out: it goes with the version the second returns', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    await server.answer()
    expect(row(grid).version).toBe(2)
    const third = grid.patchCell('r1', 'f3', 'z', row(grid).version)
    await server.answerAll()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2, 3])
    expect(await third).toBeNull()
  })

  it('writes waiting behind the one out go in the order they were made', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    void grid.patchCell('r1', 'f3', 'z', 1)
    await server.answerAll()
    expect(server.sent.map((change) => change.fieldId)).toEqual(['f1', 'f2', 'f3'])
  })

  it('a waiting write replaced by a newer one of its cell goes last, so the undo history keeps the order of the edits', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    void grid.patchCell('r1', 'f3', 'z', 1)
    void grid.patchCell('r1', 'f2', 'w', 1)
    await server.answerAll()
    expect(server.sent.map((change) => [change.fieldId, change.value])).toEqual([['f1', 'b'], ['f3', 'z'], ['f2', 'w']])
    expect(grid.editHistory.value.map((edit) => edit.fieldId)).toEqual(['f1', 'f3', 'f2'])
  })

  it('a replaced write leaves nothing counted as in flight: a range write is refused while writes are out, and goes once they are answered', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const replaced = grid.patchCell('r1', 'f2', 'y', 1)
    void grid.patchCell('r1', 'f2', 'z', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await expect(grid.patchRange([{ recordId: 'r1', fieldId: 'f3', value: 'q', expectedVersion: 1 }])).rejects.toThrow('RANGE_BUSY')
    await server.answerAll()
    let refusal: unknown = null
    const range = grid.patchRange([{ recordId: 'r1', fieldId: 'f3', value: 'q', expectedVersion: row(grid).version }]).catch((error) => { refusal = error })
    await server.answerAll()
    await range
    expect((refusal as Error | null)?.message ?? null).not.toBe('RANGE_BUSY')
  })

  it('an answer that does not move the version on (a malformed one) is not chained: the next write goes with the version given', async () => {
    const { grid, server } = await setup([r1()], { nextVersion: (version) => version })
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    await server.answerAll()
    expect(await second).toBeNull()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 1])
  })

  it('chainVersion: false sends the version given: a write made on the version before the first answer conflicts, one after it is stored', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1, { chainVersion: false })
    const second = grid.patchCell('r1', 'f2', 'y', 1, { chainVersion: false })
    await server.answerAll()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 1])
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    const third = grid.patchCell('r1', 'f2', 'y', 2, { chainVersion: false })
    await server.answerAll()
    expect(await third).toBeNull()
  })

  it('a write made after the first answer reads the version it returned, and goes as given', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f_qty', 6, row(grid).version)
    await server.answer()
    void grid.patchCell('r1', 'f_qty', 7, row(grid).version)
    await server.answerAll()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
    expect(server.stored.get('r1')!.data.f_qty).toBe(7)
  })

  it('a cell written again while its older write waits: the older one is never sent (superseded), and the history goes back to the value before it', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f1', 'c', 1)
    const third = grid.patchCell('r1', 'f1', 'd', 1)
    expect(await second).toBe(CELL_WRITE_SUPERSEDED)
    expect(row(grid).data.f1).toBe('d')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await third).toBeNull()
    expect(server.sent.map((change) => [change.value, change.expectedVersion])).toEqual([['b', 1], ['d', 2]])
    expect(grid.editHistory.value.map((edit) => [edit.oldValue, edit.newValue])).toEqual([['a', 'b'], ['b', 'd']])
    // Nothing is left counted as in flight: undo goes to the server again.
    grid.undo()
    await server.tick()
    expect(server.sent.map((change) => change.value)).toEqual(['b', 'd', 'b'])
  })

  it('a waiting write replaced before it is sent takes over what it rolls back to: rejected, the cell goes back to the value before both', async () => {
    const { grid, server } = await setup([r1()], { reject: (change) => change.fieldId === 'f2' })
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    void grid.patchCell('r1', 'f2', 'z', 1)
    await server.answerAll()
    expect(server.sent.map((change) => change.value)).toEqual(['b', 'z'])
    expect(row(grid).data).toMatchObject({ f1: 'b', f2: 'x' })
  })

  it('the row reloaded while a newer write of the cell waits: the older answer puts the newer value back on it, which then stays once accepted', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f1', 'c', 1)
    server.store()
    // A reload (a sort or filter applied, another user's new record, ...) replaces the row: it shows what is stored.
    await grid.loadViewData(0)
    expect(row(grid).data.f1).toBe('b')
    await server.release()
    expect(row(grid).data.f1).toBe('c')
    await server.answerAll()
    expect(server.stored.get('r1')!.data.f1).toBe('c')
    expect(row(grid).data.f1).toBe('c')
  })

  it.each([
    ['a reload', async (grid: ReturnType<typeof useMultitableGrid>) => { await grid.loadViewData(0) }],
    ['a realtime merge of the record', async (grid: ReturnType<typeof useMultitableGrid>, server: ReturnType<typeof strictServer>) => {
      const stored = server.stored.get('r1')!
      grid.mergeRemoteRecord({ id: 'r1', version: stored.version, data: { ...stored.data } })
    }],
  ] as const)('the row replaced by %s while a newer write of the cell waits, and that write rejected: the row goes back to the value stored', async (_name, replace) => {
    const { grid, server } = await setup([r1()], { reject: (change) => change.value === 'c' })
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f1', 'c', 1)
    server.store()
    await replace(grid, server)
    expect(row(grid).data.f1).toBe('b')
    await server.release()
    await server.answerAll()
    expect(await second).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(server.stored.get('r1')!.data.f1).toBe('b')
    expect(row(grid).data.f1).toBe('b')
  })

  it('the row reloaded while a write of another field waits: once accepted, the row shows it', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    server.store()
    await grid.loadViewData(0)
    await server.release()
    await server.answerAll()
    expect(server.stored.get('r1')!.data.f2).toBe('y')
    expect(row(grid).data).toMatchObject({ f1: 'b', f2: 'y' })
  })

  it('the row reloaded before the server stores the one write in flight: once accepted, the row shows it', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f2', 'y', 1)
    await grid.loadViewData(0)
    expect(row(grid).data.f2).toBe('x')
    await server.answerAll()
    expect(row(grid).data.f2).toBe('y')
  })

  it('the row reloaded before the first write is stored, while a newer write of the cell waits: the first answer shows the newer value, not its own', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f1', 'c', 1)
    await grid.loadViewData(0)
    expect(row(grid).data.f1).toBe('a')
    await server.answer()
    expect(row(grid).data.f1).toBe('c')
    await server.answerAll()
    expect(row(grid).data.f1).toBe('c')
  })

  it('a write rejected after the row was reloaded: the row shows the write of another field still waiting', async () => {
    const { grid, server } = await setup([r1()], { reject: (change) => change.value === 'bad' })
    void grid.patchCell('r1', 'f1', 'bad', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    await grid.loadViewData(0)
    expect(row(grid).data.f2).toBe('x')
    await server.answer()
    expect(row(grid).data).toMatchObject({ f1: 'a', f2: 'y' })
    await server.answerAll()
    expect(row(grid).data.f2).toBe('y')
  })

  it.each([
    ['a realtime merge', async (grid: ReturnType<typeof useMultitableGrid>, server: ReturnType<typeof strictServer>) => {
      const stored = server.stored.get('r1')!
      grid.mergeRemoteRecord({ id: 'r1', version: stored.version, data: { ...stored.data } })
    }],
    ['a reload', async (grid: ReturnType<typeof useMultitableGrid>) => { await grid.loadViewData(0) }],
  ] as const)('one write out, another user writes the cell first and %s shows their value; the write conflicts: the row keeps their value', async (_name, replace) => {
    const { grid, server } = await setup([r1()])
    const only = grid.patchCell('r1', 'f1', 'b', 1)
    const stored = server.stored.get('r1')!
    stored.version += 1
    stored.data.f1 = 'theirs'
    await replace(grid, server)
    await server.answerAll()
    expect(await only).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data.f1).toBe('theirs')
  })

  it('the row reloaded after another user moved the record on: an accepted write does not overwrite what the reload showed', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f2', 'y', 1)
    server.store()
    const stored = server.stored.get('r1')!
    stored.version += 1
    stored.data.f2 = 'theirs'
    await grid.loadViewData(0)
    await server.release()
    expect(row(grid).data.f2).toBe('theirs')
  })

  it('a row reloaded from a version before another user\'s change (the reload landed after their merge) keeps its version when a write made on their version is accepted: a write made on it conflicts, and their value stays', async () => {
    const { grid, server } = await setup([r1()])
    const stored = server.stored.get('r1')!
    // Another user stores f2 = 'theirs' (version 2), and their merge reaches the grid.
    stored.version = 2
    stored.data.f2 = 'theirs'
    grid.mergeRemoteRecord({ id: 'r1', version: 2, data: { ...stored.data } })
    const first = grid.patchCell('r1', 'f1', 'b', row(grid).version)
    // A reload that read version 1, before their change, lands now.
    grid.rows.value = [r1()]
    await server.answerAll()
    expect(await first).toBeNull()
    expect(row(grid)).toMatchObject({ version: 1, data: { f1: 'b', f2: 'x' } })
    const second = grid.patchCell('r1', 'f2', 'mine', row(grid).version)
    await server.answerAll()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(server.stored.get('r1')!.data.f2).toBe('theirs')
  })

  it('a row reloaded from a version before an earlier write of the record still in its chain takes the version of the next accepted write', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    await server.answer()
    // A reload that read version 1, before the first write, lands while the second is out.
    grid.rows.value = [r1()]
    await server.answerAll()
    expect(await second).toBeNull()
    // With the first write's value, which that version holds.
    expect(row(grid)).toMatchObject({ version: 3, data: { f1: 'b', f2: 'y' } })
    const third = grid.patchCell('r1', 'f3', 'z', row(grid).version)
    await server.answerAll()
    expect(await third).toBeNull()
  })

  it('own write, another user\'s change (merged), own write, all in one queue; a reload that read before all of them lands while the last is out: the row keeps its version, so a write made on it conflicts', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f3', 'k2', 1) // waits; goes at 2 once the first is answered
    await server.answer()
    const stored = server.stored.get('r1')!
    // Another user's change lands first (version 3), and their merge reaches the grid.
    stored.version = 3
    stored.data.f2 = 'theirs'
    grid.mergeRemoteRecord({ id: 'r1', version: 3, data: { ...stored.data } })
    void grid.patchCell('r1', 'f_qty', 6, row(grid).version) // made on version 3 while the second is out
    await server.answer()
    // A reload that read version 1 lands while the third is out.
    grid.rows.value = [r1()]
    await server.answerAll()
    expect(row(grid).version).toBe(1)
    const next = grid.patchCell('r1', 'f2', 'mine', row(grid).version)
    await server.answerAll()
    expect(await next).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(server.stored.get('r1')!.data.f2).toBe('theirs')
  })

  it.each([
    ['another field', 'f2', 'a', 'f1', 'b', { f2: 'a', f1: 'a' }],
    ['the same field', 'f1', 'b', 'f1', 'c', { f1: 'b' }],
  ] as const)('two writes made with the record off the page (%s), the page\'s rows landing while the second waits; the second rejected: the row shows the stored value, never an empty one', async (_name, field1, value1, field2, value2, shownAfter) => {
    const server = strictServer([r1(), r2()], ['r2'])
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client: new MultitableApiClient({ fetchFn: server.fetchFn }) })
    await grid.loadViewData(0)
    expect(grid.rows.value.map((record) => record.id)).toEqual(['r2'])
    void grid.patchCell('r1', field1, value1, 1)
    const second = grid.patchCell('r1', field2, value2, 1) // made on version 1, off the page: sent as given
    // The page's rows land, now holding r1 (read before the first write was stored).
    grid.rows.value = [r1(), r2()]
    await server.answer()
    expect(row(grid).data[field2]).toBe(value2)
    await server.answerAll()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data).toMatchObject(shownAfter)
  })

  it.each([['rejected'], ['accepted, then undone']] as const)('a write of a cell stored; another user changes the same cell and their merge lands before its answer; a second write of the cell, made on their value (%s): it rolls back, and is undone, to their value', async (how) => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    server.store()
    const stored = server.stored.get('r1')!
    stored.version = 3
    stored.data.f1 = 'theirs'
    grid.mergeRemoteRecord({ id: 'r1', version: 3, data: { ...stored.data } })
    const second = grid.patchCell('r1', 'f1', 'c', row(grid).version)
    if (how === 'rejected') {
      stored.version = 4 // one more change elsewhere: the second write conflicts
      stored.data.f2 = 'again'
    }
    await server.release()
    await server.answerAll()
    if (how === 'rejected') {
      expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
      expect(row(grid).data.f1).toBe('theirs')
      return
    }
    expect(await second).toBeNull()
    void grid.undo()
    await server.answerAll()
    expect(server.sent.at(-1)).toMatchObject({ fieldId: 'f1', value: 'theirs' })
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
  })

  it('three writes made with the record off the page, the rows landing while two wait; the last two rejected: each cell shows the row\'s own value again', async () => {
    const server = strictServer([r1(), r2()], ['r2'])
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client: new MultitableApiClient({ fetchFn: server.fetchFn }) })
    await grid.loadViewData(0)
    const all = [grid.patchCell('r1', 'f2', 'a', 1), grid.patchCell('r1', 'f1', 'b', 1), grid.patchCell('r1', 'f3', 'z', 1)]
    grid.rows.value = [r1(), r2()]
    await server.answerAll()
    expect(await all[1]).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(await all[2]).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data).toMatchObject({ f2: 'a', f1: 'a', f3: 'k' })
  })

  it('a write sent at a version other than its row\'s (a caller\'s copy, as given) is accepted: the row, older than that version, keeps its own, so a write made on it conflicts', async () => {
    const { grid, server } = await setup([r1()])
    const stored = server.stored.get('r1')!
    // Two changes elsewhere that the row does not show (the caller's copy does).
    stored.version = 3
    stored.data.f2 = 'theirs'
    const first = grid.patchCell('r1', 'f1', 'b', 3, { chainVersion: false })
    await server.answerAll()
    expect(await first).toBeNull()
    expect(row(grid).version).toBe(1)
    const next = grid.patchCell('r1', 'f2', 'mine', row(grid).version)
    await server.answerAll()
    expect(await next).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(server.stored.get('r1')!.data.f2).toBe('theirs')
  })

  it('a row reloaded after the write was stored and another user moved the record on keeps its newer version: the next write made on it is stored', async () => {
    const { grid, server } = await setup([r1()])
    const only = grid.patchCell('r1', 'f2', 'y', 1)
    server.store()
    const stored = server.stored.get('r1')!
    stored.version += 1
    stored.data.f3 = 'theirs'
    await grid.loadViewData(0)
    await server.release()
    expect(await only).toBeNull()
    expect(row(grid)).toMatchObject({ version: 3, data: { f2: 'y', f3: 'theirs' } })
    const next = grid.patchCell('r1', 'f1', 'b', row(grid).version)
    await server.answerAll()
    expect(await next).toBeNull()
  })

  it('an older answer brings every link field\'s summaries: a waiting link write keeps its own', async () => {
    const { grid, server } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    await server.answer()
    // The answer to the f1 write carried the stored f_link chips ([P_A]); the waiting write's stay.
    expect(row(grid).data.f_link).toEqual(['p_c'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
    await server.answerAll()
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
  })

  it('the same when the older write is of the link field itself', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f_link', ['p_a', 'p_b'], 1, { nextLinkSummaries: [summary('p_a'), summary('p_b')] })
    void grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    await server.answer()
    expect(server.sent).toHaveLength(2)
    expect(row(grid).data.f_link).toEqual(['p_c'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
    await server.answerAll()
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
  })

  it('a rejected write followed by an accepted one of the same cell: the cell ends on the second value, which is undone to the value before both', async () => {
    const { grid, server } = await setup([r1()], { reject: (change) => change.value === 'bad' })
    const first = grid.patchCell('r1', 'f1', 'bad', 1)
    const second = grid.patchCell('r1', 'f1', 'c', 1)
    await server.answer()
    expect(await first).toMatchObject({ fieldId: 'f1', attemptedValue: 'bad', code: 'VALIDATION_ERROR' })
    // Its rollback leaves the second write shown.
    expect(row(grid).data.f1).toBe('c')
    await server.answerAll()
    expect(await second).toBeNull()
    // The record did not move: the second write goes on the version given.
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 1])
    expect(row(grid).data.f1).toBe('c')
    expect(grid.editHistory.value.map((edit) => [edit.oldValue, edit.newValue])).toEqual([['a', 'c']])
  })

  it('both rejected: the cell goes back to the value before both', async () => {
    const { grid, server } = await setup([r1()], { reject: () => true })
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f1', 'c', 1)
    await server.answerAll()
    expect(row(grid).data.f1).toBe('a')
  })

  it('link summaries follow the same rule: replaced and rejected, they go back to the ones before the first write', async () => {
    const { grid, server } = await setup([r1()], { reject: () => true })
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    void grid.patchCell('r1', 'f_link', ['p_a', 'p_b'], 1, { nextLinkSummaries: [summary('p_a'), summary('p_b')] })
    void grid.patchCell('r1', 'f_link', ['p_b'], 1, { nextLinkSummaries: [summary('p_b')] })
    void grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
    await server.answerAll()
    expect(row(grid).data.f_link).toEqual(['p_a'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_a')])
  })

  it('link summaries of a replaced write: the newer one, rejected after the first is stored, goes back to the summaries stored by the first', async () => {
    const { grid, server } = await setup([r1()], { reject: (change) => (change.value as string[]).includes('p_c') })
    void grid.patchCell('r1', 'f_link', ['p_a', 'p_b'], 1, { nextLinkSummaries: [summary('p_a'), summary('p_b')] })
    void grid.patchCell('r1', 'f_link', ['p_b'], 1, { nextLinkSummaries: [summary('p_b')] })
    void grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    await server.answerAll()
    expect(server.sent.map((change) => change.value)).toEqual([['p_a', 'p_b'], ['p_c']])
    expect(row(grid).data.f_link).toEqual(['p_a', 'p_b'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_a'), summary('p_b')])
  })

  it('a change from elsewhere between the two writes is still a conflict: the second one is not sent past it', async () => {
    const { grid, server } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    // Someone else writes the record right after the first write is stored.
    const stored = server.stored.get('r1')!
    await server.answer()
    stored.version += 1
    await server.answerAll()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
    expect(await second).toMatchObject({ fieldId: 'f2', code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).toMatchObject({ recordId: 'r1', fieldId: 'f2', attemptedValue: 'y' })
    expect(row(grid).data.f2).toBe('x')
  })

  it('a record off the page (a deep-linked one) still goes one at a time, but keeps the version given: its copy takes a write only once it is accepted', async () => {
    const { grid, server } = await setup([r1()], { server: [r1(), { id: 'r9', version: 4, data: { f1: 'far', f2: '' } }] })
    void grid.patchCell('r9', 'f1', 'b', 4)
    const second = grid.patchCell('r9', 'f2', 'y', 4)
    expect(server.sent).toHaveLength(1)
    await server.answerAll()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([4, 4])
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
  })

  it('another record\'s write is not held behind this one', async () => {
    const { grid, server } = await setup([r1(), r2()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r2', 'f1', 'c', 7)
    expect(server.sent.map((change) => change.recordId)).toEqual(['r1', 'r2'])
    await server.answerAll()
    expect(server.stored.get('r2')!.data.f1).toBe('c')
  })

  it('undo and redo do nothing while a write waits or is out', async () => {
    const { grid, server } = await setup([r1()])
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f2', oldValue: 'w', newValue: 'x', version: 0 }]
    grid.historyIndex.value = 0
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f1', 'c', 1)
    grid.undo()
    await server.answer()
    // The second write is out now.
    grid.undo()
    await server.tick()
    expect(server.sent.map((change) => change.value)).toEqual(['b', 'c'])
    await server.answerAll()
    grid.undo()
    await server.tick()
    expect(server.sent.map((change) => change.value)).toEqual(['b', 'c', 'b'])
  })

  it('a write that waits past a move to another sheet goes to the sheet it was made in, and does not enter the new sheet\'s history', async () => {
    const { grid, server, sheetId } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    void grid.patchCell('r1', 'f2', 'y', 1)
    sheetId.value = 'sheet_2'
    await nextTick()
    await server.answerAll()
    expect(server.sent.map((change) => change.sheetId)).toEqual(['sheet_1', 'sheet_1'])
    expect(grid.editHistory.value).toEqual([])
  })

  it('a waiting write rejected as a conflict after a move to another sheet: the caller gets the failure; the new sheet shows no conflict', async () => {
    const { grid, server, sheetId } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    sheetId.value = 'sheet_2'
    await nextTick()
    await server.answer()
    server.stored.get('r1')!.version += 1
    await server.answerAll()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).toBeNull()
  })

  it('a waiting write rejected as a conflict after a move to another view of the sheet, with the record still on the page: the conflict is raised (its retry works)', async () => {
    const { grid, server, viewId } = await setup([r1()])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    viewId.value = 'view_2'
    await nextTick()
    await server.answer()
    server.stored.get('r1')!.version += 1
    await server.answerAll()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).toMatchObject({ recordId: 'r1', fieldId: 'f2', attemptedValue: 'y' })
  })

  it('a waiting write rejected as a conflict after a move to another view whose page does not hold the record: no conflict is raised (its retry could not find the record)', async () => {
    const server = strictServer([r1(), r2()], ['r1', 'r2'])
    const fetchFn = vi.fn((input: string, init?: RequestInit) => {
      if (String(input).includes('viewId=view_2')) {
        const stored = server.stored.get('r2')!
        return Promise.resolve(json({ ok: true, data: { fields: FIELDS, rows: [{ id: 'r2', version: stored.version, data: { ...stored.data } }], page: { offset: 0, limit: 50, total: 1, hasMore: false } } }))
      }
      return server.fetchFn(input, init)
    })
    const viewId = ref('view_1')
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId, client: new MultitableApiClient({ fetchFn }) })
    await grid.loadViewData(0)
    void grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    viewId.value = 'view_2'
    await nextTick()
    await server.answer()
    server.stored.get('r1')!.version += 1
    await server.answerAll()
    expect(grid.rows.value.map((record) => record.id)).toEqual(['r2'])
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).toBeNull()
  })

  // --- the count of writes not yet answered (the workbench's leave-page prompts read it) ---

  it('pendingCellWriteCount: a write counts from its call, while it waits and while it is out, until it is answered or replaced unsent by a newer write of its cell', async () => {
    const { grid, server } = await setup([r1()])
    const seen: number[] = []
    watch(grid.pendingCellWriteCount, (count) => { seen.push(count) }, { flush: 'sync' })
    expect(grid.pendingCellWriteCount.value).toBe(0)
    void grid.patchCell('r1', 'f1', 'b', 1)
    // Out.
    expect(grid.pendingCellWriteCount.value).toBe(1)
    const replaced = grid.patchCell('r1', 'f2', 'y', 1)
    // Waiting behind the first.
    expect(grid.pendingCellWriteCount.value).toBe(2)
    await server.tick()
    expect(grid.pendingCellWriteCount.value).toBe(2)
    void grid.patchCell('r1', 'f2', 'z', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    // The replaced write no longer counts; the newer one waits in its place.
    expect(grid.pendingCellWriteCount.value).toBe(2)
    await server.answer()
    // The first is answered; the newer one is out.
    expect(server.sent.map((change) => change.value)).toEqual(['b', 'z'])
    expect(grid.pendingCellWriteCount.value).toBe(1)
    await server.answerAll()
    expect(grid.pendingCellWriteCount.value).toBe(0)
    // Reactive: every step was seen.
    expect(seen).toEqual([1, 2, 3, 2, 1, 0])
  })

  it('pendingCellWriteCount: a rejected write is answered too', async () => {
    const { grid, server } = await setup([r1()], { reject: () => true })
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    expect(grid.pendingCellWriteCount.value).toBe(1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  // --- retryConflict answers for itself: what its own write returned, not the shared `conflict` / `error` ---

  /** Someone else moved r1 on, so the first write of f1 conflicts; `alsoOut` puts a write of f2 behind it, which is
   *  out once the conflict is raised. */
  async function conflictOnTitle(options: ServerOptions = {}, alsoOut = true) {
    const context = await setup([r1()], options)
    context.server.stored.get('r1')!.version = 2
    const first = context.grid.patchCell('r1', 'f1', 'b', 1)
    const other = alsoOut ? context.grid.patchCell('r1', 'f2', 'y', 1) : null
    await context.server.answer()
    expect(await first).toMatchObject({ fieldId: 'f1', code: 'VERSION_CONFLICT' })
    expect(context.grid.conflict.value).toMatchObject({ recordId: 'r1', fieldId: 'f1', attemptedValue: 'b', serverVersion: 2 })
    return { ...context, other }
  }

  it.each(['success', 'conflict'] as const)('discards only the denied record and ignores its late %s', async (reply) => {
    const { grid, server } = await setup([r1(), r2()])
    const edit = (recordId: string) => ({ recordId, fieldId: 'f1', oldValue: 'a', newValue: 'b', version: 1 })
    grid.editHistory.value = [edit('r1'), edit('r2'), edit('r1')]
    grid.historyIndex.value = 1
    const actions = { canEdit: true, canDelete: false, canComment: true }
    grid.rowActionOverrides.value = { r1: actions, r2: actions }
    const sent = grid.patchCell('r1', 'f2', 'y', 1)
    const waiting = grid.patchCell('r1', 'f3', 'z', 1)
    const other = grid.patchCell('r2', 'f2', 'saved', 7)
    if (reply === 'conflict') server.stored.get('r1')!.version++
    server.store()
    grid.conflict.value = { recordId: 'r1', fieldId: 'f1', attemptedValue: 'x', message: 'Changed' }
    grid.discardDeniedRecord('r1')
    expect(grid.editHistory.value).toEqual([edit('r2')])
    expect(grid.historyIndex.value).toBe(0)
    expect(grid.rowActionOverrides.value).toEqual({ r2: actions })
    await server.release()
    await server.answerAll()
    expect(await Promise.all([sent, waiting, other])).toEqual([CELL_WRITE_SUPERSEDED, CELL_WRITE_SUPERSEDED, null])
    expect(grid.rows.value).toEqual([{ ...r2(), version: 8, data: { f1: 'other', f2: 'saved' } }])
    expect(grid.editHistory.value.map(e => e.recordId)).toEqual(['r2', 'r2'])
    expect(grid.linkSummaries.value.r1).toBeUndefined()
    expect(grid.conflict.value).toBeNull()
    expect(await grid.retryConflict()).toBe(false)
    expect(grid.pendingCellWriteCount.value).toBe(0)
    expect(server.sent.map(c => c.recordId)).toEqual(['r1', 'r2'])
  })

  it('a page reload reads the newer row without dismissing the conflict', async () => {
    const { grid, server } = await conflictOnTitle({}, false)
    const conflict = grid.conflict.value
    server.stored.get('r1')!.data.f1 = 'elsewhere'
    const isCurrent = await grid.reloadCurrentPage()
    expect(row(grid)).toMatchObject({ version: 2, data: { f1: 'elsewhere' } })
    expect(isCurrent?.()).toBe(true)
    await grid.loadViewData()
    expect(grid.conflict.value).toBe(conflict)
    expect(isCurrent?.()).toBe(false)
  })

  it.each(['a newer remote row', 'a replacement conflict'] as const)('discards a conflict reload overtaken by %s', async (change) => {
    const { grid, client } = await conflictOnTitle({}, false)
    const conflict = grid.conflict.value!
    let release!: () => void
    vi.spyOn(client, 'loadView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ fields: FIELDS, rows: [{ ...r1(), version: 2 }] })
    }))
    const reload = grid.reloadCurrentPage({ conflict, acceptOffPage: async () => true })
    if (change === 'a newer remote row') {
      expect(grid.mergeRemoteRecord({ id: 'r1', version: 3, data: { f1: 'latest' } })).toBe(true)
    } else {
      grid.conflict.value = { ...conflict }
    }
    const pending = grid.conflict.value
    release()
    const isCurrent = await reload
    expect(row(grid)).toEqual(change === 'a newer remote row' ? { id: 'r1', version: 3, data: { f1: 'latest' } } : r1())
    expect(grid.conflict.value).toBe(pending)
    expect(Boolean(isCurrent?.())).toBe(false)
  })

  it('does not replace a newer off-page copy when the record returns to the page', async () => {
    const { grid } = await conflictOnTitle({}, false)
    grid.rows.value = []
    let copyVersion = 1
    const reload = grid.reloadCurrentPage({
      conflict: grid.conflict.value!, copyVersion: () => copyVersion, acceptOffPage: async () => true,
    })
    copyVersion = 3
    expect(Boolean((await reload)?.())).toBe(false)
    expect(grid.rows.value).toEqual([])
  })

  it('releases an overtaken append even if the conflict reload is dismissed', async () => {
    const { grid, client } = await conflictOnTitle({}, false)
    grid.page.value = { offset: 0, limit: 1, total: 2, hasMore: true }
    vi.spyOn(client, 'loadView').mockResolvedValue({ fields: FIELDS, rows: [r2()] })
    const append = grid.loadMore()
    expect(grid.loadingMore.value).toBe(true)
    const reload = grid.reloadCurrentPage({ conflict: grid.conflict.value!, acceptOffPage: async () => true })
    grid.dismissConflict()
    await Promise.all([append, reload])
    expect(grid.loadingMore.value).toBe(false)
    await grid.loadMore()
    expect(grid.rows.value).toEqual([r1(), r2()])
  })

  it('replaces a page missing the conflicting record only after a successful off-page read', async () => {
    const { grid, client } = await conflictOnTitle({}, false)
    const conflict = grid.conflict.value!
    vi.spyOn(client, 'loadView').mockResolvedValue({ fields: FIELDS, rows: [r2()] })
    const acceptOffPage = vi.fn(async (isCurrent: () => boolean) => isCurrent()).mockResolvedValueOnce(false)
    const refused = await grid.reloadCurrentPage({ conflict, acceptOffPage })
    expect(grid.rows.value).toEqual([r1()])
    expect(grid.conflict.value).toBe(conflict)
    expect(Boolean(refused?.())).toBe(false)
    const accepted = await grid.reloadCurrentPage({ conflict, acceptOffPage })
    expect(acceptOffPage).toHaveBeenCalledTimes(2)
    expect(accepted?.()).toBe(true)
    expect(grid.rows.value).toEqual([r2()])
  })

  it('a late reload cannot claim the success of a newer read', async () => {
    const { grid, client } = await setup([r1()])
    let release!: () => void
    vi.spyOn(client, 'loadView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ fields: FIELDS, rows: [] })
    }))
    const older = grid.reloadCurrentPage()
    const isCurrent = await grid.reloadCurrentPage()
    release()
    const isOlderCurrent = await older
    expect(Boolean(isOlderCurrent?.())).toBe(false)
    expect(isCurrent?.()).toBe(true)
    expect(row(grid)).toEqual(r1())
  })

  it('a failed reload leaves the conflict pending and invalidates the last successful read', async () => {
    const { grid, client } = await conflictOnTitle({}, false)
    const conflict = grid.conflict.value
    const previous = await grid.reloadCurrentPage()
    expect(previous?.()).toBe(true)
    vi.spyOn(client, 'loadView').mockRejectedValueOnce(new Error('Offline'))
    const isCurrent = await grid.reloadCurrentPage()
    expect(grid.error.value).toBe('Offline')
    expect(grid.conflict.value).toBe(conflict)
    expect(Boolean(isCurrent?.())).toBe(false)
    expect(previous?.()).toBe(false)
  })

  it('a retry that waits behind a failing write of the record, and is then stored, returns true (the shared error is that write\'s)', async () => {
    const { grid, server, other } = await conflictOnTitle({ reject: (change) => change.fieldId === 'f2' })
    // The retry reloads the row (version 2), then waits its turn behind the write of f2, which is out.
    const retry = grid.retryConflict()
    await server.tick()
    expect(server.sent.map((change) => change.fieldId)).toEqual(['f1', 'f2'])
    await server.answer()
    expect(await other).toMatchObject({ fieldId: 'f2', code: 'VALIDATION_ERROR' })
    await server.answerAll()
    expect(await retry).toBe(true)
    expect(grid.error.value).toBe('Rejected')
    expect(server.sent.map((change) => [change.fieldId, change.value, change.expectedVersion])).toEqual([['f1', 'b', 1], ['f2', 'y', 1], ['f1', 'b', 2]])
    expect(server.stored.get('r1')).toEqual({ version: 3, data: expect.objectContaining({ f1: 'b', f2: 'x' }) })
  })

  it('a retry replaced unsent by a newer write of its cell returns false: it was not stored, and the newer write answers for the cell', async () => {
    const { grid, server } = await conflictOnTitle()
    const retry = grid.retryConflict()
    await server.tick()
    // The retry waits behind the write of f2; the cell is written again.
    const newer = grid.patchCell('r1', 'f1', 'c', row(grid).version)
    expect(await retry).toBe(false)
    await server.answerAll()
    expect(await newer).toBeNull()
    expect(server.sent.map((change) => [change.fieldId, change.value])).toEqual([['f1', 'b'], ['f2', 'y'], ['f1', 'c']])
    expect(server.stored.get('r1')!.data.f1).toBe('c')
  })

  it('a retry that is rejected returns its own failure, with its message', async () => {
    const { grid, server } = await conflictOnTitle({}, false)
    const retry = grid.retryConflict()
    await server.tick()
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
    // Changed again before the retry is stored.
    server.stored.get('r1')!.version = 3
    await server.answerAll()
    expect(await retry).toMatchObject({ recordId: 'r1', fieldId: 'f1', code: 'VERSION_CONFLICT', message: 'Changed elsewhere' })
    expect(grid.conflict.value).toMatchObject({ fieldId: 'f1', attemptedValue: 'b', serverVersion: 3 })
    expect(server.stored.get('r1')!.data.f1).toBe('a')
  })

  it('a retry whose record is no longer on the page returns that message (no request is made); with no conflict there is nothing to retry', async () => {
    const { grid, server } = await setup([r1()])
    expect(await grid.retryConflict()).toBe(false)
    grid.conflict.value = { recordId: 'r_gone', fieldId: 'f1', attemptedValue: 'b', message: 'Changed elsewhere' }
    const result = await grid.retryConflict()
    expect(typeof grid.error.value).toBe('string')
    expect(result).toEqual({ message: grid.error.value })
    expect(server.sent).toEqual([])
  })

  it('a retry the grid refuses locally (the row cannot be edited; no request is made) returns that refusal', async () => {
    const { grid, server } = await setup([r1()])
    grid.rowActionOverrides.value = { r1: { canEdit: false, canDelete: false, canComment: false } }
    grid.conflict.value = { recordId: 'r1', fieldId: 'f1', attemptedValue: 'b', message: 'Changed elsewhere', serverVersion: 1 }
    expect(await grid.retryConflict()).toEqual({ message: 'Record editing is not allowed for this row.' })
    expect(server.sent).toEqual([])
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })
})

const sessionChangedMessage = 'You switched accounts, so this change was not saved. Refresh the page and try again.'
const sessionKeys = ['auth_token', 'jwt', 'devToken', 'tenantId', 'workspaceId', EXPLICIT_SESSION_ORG_KEY]
function setGridSession(account = 'account-a', serial = 1, tenantId?: string) {
  localStorage.setItem('auth_token', `test.${btoa(JSON.stringify({ sub: account, serial, tenantId }))}.test`)
}

describe('grid writes stay bound to the session they were made in', () => {
  let previousSession: Array<string | null>
  beforeEach(() => {
    previousSession = sessionKeys.map((key) => localStorage.getItem(key))
    sessionKeys.forEach((key) => localStorage.removeItem(key))
    setGridSession()
    localStorage.setItem('tenantId', 'org-a')
    useLocale().setLocale('en')
  })
  afterEach(() => {
    sessionKeys.forEach((key, index) => {
      const value = previousSession[index]
      if (value === null) localStorage.removeItem(key)
      else localStorage.setItem(key, value)
    })
  })

  const otherRow = (): MetaRecord => ({ id: 'r1', version: 1, data: { f1: 'b-title-1', f2: 'b-notes-1', f_link: [] } })
  const acceptedAnswer = () => json({ ok: true, data: {
    updated: [{ recordId: 'r1', version: 2 }],
    records: [{ recordId: 'r1', data: { f1: 'a-title-2' } }],
    linkSummaries: { r1: { f_link: [{ id: 'p_a', display: 'Part A' }] } },
    batchId: 'batch-a',
  } })

  async function replaceRows(grid: ReturnType<typeof useMultitableGrid>, client: MultitableApiClient, record = otherRow()) {
    vi.spyOn(client, 'loadView').mockResolvedValueOnce({ fields: FIELDS, rows: [record] })
    await grid.loadViewData()
  }

  it.each(['immediate', 'confirmed'])('a foreign %s edit cannot evict a queued edit on the original rows', async (mode) => {
    const { grid, server } = await setup([r1()])
    const writeIdentity = grid.captureWriteIdentity()
    const sent = grid.patchCell('r1', 'f2', 'y', 1)
    const waiting = grid.patchCell('r1', 'f1', 'local', 1)
    setGridSession('account-b')
    const foreign = grid.patchCell('r1', 'f1', 'other', 1, mode === 'confirmed' ? { writeIdentity } : undefined)
    expect(row(grid).data.f1).toBe('local')
    expect(grid.pendingCellWriteCount.value).toBe(2)
    expect(server.sent).toHaveLength(1)
    setGridSession('account-a')
    await server.answerAll()
    expect(await foreign).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(await sent).toBeNull()
    expect(await waiting).toBeNull()
    expect(server.sent.map(c => [c.fieldId, c.value, c.expectedVersion])).toEqual([
      ['f2', 'y', 1], ['f1', 'local', 2],
    ])
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses an edit made under another account before it changes the rows', async () => {
    const { grid, server, client } = await setup([r1()])
    const writeIdentity = grid.captureWriteIdentity()
    setGridSession('account-b')
    await replaceRows(grid, client)
    const changes: unknown[] = []
    const stop = watch(() => row(grid).data.f1, (value) => changes.push(value), { flush: 'sync' })
    const onCommitted = vi.fn()
    const result = await grid.patchCell('r1', 'f1', 'a-title-2', 1, { writeIdentity, onCommitted })
    stop()
    expect(result).toMatchObject({ code: 'SESSION_CHANGED', message: sessionChangedMessage })
    expect(changes).toEqual([])
    expect(row(grid)).toEqual(otherRow())
    expect(server.sent).toHaveLength(0)
    expect(onCommitted).not.toHaveBeenCalled()
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses an edit made while the session could not be read, after it can be read again', async () => {
    const { grid, server } = await setup([r1()])
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    const writeIdentity = grid.captureWriteIdentity()
    expect(writeIdentity).toBeNull()
    localStorage.removeItem(EXPLICIT_SESSION_ORG_KEY)
    const result = grid.patchCell('r1', 'f1', 'a-title-2', 1, { writeIdentity })
    await server.answerAll()
    expect(await result).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f1).toBe('a')
  })

  it('preserves the conflict and history link of the other account when an edit is refused before changing rows', async () => {
    const { grid, server, client } = await setup([r1()])
    const writeIdentity = grid.captureWriteIdentity()
    setGridSession('account-b')
    await replaceRows(grid, client)
    grid.conflict.value = { recordId: 'r1', fieldId: 'f1', attemptedValue: 'b-title-2', message: 'Changed elsewhere' }
    const conflict = grid.conflict.value
    grid.lastBatchId.value = 'batch-b'
    setGridSession('account-a')
    expect(await grid.patchCell('r1', 'f1', 'a-title-2', 1, { writeIdentity })).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(grid.conflict.value).toBe(conflict)
    expect(grid.lastBatchId.value).toBe('batch-b')
    expect(row(grid)).toEqual(otherRow())
    expect(server.sent).toHaveLength(0)
  })

  it.each([
    ['accepted', 'on the same field', 'f1', 'a-title-2'],
    ['rejected', 'on the same field', 'f1', 'a'],
    ['accepted', 'on another field', 'f2', 'x'],
  ] as const)('keeps the rows loaded by the first account after its write is %s while the other account waits %s', async (answer, _field, fieldId, expected) => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', fieldId, 'b-edit', 1)
    setGridSession('account-a')
    await replaceRows(grid, client, r1())
    if (answer === 'rejected') {
      await server.answer(json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Rejected' } }, 400))
      expect(await first).toMatchObject({ code: 'VALIDATION_ERROR' })
    } else {
      await server.answer()
      expect(await first).toBeNull()
    }
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data[fieldId]).toBe(expected)
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('shows and sends the waiting write after same-account reloads and a token refresh', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-a', 2)
    await replaceRows(grid, client, r1())
    const second = grid.patchCell('r1', 'f1', 'a-title-3', 1)
    await replaceRows(grid, client, r1())
    await server.answer()
    expect(await first).toBeNull()
    expect(row(grid).data.f1).toBe('a-title-3')
    expect(row(grid).version).toBe(2)
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
    await server.answer()
    expect(await second).toBeNull()
    expect(row(grid).data.f1).toBe('a-title-3')
    expect(row(grid).version).toBe(3)
    expect(grid.editHistory.value[1]).toMatchObject({ oldValue: 'a-title-2', newValue: 'a-title-3' })
  })

  it('rolls a refused waiting write back on rows reloaded by the same account', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const second = grid.patchCell('r1', 'f1', 'a-title-3', 1)
    setGridSession('account-a', 2)
    await replaceRows(grid, client, r1())
    setGridSession('account-b')
    await server.answer()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(row(grid).data.f1).toBe('a-title-2')
    expect(row(grid).version).toBe(2)
    expect(server.sent).toHaveLength(1)
  })

  it.each(['accepted', 'rejected'] as const)('keeps the waiting baseline of the other account after a write by the first account is %s', async (answer) => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const middle = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const secondRow = row(grid)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    setGridSession('account-a')
    await replaceRows(grid, client, r1())
    if (answer === 'accepted') {
      await server.answer()
      expect(await first).toBeNull()
    } else {
      await server.answer(json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Rejected' } }, 400))
      expect(await first).toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    expect(server.sent).toHaveLength(2)
    setGridSession('account-b')
    await replaceRows(grid, client)
    await server.answer()
    expect(await middle).toBeNull()
    expect(server.sent).toHaveLength(3)
    await server.answer()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data.f1).toBe('b-title-1')
    expect(secondRow.data.f1).toBe('b-title-1')
  })

  it('keeps the baseline of the second account when its replacement of a waiting scalar write is rejected', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    const replaced = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data.f1).toBe('b-title-1')
    expect(server.sent.map((change) => change.value)).toEqual(['a-notes-2', 'b-title-2'])
  })

  it('keeps the link chips and conflict baseline of the second account when its replacement is rejected', async () => {
    const { grid, server, client } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    const replaced = grid.patchCell('r1', 'f_link', ['p_a_next'], 1, { nextLinkSummaries: [summary('p_a_next')] })
    setGridSession('account-b')
    await replaceRows(grid, client, { ...otherRow(), data: { ...otherRow().data, f_link: ['p_b'] } })
    grid.linkSummaries.value = { r1: { f_link: [summary('p_b')] } }
    const second = grid.patchCell('r1', 'f_link', ['p_b_next'], 1, { nextLinkSummaries: [summary('p_b_next')] })
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data.f_link).toEqual(['p_b'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_b')])
    expect(grid.conflict.value?.previousLinkSummaries).toEqual([summary('p_b')])
    expect(server.sent).toHaveLength(2)
  })

  it('records the value loaded by the second account in undo history when its replacement is accepted', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    const replaced = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answer()
    expect(await first).toBeNull()
    await server.answer(json({ ok: true, data: { updated: [{ recordId: 'r1', version: 3 }] } }))
    expect(await second).toBeNull()
    expect(grid.editHistory.value).toEqual([expect.objectContaining({ oldValue: 'b-title-1', newValue: 'b-title-2' })])
    expect(row(grid).data.f1).toBe('b-title-2')
    expect(server.sent).toHaveLength(2)
  })

  it.each([
    ['the row as it was', 1, 'a'], ['a newer row someone else saved', 2, 'elsewhere'],
  ])('a write that replaces a waiting one after a token refresh and a load of %s is undone to what that row held', async (_row, version, held) => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    const replaced = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-a', 2)
    await replaceRows(grid, client, { ...r1(), version, data: { ...r1().data, f1: held } })
    const second = grid.patchCell('r1', 'f1', 'a-title-3', version)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toBeNull()
    expect(grid.editHistory.value[1]).toMatchObject({ oldValue: held, newValue: 'a-title-3' })
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
  })

  it('keeps a waiting write at its original version after another account advances the record between replacing loads', async () => {
    const { grid, server, client } = await setup([r1()], { reject: (change) => change.value === 'a-code-2' })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const middle = grid.patchCell('r1', 'f3', 'a-code-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    setGridSession('account-a')
    await grid.loadViewData()
    await server.answer()
    expect(await first).toBeNull()
    expect(server.sent[1]).toMatchObject({ fieldId: 'f3', expectedVersion: 2 })
    setGridSession('account-b')
    await grid.loadViewData()
    expect(row(grid)).toMatchObject({ version: 2, data: { f1: 'a-title-2' } })
    await server.answer()
    expect(await middle).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(server.sent[2]).toMatchObject({ value: 'b-title-2', expectedVersion: 1 })
    await server.answer()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(server.stored.get('r1')).toMatchObject({ version: 2, data: { f1: 'a-title-2' } })
  })

  it('keeps a write on a held other-account load at its loaded version after the first account advances the record', async () => {
    const { grid, server, client } = await setup([r1()], { reject: (change) => change.value === 'a-notes-2' })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const middle = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    let release!: () => void
    vi.spyOn(client, 'loadView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ fields: FIELDS, rows: [otherRow()] })
    }))
    setGridSession('account-b')
    const replacing = grid.loadViewData()
    setGridSession('account-a')
    await server.answer()
    expect(await first).toBeNull()
    expect(server.sent[1]).toMatchObject({ fieldId: 'f2', expectedVersion: 2 })
    setGridSession('account-b')
    release()
    await replacing
    expect(row(grid)).toEqual(otherRow())
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    await server.answer()
    expect(await middle).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(server.sent[2]).toMatchObject({ value: 'b-title-2', expectedVersion: 1 })
    await server.answer()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(server.stored.get('r1')).toMatchObject({ version: 2, data: { f1: 'a-title-2' } })
    expect(row(grid).data.f1).toBe('b-title-1')
  })

  it('keeps a reloaded row at its version when only another account advanced it to an accepted write version', async () => {
    const { grid, server, client } = await setup([r1()], { reject: (change) => change.value === 'a-notes-2' })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const middle = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    let release!: () => void
    vi.spyOn(client, 'loadView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ fields: FIELDS, rows: [otherRow()] })
    }))
    setGridSession('account-b')
    const replacing = grid.loadViewData()
    setGridSession('account-a')
    await server.answer()
    expect(await first).toBeNull()
    setGridSession('account-b')
    release()
    await replacing
    const second = grid.patchCell('r1', 'f3', 'b-code-2', 2, { chainVersion: false })
    await server.answer()
    expect(await middle).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(server.sent[2]).toMatchObject({ fieldId: 'f3', expectedVersion: 2 })
    await server.answer()
    expect(await second).toBeNull()
    expect(server.stored.get('r1')).toMatchObject({ version: 3, data: { f1: 'a-title-2', f3: 'b-code-2' } })
    expect(row(grid).data).toMatchObject({ f1: 'b-title-1', f3: 'b-code-2' })
    expect(row(grid).version).toBe(1)
  })

  it('chains a waiting write after an accepted answer followed by a same-account token refresh and replacing load', async () => {
    const { grid, server } = await setup([r1()], { reject: (change) => change.value === 'a-code-2' })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const middle = grid.patchCell('r1', 'f3', 'a-code-2', 1)
    const second = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    await server.answer()
    expect(await first).toBeNull()
    expect(server.sent[1]).toMatchObject({ fieldId: 'f3', expectedVersion: 2 })
    setGridSession('account-a', 2)
    await grid.loadViewData()
    expect(row(grid).version).toBe(2)
    await server.answer()
    expect(await middle).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(server.sent[2]).toMatchObject({ fieldId: 'f2', expectedVersion: 2 })
    await server.answer()
    expect(await second).toBeNull()
    expect(server.stored.get('r1')).toMatchObject({ version: 3, data: { f1: 'a-title-2', f2: 'a-notes-2' } })
    expect(grid.conflict.value).toBeNull()
  })

  it('rolls a rejected replacement back to the value of the newer row it was made on, not to the one before', async () => {
    const { grid, server, client } = await setup([r1()], { reject: (change) => change.value === 'a-title-3' })
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    const replaced = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    await replaceRows(grid, client, { ...r1(), version: 2, data: { ...r1().data, f1: 'elsewhere' } })
    const second = grid.patchCell('r1', 'f1', 'a-title-3', 2)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid).data.f1).toBe('elsewhere')
    expect(server.sent.map((change) => change.expectedVersion)).toEqual([1, 2])
  })

  it('keeps the original baseline when two same-cell writes are rejected after a same-account replacing load', async () => {
    const { grid, server, client } = await setup([r1()], { reject: () => true })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const second = grid.patchCell('r1', 'f1', 'a-title-3', 1)
    await replaceRows(grid, client, r1())
    await server.answer()
    expect(await first).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid).data.f1).toBe('a-title-3')
    await server.answer()
    expect(await second).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid).data.f1).toBe('a')
  })

  it('rolls back to the loaded value after another account is refused without a reload and the original account is rejected', async () => {
    const { grid, server } = await setup([r1()], { reject: () => true })
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    const refused = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    await server.answer()
    expect(await first).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(await refused).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data.f1).toBe('a')
    setGridSession('account-a')
    const write = grid.patchCell('r1', 'f1', 'a-title-3', 1)
    await server.answer()
    expect(await write).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid).data.f1).toBe('a')
    expect(server.sent.map((change) => change.value)).toEqual(['a-title-2', 'a-title-3'])
  })

  it('keeps the waiting baseline for writes made on the same unreadable-session load', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    await replaceRows(grid, client, r1())
    expect(grid.captureWriteIdentity()).toBeNull()
    const replaced = grid.patchCell('r1', 'f1', 'title-2', 1)
    const second = grid.patchCell('r1', 'f1', 'title-3', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    await server.answer()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(row(grid).data.f1).toBe('a')
    expect(server.sent).toHaveLength(1)
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses a waiting write by the second account after rows return to the first account even if the second account signs in again', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    setGridSession('account-a')
    await replaceRows(grid, client, r1())
    setGridSession('account-b')
    await server.answer()
    expect(await first).toBeNull()
    expect(server.sent).toHaveLength(1)
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(row(grid).data).toMatchObject({ f1: 'a', f2: 'a-notes-2' })
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('a late accepted answer does not change rows loaded by another account', async () => {
    const { grid, server, client } = await setup([r1()])
    const onCommitted = vi.fn()
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1, { onCommitted })
    setGridSession('account-b')
    await replaceRows(grid, client)
    grid.lastBatchId.value = 'batch-b'
    await server.answer(acceptedAnswer())
    expect(await write).toBeNull()
    expect(row(grid)).toEqual(otherRow())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.editHistory.value).toEqual([])
    expect(grid.lastBatchId.value).toBe('batch-b')
    expect(onCommitted).not.toHaveBeenCalled()
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('a late version-only answer does not change rows loaded by another account', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    await server.answer(json({ ok: true, data: { updated: [{ recordId: 'r1', version: 2 }] } }))
    expect(await write).toBeNull()
    expect(row(grid)).toEqual(otherRow())
  })

  it('a late rejected link write leaves rows and summaries loaded by another account unchanged', async () => {
    const { grid, server, client } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    const original = row(grid)
    const write = grid.patchCell('r1', 'f_link', [], 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    await server.answer(json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Rejected' } }, 400))
    expect(await write).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid)).toEqual(otherRow())
    expect(original.data.f_link).toEqual(['p_a'])
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.conflict.value).toBeNull()
    expect(grid.error.value).toBeNull()
  })

  it('a late rejected scalar write leaves the value loaded by another account unchanged', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    const loaded = { ...otherRow(), version: 2, data: { ...otherRow().data, f1: 'a-title-2' } }
    await replaceRows(grid, client, loaded)
    await server.answer(json({ ok: false, error: { code: 'BAD_GATEWAY', message: 'Request failed' } }, 502))
    expect(await write).toMatchObject({ status: 502 })
    expect(row(grid)).toEqual(loaded)
    expect(grid.error.value).toBeNull()
  })

  it('a refused queued edit does not change rows loaded by another account', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    const second = grid.patchCell('r1', 'f2', 'a-notes-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    await server.answer(acceptedAnswer())
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid)).toEqual(otherRow())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it('a late accepted answer keeps a newer write by the other account at its loaded version and rollback value', async () => {
    const { grid, server, client } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    await replaceRows(grid, client)
    const second = grid.patchCell('r1', 'f1', 'b-title-2', 1)
    await server.answer()
    expect(await first).toBeNull()
    expect(server.sent[1]).toMatchObject({ value: 'b-title-2', expectedVersion: 1 })
    expect(row(grid).version).toBe(1)
    expect(row(grid).data.f1).toBe('b-title-2')
    await server.answer()
    expect(await second).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid).data.f1).toBe('b-title-1')
  })

  it('a late rejected answer keeps the rollback value and summaries of a newer write by the other account', async () => {
    const { grid, server, client } = await setup([r1()], { reject: () => true })
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    const original = row(grid)
    const first = grid.patchCell('r1', 'f_link', [], 1)
    setGridSession('account-b')
    await replaceRows(grid, client, { ...otherRow(), data: { ...otherRow().data, f_link: ['p_b'] } })
    grid.linkSummaries.value = { r1: { f_link: [summary('p_b')] } }
    const second = grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    await server.answer()
    expect(await first).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(original.data.f_link).toEqual(['p_a'])
    expect(row(grid).data.f_link).toEqual(['p_c'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
    expect(grid.error.value).toBeNull()
    await server.answer()
    expect(await second).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(row(grid).data.f_link).toEqual(['p_b'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_b')])
  })

  it('rolls back link values and summaries when the session changes without a reload', async () => {
    const { grid, server } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    setGridSession('account-b')
    const result = await grid.patchCell('r1', 'f_link', [], 1)
    expect(result).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f_link).toEqual(['p_a'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_a')])
  })

  it('applies a late answer when the session changes without a replacing load', async () => {
    const { grid, server } = await setup([r1()])
    const onCommitted = vi.fn()
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1, { onCommitted })
    setGridSession('account-b')
    await server.answer(acceptedAnswer())
    expect(await write).toBeNull()
    expect(row(grid).data.f1).toBe('a-title-2')
    expect(row(grid).version).toBe(2)
    expect(grid.linkSummaries.value.r1.f_link).toEqual([{ id: 'p_a', display: 'Part A' }])
    expect(grid.lastBatchId.value).toBe('batch-a')
    expect(onCommitted).toHaveBeenCalledWith(2)
  })

  it('applies a late answer after a replacing load with a refreshed same-account token', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-a', 2)
    await replaceRows(grid, client)
    await server.answer(acceptedAnswer())
    expect(await write).toBeNull()
    expect(row(grid).data.f1).toBe('a-title-2')
    expect(row(grid).version).toBe(2)
    expect(grid.editHistory.value).toHaveLength(1)
  })

  it('a replacing load keeps only its rows after an earlier write by the first account settled', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    await server.answer(acceptedAnswer())
    expect(await write).toBeNull()
    setGridSession('account-b')
    await replaceRows(grid, client)
    expect(row(grid)).toEqual(otherRow())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.editHistory.value).toEqual([])
    expect(grid.lastBatchId.value).toBeNull()
  })

  it.each(['undo', 'redo'] as const)('a late %s answer does not change rows loaded by another account', async (action) => {
    const { grid, server, client } = await setup([r1()])
    const initial = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    await server.answerAll()
    await initial
    if (action === 'redo') {
      const undone = grid.undo()
      await server.answerAll()
      await undone
    }
    const replay = grid[action]()
    setGridSession('account-b')
    await replaceRows(grid, client)
    await server.answer(acceptedAnswer())
    await replay
    expect(row(grid)).toEqual(otherRow())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.editHistory.value).toEqual([])
  })

  it('a late bulk patch answer does not change rows or batch loaded by another account', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.bulkPatch({ recordIds: ['r1'], fieldId: 'f1', value: 'a-title-2' })
    setGridSession('account-b')
    await replaceRows(grid, client)
    grid.lastBatchId.value = 'batch-b'
    await server.answer(acceptedAnswer())
    expect(await write).toEqual({ updated: ['r1'], failed: [] })
    expect(row(grid)).toEqual(otherRow())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.lastBatchId.value).toBe('batch-b')
  })

  function acceptedRecord(value: string, version: number, batchId = 'batch-a') {
    return json({ ok: true, data: {
      updated: [{ recordId: 'r1', version }],
      records: [{ recordId: 'r1', data: { f1: value } }],
      batchId,
    } })
  }

  it.each(['undo', 'redo'] as const)('applies the %s answer after a same-account token refresh and replacing load', async (action) => {
    const { grid, server, client } = await setup([r1()])
    const initial = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    await server.answer(acceptedRecord('a-title-2', 2))
    expect(await initial).toBeNull()
    if (action === 'redo') {
      const undo = grid.undo()
      await server.answer(acceptedRecord('a', 3))
      await undo
    }
    const replay = grid[action]()
    setGridSession('account-a', 2)
    await replaceRows(grid, client, { ...r1(), version: action === 'undo' ? 2 : 3, data: { ...r1().data, f1: 'loaded-before-answer' } })
    const value = action === 'undo' ? 'a' : 'a-title-2'
    const version = action === 'undo' ? 3 : 4
    await server.answer(acceptedRecord(value, version))
    await replay
    expect(row(grid)).toEqual({ ...r1(), version, data: { ...r1().data, f1: value } })
  })

  it('applies a bulk update answer and batch after a same-account token refresh and replacing load', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.bulkPatch({ recordIds: ['r1'], fieldId: 'f1', value: 'a-title-2' })
    setGridSession('account-a', 2)
    await replaceRows(grid, client, { ...r1(), data: { ...r1().data, f1: 'loaded-before-answer' } })
    grid.lastBatchId.value = 'batch-before-answer'
    await server.answer(acceptedRecord('a-title-2', 2, 'batch-bulk'))
    expect(await write).toEqual({ updated: ['r1'], failed: [] })
    expect(row(grid)).toEqual({ ...r1(), version: 2, data: { ...r1().data, f1: 'a-title-2' } })
    expect(grid.lastBatchId.value).toBe('batch-bulk')
  })

  it('a late rejection preserves the other account\'s conflict banner and batch', async () => {
    const { grid, server, client } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'a-title-2', 1)
    setGridSession('account-b')
    const loaded = { ...r1(), version: 4, data: { ...r1().data, f1: 'b-title' } }
    await replaceRows(grid, client, loaded)
    const conflict = {
      recordId: 'r1',
      fieldId: 'f1',
      attemptedValue: 'b-title-2',
      message: 'Changed elsewhere',
      serverVersion: 5,
    }
    grid.conflict.value = conflict
    grid.lastBatchId.value = 'batch-b'
    await server.answer(json({ ok: false, error: { code: 'VERSION_CONFLICT', message: 'Rejected', serverVersion: 2 } }, 409))
    expect(await write).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid)).toEqual(loaded)
    expect(grid.conflict.value).toEqual(conflict)
    expect(grid.lastBatchId.value).toBe('batch-b')
    expect(grid.error.value).toBeNull()
  })

  async function setupPagedRows() {
    const reads: Array<{ account: string; offset: number }> = []
    let holdNext = false
    let release!: () => void
    const fetchFn = vi.fn((input: string, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization')?.replace(/^Bearer\s+/i, '') || localStorage.getItem('auth_token')!
      const account = JSON.parse(atob(token.split('.')[1])).sub as string
      const offset = Number(new URLSearchParams(input.split('?')[1]).get('offset') ?? 0)
      reads.push({ account, offset })
      const prefix = account === 'account-a' ? 'a' : 'b'
      const ids = [1, 2, 3, 4].map((index) => `${prefix}${index}`).slice(offset, offset + 2)
      const body = { ok: true, data: {
        fields: FIELDS,
        rows: ids.map((id) => ({ id, version: 1, data: { f1: `${id}-title`, f_link: [`p_${id}`] } })),
        linkSummaries: Object.fromEntries(ids.map((id) => [id, { f_link: [summary(`p_${id}`)] }])),
        personSummaries: Object.fromEntries(ids.map((id) => [id, { f_person: [{ id: `u_${id}`, display: `Member ${id}` }] }])),
        attachmentSummaries: Object.fromEntries(ids.map((id) => [id, { f_attachment: [] }])),
        meta: { permissions: { rowActionOverrides: Object.fromEntries(ids.map((id) => [id, { canEdit: true, canDelete: true, canComment: true }])) } },
        page: { offset, limit: 2, total: 4, hasMore: offset === 0 },
      } }
      if (holdNext) {
        holdNext = false
        return new Promise<Response>((resolve) => { release = () => resolve(json(body)) })
      }
      return Promise.resolve(json(body))
    })
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), pageSize: 2, client: new MultitableApiClient({ fetchFn }) })
    await grid.loadViewData()
    return { grid, reads, holdNextRead: () => { holdNext = true }, release: () => release() }
  }

  it('refuses a scroll under another account without changing rows, summaries or paging', async () => {
    const { grid, reads } = await setupPagedRows()
    const before = {
      rows: grid.rows.value,
      links: grid.linkSummaries.value,
      people: grid.personSummaries.value,
      attachments: grid.attachmentSummaries.value,
      actions: grid.rowActionOverrides.value,
      page: grid.page.value,
    }
    const readCount = reads.length
    setGridSession('account-b')
    await grid.loadMore()
    expect(reads).toHaveLength(readCount)
    expect(grid.loadingMore.value).toBe(false)
    expect(grid.error.value).toBe(sessionChangedMessage)
    setGridSession('account-a')
    expect({ rows: grid.rows.value, links: grid.linkSummaries.value, people: grid.personSummaries.value,
      attachments: grid.attachmentSummaries.value, actions: grid.rowActionOverrides.value, page: grid.page.value }).toEqual(before)
    expect(grid.rows.value.map((record) => record.id)).toEqual(['a1', 'a2'])
  })

  it.each([1, 2])('appends rows for the same account with token revision %s', async (serial) => {
    const { grid, reads } = await setupPagedRows()
    setGridSession('account-a', serial)
    await grid.loadMore()
    expect(reads[reads.length - 1]).toEqual({ account: 'account-a', offset: 2 })
    expect(grid.rows.value.map((record) => record.id)).toEqual(['a1', 'a2', 'a3', 'a4'])
    for (const summaries of [grid.linkSummaries.value, grid.personSummaries.value, grid.attachmentSummaries.value, grid.rowActionOverrides.value]) {
      expect(Object.keys(summaries)).toEqual(['a1', 'a2', 'a3', 'a4'])
    }
  })

  it('drops an in-flight scroll answer after a replacing load under another account', async () => {
    const { grid, holdNextRead, release } = await setupPagedRows()
    holdNextRead()
    const append = grid.loadMore()
    expect(grid.loadingMore.value).toBe(true)
    setGridSession('account-b')
    await grid.loadViewData()
    release()
    await append
    expect(grid.rows.value.map((record) => record.id)).toEqual(['b1', 'b2'])
    for (const summaries of [grid.linkSummaries.value, grid.personSummaries.value, grid.attachmentSummaries.value, grid.rowActionOverrides.value]) {
      expect(Object.keys(summaries)).toEqual(['b1', 'b2'])
    }
    expect(grid.page.value).toEqual({ offset: 0, limit: 2, total: 4, hasMore: true })
    expect(grid.loadingMore.value).toBe(false)
  })

  it('drops an in-flight scroll answer after a session change without a replacing load', async () => {
    const { grid, reads, holdNextRead, release } = await setupPagedRows()
    holdNextRead()
    const append = grid.loadMore()
    setGridSession('account-b')
    release()
    await append
    expect(reads[reads.length - 1]).toEqual({ account: 'account-a', offset: 2 })
    expect(grid.rows.value.map((record) => record.id)).toEqual(['a1', 'a2'])
    expect(Object.keys(grid.linkSummaries.value)).toEqual(['a1', 'a2'])
    expect(grid.loadingMore.value).toBe(false)
  })

  it('rolls back a queued cell write after a session switch and releases its pending counts', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    expect(server.sent).toHaveLength(1)
    expect(grid.pendingCellWriteCount.value).toBe(2)
    setGridSession('account-b')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED', message: sessionChangedMessage })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data).toMatchObject({ f1: 'b', f2: 'x' })
    expect(grid.error.value).toBe(sessionChangedMessage)
    expect(grid.editHistory.value.map((edit) => edit.fieldId)).toEqual(['f1'])
    expect(grid.pendingCellWriteCount.value).toBe(0)
    setGridSession()
    const range = grid.patchRange([{ recordId: 'r1', fieldId: 'f3', value: 'next', expectedVersion: 2 }])
    await server.answerAll()
    await expect(range).resolves.toMatchObject({ updated: [{ recordId: 'r1', version: 3 }] })
  })

  it('sends a queued cell write after a token refresh for the same principal', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    setGridSession('account-a', 2)
    await server.answerAll()
    expect(await Promise.all([first, second])).toEqual([null, null])
    expect(server.sent.map((change) => change.fieldId)).toEqual(['f1', 'f2'])
    expect(row(grid).data.f2).toBe('y')
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses a queued cell write made before an account change even after replacing rows', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    expect(server.sent).toHaveLength(1)
    setGridSession('account-b')
    await grid.loadViewData()
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(grid.canUndo.value).toBe(false)
    const undo = grid.undo()
    await server.answerAll()
    await undo
    expect(server.sent).toHaveLength(1)
  })

  it('drops the conflict of a write answered after rows were replaced under another account', async () => {
    const { grid, server } = await setup([r1()])
    server.stored.get('r1')!.version = 2
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    setGridSession('account-b')
    await grid.loadViewData()
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).toBeNull()
    const retry = grid.retryConflict()
    await server.answerAll()
    await retry
    expect(server.sent).toHaveLength(1)
  })

  it('records a write answered after replacing rows with a refreshed token for the same principal', async () => {
    setGridSession('account-a', 1, 'org-a')
    const { grid, server } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    setGridSession('account-a', 2, 'org-a')
    await grid.loadViewData()
    await server.answerAll()
    expect(await write).toBeNull()
    expect(grid.canUndo.value).toBe(true)
    expect(grid.editHistory.value).toEqual([
      expect.objectContaining({ recordId: 'r1', fieldId: 'f1', oldValue: 'a', newValue: 'b' }),
    ])
  })

  it('refuses a queued cell write made before the rows match its account', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    setGridSession('account-b')
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    expect(server.sent).toHaveLength(1)
    await grid.loadViewData()
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
  })

  it('sends a queued cell write when the original account returns before its turn', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    setGridSession('account-b')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    setGridSession()
    await server.answerAll()
    expect(await Promise.all([first, second])).toEqual([null, null])
    expect(server.sent).toHaveLength(2)
    expect(grid.error.value).toBeNull()
  })

  it('refuses an edit made after the rows session changes', async () => {
    const { grid, server } = await setup([r1()])
    setGridSession('account-b')
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f1).toBe('a')
    expect(grid.error.value).toBe(sessionChangedMessage)
    expect(grid.editHistory.value).toEqual([])
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses a queued cell write after only the organization changes', async () => {
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    localStorage.setItem('tenantId', 'org-b')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data.f2).toBe('x')
  })

  it('refuses a queued cell write after only the token organization claim changes', async () => {
    setGridSession('account-a', 1, 'org-a')
    const { grid, server } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    setGridSession('account-a', 1, 'org-b')
    expect(localStorage.getItem('tenantId')).toBe('org-a')
    expect(authHeaders()['x-tenant-id']).toBe('org-a')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
  })

  it('refuses a queued cell write after only the location organization hint changes', async () => {
    const location = `${window.location.pathname}${window.location.search}${window.location.hash}`
    localStorage.removeItem('tenantId')
    setGridSession('account-a', 1, 'org-a')
    const token = localStorage.getItem('auth_token')
    try {
      window.history.replaceState(null, '', '?tenantId=org-a')
      expect(authHeaders()['x-tenant-id']).toBe('org-a')
      const { grid, server } = await setup([r1()])
      const first = grid.patchCell('r1', 'f1', 'b', 1)
      const second = grid.patchCell('r1', 'f2', 'y', 1)
      window.history.replaceState(null, '', '?tenantId=org-b')
      expect(authHeaders()['x-tenant-id']).toBe('org-b')
      expect(localStorage.getItem('tenantId')).toBeNull()
      expect(localStorage.getItem('auth_token')).toBe(token)
      await server.answerAll()
      expect(await first).toBeNull()
      expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
      expect(server.sent).toHaveLength(1)
    } finally {
      window.history.replaceState(null, '', location)
    }
  })

  it('rolls back link summaries and lets writes behind a refused write take their own turn', async () => {
    const { grid, server } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const replaced = grid.patchCell('r1', 'f_link', ['p_b'], 1, { nextLinkSummaries: [summary('p_b')] })
    const link = grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    const last = grid.patchCell('r1', 'f2', 'y', 1)
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    setGridSession('account-b')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await link).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(await last).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data).toMatchObject({ f_link: ['p_a'], f2: 'x' })
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_a')])
    expect(grid.editHistory.value.map((edit) => edit.fieldId)).toEqual(['f1'])
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('rolls back a refused link write to the accepted value of the same cell', async () => {
    const { grid, server } = await setup([r1()])
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    const first = grid.patchCell('r1', 'f_link', ['p_b'], 1, { nextLinkSummaries: [summary('p_b')] })
    const second = grid.patchCell('r1', 'f_link', ['p_c'], 1, { nextLinkSummaries: [summary('p_c')] })
    setGridSession('account-b')
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(1)
    expect(row(grid).data.f_link).toEqual(['p_b'])
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_b')])
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it.each(['undo', 'redo'] as const)('refuses %s after a session switch without changing the cell or history position', async (action) => {
    const { grid, server } = await setup([r1()])
    const oldLinks = [summary('p_old')]
    const newLinks = [summary('p_a')]
    const value = action === 'undo' ? ['p_a'] : ['p_old']
    row(grid).data.f_link = value
    grid.linkSummaries.value = { r1: { f_link: action === 'undo' ? newLinks : oldLinks } }
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f_link', oldValue: ['p_old'], newValue: ['p_a'], version: 0, oldLinkSummaries: oldLinks, newLinkSummaries: newLinks }]
    grid.historyIndex.value = action === 'undo' ? 0 : -1
    const index = grid.historyIndex.value
    setGridSession('account-b')
    const replay = grid[action]()
    await server.answerAll()
    await replay
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f_link).toEqual(value)
    expect(grid.linkSummaries.value.r1.f_link).toEqual(action === 'undo' ? newLinks : oldLinks)
    expect(grid.historyIndex.value).toBe(index)
    expect(grid.editHistory.value).toHaveLength(1)
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it.each(['bulkPatch', 'patchRange'] as const)('refuses %s for multiple records after a session switch', async (action) => {
    const { grid, server } = await setup([r1(), r2()])
    const before = JSON.stringify(grid.rows.value)
    setGridSession('account-b')
    const write = action === 'bulkPatch'
      ? grid.bulkPatch({ recordIds: ['r1', 'r2'], fieldId: 'f1', value: 'b' })
      : grid.patchRange([{ recordId: 'r1', fieldId: 'f1', value: 'b', expectedVersion: 1 }, { recordId: 'r2', fieldId: 'f1', value: 'c', expectedVersion: 7 }])
    const outcome = write.catch((error: unknown) => error)
    await server.answerAll()
    expect(await outcome).toMatchObject({ code: 'SESSION_CHANGED', message: sessionChangedMessage })
    expect(server.sent).toHaveLength(0)
    expect(JSON.stringify(grid.rows.value)).toBe(before)
    expect(grid.editHistory.value).toEqual([])
    expect(grid.error.value).toBe(sessionChangedMessage)
    setGridSession()
    const cell = grid.patchCell('r1', 'f1', 'next', 1)
    await server.answerAll()
    expect(await cell).toBeNull()
  })

  it.each(['undo', 'redo'] as const)('clears %s history when replacing rows changes the account', async (action) => {
    const { grid, server } = await setup([r1()])
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toBeNull()
    expect(grid.canUndo.value).toBe(true)
    if (action === 'redo') {
      const undo = grid.undo()
      await server.answerAll()
      await undo
      expect(grid.canRedo.value).toBe(true)
    }
    const sent = server.sent.length
    setGridSession('account-b')
    await grid.loadViewData()
    expect(grid.canUndo.value).toBe(false)
    expect(grid.canRedo.value).toBe(false)
    expect(grid.editHistory.value).toEqual([])
    expect(grid.historyIndex.value).toBe(-1)
    const replay = grid[action]()
    await server.answerAll()
    await replay
    expect(server.sent).toHaveLength(sent)
  })

  it.each(['account', 'organization'])('a failed replacement after an %s switch cannot retain the old page', async (change) => {
    const { grid, client } = await setup([r1()])
    grid.lastBatchId.value = 'prior-batch'
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    if (change === 'account') setGridSession('account-b')
    else localStorage.setItem('tenantId', 'org-b')
    vi.spyOn(client, 'loadView').mockRejectedValueOnce(new Error('Offline'))
    await grid.loadViewData()
    expect(grid.loadError.value).toEqual({ kind: 'failed' })
    expect(grid.rows.value).toEqual([])
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.lastBatchId.value).toBeNull()
  })

  it.each([403, 500])('a %i on another sheet leaves the original sheet’s queue intact', async (status) => {
    const { grid, client, server, sheetId } = await setup([r1()])
    const first = grid.patchCell('r1', 'f1', 'b', 1)
    const second = grid.patchCell('r1', 'f2', 'y', 1)
    vi.spyOn(client, 'loadView').mockRejectedValueOnce({ status, code: 'READ_FAILED' })
    sheetId.value = 'sheet_2'
    await nextTick()
    await server.tick()
    expect(grid.loadError.value).toEqual({ kind: status === 403 ? 'denied' : 'failed' })
    await server.answerAll()
    expect(await first).toBeNull()
    expect(await second).toBeNull()
    expect(server.sent.map(c => [c.sheetId, c.expectedVersion])).toEqual([['sheet_1', 1], ['sheet_1', 2]])
    expect(grid.editHistory.value).toEqual([])
    expect(grid.lastBatchId.value).toBeNull()
  })

  it.each(['undo', 'redo', 'bulkPatch'] as const)('a late %s cannot refill a page after access was denied then restored', async action => {
    const { grid, client, server } = await setup([r1()])
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f1', oldValue: 'before', newValue: 'after', version: 1 }]
    grid.historyIndex.value = action === 'redo' ? -1 : 0
    const pending = action === 'bulkPatch'
      ? grid.bulkPatch({ recordIds: ['r1'], fieldId: 'f1', value: 'edit' })
      : grid[action]()
    expect(server.sent).toHaveLength(1)
    vi.spyOn(client, 'loadView').mockRejectedValueOnce({ status: 403, code: 'FORBIDDEN' })
    await grid.loadViewData()
    expect(grid.rows.value).toEqual([])
    await replaceRows(grid, client, r1())
    await server.answer(acceptedAnswer())
    await pending
    expect(row(grid)).toEqual(r1())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.lastBatchId.value).toBeNull()
  })

  it('a denied page retires in-flight and waiting edits even if access is restored before the answer', async () => {
    const { grid, client, server } = await setup([r1()])
    const sent = grid.patchCell('r1', 'f1', 'edit', 1)
    const waiting = grid.patchCell('r1', 'f2', 'queued', 1)
    vi.spyOn(client, 'loadView').mockRejectedValueOnce({ status: 403, code: 'FORBIDDEN' })
    await grid.loadViewData()
    expect(grid.loadError.value).toEqual({ kind: 'denied' })
    expect(grid.rows.value).toEqual([])
    await replaceRows(grid, client, r1())
    await server.answer(acceptedAnswer())
    await server.answerAll()
    expect(await sent).toBe(CELL_WRITE_SUPERSEDED)
    expect(await waiting).toBe(CELL_WRITE_SUPERSEDED)
    expect(row(grid)).toEqual(r1())
    expect(grid.linkSummaries.value).toEqual({})
    expect(grid.lastBatchId.value).toBeNull()
    expect(grid.editHistory.value).toEqual([])
    expect(server.sent).toHaveLength(1)
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('an older full page cannot restore any rows or summaries after another account loads', async () => {
    const { grid, holdNextRead, release } = await setupPagedRows()
    holdNextRead()
    const oldPage = grid.loadViewData()
    setGridSession('account-b')
    await grid.loadViewData()
    release()
    await oldPage
    expect(grid.rows.value.map(row => row.id)).toEqual(['b1', 'b2'])
    for (const map of [grid.linkSummaries.value, grid.personSummaries.value, grid.attachmentSummaries.value, grid.rowActionOverrides.value]) {
      expect(Object.keys(map)).toEqual(['b1', 'b2'])
    }
  })

  it('a successful reload stops being current as soon as the account changes', async () => {
    const { grid } = await setup([r1()])
    const isCurrent = await grid.reloadCurrentPage()
    expect(isCurrent?.()).toBe(true)
    setGridSession('account-b')
    expect(isCurrent?.()).toBe(false)
  })

  it('keeps a conflict reload from installing rows after an account switch', async () => {
    const { grid, server } = await setup([r1()])
    server.stored.get('r1')!.version = 2
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answer()
    expect(await write).toMatchObject({ code: 'VERSION_CONFLICT' })
    const reload = grid.reloadCurrentPage({ conflict: grid.conflict.value!, acceptOffPage: async () => true })
    expect(grid.loading.value).toBe(true)
    setGridSession('account-b')
    const isCurrent = await reload
    expect(row(grid)).toEqual(r1())
    expect(Boolean(isCurrent?.())).toBe(false)
  })

  it('clears a pending conflict when replacing rows changes the account', async () => {
    const { grid, server } = await setup([r1()])
    server.stored.get('r1')!.version = 2
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(grid.conflict.value).not.toBeNull()
    setGridSession('account-b')
    await grid.loadViewData()
    expect(grid.conflict.value).toBeNull()
    expect(await grid.retryConflict()).toBe(false)
    expect(server.sent).toHaveLength(1)
  })

  it('keeps history and a pending conflict when replacing rows after a token refresh', async () => {
    const { grid, server } = await setup([r1()])
    const edit = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await edit).toBeNull()
    server.stored.get('r1')!.version = 3
    const write = grid.patchCell('r1', 'f2', 'y', 2)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'VERSION_CONFLICT' })
    const history = grid.editHistory.value
    const conflict = grid.conflict.value
    expect(history).toHaveLength(1)
    expect(conflict).not.toBeNull()
    setGridSession('account-a', 2)
    await grid.loadViewData()
    expect(grid.editHistory.value).toBe(history)
    expect(grid.historyIndex.value).toBe(0)
    expect(grid.canUndo.value).toBe(true)
    expect(grid.conflict.value).toBe(conflict)
  })

  it.each(['createRecord', 'duplicateRecord', 'deleteRecord'] as const)('ignores a stale row response from %s before reloading the page', async (action) => {
    const { grid, client } = await setup([r1()])
    const load = vi.spyOn(client, 'loadView')
    const sent = action === 'deleteRecord'
      ? vi.spyOn(client, action).mockResolvedValueOnce({ deleted: 'r1' })
      : vi.spyOn(client, action).mockResolvedValueOnce({ record: r1() })
    const pending = action === 'createRecord' ? grid.createRecord() : grid[action]('r1')
    expect(sent).toHaveBeenCalledOnce()
    localStorage.setItem('tenantId', 'org-b')
    expect(await pending).toBe(action === 'deleteRecord' ? false : null)
    expect(load).not.toHaveBeenCalled()
    expect(grid.error.value).toBeNull()
  })

  it('ignores a stale row response when a new account owns the error message', async () => {
    const { grid, client } = await setup([r1()])
    vi.spyOn(client, 'deleteRecord').mockRejectedValueOnce(new Error('Previous owner'))
    const pending = grid.deleteRecord('r1')
    setGridSession('account-b')
    grid.error.value = 'Current owner'
    expect(await pending).toBe(false)
    expect(grid.error.value).toBe('Current owner')
  })

  it('returns the created record after same-account renewal but not after a switch during its reload', async () => {
    const { grid, client } = await setup([r1()])
    vi.spyOn(client, 'createRecord').mockResolvedValue({ record: r1() })
    const first = grid.createRecord()
    setGridSession('account-a', 2)
    expect(await first).toBe('r1')
    vi.spyOn(client, 'loadView').mockImplementationOnce(async () => {
      setGridSession('account-b')
      return { id: 'view_1', fields: FIELDS, rows: [r1()] }
    })
    expect(await grid.createRecord()).toBeNull()
  })

  it.each(['createRecord', 'duplicateRecord', 'deleteRecord'] as const)('refuses %s after a session switch and returns its usual failure value', async (action) => {
    const { grid, server } = await setup([r1()])
    server.fetchFn.mockClear()
    setGridSession('account-b')
    const result = action === 'createRecord' ? await grid.createRecord({ f1: 'new' }) : await grid[action]('r1')
    expect(result).toBe(action === 'deleteRecord' ? false : null)
    expect(server.fetchFn).not.toHaveBeenCalled()
    expect(row(grid).data.f1).toBe('a')
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it.each(['patchCell', 'undo', 'redo'] as const)('refuses the manual row route for %s after a session switch', async (action) => {
    const server = strictServer([r1()], ['r1'])
    const client = new MultitableApiClient({ fetchFn: server.fetchFn })
    const manual = vi.spyOn(client, 'patchManualRowFields')
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client, resolveManualCellWrite: () => ({ required: false }) })
    await grid.loadViewData()
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f1', oldValue: 'old', newValue: 'a', version: 0, route: 'manual' }]
    grid.historyIndex.value = action === 'redo' ? -1 : 0
    setGridSession('account-b')
    const write = action === 'patchCell' ? grid.patchCell('r1', 'f1', 'b', 1) : grid[action]()
    await server.answerAll()
    const result = await write
    if (action === 'patchCell') expect(result).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(manual).not.toHaveBeenCalled()
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f1).toBe('a')
    expect(grid.error.value).toBe(sessionChangedMessage)
    expect(grid.pendingCellWriteCount.value).toBe(0)
  })

  it('refuses scrolling after an account change until a replacing load lands', async () => {
    const server = strictServer([r1(), r2()], ['r1'])
    const fetchFn = vi.fn((input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return server.fetchFn(input, init)
      const offset = Number(new URLSearchParams(input.split('?')[1]).get('offset') ?? 0)
      const id = offset === 0 ? 'r1' : 'r2'
      const stored = server.stored.get(id)!
      return Promise.resolve(json({ ok: true, data: { fields: FIELDS, rows: [{ id, version: stored.version, data: { ...stored.data } }], page: { offset, limit: 1, total: 2, hasMore: offset === 0 } } }))
    })
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), pageSize: 1, client: new MultitableApiClient({ fetchFn }) })
    await grid.loadViewData()
    const reads = fetchFn.mock.calls.length
    setGridSession('account-b')
    await grid.loadMore()
    expect(fetchFn).toHaveBeenCalledTimes(reads)
    expect(grid.rows.value.map((record) => record.id)).toEqual(['r1'])
    expect(grid.error.value).toBe(sessionChangedMessage)
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f1).toBe('a')
    await grid.loadViewData()
    const accepted = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await accepted).toBeNull()
    expect(server.sent).toHaveLength(1)
  })

  it.each(['before the load', 'after the load'] as const)('refuses an unreadable identity %s, including comparison with itself', async (when) => {
    if (when === 'before the load') localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    const { grid, server } = await setup([r1()])
    if (when === 'after the load') localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    expect(row(grid).data.f1).toBe('a')
  })

  it('uses the identity captured at creation before any replacing load is sent', async () => {
    const server = strictServer([r1()], ['r1'])
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn: server.fetchFn }) })
    grid.rows.value = [r1()]
    setGridSession('account-b')
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
  })

  it('sends a write on manually set rows under the account that created the grid', async () => {
    const server = strictServer([r1()], ['r1'])
    const grid = useMultitableGrid({ sheetId: ref(''), viewId: ref(''), client: new MultitableApiClient({ fetchFn: server.fetchFn }) })
    grid.rows.value = [r1()]
    expect(server.fetchFn).not.toHaveBeenCalled()
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await write).toBeNull()
    expect(server.sent).toHaveLength(1)
    expect(server.stored.get('r1')!.data.f1).toBe('b')
  })

  it('reports the localized session refusal in Chinese', async () => {
    const { grid, server } = await setup([r1()])
    useLocale().setLocale('zh-CN')
    setGridSession('account-b')
    const write = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    const message = '账号已切换，这次修改没有保存。请刷新页面后再改。'
    expect(await write).toMatchObject({ code: 'SESSION_CHANGED', message })
    expect(grid.error.value).toBe(message)
  })

  it('refuses a shared view configuration write after the rows session changes', async () => {
    const { grid, server, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    const update = vi.spyOn(client, 'updateView')
    setGridSession('account-b')
    grid.toggleFieldVisibility('f1')
    await server.tick()
    expect(update).not.toHaveBeenCalled()
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it.each(['shared', 'personal'] as const)('refuses staged sort rules after an account change in %s mode', async (mode) => {
    const server = strictServer([r1()], ['r1'])
    const client = new MultitableApiClient({ fetchFn: server.fetchFn })
    const update = vi.spyOn(client, 'updateView')
    const get = vi.spyOn(client, 'getPersonalViewConfig').mockResolvedValue({ viewId: 'view_1', config: {}, updatedAt: null })
    const put = vi.spyOn(client, 'putPersonalViewConfig')
    const onSortFilterWriteFailed = vi.fn()
    const grid = useMultitableGrid({
      sheetId: ref('sheet_1'), viewId: ref('view_1'), client,
      isPersonalMode: () => mode === 'personal', onSortFilterWriteFailed,
    })
    await grid.loadViewData()
    grid.syncFromView({ id: 'view_1' })
    grid.addSortRule({ fieldId: 'f1', direction: 'asc' })
    setGridSession('account-b')
    grid.applySortFilter()
    await server.tick()
    expect(update).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(onSortFilterWriteFailed).toHaveBeenCalledTimes(1)
    expect(onSortFilterWriteFailed).toHaveBeenCalledWith('view_1')
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it('refuses a queued grouping write under a changed session', async () => {
    const { grid, server, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    let release!: () => void
    const update = vi.spyOn(client, 'updateView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ view: { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' } })
    }))
    const first = grid.setGroupFields(['f1'])
    const second = grid.setGroupFields(['f2'])
    expect(update).toHaveBeenCalledTimes(1)
    setGridSession('account-b')
    release()
    await Promise.all([first, second])
    expect(update).toHaveBeenCalledTimes(1)
    expect(grid.error.value).toBe(sessionChangedMessage)
    const readCount = server.fetchFn.mock.calls.length
    await server.tick()
    expect(server.fetchFn).toHaveBeenCalledTimes(readCount)
  })

  it('refuses a queued grouping write made before replacing rows under another account', async () => {
    const { grid, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    const view = { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' as const }
    let release!: () => void
    const update = vi.spyOn(client, 'updateView').mockResolvedValue({ view }).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ view })
    }))
    const load = vi.spyOn(client, 'loadView')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = grid.setGroupFields([])
      const second = grid.setGroupFields(['f2'])
      expect(update).toHaveBeenCalledTimes(1)
      setGridSession('account-b')
      const replacing = grid.loadViewData()
      expect(load).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
      await replacing
      expect(load).toHaveBeenCalledTimes(1)
      expect(grid.loading.value).toBe(false)
      release()
      await Promise.all([first, second])
      expect(update).toHaveBeenCalledTimes(1)
      expect(grid.error.value).toBe(sessionChangedMessage)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a queued grouping write when another account owns the rows even after the original account signs in again', async () => {
    const { grid, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    const view = { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' as const }
    let release!: () => void
    const update = vi.spyOn(client, 'updateView').mockResolvedValue({ view }).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ view })
    }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const first = grid.setGroupFields([])
      const second = grid.setGroupFields(['f2'])
      expect(update).toHaveBeenCalledTimes(1)
      setGridSession('account-b')
      vi.spyOn(client, 'loadView').mockResolvedValueOnce({ fields: FIELDS, rows: [otherRow()] })
      const replacing = grid.loadViewData()
      await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
      await replacing
      expect(row(grid)).toEqual(otherRow())
      setGridSession('account-a')
      release()
      await Promise.all([first, second])
      expect(update).toHaveBeenCalledTimes(1)
      expect(grid.error.value).toBe(sessionChangedMessage)
      expect(row(grid)).toEqual(otherRow())
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a queued sort/filter write made before replacing rows under another account', async () => {
    const { grid, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    const view = { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' as const }
    let release!: () => void
    const update = vi.spyOn(client, 'updateView').mockResolvedValue({ view }).mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ view })
    }))
    const load = vi.spyOn(client, 'loadView')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      grid.addSortRule({ fieldId: 'f1', direction: 'asc' })
      grid.applySortFilter()
      grid.addSortRule({ fieldId: 'f2', direction: 'desc' })
      grid.applySortFilter()
      expect(update).toHaveBeenCalledTimes(1)
      setGridSession('account-b')
      const before = grid.rows.value
      const replacing = grid.loadViewData()
      expect(load).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(SORT_FILTER_WRITE_WAIT_MS)
      await replacing
      expect(grid.rows.value).not.toBe(before)
      expect(grid.loading.value).toBe(false)
      expect(update).toHaveBeenCalledTimes(1)
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(update).toHaveBeenCalledTimes(1)
      expect(grid.error.value).toBe(sessionChangedMessage)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses a grouping write on a later page without reloading rows', async () => {
    const { grid, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    grid.page.value = { offset: 1, limit: 1, total: 2, hasMore: false }
    const update = vi.spyOn(client, 'updateView')
    const load = vi.spyOn(client, 'loadView')
    setGridSession('account-b')
    await grid.setGroupFields(['f1'])
    expect(update).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    expect(grid.page.value.offset).toBe(1)
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it('refuses a personal configuration write when the session changes during its read', async () => {
    const server = strictServer([r1()], ['r1'])
    const client = new MultitableApiClient({ fetchFn: server.fetchFn })
    let release!: () => void
    const get = vi.spyOn(client, 'getPersonalViewConfig').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ viewId: 'view_1', config: {}, updatedAt: null })
    }))
    const put = vi.spyOn(client, 'putPersonalViewConfig')
    const grid = useMultitableGrid({ sheetId: ref('sheet_1'), viewId: ref('view_1'), client, isPersonalMode: () => true })
    await grid.loadViewData()
    grid.syncFromView({ id: 'view_1' })
    grid.toggleFieldVisibility('f1')
    expect(get).toHaveBeenCalledTimes(1)
    setGridSession('account-b')
    release()
    await server.tick()
    expect(put).not.toHaveBeenCalled()
    expect(grid.error.value).toBe(sessionChangedMessage)
  })

  it('applies a replacing load identity only when its rows land, using the identity at send time', async () => {
    const { grid, server, client } = await setup([r1()])
    let release!: () => void
    vi.spyOn(client, 'loadView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ fields: FIELDS, rows: [r1()] })
    }))
    setGridSession('account-b')
    const load = grid.loadViewData()
    const refused = grid.patchCell('r1', 'f2', 'pending', 1)
    await server.answerAll()
    expect(await refused).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    release()
    await load
    setGridSession()
    const oldSession = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await oldSession).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    setGridSession('account-b')
    const currentSession = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await currentSession).toBeNull()
    expect(server.sent).toHaveLength(1)
  })

  it.each(['account', 'organization'])('a late full page from before an %s switch cannot expose its records', async change => {
    const { grid, holdNextRead, release } = await setupPagedRows()
    holdNextRead()
    const load = grid.loadViewData()
    if (change === 'account') setGridSession('account-b')
    else localStorage.setItem('tenantId', 'org-b')
    release()
    await load
    expect(grid.rows.value).toEqual([])
    expect(grid.page.value.hasMore).toBe(false)
    expect(grid.loading.value).toBe(false)
    for (const map of [grid.linkSummaries.value, grid.personSummaries.value, grid.attachmentSummaries.value, grid.rowActionOverrides.value]) {
      expect(map).toEqual({})
    }
    await grid.loadViewData()
    expect(grid.rows.value.map(row => row.id)).toEqual(change === 'account' ? ['b1', 'b2'] : ['a1', 'a2'])
  })

  it('drops a page requested by the other account when the original account returns before its answer', async () => {
    const { grid, holdNextRead, release } = await setupPagedRows()
    setGridSession('account-b')
    holdNextRead()
    const load = grid.loadViewData()
    setGridSession('account-a')
    release()
    await load
    expect(grid.rows.value).toEqual([])
    expect(grid.linkSummaries.value).toEqual({})
    expect(await grid.patchCell('b1', 'f1', 'edit', 1)).toMatchObject({ code: 'SESSION_CHANGED' })
    await grid.loadViewData()
    expect(grid.rows.value.map(row => row.id)).toEqual(['a1', 'a2'])
  })

  it('keeps the applied load identity when an older replacing load is superseded', async () => {
    const { grid, server, client } = await setup([r1()])
    const releases: Array<() => void> = []
    vi.spyOn(client, 'loadView').mockImplementation(() => new Promise((resolve) => {
      releases.push(() => resolve({ fields: FIELDS, rows: [r1()] }))
    }))
    setGridSession('account-b')
    const older = grid.loadViewData()
    setGridSession()
    const newer = grid.loadViewData()
    releases[1]()
    await newer
    releases[0]()
    await older
    setGridSession('account-b')
    const refused = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await refused).toMatchObject({ code: 'SESSION_CHANGED' })
    expect(server.sent).toHaveLength(0)
    setGridSession()
    const accepted = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await accepted).toBeNull()
    expect(server.sent).toHaveLength(1)
  })

  it('captures a replacing load identity after waiting for configuration writes', async () => {
    const { grid, server, client } = await setup([r1()])
    grid.syncFromView({ id: 'view_1' })
    let release!: () => void
    vi.spyOn(client, 'updateView').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ view: { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' } })
    }))
    const write = grid.setGroupFields([])
    const load = grid.loadViewData()
    setGridSession('account-b')
    release()
    await Promise.all([write, load])
    const accepted = grid.patchCell('r1', 'f1', 'b', 1)
    await server.answerAll()
    expect(await accepted).toBeNull()
    expect(server.sent).toHaveLength(1)
  })

  it.each(['before retry', 'during reload'] as const)('refuses a conflict retry when the session changes %s', async (when) => {
    const { grid, server, client } = await setup([r1()])
    grid.conflict.value = { recordId: 'r1', fieldId: 'f1', attemptedValue: 'b', message: 'Changed', serverVersion: 2 }
    let release!: () => void
    let configuration = Promise.resolve()
    if (when === 'during reload') {
      grid.syncFromView({ id: 'view_1' })
      vi.spyOn(client, 'updateView').mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ view: { id: 'view_1', sheetId: 'sheet_1', name: 'Grid', type: 'grid' } })
      }))
      configuration = grid.setGroupFields([])
    }
    server.stored.get('r1')!.version = 2
    const load = vi.spyOn(client, 'loadView').mockResolvedValueOnce({ fields: FIELDS, rows: [{ ...r1(), version: 2 }] })
    if (when === 'before retry') setGridSession('account-b')
    const retry = grid.retryConflict()
    if (when === 'during reload') {
      expect(load).not.toHaveBeenCalled()
      setGridSession('account-b')
      release()
      await configuration
    } else expect(load).not.toHaveBeenCalled()
    await server.answerAll()
    expect(await retry).toMatchObject({ code: 'SESSION_CHANGED', message: sessionChangedMessage })
    expect(server.sent).toHaveLength(0)
    expect(grid.error.value).toBe(sessionChangedMessage)
    expect(row(grid).data.f1).toBe('a')
    if (when === 'during reload') {
      expect(load).toHaveBeenCalledTimes(1)
      expect(row(grid).version).toBe(2)
      const currentSessionWrite = grid.patchCell('r1', 'f1', 'current', 2)
      await server.answerAll()
      expect(await currentSessionWrite).toBeNull()
      expect(server.sent).toHaveLength(1)
    }
  })

  it('an undo still waiting for its record\'s turn is not sent once the account changed, and the user is told', async () => {
    const { grid, server, failed, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    const from = server.sent.length
    const undos = [grid.undo(), grid.undo()]
    expect(sentSince(from)).toHaveLength(1)
    setGridSession('account-b')
    await server.answerAll()
    await Promise.all(undos)
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3]])
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'b', f2: 'x' })
    expect(row(grid).data.f1).toBe('b')
    expect(failed.mock.calls).toEqual([[sessionChangedMessage]])
  })

  it('an undo pressed under another account does not run when the first account returns; the one pressed before the switch still does', async () => {
    const { grid, server, failed, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    await edit('r1', 'f3', 'z')
    const from = server.sent.length
    const undos = [grid.undo(), grid.undo()]
    expect(sentSince(from)).toHaveLength(1)
    setGridSession('account-b')
    undos.push(grid.undo())
    setGridSession()
    await server.answerAll()
    await Promise.all(undos)
    expect(sentSince(from)).toEqual([['r1', 'f3', 'k', 4], ['r1', 'f2', 'x', 5]])
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'b', f2: 'x', f3: 'k' })
    // The refused press changed nothing: its step is still the next one.
    expect(grid.historyIndex.value).toBe(0)
    expect(failed.mock.calls).toEqual([[sessionChangedMessage]])
  })

  it('an undo refused by the server does not read the record history under another account, which may see fewer fields', async () => {
    const { grid, server, client, failed, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f1: 'theirs' })
    // What an account that may not see f1 is told, answered once the first account is back.
    let release = () => {}
    const history = vi.spyOn(client, 'listRecordHistory').mockImplementation(() => new Promise((resolve) => {
      release = () => resolve([{ id: 'rev', sheetId: 'sheet_1', recordId: 'r1', version: 3, action: 'update', source: 'rest', actorId: 'u_2', changedFieldIds: [], patch: {}, snapshot: null, createdAt: '' }])
    }))
    const from = server.sent.length
    const undo = grid.undo()
    setGridSession('account-b')
    await server.answerAll()
    setGridSession('account-a')
    release()
    await server.answerAll()
    await undo
    expect(history).not.toHaveBeenCalled()
    expect(sentSince(from)).toHaveLength(1)
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it.each(['the sheet', 'the account'] as const)('an undo whose record history is still being read when %s changes is not sent again', async (what) => {
    const { grid, server, client, failed, sheetId, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f2: 'theirs' })
    let release = () => {}
    vi.spyOn(client, 'listRecordHistory').mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve([{ id: 'rev', sheetId: 'sheet_1', recordId: 'r1', version: 3, action: 'update', source: 'rest', actorId: 'u_2', changedFieldIds: ['f2'], patch: {}, snapshot: null, createdAt: '' }])
    }))
    const from = server.sent.length
    const undo = grid.undo()
    await server.answerAll()
    if (what === 'the sheet') {
      sheetId.value = 'sheet_2'
      await nextTick()
    } else setGridSession('account-b')
    release()
    await server.answerAll()
    await undo
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2]])
    expect(server.stored.get('r1')!.data.f1).toBe('b')
    expect(failed).toHaveBeenCalledTimes(1)
  })
})

describe('undo and redo go out in their record\'s turn, from the version the edit left, and never over someone else\'s save', () => {
  beforeEach(() => {
    useLocale().setLocale('en')
  })

  it('undoes and redoes the last date edited when two records answer in reverse order', async () => {
    const { grid, server, step, sentSince } = await setupHistory(
      ['r1', 'r2'].map(id => ({ id, version: 1, data: { f_due: '2026-10-01' } })),
    )
    const first = grid.patchCell('r1', 'f_due', '2026-10-02', 1)
    const second = grid.patchCell('r2', 'f_due', '2026-10-03', 1)
    server.store()
    await server.answer()
    expect(await second).toBeNull()
    await grid.undo()
    expect(server.sent).toHaveLength(2)
    await server.release()
    expect(await first).toBeNull()

    await step('undo')
    expect(sentSince(2)).toEqual([['r2', 'f_due', '2026-10-01', 2]])
    expect(server.stored.get('r1')!.data.f_due).toBe('2026-10-02')
    expect(server.stored.get('r2')!.data.f_due).toBe('2026-10-01')
    await step('redo')
    expect(sentSince(3)).toEqual([['r2', 'f_due', '2026-10-03', 3]])
    expect(server.stored.get('r2')!.data.f_due).toBe('2026-10-03')
  })

  it.each([false, true])('replays three records in edit order after reversed responses (middle rejected: %s)', async (rejectMiddle) => {
    const ids = ['r1', 'r2', 'r3']
    const { grid, server, step } = await setupHistory(
      ids.map(id => ({ id, version: 1, data: { f1: 'old' } })),
      { reject: change => rejectMiddle && change.recordId === 'r2' },
    )
    const writes = ids.map(id => grid.patchCell(id, 'f1', 'new', 1))
    server.store()
    server.store()
    await server.answer()
    await server.release(1)
    await server.release()
    await Promise.all(writes)

    const saved = rejectMiddle ? ['r1', 'r3'] : ids
    expect(grid.editHistory.value.map(edit => edit.recordId)).toEqual(saved)
    for (const _id of saved) await step('undo')
    expect(server.sent.slice(3).map(change => change.recordId)).toEqual([...saved].reverse())
    expect(grid.canUndo.value).toBe(false)
    for (const _id of saved) await step('redo')
    expect(server.sent.slice(3 + saved.length).map(change => change.recordId)).toEqual(saved)
    expect(grid.canRedo.value).toBe(false)
    expect(server.stored.get('r2')!.data.f1).toBe(rejectMiddle ? 'old' : 'new')
  })

  it('branches only on success after undo and puts a replaced edit at its newest position across records', async () => {
    const { grid, server, edit, step } = await setupHistory(undefined, { reject: change => change.value === 'bad' })
    await edit('r1', 'f3', 'discarded')
    await step('undo')
    const rejected = grid.patchCell('r2', 'f1', 'bad', 7)
    await server.answer()
    expect(await rejected).toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(grid.canRedo.value).toBe(true)
    const version = row(grid).version
    void grid.patchCell('r1', 'f1', 'b', version)
    const replaced = grid.patchCell('r1', 'f2', 'y', version)
    void grid.patchCell('r2', 'f1', 'next', 7)
    void grid.patchCell('r1', 'f2', 'z', version)
    void grid.patchCell('r2', 'f2', 'last', 7)
    server.store()
    await server.answerAll()
    await server.release()
    await server.answerAll()
    expect(await replaced).toBe(CELL_WRITE_SUPERSEDED)
    expect(grid.editHistory.value.map(entry => entry.newValue)).toEqual(['b', 'next', 'z', 'last'])
    expect(grid.canRedo.value).toBe(false)
    await step('undo')
    await step('undo')
    expect(server.stored.get('r2')!.data.f2).toBe('')
    expect(server.stored.get('r1')!.data.f2).toBe('x')
  })

  it('keeps single edits in order around a partially successful bulk patch outside the undo history', async () => {
    const { grid, server, step } = await setupHistory([r1(), r2(), ...['r3', 'r4'].map(id => ({ id, version: 1, data: {} }))])
    void grid.patchCell('r1', 'f1', 'b', 1)
    const batch = grid.bulkPatch({ recordIds: ['r3', 'r4'], fieldId: 'f1', value: 'bulk' })
    void grid.patchCell('r2', 'f1', 'last', 7)
    server.store()
    await server.answer(json({ ok: true, data: {
      updated: [{ recordId: 'r3', version: 2 }], failed: [{ recordId: 'r4', code: 'VERSION_CONFLICT' }],
    } }))
    await server.answer()
    await server.release()
    expect(await batch).toEqual({ updated: ['r3'], failed: [{ recordId: 'r4', reason: 'VERSION_CONFLICT' }] })
    await step('undo')
    await step('undo')
    expect(server.sent.slice(3).map(change => change.recordId)).toEqual(['r2', 'r1'])
    expect(grid.canUndo.value).toBe(false)
  })

  it('a late bulk fill response clears only edits made before the fill', async () => {
    const { grid, server, edit, step } = await setupHistory()
    await edit('r2', 'f1', 'before')
    const batch = grid.patchBulkChanges([
      { recordId: 'r1', fieldId: 'f1', value: 'bulk', expectedVersion: 1 },
      { recordId: 'r1', fieldId: 'f2', value: 'fill', expectedVersion: 1 },
    ])
    server.store()
    await edit('r2', 'f1', 'after')
    await edit('r2', 'f1', 'last')
    await step('undo')
    expect(server.stored.get('r2')!.data.f1).toBe('after')
    await server.release()
    expect((await batch).updated).toEqual(['r1'])
    expect(grid.editHistory.value.map(entry => entry.newValue)).toEqual(['after', 'last'])
    expect(grid.canRedo.value).toBe(true)
    await step('redo')
    await step('undo')
    await step('undo')
    expect(server.stored.get('r2')!.data.f1).toBe('before')
    expect(grid.canUndo.value).toBe(false)
  })

  it.each(['undo', 'redo'] as const)('%s of a cell someone else saved since is refused: their value stays on the server and on the page, the user is told, and the other steps still run', async (action) => {
    const { grid, server, failed, edit, step, merge, sentSince } = await setupHistory()
    await edit('r2', 'f1', 'mine too')
    await edit('r1', 'f1', 'b')
    if (action === 'redo') await step('undo')
    server.other('r1', { f1: 'theirs' })
    merge('r1')
    const from = server.sent.length
    await step(action)
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
    expect(row(grid)).toMatchObject({ version: server.stored.get('r1')!.version, data: { f1: 'theirs' } })
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
    // The step left the history; the edit of the other record is still undone.
    expect(grid.canRedo.value).toBe(false)
    await step('undo')
    expect(sentSince(from).at(-1)).toEqual(['r2', 'f1', 'other', 8])
    expect(server.stored.get('r2')!.data.f1).toBe('other')
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['that reached the page', true],
    ['the page does not show yet', false],
  ] as const)('a save of another field by someone else %s does not stop undo or redo, and the row ends with what the server holds', async (_name, merged) => {
    const { grid, server, failed, edit, step, merge } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f2: 'theirs' })
    if (merged) merge('r1')
    await step('undo')
    expect(server.stored.get('r1')).toMatchObject({ version: 4, data: { f1: 'a', f2: 'theirs' } })
    expect(row(grid)).toMatchObject({ version: 4, data: { f1: 'a', f2: 'theirs' } })
    await step('redo')
    expect(server.stored.get('r1')).toMatchObject({ version: 5, data: { f1: 'b', f2: 'theirs' } })
    expect(row(grid)).toMatchObject({ version: 5, data: { f1: 'b', f2: 'theirs' } })
    expect(failed).not.toHaveBeenCalled()
  })

  it('the own saves made after someone else\'s are not taken for theirs: every step of the record is still undone and redone', async () => {
    const { server, failed, edit, step, merge } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f2: 'theirs' })
    merge('r1')
    await edit('r1', 'f1', 'c')
    await step('undo')
    await step('undo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'a', f2: 'theirs' })
    await step('redo')
    await step('redo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'c', f2: 'theirs' })
    expect(failed).not.toHaveBeenCalled()
  })

  it.each([
    ['a version its history does not list (a lock, for one)', (server: ReturnType<typeof strictServer>) => {
      server.stored.get('r1')!.version += 1
    }],
    ['a history that cannot be read', (server: ReturnType<typeof strictServer>, client: MultitableApiClient) => {
      server.other('r1', { f2: 'theirs' })
      vi.spyOn(client, 'listRecordHistory').mockRejectedValueOnce(new Error('Forbidden'))
    }],
  ] as const)('a record that moved on with %s: the step is refused, not guessed', async (_name, move) => {
    const { grid, server, client, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    move(server, client)
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2]])
    expect(server.stored.get('r1')!.data.f1).toBe('b')
    expect(row(grid)).toMatchObject({ version: 3, data: { f1: 'b' } })
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
    expect(grid.canUndo.value).toBe(false)
  })

  it('someone else saves again while the record\'s history is read: the step is refused, not sent a third time', async () => {
    const { grid, server, client, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f2: 'theirs' })
    vi.spyOn(client, 'listRecordHistory').mockImplementationOnce(async (...args) => {
      const listed = await MultitableApiClient.prototype.listRecordHistory.apply(client, args)
      server.other('r1', { f3: 'theirs too' })
      return listed
    })
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2], ['r1', 'f1', 'a', 3]])
    const held = { version: 4, data: { f1: 'b', f2: 'theirs', f3: 'theirs too' } }
    expect(server.stored.get('r1')).toMatchObject(held)
    expect(row(grid)).toMatchObject(held)
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
    expect(grid.canUndo.value).toBe(false)
  })

  it('a single user: edits of several cells and records are all undone and all redone, pressed faster than the server answers, with the echo of every own write merged as it is stored; nothing is refused or sent twice', async () => {
    const { grid, server, failed, edit, merge } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    await edit('r2', 'f1', 'mine')
    await edit('r1', 'f1', 'c')
    const echo = () => {
      merge('r1')
      merge('r2')
    }
    const press = async (action: 'undo' | 'redo') => {
      echo()
      const steps = [grid[action](), grid[action](), grid[action](), grid[action]()]
      for (const _step of steps) {
        await server.answer()
        echo()
      }
      await Promise.all(steps)
    }
    await press('undo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'a', f2: 'x' })
    expect(server.stored.get('r2')!.data.f1).toBe('other')
    expect(grid.canUndo.value).toBe(false)
    await press('redo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'c', f2: 'y' })
    expect(server.stored.get('r2')!.data.f1).toBe('mine')
    expect(grid.canRedo.value).toBe(false)
    for (const id of ['r1', 'r2']) expect(row(grid, id)).toMatchObject(server.stored.get(id)!)
    expect(server.sent).toHaveLength(12)
    expect(failed).not.toHaveBeenCalled()
  })

  it('saves of a cell rolled back by a conflict leave the value someone else stored, loaded meanwhile, on the page; undo does not put an older one over it', async () => {
    const { grid, server, failed, edit, step } = await setupHistory()
    await edit('r1', 'f1', 'b')
    const sent = grid.patchCell('r1', 'f1', 'c', 2)
    const waiting = grid.patchCell('r1', 'f1', 'd', 2)
    server.other('r1', { f1: 'theirs' })
    await grid.loadViewData(0)
    await server.answerAll()
    expect(await sent).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(await waiting).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(row(grid)).toMatchObject({ version: 3, data: { f1: 'theirs' } })
    await step('undo')
    expect(server.stored.get('r1')).toMatchObject({ version: 3, data: { f1: 'theirs' } })
    expect(row(grid)).toMatchObject({ version: 3, data: { f1: 'theirs' } })
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
  })

  it('a rejected save does not hand the value before it to an edit made on a value loaded since: that edit is undone to the loaded value', async () => {
    const { grid, server, failed, step } = await setupHistory()
    const rejected = grid.patchCell('r1', 'f1', 'b', 1)
    server.other('r1', { f1: 'theirs' })
    await grid.loadViewData(0)
    const made = grid.patchCell('r1', 'f1', 'c', row(grid).version)
    await server.answerAll()
    expect(await rejected).toMatchObject({ code: 'VERSION_CONFLICT' })
    expect(await made).toBeNull()
    expect(grid.editHistory.value.map((entry) => [entry.oldValue, entry.newValue])).toEqual([['theirs', 'c']])
    await step('undo')
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
    expect(row(grid).data.f1).toBe('theirs')
    expect(failed).not.toHaveBeenCalled()
  })

  it('each undo reverts the edit it was pressed for, also when an edit of another record is saved before its turn', async () => {
    const { grid, server, failed, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    const from = server.sent.length
    const undos = [grid.undo(), grid.undo()]
    // The second waits for the first: one request is out.
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3]])
    server.store()
    const later = grid.patchCell('r2', 'f1', 'mine', 7)
    await server.answer()
    expect(await later).toBeNull()
    await server.release()
    await server.answerAll()
    await Promise.all(undos)
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3], ['r2', 'f1', 'mine', 7], ['r1', 'f1', 'a', 4]])
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'a', f2: 'x' })
    expect(server.stored.get('r2')!.data.f1).toBe('mine')
    expect(grid.editHistory.value.map((entry) => [entry.recordId, entry.newValue])).toEqual([['r2', 'mine']])
    expect(failed).not.toHaveBeenCalled()
  })

  it('a save made while an undo of its record is out waits for it and goes with the version it returned: no conflict for a single user', async () => {
    const { grid, server, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    const from = server.sent.length
    const undo = grid.undo()
    const save = grid.patchCell('r1', 'f1', 'c', row(grid).version)
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2]])
    await server.answerAll()
    await undo
    expect(await save).toBeNull()
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2], ['r1', 'f1', 'c', 3]])
    expect(grid.conflict.value).toBeNull()
    expect(server.stored.get('r1')).toMatchObject({ version: 4, data: { f1: 'c' } })
    // The save was made on the undone value, and is undone to it.
    expect(grid.editHistory.value.map((entry) => [entry.oldValue, entry.newValue])).toEqual([['a', 'c']])
    await step('undo')
    expect(server.stored.get('r1')!.data.f1).toBe('a')
    expect(failed).not.toHaveBeenCalled()
  })

  it('a read of the record from before two undos that lands between their answers: the row ends with the data of the version it takes', async () => {
    const { grid, server, failed, edit, step } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    const read = { id: 'r1', version: 3, data: { ...server.stored.get('r1')!.data } }
    const undos = [grid.undo(), grid.undo()]
    await server.answer()
    grid.mergeRemoteRecord(read)
    await server.answerAll()
    await Promise.all(undos)
    expect(server.stored.get('r1')).toMatchObject({ version: 5, data: { f1: 'a', f2: 'x' } })
    expect(row(grid)).toMatchObject({ version: 5, data: { f1: 'a', f2: 'x' } })
    // So the next edit of the second cell is undone to what the cell holds.
    await edit('r1', 'f2', 'w')
    await step('undo')
    expect(server.stored.get('r1')!.data.f2).toBe('x')
    expect(failed).not.toHaveBeenCalled()
  })

  it.each([
    ['a text cell', 'f2', 'filled', null],
    ['a select cell (the server takes only text for it)', 'f_state', 'open', ''],
    ['a manual row cell (its route refuses a save that names no value)', 'f2', 'filled', null],
  ] as const)('undo of the first fill of %s sends an explicit empty value, and the cell is empty again', async (name, fieldId, value, empty) => {
    const { server, failed, manualCells, edit, step, sentSince } = await setupHistory([{ id: 'r1', version: 1, data: { f1: 'a' } }], {
      reject: (change) => change.fieldId === 'f_state' && typeof change.value !== 'string',
    })
    if (name.startsWith('a manual row')) manualCells.value = [`r1:${fieldId}`]
    await edit('r1', fieldId, value)
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([['r1', fieldId, empty, 2]])
    expect(server.stored.get('r1')).toMatchObject({ version: 3, data: { [fieldId]: empty } })
    await step('redo')
    expect(server.stored.get('r1')).toMatchObject({ version: 4, data: { [fieldId]: value } })
    expect(failed).not.toHaveBeenCalled()
  })

  it('a save of a record that is not on the page is undone to the value the caller\'s copy held; without one it stays out of the history', async () => {
    const { grid, server, failed, step, sentSince } = await setupHistory([r1(), r2()], { pageIds: ['r2'] })
    const save = grid.patchCell('r1', 'f1', 'b', 1, { chainVersion: false, previousValue: 'a' })
    await server.answerAll()
    expect(await save).toBeNull()
    expect(grid.editHistory.value.map((entry) => [entry.oldValue, entry.newValue])).toEqual([['a', 'b']])
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([['r1', 'f1', 'a', 2]])
    expect(server.stored.get('r1')).toMatchObject({ version: 3, data: { f1: 'a' } })
    const blind = grid.patchCell('r1', 'f2', 'y', 3, { chainVersion: false })
    await server.answerAll()
    expect(await blind).toBeNull()
    expect(grid.canUndo.value).toBe(false)
    expect(failed).not.toHaveBeenCalled()
  })

  it.each(['a save', 'an undo'] as const)('the late answer of %s leaves a row loaded since alone: its version, its value and its link chips', async (what) => {
    const { grid, server, failed, edit } = await setupHistory()
    grid.linkSummaries.value = { r1: { f_link: [summary('p_a')] } }
    if (what === 'an undo') await edit('r1', 'f_link', ['p_b'], { nextLinkSummaries: [summary('p_b')] })
    const late = what === 'an undo'
      ? grid.undo()
      : grid.patchCell('r1', 'f_link', ['p_b'], 1, { nextLinkSummaries: [summary('p_b')] })
    server.store()
    server.other('r1', { f_link: ['p_c'] })
    const theirs = server.stored.get('r1')!
    grid.mergeRemoteRecord({ id: 'r1', version: theirs.version, data: { ...theirs.data } }, { linkSummaries: { f_link: [summary('p_c')] } })
    await server.release()
    await late
    expect(row(grid)).toMatchObject({ version: theirs.version, data: { f_link: ['p_c'] } })
    expect(grid.linkSummaries.value.r1.f_link).toEqual([summary('p_c')])
    expect(failed).not.toHaveBeenCalled()
  })

  it('an undo of a manual row cell whose route is gone is refused out loud, never sent to the ordinary route, and takes the cell\'s other steps with it', async () => {
    const { grid, server, failed, manualCells, edit, step, sentSince } = await setupHistory()
    manualCells.value = ['r1:f1']
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f1', 'c')
    const from = server.sent.length
    manualCells.value = []
    await step('undo')
    expect(failed.mock.calls).toEqual([[REPLAY_NOT_DONE]])
    // With the route back, the older step would put the first value over the last.
    manualCells.value = ['r1:f1']
    await step('undo')
    expect(sentSince(from)).toEqual([])
    expect(server.stored.get('r1')!.data.f1).toBe('c')
    expect(row(grid).data.f1).toBe('c')
    expect(grid.canUndo.value).toBe(false)
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['reloaded with it', true],
    ['not on the page yet', false],
  ] as const)('a value the server cleaned up when storing it is still undone and redone after someone else saved another cell (%s)', async (_name, reloaded) => {
    const { grid, server, failed, edit, step } = await setupHistory(undefined, {
      normalize: (value) => typeof value === 'string' ? value.trim() : value,
    })
    await edit('r1', 'f3', ' CODE ')
    server.other('r1', { f2: 'theirs' })
    if (reloaded) await grid.loadViewData(0)
    await step('undo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f3: 'k', f2: 'theirs' })
    await step('redo')
    expect(server.stored.get('r1')!.data).toMatchObject({ f3: 'CODE', f2: 'theirs' })
    expect(row(grid)).toMatchObject({ version: 5, data: { f2: 'theirs' } })
    expect(failed).not.toHaveBeenCalled()
  })

  it('an undo still waiting when the sheet changes is never sent: one request before the move, the same one after it', async () => {
    const { grid, server, failed, sheetId, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    const from = server.sent.length
    const undos = [grid.undo(), grid.undo()]
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3]])
    sheetId.value = 'sheet_2'
    await nextTick()
    await server.answerAll()
    await Promise.all(undos)
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3]])
    expect(server.stored.get('r1')!.data).toMatchObject({ f1: 'b', f2: 'x' })
    expect(grid.canUndo.value).toBe(false)
    expect(failed.mock.calls).toEqual([[REPLAY_NOT_DONE]])
  })

  it('an undo that fails after an edit of another record was saved: the cell shows what it held, the user is told, and the newer edit is the next undone', async () => {
    const { grid, server, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    const from = server.sent.length
    const undo = grid.undo()
    const later = grid.patchCell('r2', 'f1', 'mine', 7)
    await server.answer(json({ ok: false, error: { code: 'BAD_GATEWAY', message: 'Request failed' } }, 502))
    await undo
    await server.answerAll()
    expect(await later).toBeNull()
    expect(failed.mock.calls).toEqual([[REPLAY_NOT_DONE]])
    expect(row(grid)).toMatchObject({ version: 2, data: { f1: 'b' } })
    expect(grid.editHistory.value.map((entry) => [entry.recordId, entry.newValue])).toEqual([['r2', 'mine']])
    await step('undo')
    expect(sentSince(from).at(-1)).toEqual(['r2', 'f1', 'other', 8])
    expect(server.stored.get('r2')!.data.f1).toBe('other')
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the row then shows what the server holds', true],
    ['when the record cannot be read again, the row shows what it held before the presses, at its old version', false],
  ] as const)('a refused undo stops the undo of the same cell that waits behind it; %s', async (_name, reloaded) => {
    const { grid, server, client, failed, edit, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f1', 'c')
    server.other('r1', { f1: 'theirs' })
    if (!reloaded) vi.spyOn(client, 'getRecord').mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const from = server.sent.length
    const undos = [grid.undo(), grid.undo()]
    await server.answerAll()
    await Promise.all(undos)
    expect(sentSince(from)).toEqual([['r1', 'f1', 'b', 3]])
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
    expect(row(grid)).toMatchObject(reloaded ? { version: 4, data: { f1: 'theirs' } } : { version: 3, data: { f1: 'c' } })
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
    expect(grid.canUndo.value).toBe(false)
    expect(grid.canRedo.value).toBe(false)
  })

  it('an undo of a record that left the page is still sent from the version its edit left, never without one', async () => {
    const { grid, server, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    await edit('r1', 'f2', 'y')
    grid.rows.value = grid.rows.value.filter((record) => record.id !== 'r1')
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([['r1', 'f2', 'x', 3]])
    expect(server.stored.get('r1')).toMatchObject({ version: 4, data: { f1: 'b', f2: 'x' } })
    server.other('r1', { f1: 'theirs' })
    await step('undo')
    expect(server.stored.get('r1')!.data.f1).toBe('theirs')
    expect(failed.mock.calls).toEqual([[REPLAY_CHANGED]])
  })

  it('a step whose entry holds no version is refused: nothing is sent that the server would not check', async () => {
    const { grid, server, failed } = await setupHistory()
    grid.editHistory.value = [{ recordId: 'r1', fieldId: 'f1', oldValue: 'old', newValue: 'a', version: Number.NaN }]
    grid.historyIndex.value = 0
    await grid.undo()
    expect(server.sent).toEqual([])
    expect(row(grid).data.f1).toBe('a')
    expect(failed.mock.calls).toEqual([[REPLAY_NOT_DONE]])
    expect(grid.canUndo.value).toBe(false)
  })

  it('a refusal is told in the language of the page', async () => {
    useLocale().setLocale('zh-CN')
    const { server, failed, edit, step } = await setupHistory()
    await edit('r1', 'f1', 'b')
    server.other('r1', { f1: 'theirs' })
    await step('undo')
    expect(failed.mock.calls).toEqual([['这条记录在您编辑之后又有改动。为避免覆盖较新的内容，这一步没有执行，并已从撤销记录中移除。']])
  })

  it.each(['undo', 'redo'] as const)('%s the server never answered is reported, and the cell shows what it held', async (action) => {
    const { grid, server, failed, edit, step } = await setupHistory()
    await edit('r1', 'f1', 'b')
    if (action === 'redo') await step('undo')
    const shown = row(grid).data.f1
    server.fetchFn.mockImplementationOnce(() => Promise.reject(new TypeError('Failed to fetch')))
    await grid[action]()
    expect(failed.mock.calls).toEqual([[REPLAY_NOT_DONE]])
    expect(row(grid).data.f1).toBe(shown)
    expect(grid.canUndo.value).toBe(false)
    expect(grid.canRedo.value).toBe(false)
  })

  it('a step of a row the user may no longer edit is refused and the user is told; the step stays for later', async () => {
    const { grid, server, failed, edit, step, sentSince } = await setupHistory()
    await edit('r1', 'f1', 'b')
    grid.rowActionOverrides.value = { r1: { canEdit: false, canDelete: false, canComment: true } }
    const from = server.sent.length
    await step('undo')
    expect(sentSince(from)).toEqual([])
    expect(failed.mock.calls).toEqual([['Record editing is not allowed for this row.']])
    expect(row(grid).data.f1).toBe('b')
    expect(grid.canUndo.value).toBe(true)
  })
})
