import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MultitableField } from '../../src/multitable/field-codecs'
import { deriveFieldPermissions } from '../../src/multitable/permission-derivation'
import { loadDeniedRecordIds, loadFieldPermissionScopeMap, type QueryFn } from '../../src/multitable/permission-service'
import {
  bindHistoryFields, blankHistoryFields, fillHistoryRequest, historyCandidates, historyCandidatesByRecord, historyFieldIds, historyMatch,
  type HistorySource,
} from '../../src/services/stock-preparation-fill-history'
import { runFillHistoryPreview } from '../../src/services/stock-preparation-fill-history-preview'

const ids = historyFieldIds('example:integration-core', 'plm_stock_preparation_main')
const row = { recordId: 'self', version: 3, data: {
  [ids.projectNo]: 'A', [ids.componentSpec]: 'S', [ids.leadTimeDays]: 0, [ids.notes]: 'keep', [ids.materialType]: '',
} }
const source = (id: string, values: HistorySource['values']): HistorySource =>
  ({ id, projectNo: 'A', updatedAt: '2026-04-05T12:00:00.000Z', spec: 'M', values })

describe('previous stock preparation entries', () => {
  it('only accepts one to 200 distinct IDs and server-selected fields', () => {
    const recordIds = Array.from({ length: 200 }, (_, i) => String(i))
    expect(fillHistoryRequest.safeParse({ recordIds }).success).toBe(true)
    for (const selection of [[], ['x', 'x'], [' '], ['a\0b'], [...recordIds, '201']]) {
      expect(fillHistoryRequest.safeParse({ recordIds: selection }).success).toBe(false)
    }
    expect(fillHistoryRequest.safeParse({ recordIds, fieldIds: ['demandDate'] }).success).toBe(false)
  })

  it('uses trimmed material codes before drawing numbers, preserving type, case and interior spaces', () => {
    const data = { [ids.componentCode]: ' \tP  1 ', [ids.ext_materialCode]: '　p 1　' }
    expect(historyMatch(ids, data)).toEqual({ material: 'm:p 1', drawing: 'd:P  1' })
    expect(historyMatch(ids, { ...data, [ids.ext_materialCode]: '  ' })).toEqual({ material: null, drawing: 'd:P  1' })
    expect(historyMatch(ids, { [ids.ext_materialCode]: 'p 1' })).toEqual({ material: 'm:p 1', drawing: null })
    expect(historyMatch(ids, { [ids.componentCode]: 'p 1' })).toEqual({ material: null, drawing: 'd:p 1' })
    expect(historyMatch(ids, { ...data, [ids.ext_materialCode]: 123 })).toBeNull()
    expect(historyMatch(ids, { [ids.componentCode]: 123 })).toBeNull()
    expect(historyMatch(ids, { [ids.componentName]: 'Plate', [ids.componentSpec]: 'L' })).toBeNull()
    expect(historyMatch(ids, {})).toBeNull()
  })

  it('batches 200 rows into one material lookup and one drawing lookup for just the unresolved rows', async () => {
    const targets = Array.from({ length: 200 }, (_, i) => ({
      ...row, recordId: String(i),
      match: { material: i < 2 ? 'm:shared' : 'm:absent', drawing: i === 1 ? 'd:skip' : 'd:fallback' },
    }))
    const calls: string[][] = []
    const result = await historyCandidatesByRecord(targets, ids, new Map(), async keys => {
      calls.push(keys)
      return keys.includes('m:shared')
        ? new Map([['m:shared', [source('0', { notes: 'material' })]]])
        : new Map([['d:fallback', [source('older', { notes: 'drawing' })]]])
    })
    expect(calls).toEqual([['m:shared', 'm:absent'], ['d:fallback']])
    expect(result.get('0')?.[0].values[ids.notes]).toBe('drawing')
    expect(result.get('1')?.[0].values[ids.notes]).toBe('material')
    expect(result.get('199')?.[0].values[ids.notes]).toBe('drawing')
    expect(result.size).toBe(200)
  })

  it('fails closed for hidden identity, omits hidden or retyped cells and applies the human write lock', () => {
    const field = (id: string, type: MultitableField['type'], ownership = 'plm_system'): MultitableField =>
      ({ id, name: 'Same name', type, property: { stockPreparation: { ownership } } })
    const meta = [
      field(ids.projectNo, 'string'), field(ids.active, 'boolean'), field(ids.componentCode, 'string'),
      field(ids.componentName, 'formula'), field(ids.componentSpec, 'string'), field(ids.leadTimeDays, 'number', 'human_preserved'),
      field(ids.notes, 'string', 'human_preserved'), field(ids.materialType, 'formula', 'human_preserved'),
      { ...field(ids.blankType, 'select', 'human_preserved'), property: {
        stockPreparation: { ownership: 'human_preserved' }, humanWriteLock: 'plm_system',
      } },
    ]
    const allowed = new Set(meta.map(f => f.id))
    allowed.delete(ids.notes)
    const permissions = deriveFieldPermissions(meta, { canEditRecord: true, canCreateRecord: false })
    const target = bindHistoryFields(ids, meta, allowed, permissions)!
    expect(target.componentName).toBeUndefined()
    expect(target.componentSpec).toBe(ids.componentSpec)
    expect(target.leadTimeDays).toBe(ids.leadTimeDays)
    expect([target.notes, target.materialType, target.blankType]).toEqual([undefined, undefined, undefined])
    expect(bindHistoryFields(ids, meta, allowed)?.blankType).toBe(ids.blankType)
    allowed.delete(ids.componentCode)
    expect(bindHistoryFields(ids, meta, allowed)).toBeNull()
    allowed.add(ids.componentCode)
    meta.push({ ...field(ids.ext_materialCode, 'string'), property: {
      stockPreparation: { ownership: 'plm_system', extension: true, packId: 'example', packVersion: 1 },
    } })
    expect(bindHistoryFields(ids, meta, allowed)).toBeNull()
    allowed.add(ids.ext_materialCode)
    expect(bindHistoryFields(ids, meta, allowed)?.ext_materialCode).toBe(ids.ext_materialCode)
  })

  it('offers just empty destination cells, retains zero and excludes invalid options without adding them', () => {
    expect(blankHistoryFields(ids, row.data)).toEqual([ids.materialType, ids.blankType, ids.makeOrBuy])
    const choices = new Map([[ids.materialType, ['metal']]])
    const data = { leadTimeDays: 0, materialType: 'metal', blankType: 'retired', notes: 'entry', demandDate: '2026-01-01' }
    expect(historyCandidates(row, ids, choices, [source('other', data)])).toEqual([{
      projectNo: 'A', sameProject: true, specDiffers: true, updatedAt: '2026-04-05T12:00:00.000Z',
      componentSpec: 'M',
      values: { [ids.materialType]: 'metal', [ids.leadTimeDays]: 0, [ids.notes]: 'entry' },
      missingOptionFieldIds: [ids.blankType],
    }])
    expect(choices.size).toBe(1)
  })

  it('keeps part descriptions out of matching, fillable values and blank field ids', () => {
    const entry = { ...source('other', { notes: 'entry' }), name: 'Plate', spec: ' S ' }
    expect(historyCandidates(row, ids, new Map(), [{ ...entry, values: {} }])).toEqual([])
    const [candidate] = historyCandidates(row, ids, new Map(), [entry])
    expect(candidate).toMatchObject({ componentName: 'Plate', componentSpec: 'S', specDiffers: false })
    expect(candidate.values).toEqual({ [ids.notes]: 'entry' })
    expect(blankHistoryFields(ids, {})).toEqual([ids.materialType, ids.blankType, ids.makeOrBuy, ids.leadTimeDays, ids.notes])
    const hidden = { ...ids, componentName: undefined, componentSpec: undefined }
    const [masked] = historyCandidates(row, hidden, new Map(), [entry])
    expect(masked).not.toHaveProperty('componentName')
    expect(masked).not.toHaveProperty('componentSpec')
    expect(masked.specDiffers).toBe(false)
  })

  it('skips invalid lead times before taking three and keeps other valid cells in the same entry', () => {
    const invalid = [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '0', true]
    const candidates = historyCandidates(row, ids, new Map(), [
      ...invalid.map((leadTimeDays, index) => source(String(index), { leadTimeDays })),
      source('mixed', { leadTimeDays: -2, notes: 'usable' }),
      source('zero', { leadTimeDays: 0 }),
      source('max', { leadTimeDays: Number.MAX_SAFE_INTEGER }),
      source('older', { leadTimeDays: 1 }),
    ])
    expect(candidates.map(candidate => candidate.values)).toEqual([
      { [ids.notes]: 'usable' },
      { [ids.leadTimeDays]: 0 },
      { [ids.leadTimeDays]: Number.MAX_SAFE_INTEGER },
    ])
  })

  it('keeps the first three in stable source order after dropping self, blank and malformed entries', () => {
    const history = [
      source('self', { notes: 'own' }), source('empty', { notes: '  ' }), source('invalid', { notes: {}, leadTimeDays: false }),
      ...['a', 'b', 'c', 'd'].map(key => ({ ...source(key, { notes: key }), projectNo: 'B', spec: undefined })),
    ]
    const result = historyCandidates(row, ids, new Map(), history)
    expect(result.map(candidate => candidate.values[ids.notes])).toEqual(['a', 'b', 'c'])
    expect(result.every(c => !c.sameProject && !c.specDiffers)).toBe(true)
  })
})

describe('fill history preview limits', () => {
  type Transaction = Parameters<typeof runFillHistoryPreview>[1]
  const timeout = {
    status: 503, code: 'HISTORY_TIMEOUT', message: '读取历史填写超时，请稍后重试',
  }
  const busy = { status: 429, code: 'HISTORY_BUSY', message: '正在读取历史填写，请稍后重试' }
  const empty = () => ({ rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] })
  const transaction: Transaction = work => work({ query: async () => empty() })

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('rejects a second request by the same actor and a third actor before borrowing, then admits retries', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let checkouts = 0
    const blocked: Transaction = async work => {
      checkouts++
      await held
      return transaction(work)
    }
    const start = (actor: string) => runFillHistoryPreview(actor, blocked, async () => actor)
    const first = start('one')
    try {
      await expect(start('one')).rejects.toMatchObject(busy)
      expect(checkouts).toBe(1)
      const second = start('two')
      await expect(start('three')).rejects.toMatchObject(busy)
      expect(checkouts).toBe(2)
      release()
      expect(await Promise.all([first, second])).toEqual(['one', 'two'])
    } finally { release() }
    await expect(start('one')).resolves.toBe('one')
    await expect(start('three')).resolves.toBe('three')
  })

  it('charges checkout and parallel permission reads against the same deadline, never returning partial results', async () => {
    const statements: string[] = []
    const slow: Transaction = work => {
      vi.advanceTimersByTime(1000)
      return work({ query: async sql => {
        statements.push(sql)
        if (sql.startsWith('SELECT')) vi.advanceTimersByTime(3500)
        return empty()
      } })
    }
    await expect(runFillHistoryPreview('one', slow, async query => {
      await Promise.all([query('SELECT 1'), query('SELECT 2'), query('SELECT 3')])
      return ['incomplete']
    })).rejects.toMatchObject(timeout)
    expect(statements).toEqual([
      'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
      'SET LOCAL statement_timeout = 7000', 'SELECT 1',
      'SET LOCAL statement_timeout = 3500', 'SELECT 2',
    ])
    await vi.advanceTimersByTimeAsync(0) // the transaction hands its connection back
    await expect(runFillHistoryPreview('one', transaction, async () => 'retry')).resolves.toBe('retry')
  })

  it('rejects an overdue checkout and never reads on the late connection', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const read = vi.fn(async () => 'late')
    const pending = runFillHistoryPreview('one', async work => {
      await held
      return transaction(work)
    }, read)
    const failed = expect(pending).rejects.toMatchObject(timeout)
    vi.advanceTimersByTime(8000)
    await failed
    // The slot stays taken until the late connection is back in the pool.
    await expect(runFillHistoryPreview('one', transaction, async () => 'early')).rejects.toMatchObject(busy)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(read).not.toHaveBeenCalled()
    await expect(runFillHistoryPreview('one', transaction, async () => 'retry')).resolves.toBe('retry')
  })

  it('preserves a statement timeout through a fail-closed permission check and frees the slot on all errors', async () => {
    const cancelled: Transaction = work => work({ query: async sql => {
      if (sql === 'SELECT 1') throw Object.assign(new Error('private detail'), { code: '57014' })
      return empty()
    } })
    await expect(runFillHistoryPreview('one', cancelled, async query => {
      try { await query('SELECT 1') } catch { throw new Error('denied') }
    })).rejects.toMatchObject(timeout)
    await expect(runFillHistoryPreview('one', transaction, async () => { throw new Error('denied') }))
      .rejects.toThrow('denied')
    await expect(runFillHistoryPreview('one', transaction, async () => 'retry')).resolves.toBe('retry')
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('batched permission loading', () => {
  it('checks both grants and per-sheet rules for a bounded selection across hundreds of sheets', async () => {
    const sheets = Array.from({ length: 400 }, (_, i) => 'sheet-' + i)
    const ids = ['denied', 'conditional', 'missing-field', 'visible']
    const calls: string[] = []
    const query: QueryFn = async (sql, params) => {
      calls.push(sql)
      if (sql.includes('base_id = $2')) return { rows: [] }
      if (sql.includes('FROM record_permissions')) {
        expect(params).toEqual(['actor', sheets, ids])
        return { rows: [{ record_id: 'denied' }] }
      }
      if (sql.includes('conditional_read_rules')) return { rows: sheets.map((id, index) => ({
        id, rules: index > 1 ? [] : [{ id: 'r', effect: 'deny_read', operator: 'eq', fieldId: 'state', value: 'closed' }],
      })) }
      if (sql.includes('FROM meta_fields')) return { rows: [{ sheet_id: sheets[0], id: 'state', type: 'string' }] }
      expect(sql).toContain('FROM meta_records')
      expect(params).toEqual([sheets.slice(0, 2), ids, JSON.stringify({ 'sheet-0': ['state'], 'sheet-1': ['state'] })])
      return { rows: [
        { sheet_id: sheets[0], id: 'conditional', data: { state: 'closed' } },
        { sheet_id: sheets[1], id: 'missing-field', data: { state: 'open' } },
        { sheet_id: sheets[0], id: 'visible', data: { state: 'open' } },
      ] }
    }
    expect(await loadDeniedRecordIds(query, sheets, 'actor', ids)).toEqual(new Set(ids.slice(0, 3)))
    expect(calls).toHaveLength(5)
  })

  it('ignores malformed rules while enforcing valid rules on the same sheet', async () => {
    const invalid = { effect: 'deny_read' }
    const valid = { id: 'rule', effect: 'deny_read', operator: 'eq', fieldId: 'state', value: 'closed' }
    const query: QueryFn = async (sql, params) => {
      if (sql.includes('conditional_read_rules')) return { rows: [
        { id: 'mixed', rules: [invalid, valid] },
        { id: 'invalid', rules: [invalid] },
        { id: 'malformed', rules: invalid },
      ] }
      if (sql.includes('FROM meta_fields')) return { rows: [{ sheet_id: 'mixed', id: 'state', type: 'string' }] }
      if (sql.includes('FROM meta_records')) {
        expect(params?.[0]).toEqual(['mixed'])
        return { rows: [
          { sheet_id: 'mixed', id: 'hidden', data: { state: 'closed' } },
          { sheet_id: 'mixed', id: 'visible', data: { state: 'open' } },
        ] }
      }
      return { rows: [] }
    }
    const denied = await loadDeniedRecordIds(query, ['mixed', 'invalid', 'malformed'], 'actor', ['hidden', 'visible'])
    expect(denied).toEqual(new Set(['hidden']))
  })

  it('propagates unavailable permissions and refuses a batch without a record bound', async () => {
    const unavailable: QueryFn = async () => { throw new Error('unavailable') }
    await expect(loadFieldPermissionScopeMap(unavailable, ['s'], 'actor')).rejects.toThrow('unavailable')
    await expect(loadDeniedRecordIds(unavailable, ['s'], 'actor', ['r'])).rejects.toThrow('unavailable')
    await expect(loadDeniedRecordIds(unavailable, ['s'], 'actor')).rejects.toThrow('Unsupported')
    const unreadableRules: QueryFn = async sql => {
      if (sql.includes('conditional_read_rules')) throw new Error('rule read failed')
      return { rows: [] }
    }
    await expect(loadDeniedRecordIds(unreadableRules, ['s'], 'actor', ['r'])).rejects.toThrow('rule read failed')
    const missingSheet: QueryFn = async () => ({ rows: [] })
    await expect(loadDeniedRecordIds(missingSheet, ['s'], 'actor', ['r'])).rejects.toThrow('Missing sheet rule scope')
  })
})
