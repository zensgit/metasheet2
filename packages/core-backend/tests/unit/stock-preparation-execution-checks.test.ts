import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { down, up } from '../../src/db/migrations/zzzz20261221080000_stock_prep_execution_checks'
import {
  changeExecutionCheck, readExecutionChecks, type CheckBinding, type CheckOwners, type CheckRole,
} from '../../src/multitable/stock-preparation-execution-checks'

const binding: CheckBinding = {
  tenantId: 'tenant', projectNo: 'project', sheetId: 'sheet', registrationId: 'registration',
  snapshotBatchId: 'batch', snapshotVersion: 3, recordId: 'row', recordVersion: 7,
  demandId: 'demand', componentSpec: 'M3', totalQuantity: 8, designUnit: '件',
}
const owners: CheckOwners = { procurement: ['buyer', 'backup'], warehouse: ['keeper', 'buyer'] }
const confirm = (role: CheckRole, expectedRevision: number, quantity = 3) =>
  ({ action: 'confirm' as const, role, expectedRevision, quantity })
const withdraw = (role: CheckRole, expectedRevision: number) =>
  ({ action: 'withdraw' as const, role, expectedRevision })

// Simulate the two-row latest-event projection. Only the ledger statements are accepted.
function fixture() {
  const events: unknown[][] = []
  const q = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] }
    if (sql.startsWith('INSERT INTO public.stock_prep_execution_checks')) {
      events.push(params)
      return { rows: [{ id: params[13] }] }
    }
    if (!sql.startsWith('SELECT DISTINCT ON (role)') || !sql.includes('FROM public.stock_prep_execution_checks')) {
      throw new Error('Unexpected query')
    }
    const scoped = events.filter(event => event.slice(0, 8).every((v, i) => v === params[i]))
    const lastChange = scoped.filter(event => event.slice(8, 13).some((v, i) => v !== params[8 + i])).at(-1)
    const latest = new Map(scoped.map(event => [event[15], event]))
    return { rows: [...latest.values()].map(event => ({
      id: event[13], revision: event[14], role: event[15], actor_id: event[16], action: event[17],
      quantity: event[18], invalid_through: lastChange?.[14] ?? 0,
    })) }
  })
  const read = (actor = 'viewer', roster = owners, row = binding) => readExecutionChecks(q, row, roster, actor)
  const change = (actor: string, command: Parameters<typeof changeExecutionCheck>[4], roster = owners, row = binding) =>
    changeExecutionCheck(q, row, roster, actor, command)
  return { q, events, read, change }
}

describe('stock preparation execution checks', () => {
  it('reads without locks and offers actions only for an assigned role', async () => {
    const { q, read } = fixture()
    const initial = await read('keeper')
    expect(initial).toEqual({
      revision: 0, status: 'pending', determinationId: null, unexecutedQuantity: null,
      roles: [
        { role: 'procurement', quantity: null, canConfirm: false, canWithdraw: false },
        { role: 'warehouse', quantity: null, canConfirm: true, canWithdraw: false },
      ],
    })
    expect(initial.matchedActors).toBeNull()
    expect(q).toHaveBeenCalledOnce()
    expect(q.mock.calls[0][0]).not.toMatch(/UPDATE|LOCK|INSERT|DELETE/i)
    expect((await read()).roles.every(role => !role.canConfirm && !role.canWithdraw)).toBe(true)
  })

  it.each([0, 3, 8, Number.MAX_SAFE_INTEGER])('matches two independent confirmations of %s', async quantity => {
    const { q, events, change, read } = fixture()
    const row = { ...binding, totalQuantity: Math.max(quantity, 8) }
    const first = await change('buyer', confirm('procurement', 0, quantity), owners, row)
    expect(first).toMatchObject({ revision: 1, status: 'pending', determinationId: null, unexecutedQuantity: null })
    expect(first.roles[0]).toMatchObject({ quantity, canConfirm: false, canWithdraw: true })
    expect(first.roles[1].canConfirm).toBe(false)
    const second = await change('keeper', confirm('warehouse', 1, quantity), owners, row)
    expect(second).toMatchObject({ revision: 2, status: 'matched', determinationId: events[1][13], unexecutedQuantity: quantity })
    expect(second.matchedActors).toEqual({ procurement: 'buyer', warehouse: 'keeper' })
    expect(JSON.stringify(second)).not.toMatch(/matchedActors|buyer|keeper|actor_id/)
    expect({ ...second }).not.toHaveProperty('matchedActors')
    expect(await read('keeper', owners, row)).toEqual(second)
    expect(q.mock.calls[0][0]).toContain('pg_advisory_xact_lock')
    expect(q.mock.calls[3]).toEqual(q.mock.calls[0])
    expect(q.mock.calls[2][0]).toMatch(/ON CONFLICT ON CONSTRAINT .* DO NOTHING RETURNING id/)
  })

  it('keeps disagreement non-actionable and never restores a previous agreement after withdrawal', async () => {
    const { change, read, events } = fixture()
    await change('keeper', confirm('warehouse', 0, 4))
    const conflict = await change('buyer', confirm('procurement', 1, 2))
    expect(conflict).toMatchObject({ status: 'conflict', determinationId: null, unexecutedQuantity: null })
    expect(conflict.matchedActors).toBeNull()
    await expect(change('buyer', confirm('procurement', 2, 4))).rejects.toMatchObject({ status: 409 })
    await expect(change('backup', withdraw('procurement', 2))).rejects.toMatchObject({ status: 403 })
    await change('buyer', withdraw('procurement', 2))
    const match = await change('backup', confirm('procurement', 3, 4))
    expect(match).toMatchObject({ status: 'matched', determinationId: events[3][13], unexecutedQuantity: 4 })
    await change('backup', withdraw('procurement', 4))
    const state = await read('buyer')
    expect(state).toMatchObject({ revision: 5, status: 'pending', determinationId: null, unexecutedQuantity: null })
    expect(state.roles.map(r => r.quantity)).toEqual([null, 4])
    expect(events.map(e => e[18])).toEqual([4, 2, null, 4, null])
    await expect(change('buyer', withdraw('procurement', 5))).rejects.toMatchObject({ status: 409 })
    const rematch = await change('buyer', confirm('procurement', 5, 4))
    expect(rematch.determinationId).not.toEqual(match.determinationId)
  })

  it('refuses unauthorized actors, self-countersigning and stale posts without appending', async () => {
    const { q, change, events } = fixture()
    await expect(change('viewer', confirm('warehouse', 0))).rejects.toMatchObject({ status: 403 })
    await expect(change('', confirm('warehouse', 0))).rejects.toMatchObject({ status: 403 })
    expect(q).not.toHaveBeenCalled()
    await change('buyer', confirm('procurement', 0))
    await expect(change('buyer', confirm('warehouse', 1))).rejects.toMatchObject({ status: 403 })
    await expect(change('keeper', confirm('warehouse', 0))).rejects.toMatchObject({ status: 409 })
    await expect(change('buyer', withdraw('procurement', 0))).rejects.toMatchObject({ status: 409 })
    expect(events).toHaveLength(1)
  })

  it('rejects a lost unique revision race even if the transaction read an older snapshot', async () => {
    const q = vi.fn(async () => ({ rows: [] }))
    await expect(changeExecutionCheck(q, binding, owners, 'buyer', confirm('procurement', 0)))
      .rejects.toMatchObject({ status: 409 })
    expect(q).toHaveBeenCalledTimes(3)
  })

  it('invalidates both confirmations on reassignment while preserving CAS and ignoring list order', async () => {
    const { change, read } = fixture()
    await change('buyer', confirm('procurement', 0))
    await change('keeper', confirm('warehouse', 1))
    expect((await read('viewer', { ...owners, procurement: ['backup', 'buyer', 'buyer'] })).status).toBe('matched')
    const updated = { ...owners, procurement: ['backup'] }
    const state = await read('backup', updated)
    expect(state).toMatchObject({ status: 'pending', revision: 2, determinationId: null })
    expect(state.roles.map(r => r.quantity)).toEqual([null, null])
    await expect(change('buyer', withdraw('procurement', 2), updated)).rejects.toMatchObject({ status: 403 })
    await change('backup', confirm('procurement', 2), updated)
    const back = await change('buyer', confirm('procurement', 3))
    expect(back.status).toBe('pending')
    expect((await read()).roles.map(r => r.quantity)).toEqual([3, null])
  })

  it('isolates registration, physical row and batch, and fails closed for changed material', async () => {
    const { change, read } = fixture()
    await change('buyer', confirm('procurement', 0))
    await change('keeper', confirm('warehouse', 1))
    for (const patch of [{ tenantId: 'another' }, { projectNo: 'p2' }, { sheetId: 's2' }, { registrationId: 'new' },
      { recordId: 'other' }, { recordVersion: 8 }, { snapshotBatchId: 'next' }, { snapshotVersion: 4 }]) {
      expect(await read('viewer', owners, { ...binding, ...patch })).toMatchObject({ revision: 0, status: 'pending' })
    }
    for (const patch of [{ demandId: 'changed' }, { componentSpec: 'M4' }, { totalQuantity: 4 }, { designUnit: '盒' }]) {
      expect(await read('viewer', owners, { ...binding, ...patch })).toMatchObject({ revision: 2, status: 'pending' })
    }
  })

  it.each([undefined, null, '3', -1, 1.5, NaN, Infinity, 9, Number.MAX_SAFE_INTEGER + 1])(
    'refuses a malformed or excessive quantity %s before SQL', async quantity => {
      const { change, q } = fixture()
      await expect(change('buyer', { ...confirm('procurement', 0), quantity: quantity as number }))
        .rejects.toMatchObject({ status: 400 })
      expect(q).not.toHaveBeenCalled()
    },
  )

  it('refuses malformed commands and incomplete bindings before SQL', async () => {
    const { q, change, read } = fixture()
    for (const patch of [{ role: 'other' }, { action: 'cancel' }, { expectedRevision: -1 },
      { expectedRevision: 0.5 }, { expectedRevision: '0' }, { action: 'withdraw', quantity: 0 }]) {
      const command = { ...confirm('procurement', 0), ...patch } as Parameters<typeof changeExecutionCheck>[4]
      await expect(change('buyer', command)).rejects.toMatchObject({ status: 400 })
    }
    for (const patch of [{ snapshotVersion: 0 }, { recordVersion: -1 }, { totalQuantity: 0 }, { componentSpec: '' },
      { designUnit: ' ' }, { registrationId: 'x\0y' }]) {
      await expect(read('viewer', owners, { ...binding, ...patch })).rejects.toMatchObject({ status: 409 })
    }
    await expect(read('viewer', { ...owners, warehouse: [''] })).rejects.toMatchObject({ status: 409 })
    expect(q).not.toHaveBeenCalled()
  })

  it('protects immutable history and refuses a downgrade with data', async () => {
    const statements: string[] = []
    const db = new Kysely<unknown>({
      dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
        createIntrospector: database => new PostgresIntrospector(database), createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log(event) { if (event.level === 'query') statements.push(event.query.sql.replace(/\s+/g, ' ')) },
    })
    try { await up(db); await down(db) } finally { await db.destroy() }
    expect(statements[0]).toMatch(/UNIQUE \( tenant_id, project_no, sheet_id, registration_id, snapshot_batch_id, snapshot_version, record_id, record_version, revision/)
    expect(statements[0]).toContain('BEFORE UPDATE OR DELETE OR TRUNCATE ON public.stock_prep_execution_checks')
    expect(statements[0]).toContain('quantity IS NOT NULL AND quantity BETWEEN 0 AND total_quantity')
    expect(statements[0]).not.toContain('meta_records')
    expect(statements[1]).toMatch(/ACCESS EXCLUSIVE MODE; IF EXISTS .* RAISE EXCEPTION .* DROP TABLE/)
  })
})
