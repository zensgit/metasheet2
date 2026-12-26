import { describe, expect, it, vi } from 'vitest'
import { COPY_SHEET_RECORD_CAPABILITIES, RecordService, type QueryFn } from '../../src/multitable/record-service'
import { readStockPreparationDateProjection } from '../../src/multitable/stock-preparation-date-projection'
import { deriveManualRowsFieldIds } from '../../src/multitable/stock-preparation-manual-rows-gate'
import { createManualRowsFakePool, MR_PROJECT_NO } from '../utils/stock-prep-manual-rows-fake-pg'

vi.mock('../../src/multitable/realtime-publish', () => ({ publishMultitableSheetRealtime: vi.fn() }))

// The fake holds the actual trash and record INSERTs. Model the two parent FKs separately:
// deleting a child removes its link, deleting a material only clears its anchor.
function fixture() {
  const fake = createManualRowsFakePool()
  const sheet = fake.addSheet('restore', { objectId: 'plm_stock_preparation_sandbox_p_' + 'a'.repeat(24) })
  const { sheetId, objectId, projectId } = sheet
  const ids = deriveManualRowsFieldIds(projectId, objectId)
  sheet.fields.find(f => f.id === ids.key)!.property.stockPreparationUnnumberedParents = true
  const add = (id: string, cells: Record<string, unknown>) => fake.addRecord(sheet, id, {
    projectNo: MR_PROJECT_NO, active: true, idempotencyKey: 'manual:v1:' + id, ...cells,
  }, 'writer')
  add('A', { componentCode: 'P', componentName: 'Motor', demandDate: '2027-01-10' })
  add('B', { componentCode: 'P', componentName: 'Motor', demandDate: '2027-01-25' })
  const original = add('C', { parentComponentCode: 'P', parentComponentName: 'Motor', leadTimeDays: 2 }).data
  const family = { id: '00000000-0000-4000-8000-000000000001', component_record_id: 'A' as string | null,
    code: 'P', name: 'Motor', created_by: 'writer' }
  const state = { linked: true, cycle: false, denied: false, tablesPresent: true }
  const query: QueryFn = async (sql, params = []) => {
    if (sql.includes('AS has_parent_tables')) return { rows: [{ has_parent_tables: state.tablesPresent }] }
    if (sql.includes('INSERT INTO meta_records_trash')) {
      const result = await fake.pool.query(sql, params)
      Object.assign([...fake.trash.values()].at(-1)!, { delete_revision_id: params[9] })
      return result
    }
    if (sql.includes('AS parent_record_id')) {
      const linked = params[1] === 'C' && state.linked
      return { rows: [{ parent_id: linked ? family.id : null, parent_record_id: linked ? family.component_record_id : null,
        own_id: params[1] === family.component_record_id ? family.id : null }] }
    }
    if (sql.includes('AS component_data')) {
      const row = family.component_record_id && fake.records.get(family.component_record_id)
      return { rows: row && row.sheet_id === params[0] && params[1] === family.id
        ? [{ ...family, component_data: row.data, component_creator: row.created_by }] : [] }
    }
    if (sql.includes('WITH RECURSIVE ancestors')) return { rows: state.cycle ? [{}] : [] }
    if (sql.includes('UPDATE stock_prep_manual_parents SET component_record_id')) family.component_record_id = 'A'
    if (sql.includes('INSERT INTO stock_prep_manual_parent_links')) state.linked = params[1] === 'C' && params[2] === family.id
    if (sql.startsWith('DELETE FROM meta_records WHERE')) {
      if (params[0] === 'C') state.linked = false
      if (params[0] === 'A') family.component_record_id = null
    }
    if (sql.includes('AS manual_date')) return { rows: [...fake.records.values()].map(({ id, data, created_by }) => ({
      id, created_by, active: data[ids.active], identity: data[ids.key], code: data[ids.componentCode], name: data[ids.componentName],
      parent_code: data[ids.parent.code], parent_name: data[ids.parent.name], manual_date: data[ids.byLogical.demandDate],
      lead: data[ids.byLogical.leadTimeDays], linked: id === 'C' && state.linked,
      parent_id: id === 'C' && state.linked ? family.component_record_id : null,
      parent_review: data[String(params[12])] === true,
    })) }
    return fake.pool.query(sql, params)
  }
  const service = new RecordService({ query, transaction: run => run({ query }) }, { emit: vi.fn() } as never)
  const access = { userId: 'writer', isAdminRole: true, permissions: [] }
  const options = { actorId: access.userId, access, resolveSheetAccess: async () => ({
    capabilities: { ...COPY_SHEET_RECORD_CAPABILITIES, canRead: true, canDeleteRecord: true, canEditRecord: true },
  }), readManualParentScope: async () => ({
    readableFieldIds: new Set(sheet.fields.map(f => f.id)), deniedRecordIds: state.denied ? ['A'] : [],
  }) }
  const scope = { sheet: sheetId, project: MR_PROJECT_NO, ids, objectId, actor: access.userId, auth: { access } }
  return {
    state, fake, ids, original, family,
    remove: (recordId: string) => service.deleteRecord({ ...options, recordId }),
    restore: (recordId: string) => service.restoreRecord({ ...options, recordId }),
    list: () => service.listDeletedRecords({ ...options, sheetId }),
    rename() {
      family.code = 'P2'
      fake.records.get('A')!.data[ids.componentCode] = family.code
    },
    date: async () => (await readStockPreparationDateProjection(query, scope, new Set(sheet.fields.map(f => f.id)), ['C'])).dates[0],
  }
}

const calculated = { recordId: 'C', status: 'calculated', valid: true, effectiveDemandDate: '2027-01-08' }
const review = { recordId: 'C', status: 'needs_review', valid: false, effectiveDemandDate: null }

describe('manual parent identity across the recycle bin', () => {
  it('keeps the exact material after a correction leaves a unique but wrong text match', async () => {
    const f = fixture()
    expect(await f.date()).toEqual(calculated)
    await f.remove('C')
    const deletion = f.fake.statements(/^INSERT INTO meta_record_revisions/)[0]
    expect(JSON.parse(String(deletion.params[9]))).toEqual([...f.fake.trash.values()][0].data)
    expect((await f.list()).records[0].data).toEqual(f.original)
    f.rename()
    await f.restore('C')
    expect(await f.date()).toEqual(calculated)
    expect(f.state.linked).toBe(true)
    expect(f.fake.records.get('C')!.data).toEqual({ ...f.original, [f.ids.parent.code]: 'P2' })
  })

  it('reattaches the original identity when the parent is restored first', async () => {
    const f = fixture()
    await f.remove('A')
    await f.remove('C')
    await f.restore('A')
    await f.restore('C')
    expect(await f.date()).toEqual(calculated)
  })

  it('keeps review across a later parent restore and a second child round trip', async () => {
    const f = fixture()
    await f.remove('C')
    await f.remove('A')
    await f.restore('C')
    expect(f.state.linked).toBe(false)
    expect(await f.date()).toEqual(review)
    await f.restore('A')
    f.rename()
    await f.remove('C')
    await f.restore('C')
    expect(await f.date()).toEqual(review)
  })

  it.each([
    'cycle', 'inactive', 'other sheet', 'wrong identity', 'stale label', 'denied', 'malformed identity',
    'reassigned anchor', 'missing tables', 'another deletion',
  ])('restores for review on %s', async reason => {
    const f = fixture()
    await f.remove('C')
    f.rename()
    const row = f.fake.records.get('A')!
    if (reason === 'cycle') f.state.cycle = true
    if (reason === 'inactive') row.data[f.ids.active] = false
    if (reason === 'other sheet') row.sheet_id = 'elsewhere'
    if (reason === 'wrong identity') row.data[f.ids.key] = 'manual:v1:other'
    if (reason === 'stale label') row.data[f.ids.componentName] = 'Changed'
    if (reason === 'denied') f.state.denied = true
    if (reason === 'missing tables') f.state.tablesPresent = false
    if (reason === 'reassigned anchor') {
      f.family.component_record_id = 'B'
      f.family.code = 'P'
    }
    if (reason === 'another deletion') {
      const saved = [...f.fake.trash.values()][0].data.__stockPrepParentV1 as Record<string, unknown>
      saved.revisionId = 'an-earlier-deletion'
    }
    if (reason === 'malformed identity') {
      const saved = [...f.fake.trash.values()][0].data.__stockPrepParentV1 as Record<string, unknown>
      saved.parent_id = 'invalid'
    }
    await f.restore('C')
    expect(f.state.linked).toBe(false)
    expect(await f.date()).toEqual(review)
    expect(f.fake.records.get('C')!.data[f.ids.parent.code]).toBe('P')
    if (reason === 'cycle') {
      f.state.cycle = false
      f.state.linked = true // a deliberate re-selection supersedes review
      expect(await f.date()).toEqual(calculated)
    }
  })

  it.each(['old snapshot', 'text only'])('preserves text matching for %s', async kind => {
    const f = fixture()
    f.state.linked = kind !== 'text only'
    await f.remove('C')
    if (kind === 'old snapshot') [...f.fake.trash.values()][0].data = f.original
    f.rename()
    await f.restore('C')
    expect(await f.date()).toEqual({ ...calculated, effectiveDemandDate: '2027-01-23' })
  })
})
