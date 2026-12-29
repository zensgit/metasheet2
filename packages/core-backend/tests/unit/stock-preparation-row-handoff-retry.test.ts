import type { Request, Response } from 'express'
import { describe, expect, it, vi } from 'vitest'
import type { QueryFn } from '../../src/multitable/record-write-service'
import * as orgMode from '../../src/org/multi-org-mode'
import { SHEETS_OF_ORG_SQL } from '../../src/org/object-org'
import { SHEET_ROW_LOCK_LIVENESS_SQL } from '../../src/multitable/sheet-liveness'
import { reconcileHandoffFlows, type HandoffFlowView } from '../../src/multitable/stock-preparation-handoff-flow'
import { stockPreparationRowHandoffsRouter } from '../../src/routes/stock-preparation-row-handoffs'

// Exercise the registered GET and both authorization passes without a listener or a database.
const ports = vi.hoisted(() => ({
  query: vi.fn<Parameters<QueryFn>, ReturnType<QueryFn>>(),
  auth: vi.fn(),
  grants: vi.fn(),
}))
vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: {
    get: () => ({
      query: ports.query,
      transaction: (work: (tx: { query: QueryFn }) => Promise<unknown>) => work({ query: ports.query }),
    }),
  },
}))
vi.mock('../../src/multitable/permission-service', async (original) => ({
  ...(await original<typeof import('../../src/multitable/permission-service')>()),
  resolveSheetReadableCapabilities: ports.auth,
  loadRecordPermissionScopeMap: ports.grants,
  loadRowLevelReadDenyEnabled: async () => true,
}))
vi.mock('../../src/multitable/stock-preparation-manual-rows-gate', () => ({
  stockPrepProjectSheetsEnabledForManualRows: () => true,
  readManualRowsHostRegistry: async () => ({ row: { objectId: 'object', projectId: 'project' } }),
  isManualRowsProjectSheetHost: () => true,
  readManualRowsProjectTarget: async () => ({
    kind: 'present',
    row: { objectId: 'object', status: 'active', tenantId: 'tenant', projectNo: 'project' },
  }),
  deriveManualRowsFieldIds: () => ({ active: 'active' }),
}))
vi.mock('../../src/multitable/provisioning', () => ({
  getObjectViewId: () => 'view',
  DEFAULT_OBJECT_VIEW_LOGICAL_ID: 'default',
}))
vi.mock('../../src/services/task-notification-dingtalk', () => ({}))
vi.mock('../../src/services/ApprovalProductService', () => ({}))
vi.mock('../../src/multitable/automation-approval-bridge-service', () => ({}))
vi.mock('../../src/multitable/automation-executor', () => ({}))
vi.mock('../../src/db/pg', () => ({}))
vi.mock('../../src/rbac/service', () => ({}))
vi.mock('../../src/multitable/recovery-authorization-stability', () => ({}))
vi.mock('../../src/services/approval-instance-readability', () => ({}))

type Phase = HandoffFlowView['phase']
const restrictions = ['hidden', 'read-only', 'missing', 'inactive', 'approval-locked'] as const
type Scenario = {
  restriction?: (typeof restrictions)[number]
  viewer?: 'actor' | 'admin' | 'other' | 'reader'
  status?: HandoffFlowView['status']
  withdrawn?: 'second' | 'all'
}

async function detail(phase: Phase, scenario: Scenario = {}) {
  const { restriction, viewer = 'actor', withdrawn } = scenario
  const batchId = '12345678-1234-4000-8000-123456789012'
  const entry = phase === 'entry'
  const actor = entry ? 'creator' : 'handler'
  const userId = viewer === 'admin' ? 'admin' : viewer === 'other' ? (entry ? 'handler' : 'creator') : actor
  const permissions = viewer === 'admin' ? ['stock-prep:admin'] : ['stock-prep:read']
  if (viewer === 'actor' || viewer === 'other') permissions.push('stock-prep:operate')
  ports.auth.mockResolvedValue({
    access: { userId, permissions, isAdminRole: false, authenticatedTenantId: 'tenant' },
    capabilities: { canRead: true, canEditRecord: true },
    sheetLiveness: 'live',
    sheetScope: { hasAssignments: true, canWriteOwn: true, canWrite: false },
  })
  ports.grants.mockResolvedValue(
    new Map(restriction === 'hidden' ? [['second', { accessLevel: 'none' }]] : []),
  )
  const flow = {
    id: 'flow',
    actor_id: actor,
    phase,
    config: {},
    attempt_no: 1,
    instance_id: null,
    status: scenario.status ?? (entry ? 'returned' : 'blocked'),
  }
  const ids = ['first', 'second']
  ports.query.mockImplementation(async (sql) => {
    if (
      sql.startsWith('SET TRANSACTION') ||
      sql.includes('FROM stock_prep_row_handoff_events') ||
      sql.includes('FROM stock_prep_row_handoff_notices')
    )
      return { rows: [] }
    if (sql.includes('FROM user_orgs')) return { rows: [{}] }
    if (sql.includes('FROM stock_prep_row_handoff_flows')) return { rows: [flow] }
    if (sql.includes('FROM stock_prep_row_handoffs'))
      return {
        rows: [
          {
            id: batchId,
            project_no: 'project',
            creator: 'creator',
            status: entry ? 'open' : 'completed',
            version: 1,
            step_index: 1,
            steps: [
              { key: 'submit', handlerUserIds: ['creator'] },
              { key: 'process', handlerUserIds: ['handler'] },
            ],
          },
        ],
      }
    if (sql.includes('FROM stock_prep_row_handoff_items'))
      return {
        rows: ids.map((record_id) => ({
          record_id,
          version: 1,
          outcomes:
            (entry && flow.status !== 'released') || withdrawn === 'all' || withdrawn === record_id
              ? {}
              : { process: { status: 'saved', result: 'done' } },
          status: withdrawn === 'all' || withdrawn === record_id ? 'withdrawn' : 'active',
        })),
      }
    if (sql.includes('FROM meta_records'))
      return {
        rows: ids
          .filter((id) => id !== 'second' || restriction !== 'missing')
          .map((id) => ({
            id,
            version: 1,
            created_by: id === 'second' && restriction === 'read-only' ? 'someone-else' : userId,
            data: { active: id !== 'second' || restriction !== 'inactive' },
            approval: id === 'second' && restriction === 'approval-locked',
          })),
      }
    throw new Error('Unexpected query in handoff detail')
  })
  const router = stockPreparationRowHandoffsRouter({
    context: async () => null,
    withhold: async () => undefined,
    writer: () => {
      throw new Error('Unexpected write')
    },
    writeError: (res, error) => res.status(500).json({ error: String(error) }),
  })
  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const req = { method: 'GET', url: `/sheets/sheet/stock-prep-handoffs/${batchId}` } as Request
    const res = {
      locals: {},
      statusCode: 200,
      status(code: number) {
        this.statusCode = code
        return this
      },
      json(body: unknown) {
        resolve({ status: this.statusCode, body })
      },
    }
    router(req, res as unknown as Response, (error) => reject(error ?? new Error('Unmatched detail route')))
  })
}

describe.each(['entry', 'completion_cc'] as const)('handoff detail %s retry', (phase) => {
  const check = async (scenario: Scenario, allowed: boolean) => {
    const response = await detail(phase, scenario)
    const data = {
      canRetryEntryFlow: phase === 'entry' && allowed,
      canRetryCompletionCc: phase === 'completion_cc' && allowed,
    }
    expect(response).toMatchObject({ status: 200, body: { ok: true, data } })
    return response
  }

  it.each(restrictions)(
    'withholds retry while a second active row is %s and restores it once eligible',
    async (restriction) => {
      const response = await check({ restriction }, false)
      if (restriction === 'hidden') {
        expect(response.body).toMatchObject({ data: { rows: [{ recordId: 'first' }] } })
      }
      await check({}, true)
    },
  )

  it('allows the original flow actor or stock-prep administrator, but not another participant', async () => {
    await check({}, true)
    await check({ viewer: 'other' }, false)
    await check({ viewer: 'admin' }, true)
    await check({ viewer: 'admin', restriction: 'approval-locked' }, false)
  })

  it('refuses read-only detail and leaves a settled flow closed', async () => {
    expect(await detail(phase, { viewer: 'reader' })).toMatchObject({ status: 403, body: { ok: false } })
    await check({ status: phase === 'entry' ? 'released' : 'completed' }, false)
  })

  it('requires the full original selection only for entry', async () => {
    await check({ withdrawn: 'second', restriction: 'hidden' }, phase === 'completion_cc')
    await check({ withdrawn: 'all', restriction: 'missing' }, phase === 'completion_cc')
  })
})

it('allows completion only when the handler can still act on every processed active row', async () => {
  const ready = { viewer: 'other', status: 'released' } as const
  for (const restriction of restrictions) {
    const response = await detail('entry', { ...ready, restriction })
    expect(response, restriction).toMatchObject({
      status: 200,
      body: { ok: true, data: { canComplete: false } },
    })
  }
  expect(await detail('entry', ready)).toMatchObject({
    status: 200,
    body: { ok: true, data: { canComplete: true } },
  })
})


it('blocks only the foreign and deleted flows and continues the pending handoff queue', async () => {
  const strict = vi.spyOn(orgMode, 'isMultiOrgStrict').mockReturnValue(true)
  const candidates = ['foreign', 'deleted', 'live'].map(id => ({
    id, sheet_id: id, tenant_id: 'source', status: 'pending', instance_id: id,
  }))
  const blocked: unknown[][] = []
  const locked: unknown[] = []
  const query: QueryFn = async (sql, params = []) => {
    if (sql === SHEETS_OF_ORG_SQL) {
      const [id] = params[0] as string[]
      return { rows: id === 'foreign' || params[1] !== 'source' ? [] : [{ id }] }
    }
    if (sql === SHEET_ROW_LOCK_LIVENESS_SQL) {
      locked.push(params[0])
      return { rows: [{ deleted_at: params[0] === 'deleted' ? 'yesterday' : null }] }
    }
    if (sql.includes('ORDER BY f.next_check_at')) return { rows: candidates }
    if (sql.includes('SET status=CASE')) blocked.push(params.slice(0, 4))
    return { rows: [] }
  }
  try {
    await reconcileHandoffFlows({ query, transaction: run => run(query), authorize: vi.fn(), release: vi.fn() })
    expect(blocked).toEqual([
      ['foreign', 'pending', true, 'NOT_FOUND'],
      ['deleted', 'pending', true, 'SHEET_DELETED'],
    ])
    expect(locked).toEqual(['deleted', 'live'])
  } finally {
    strict.mockRestore()
  }
})
