import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import * as multiOrg from '../../src/org/multi-org-mode'
import { SHEETS_OF_ORG_SQL } from '../../src/org/object-org'
import { getObjectSheetId } from '../../src/multitable/provisioning'
import { runSelectedArchiveWithin, type SelectedArchiveRecords } from '../../src/multitable/stock-preparation-selected-archive'
import { createRecord, patchRecord, queryRecords } from '../../src/multitable/records'
import { acquireStockPreparationPersistUnitOfWorkLocks } from '../../src/multitable/stock-preparation-persist-unit-of-work'

vi.mock('../../src/multitable/records', () => ({ createRecord: vi.fn(), patchRecord: vi.fn(), queryRecords: vi.fn() }))
vi.mock('../../src/multitable/stock-preparation-persist-unit-of-work', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/multitable/stock-preparation-persist-unit-of-work')>(),
  acquireStockPreparationPersistUnitOfWorkLocks: vi.fn(),
}))

const hash = (v: string) => createHash('sha256').update(v).digest('hex')
const project = 'tenant:integration-core'
const objects = ['bom_snapshot_batch', 'bom_snapshot_line', 'run', 'project'].map(s => 'plm_stock_preparation_' + s)
const sheetIds = objects.map(id => getObjectSheetId(project, id))
const scope = {
  actorId: 'actor', actionId: 'action', tenantId: 'tenant', projectNo: 'P', registrationId: 'reg', generationToken: 'token',
  sheetId: getObjectSheetId(project, 'plm_stock_preparation_sandbox_p_' + hash('tenant:P').slice(0, 24)),
}
const input = {
  tenantId: 'tenant', sheetIds, project: { sheetId: sheetIds[3], projectId: 'stockprep_' + hash('tenant\naction\nP').slice(0, 32) },
  batch: { sheetId: sheetIds[0], snapshotBatchId: 'batch' },
}
const failure = { code: 'STOCK_PREP_SELECTED_ARCHIVE_CONFLICT' }
function queryFixture(missing = '') {
  return vi.fn(async (sql: string, _args?: unknown[]) => {
    if (missing && sql.includes(missing)) return { rows: [] }
    if (sql.includes('plugin_multitable_object_registry')) {
      return { rows: objects.map((object_id, i) => ({ object_id, sheet_id: sheetIds[i] })) }
    }
    return { rows: [{}] }
  })
}

async function capture(api: SelectedArchiveRecords) {
  await api.runStockPreparationPersistUnitOfWork(input, async records => {
    await records.createRecord({ sheetId: sheetIds[0], data: {} })
    await records.patchRecord({ sheetId: sheetIds[3], recordId: 'record', changes: {}, expectedVersion: 1 })
  })
  await api.queryRecords({ sheetId: sheetIds[0] })
  return 'done'
}

describe('selected source archive on an existing transaction', () => {
  it('checks all archive sheets before reading records even when the registry matches', async ({ onTestFinished }) => {
    const strict = vi.spyOn(multiOrg, 'isMultiOrgStrict').mockReturnValue(true)
    onTestFinished(() => { strict.mockRestore() })
    const query = queryFixture()
    const execute = query.getMockImplementation()!
    let inside = sheetIds.slice(1)
    query.mockImplementation(async (sql, params) => {
      if (sql !== SHEETS_OF_ORG_SQL) return execute(sql, params)
      expect(params).toEqual([sheetIds, scope.tenantId])
      return { rows: inside.map(id => ({ id })) }
    })
    const read = () => runSelectedArchiveWithin(query, scope, api => api.queryRecords({ sheetId: sheetIds[0] }))
    vi.mocked(queryRecords).mockClear()
    await expect(read()).rejects.toMatchObject(failure)
    expect(queryRecords).not.toHaveBeenCalled()
    inside = sheetIds
    await read()
    expect(queryRecords).toHaveBeenCalledTimes(1)
  })

  it('pins the idle generation first and reuses exactly the same checkout through readback and proof', async () => {
    const query = queryFixture()
    let saved!: SelectedArchiveRecords
    await expect(runSelectedArchiveWithin(query, scope, async api => {
      saved = api
      expect(api).not.toHaveProperty('query')
      return capture(api)
    })).resolves.toBe('done')
    expect(query.mock.calls[0][0]).toContain('lease_id IS NULL')
    expect(query.mock.calls[0][0]).toContain("'read committed' FOR SHARE NOWAIT")
    expect(query.mock.calls[0][1]).toEqual(['spw2:' + hash(JSON.stringify(['stock-prep/sheet-write/v2', scope.sheetId])), 'token'])
    expect(query.mock.calls.at(-1)?.[1]).toEqual(['tenant', 'P', scope.sheetId, 'reg', 'batch'])
    expect(acquireStockPreparationPersistUnitOfWorkLocks).toHaveBeenCalledWith(query, input)
    for (const fn of [createRecord, patchRecord, queryRecords]) expect(fn).toHaveBeenCalledWith(expect.objectContaining({ query }))
    await expect(saved.queryRecords({ sheetId: sheetIds[0] })).rejects.toMatchObject(failure)
  })

  it.each(['project_write_lock', 'project_target', 'object_registry', 'selected_source'])(
    'requires rollback when %s proof is missing', async missing => {
      await expect(runSelectedArchiveWithin(queryFixture(missing), scope, capture)).rejects.toMatchObject(failure)
    },
  )

  it('aborts after a null readback or private receipt failure', async () => {
    await expect(runSelectedArchiveWithin(queryFixture(), scope, async api => {
      await capture(api)
      return null
    })).rejects.toMatchObject(failure)
    await expect(runSelectedArchiveWithin(queryFixture(), scope, async api => {
      await capture(api)
      throw new Error('receipt failed')
    })).rejects.toThrow('receipt failed')
  })

  it('rejects foreign sheet sets and caught writes outside the persist callback', async () => {
    await expect(runSelectedArchiveWithin(queryFixture(), scope, async api => {
      await api.createRecord({ sheetId: sheetIds[0], data: {} }).catch(() => null)
      return true
    })).rejects.toMatchObject(failure)
    await expect(runSelectedArchiveWithin(queryFixture(), scope, api => api.runStockPreparationPersistUnitOfWork(
      { ...input, sheetIds: [sheetIds[0], 'foreign', sheetIds[2], sheetIds[3]] }, async () => true,
    ))).rejects.toMatchObject(failure)
  })
})
