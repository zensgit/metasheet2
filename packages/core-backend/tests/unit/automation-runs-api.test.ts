/**
 * A2 read-only runs API — GET /api/multitable/automation-executions (+ /:id).
 * Surfaces the A1 execution snapshot through the C1 WorkflowJob vocabulary at the
 * READ boundary (toWorkflowJobView / toRunView); no storage change.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createAutomationRoutes } from '../../src/routes/automation'
import { normalizeWorkflowJob } from '../../src/multitable/workflow-job-contract'
import { requireAdminRole } from '../../src/guards/audit-integration'
import { resolveExecutionNameMaps } from '../../src/multitable/automation-execution-names'
import {
  ATTENDANCE_MIRROR_PROJECT_SUFFIX,
  ATTENDANCE_MIRROR_REGISTRY_SQL,
  deriveAttendanceMirrorSheetId,
} from '../../src/multitable/attendance-mirror-access'
import { usePinnedServer } from '../utils/pinned-server'

// AOI-13 — the runs API's mirror fence reads the plugin registry on the main pool, only with the attendance
// session-organization switch exactly on. The enforcement cases at the end answer that read here; every other case
// runs with the switch off and never reaches the pool. AOI-18: a view of a run that may be shown also reads the sheet's
// fields and its deleted fields (there are none here).
const fenceState = vi.hoisted(() => ({
  registryRows: [] as Array<Record<string, string>>,
  registryReads: [] as unknown[][],
  fieldIds: {} as Record<string, string[]>,
}))
vi.mock('../../src/integration/db/connection-pool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integration/db/connection-pool')>()
  const realPool = actual.poolManager.get()
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('SELECT id, name, type, property, "order" FROM meta_fields WHERE sheet_id = $1')) {
      const fields = (fenceState.fieldIds[String(params[0])] ?? []).map((id, order) => ({ id, name: id, type: 'string', property: {}, order }))
      return { rows: fields, rowCount: fields.length }
    }
    if (sql.startsWith("SELECT DISTINCT entity_id, before->>'type' AS type FROM meta_config_revisions")) return { rows: [], rowCount: 0 }
    if (sql !== ATTENDANCE_MIRROR_REGISTRY_SQL) throw new Error(`unexpected pool statement: ${sql}`)
    fenceState.registryReads.push(params)
    const asked = new Set(params[0] as string[])
    const rows = fenceState.registryRows.filter((row) => asked.has(row.sheet_id))
    return { rows, rowCount: rows.length }
  }
  const pool = new Proxy(realPool, {
    get(target, property) {
      if (property === 'query') return query
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { ...actual, poolManager: new Proxy(actual.poolManager, {
    get(target, property) {
      if (property === 'get') return () => pool
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) }
})

// In prod the runs routes are gated by requireAdminRole() (platform-admin only).
// Pass it through so the handler logic is testable — and separately assert the guard
// IS applied to BOTH routes. Mocking the whole module also avoids pulling its heavy
// audit/metrics deps into a unit test.
vi.mock('../../src/guards/audit-integration', () => ({
  requireAdminRole: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
}))

// B3-11 — the list route batches a rule/sheet name lookup via resolveExecutionNameMaps
// (real `db` reads); mock the module so this stays a unit test (no real kysely instance)
// while `executionDisplayNames` (the honest-fallback function) stays REAL/unmocked.
vi.mock('../../src/multitable/automation-execution-names', async () => {
  const actual = await vi.importActual<typeof import('../../src/multitable/automation-execution-names')>(
    '../../src/multitable/automation-execution-names',
  )
  return { ...actual, resolveExecutionNameMaps: vi.fn() }
})

function buildApp(service: unknown) {
  const app = express()
  app.use(express.json())
  // requireAdminRole is mocked pass-through (doesn't set req.user); inject a stable admin id
  // so the retry route can resolve initiatedBy and tests can assert it lands in provenance.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use((req: any, _res, next) => { req.user = { id: 'admin1' }; next() })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  app.use('/api/multitable', createAutomationRoutes(service as any))
  return app
}

const sampleExec = {
  id: 'axe_1',
  ruleId: 'rule-1',
  sheetId: 'sheet-a',
  triggeredBy: 'event',
  triggeredAt: '2026-05-28T00:00:00.000Z',
  status: 'success',
  duration: 12,
  finishedAt: '2026-05-28T00:00:01.000Z',
  schemaVersion: 1,
  triggerEvent: { recordId: 'rec1' },
  ruleSnapshot: { id: 'rule-1', name: 'Notify' },
  steps: [
    { actionType: 'send_email', status: 'success', output: { ok: true }, durationMs: 5 },
    { actionType: 'send_webhook', status: 'failed', error: 'boom', durationMs: 3 },
  ],
}

function makeMockService(logsOverrides: Record<string, unknown> = {}, svcOverrides: Record<string, unknown> = {}) {
  return {
    logs: {
      listExecutions: vi.fn().mockResolvedValue([sampleExec]),
      getById: vi.fn().mockResolvedValue(sampleExec),
      ...logsOverrides,
    },
    // A6-1: detail route re-fetches jobs; default [] → falls back to legacy steps.
    jobs: {
      listByExecution: vi.fn().mockResolvedValue([]),
      ...(svcOverrides.jobs as Record<string, unknown> ?? {}),
    },
    retryExecution: vi.fn().mockResolvedValue({
      execution: { ...sampleExec, id: 'axe_new', status: 'success', rerunOfExecutionId: 'axe_1', initiatedBy: 'admin1' },
    }),
    ...svcOverrides,
  }
}

const pinned = usePinnedServer()

// B3-11 default: no names resolved (every existing test that doesn't care about
// ruleName/sheetName gets the honest id-fallback, never an undefined-map throw).
// mockReset (not just a fresh mockResolvedValue) also clears call history AND any
// per-test override from the PREVIOUS test, so `toHaveBeenCalledTimes`/`-With`
// assertions below see only the current test's call(s).
beforeEach(() => {
  vi.mocked(resolveExecutionNameMaps).mockReset()
  vi.mocked(resolveExecutionNameMaps).mockResolvedValue({ ruleNames: new Map(), sheetNames: new Map() })
})

describe('A2 runs API — GET /automation-executions (list)', () => {
  it('returns { executions }; status emitted as C1 (success → resolved); snapshot omitted in list', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url())
      .get('/api/multitable/automation-executions?sheetId=sheet-a')
      .expect(200)

    expect(res.body).toHaveProperty('executions')
    const run = res.body.executions[0]
    expect(run.status).toBe('resolved') // C1 vocabulary
    expect(run.statusLegacy).toBe('success') // legacy preserved for diagnosis
    expect(run.sheetId).toBe('sheet-a')
    // list view omits the heavy redacted blobs (detail-only)
    expect(run.triggerEvent).toBeUndefined()
    expect(run.ruleSnapshot).toBeUndefined()
    // steps mapped to the C1 WorkflowJob view
    expect(run.steps[0].id).toBe('axe_1:step:0')
    expect(run.steps[0].stepKey).toBe('0')
    expect(run.steps[0].status).toBe('resolved')
    expect(run.steps[0].upstreamJobId).toBeNull()
    expect(run.steps[1].status).toBe('failed')
    expect(run.steps[1].upstreamJobId).toBe('axe_1:step:0')
    expect(svc.logs.listExecutions).toHaveBeenCalledWith(
      expect.objectContaining({ sheetId: 'sheet-a', limit: 50 }),
    )
  })

  // B3-11 — additive ruleName/sheetName (batched, read-only): existing bare ruleId/sheetId
  // are UNCHANGED; the new fields are purely additive.
  it('B3-11: includes ruleName/sheetName resolved from the batched name lookup', async () => {
    vi.mocked(resolveExecutionNameMaps).mockResolvedValue({
      ruleNames: new Map([['rule-1', 'Notify Customers']]),
      sheetNames: new Map([['sheet-a', 'Orders']]),
    })
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    const run = res.body.executions[0]
    // pre-existing bare ids are untouched (backward compatible)
    expect(run.ruleId).toBe('rule-1')
    expect(run.sheetId).toBe('sheet-a')
    // new additive fields
    expect(run.ruleName).toBe('Notify Customers')
    expect(run.sheetName).toBe('Orders')
    // batched: called once with the FULL id arrays (never per-row / N+1)
    expect(vi.mocked(resolveExecutionNameMaps)).toHaveBeenCalledTimes(1)
    const [, ruleIdsArg, sheetIdsArg] = vi.mocked(resolveExecutionNameMaps).mock.calls[0]
    expect(ruleIdsArg).toEqual(['rule-1'])
    expect(sheetIdsArg).toEqual(['sheet-a'])
  })

  // Load-bearing honest-fallback: a rule/sheet that was DELETED (absent from the resolved
  // maps — same observable shape as a real deleted row) must degrade to the raw id, and the
  // list must still return 200 — never throw/500 because a name lookup came up empty.
  it('B3-11: DEGRADES ruleName/sheetName to the raw id when the rule/sheet was deleted (honest fallback, no throw)', async () => {
    vi.mocked(resolveExecutionNameMaps).mockResolvedValue({ ruleNames: new Map(), sheetNames: new Map() })
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    const run = res.body.executions[0]
    expect(run.ruleName).toBe('rule-1') // falls back to the raw ruleId
    expect(run.sheetName).toBe('sheet-a') // falls back to the raw sheetId
  })

  // Same honest-fallback contract when the lookup itself THROWS (e.g. a transient DB error) —
  // must not 500 the whole monitoring list; every row just falls back to its raw id.
  it('B3-11: a name-lookup FAILURE never 500s the list — every row falls back to its raw id', async () => {
    vi.mocked(resolveExecutionNameMaps).mockRejectedValue(new Error('automation_rules temporarily unavailable'))
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    const run = res.body.executions[0]
    expect(run.ruleName).toBe('rule-1')
    expect(run.sheetName).toBe('sheet-a')
  })

  it('every step view passes the C1 normalizeWorkflowJob contract (error string-or-absent, never null)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    for (const step of res.body.executions[0].steps) {
      expect(() => normalizeWorkflowJob(step)).not.toThrow()
    }
    const [ok, failed] = res.body.executions[0].steps
    expect(ok.error).toBeUndefined() // success step → no error key (not null)
    expect(failed.error).toBe('boom')
  })

  it('status filter accepts BOTH C1 and legacy (resolved & success → stored legacy "success")', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    await request(pinned.url()).get('/api/multitable/automation-executions?status=resolved').expect(200)
    expect(svc.logs.listExecutions).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success' }))
    await request(pinned.url()).get('/api/multitable/automation-executions?status=success').expect(200)
    expect(svc.logs.listExecutions).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'success' }))
  })

  // 客户反馈 2026-09-24 #4c follow-up: the runs page loads no /context, so the list carries the instance business
  // timezone (same resolver and env contract as /context) — on the data branch and the empty-filter branch.
  it('carries the instance businessTimezone (default, env override, invalid env → default; empty branch too)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    try {
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', '')
      expect((await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)).body.businessTimezone).toBe('Asia/Shanghai')
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Asia/Tokyo')
      expect((await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)).body.businessTimezone).toBe('Asia/Tokyo')
      expect((await request(pinned.url()).get('/api/multitable/automation-executions?status=suspended').expect(200)).body)
        .toEqual({ executions: [], businessTimezone: 'Asia/Tokyo' })
      vi.stubEnv('MULTITABLE_BUSINESS_TIMEZONE', 'Not/AZone')
      expect((await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)).body.businessTimezone).toBe('Asia/Shanghai')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('future-state C1 filter (suspended) is legal but returns empty WITHOUT querying', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions?status=suspended').expect(200)
    expect(res.body.executions).toEqual([])
    expect(svc.logs.listExecutions).not.toHaveBeenCalled()
  })

  it('invalid status filter → 400 (no silent fallback)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    await request(pinned.url()).get('/api/multitable/automation-executions?status=bogus').expect(400)
    expect(svc.logs.listExecutions).not.toHaveBeenCalled()
  })

  it('limit clamps to [1,200] — including the limit=0 corner (→ 1, not the 50 default)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    await request(pinned.url()).get('/api/multitable/automation-executions?limit=5000').expect(200)
    expect(svc.logs.listExecutions).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 200 }))
    await request(pinned.url()).get('/api/multitable/automation-executions?limit=0').expect(200)
    expect(svc.logs.listExecutions).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1 }))
    await request(pinned.url()).get('/api/multitable/automation-executions?limit=-5').expect(200)
    expect(svc.logs.listExecutions).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1 }))
  })

  it('all runs routes (list + detail + retry + resume) are gated by requireAdminRole()', () => {
    vi.mocked(requireAdminRole).mockClear()
    buildApp(makeMockService())
    // exactly four guarded routes: list + detail + retry + A6-2 resume (POST /automation/resume)
    expect(vi.mocked(requireAdminRole)).toHaveBeenCalledTimes(4)
  })
})

describe('A2 runs API — GET /automation-executions/:id (detail)', () => {
  it('returns the run WITH snapshot blobs (detail view)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(res.body.id).toBe('axe_1')
    expect(res.body.status).toBe('resolved')
    expect(res.body.triggerEvent).toEqual({ recordId: 'rec1' }) // detail includes snapshot
    expect(res.body.ruleSnapshot).toEqual({ id: 'rule-1', name: 'Notify' })
    expect(svc.logs.getById).toHaveBeenCalledWith('axe_1')
  })

  it('A6-2: renders a SUSPENDED execution (out-of-band) — 200, status running, suspended step + C1 descriptor visible', async () => {
    // D2: the execution stays `running` while parked; the C1 job plane carries the `suspended` state.
    // B1: listByExecution returns a VALID C1 suspended job (with the suspend descriptor); the detail
    // route surfaces it as-is. The runs detail an admin opens mid-wait must render without throwing.
    const suspendedExec = {
      ...sampleExec, id: 'axe_susp', status: 'running', finishedAt: null,
      steps: [{ actionType: 'update_record', status: 'success', output: {}, durationMs: 1 }],
    }
    const suspendedJobs = [
      { id: 'axe_susp:job:0', executionId: 'axe_susp', stepKey: '0', status: 'resolved', upstreamJobId: null, result: null },
      { id: 'axe_susp:job:1', executionId: 'axe_susp', stepKey: '1', status: 'suspended', upstreamJobId: 'axe_susp:job:0', result: null, suspend: { reason: 'external_event', resumeToken: 'rt_mock' } },
    ]
    const svc = makeMockService(
      { getById: vi.fn().mockResolvedValue(suspendedExec) },
      { jobs: { listByExecution: vi.fn().mockResolvedValue(suspendedJobs) } },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_susp').expect(200)
    expect(res.body.statusLegacy).toBe('running') // execution stays running (D2)
    expect(res.body.status).toBe('running')        // legacy bridge: running → running
    // prefer-jobs: the valid C1 `suspended` job (with descriptor) is surfaced as-is, no throw.
    expect(res.body.steps).toHaveLength(2)
    expect(res.body.steps[1]).toMatchObject({ id: 'axe_susp:job:1', status: 'suspended', suspend: { reason: 'external_event' } })
  })

  it('404 when the execution is missing', async () => {
    const svc = makeMockService({ getById: vi.fn().mockResolvedValue(undefined) })
    pinned.setApp(buildApp(svc))
    await request(pinned.url()).get('/api/multitable/automation-executions/nope').expect(404)
  })

  it('503 when the service is not initialized', async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/multitable', createAutomationRoutes(() => undefined))
    pinned.setApp(app)
    await request(pinned.url()).get('/api/multitable/automation-executions').expect(503)
  })

  it('detail view surfaces retry provenance fields (null for a normal run)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(res.body).toHaveProperty('rerunOfExecutionId', null)
    expect(res.body).toHaveProperty('initiatedBy', null)
  })

  it('A6-1: detail PREFERS persisted jobs when present (job ids `:job:`), else falls back to legacy steps (`:step:`)', async () => {
    // jobs present → steps come from jobs
    const withJobs = makeMockService({}, {
      jobs: {
        listByExecution: vi.fn().mockResolvedValue([
          { id: 'axe_1:job:0', executionId: 'axe_1', stepKey: '0', status: 'resolved', upstreamJobId: null, result: { ok: true } },
          { id: 'axe_1:job:1', executionId: 'axe_1', stepKey: '1', status: 'failed', upstreamJobId: 'axe_1:job:0', error: 'boom' },
        ]),
      },
    })
    pinned.setApp(buildApp(withJobs))
    const r1 = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(r1.body.steps[0].id).toBe('axe_1:job:0') // from persisted jobs
    expect(withJobs.jobs.listByExecution).toHaveBeenCalledWith('axe_1')

    // no jobs → legacy steps fallback (synthesized `:step:` ids)
    const noJobs = makeMockService() // default jobs.listByExecution → []
    pinned.setApp(buildApp(noJobs))
    const r2 = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(r2.body.steps[0].id).toBe('axe_1:step:0') // legacy synth
  })

  it('A6-1: terminal execution falls back to legacy steps when persisted jobs are stale/non-terminal', async () => {
    const failedExec = {
      ...sampleExec,
      status: 'failed',
      error: 'job update failed',
      steps: [
        { actionType: 'send_webhook', status: 'success', output: { sideEffectRan: true }, durationMs: 4 },
      ],
    }
    const svc = makeMockService(
      { getById: vi.fn().mockResolvedValue(failedExec) },
      {
        jobs: {
          listByExecution: vi.fn().mockResolvedValue([
            { id: 'axe_1:job:0', executionId: 'axe_1', stepKey: '0', status: 'running', upstreamJobId: null, result: null },
          ]),
        },
      },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(res.body.status).toBe('failed')
    expect(res.body.steps[0].id).toBe('axe_1:step:0')
    expect(res.body.steps[0].status).toBe('resolved')
    expect(res.body.steps[0].result).toEqual({ sideEffectRan: true })
  })

  it('A6-1: detail falls back to legacy steps when persisted job rows are unreadable', async () => {
    const svc = makeMockService(
      {},
      {
        jobs: {
          listByExecution: vi.fn().mockRejectedValue(new Error('jobs table temporarily unavailable')),
        },
      },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_1').expect(200)
    expect(res.body.steps[0].id).toBe('axe_1:step:0')
    expect(res.body.steps[0].status).toBe('resolved')
  })
})

describe('A5 runs API — POST /automation-executions/:id/retry', () => {
  it('400 CONFIRM_SIDE_EFFECTS_REQUIRED when confirmSideEffects is not true (no run)', async () => {
    const svc = makeMockService()
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).post('/api/multitable/automation-executions/axe_1/retry').send({}).expect(400)
    expect(res.body.error.code).toBe('CONFIRM_SIDE_EFFECTS_REQUIRED')
    expect(svc.retryExecution).not.toHaveBeenCalled()
  })

  it('maps the service discriminated error to its status + code (e.g. 409 NOT_RETRYABLE)', async () => {
    const svc = makeMockService({}, {
      retryExecution: vi.fn().mockResolvedValue({ status: 409, code: 'NOT_RETRYABLE', message: 'only failed/skipped' }),
    })
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url())
      .post('/api/multitable/automation-executions/axe_1/retry')
      .send({ confirmSideEffects: true })
      .expect(409)
    expect(res.body.error.code).toBe('NOT_RETRYABLE')
  })

  it('success serializes the PERSISTED (redacted) row, never the raw in-memory execution (no secret leak)', async () => {
    // retryExecution returns the RAW in-memory execution: ruleSnapshot = current rule
    // (LIVE credentials) + steps with raw action output. record() only scrubs the DB row.
    const rawNew = {
      id: 'axe_new', ruleId: 'rule-1', status: 'success', triggeredBy: 'retry', triggeredAt: '2026-05-29T00:00:00.000Z',
      rerunOfExecutionId: 'axe_1', initiatedBy: 'admin1',
      ruleSnapshot: { id: 'rule-1', actions: [{ type: 'send_webhook', config: { token: 'LIVE-SECRET-TOKEN' } }] },
      steps: [{ actionType: 'send_webhook', status: 'failed', error: 'connect postgres://u:SECRETPW@h/db failed' }],
    }
    // getById returns what record() persisted — the REDACTED row.
    const redactedNew = {
      id: 'axe_new', ruleId: 'rule-1', status: 'success', triggeredBy: 'retry', triggeredAt: '2026-05-29T00:00:00.000Z',
      rerunOfExecutionId: 'axe_1', initiatedBy: 'admin1',
      ruleSnapshot: { id: 'rule-1', actions: [{ type: 'send_webhook', config: { token: '<redacted>' } }] },
      steps: [{ actionType: 'send_webhook', status: 'failed', error: 'connect postgres://<redacted>@h/db failed' }],
    }
    const svc = makeMockService(
      { getById: vi.fn().mockResolvedValue(redactedNew) },
      { retryExecution: vi.fn().mockResolvedValue({ execution: rawNew }) },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url())
      .post('/api/multitable/automation-executions/axe_1/retry')
      .send({ confirmSideEffects: true })
      .expect(200)
    // admin id from req.user → provenance; the third argument is the AOI-13 mirror read check (cases at the end)
    expect(svc.retryExecution).toHaveBeenCalledWith('axe_1', 'admin1', expect.any(Function))
    // response is built from the re-fetched persisted (redacted) row, not the raw execution
    expect(svc.logs.getById).toHaveBeenCalledWith('axe_new')
    expect(res.body.id).toBe('axe_new')
    expect(res.body.rerunOfExecutionId).toBe('axe_1')
    expect(res.body.initiatedBy).toBe('admin1')
    expect(res.body.status).toBe('resolved') // C1 mapping
    // the raw live credentials / raw action error MUST NOT appear in the response
    const serialized = JSON.stringify(res.body)
    expect(serialized).not.toContain('LIVE-SECRET-TOKEN')
    expect(serialized).not.toContain('SECRETPW')
  })

  it('falls back to a minimal SAFE body (no steps/snapshot) when the persisted row is unreadable', async () => {
    const rawNew = {
      id: 'axe_new', ruleId: 'rule-1', status: 'success', triggeredBy: 'retry', triggeredAt: '2026-05-29T00:00:00.000Z',
      rerunOfExecutionId: 'axe_1', initiatedBy: 'admin1',
      ruleSnapshot: { actions: [{ config: { token: 'LIVE-SECRET-TOKEN' } }] },
      steps: [{ actionType: 'send_webhook', status: 'failed', error: 'SECRETPW' }],
    }
    const svc = makeMockService(
      { getById: vi.fn().mockResolvedValue(undefined) }, // record() swallowed → not found
      { retryExecution: vi.fn().mockResolvedValue({ execution: rawNew }) },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url())
      .post('/api/multitable/automation-executions/axe_1/retry')
      .send({ confirmSideEffects: true })
      .expect(200)
    expect(res.body.id).toBe('axe_new')
    expect(res.body.status).toBe('resolved')
    expect(res.body.rerunOfExecutionId).toBe('axe_1')
    expect(res.body.initiatedBy).toBe('admin1')
    expect(res.body.steps).toBeUndefined() // never emit raw steps from the in-memory object
    expect(res.body.ruleSnapshot).toBeUndefined()
    const serialized = JSON.stringify(res.body)
    expect(serialized).not.toContain('LIVE-SECRET-TOKEN')
    expect(serialized).not.toContain('SECRETPW')
  })

  it('retry stays 200 (minimal safe body) when the persisted-row re-fetch THROWS — a log read must not 500 a retry whose side effects already ran', async () => {
    const rawNew = {
      id: 'axe_new', ruleId: 'rule-1', status: 'success', triggeredBy: 'retry', triggeredAt: '2026-05-29T00:00:00.000Z',
      rerunOfExecutionId: 'axe_1', initiatedBy: 'admin1',
      ruleSnapshot: { actions: [{ config: { token: 'LIVE-SECRET-TOKEN' } }] },
      steps: [{ actionType: 'send_webhook', status: 'failed', error: 'SECRETPW' }],
    }
    const svc = makeMockService(
      { getById: vi.fn().mockRejectedValue(new Error('db down')) }, // log READ throws
      { retryExecution: vi.fn().mockResolvedValue({ execution: rawNew }) },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url())
      .post('/api/multitable/automation-executions/axe_1/retry')
      .send({ confirmSideEffects: true })
      .expect(200) // NOT 500 — the retry ran; only the log read failed
    expect(res.body.id).toBe('axe_new')
    expect(res.body.status).toBe('resolved')
    expect(res.body.steps).toBeUndefined()
    expect(res.body.ruleSnapshot).toBeUndefined()
    const serialized = JSON.stringify(res.body)
    expect(serialized).not.toContain('LIVE-SECRET-TOKEN')
    expect(serialized).not.toContain('SECRETPW')
  })
})

describe('A6-2 — POST /automation/resume (admin-gated)', () => {
  it('400 when confirmSideEffects is not true (resume runs the tail\'s real side effects)', async () => {
    pinned.setApp(buildApp(makeMockService()))
    await request(pinned.url()).post('/api/multitable/automation/resume')
      .send({ resumeToken: 'tok' }).expect(400)
  })

  it('400 when resumeToken is missing', async () => {
    pinned.setApp(buildApp(makeMockService()))
    await request(pinned.url()).post('/api/multitable/automation/resume')
      .send({ confirmSideEffects: true }).expect(400)
  })

  it('maps the discriminated 404 (unknown token) to HTTP 404', async () => {
    const svc = makeMockService({}, {
      resumeExecution: vi.fn().mockResolvedValue({ status: 404, code: 'NOT_FOUND', message: 'Unknown resume token' }),
    })
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).post('/api/multitable/automation/resume')
      .send({ resumeToken: 'nope', confirmSideEffects: true }).expect(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })

  it('200 + run view (persisted-redacted) when resumeExecution returns an execution', async () => {
    const resumed = { ...sampleExec, status: 'success', initiatedBy: 'admin1' }
    const svc = makeMockService(
      { getById: vi.fn().mockResolvedValue(resumed) },
      { resumeExecution: vi.fn().mockResolvedValue({ execution: resumed }) },
    )
    pinned.setApp(buildApp(svc))
    const res = await request(pinned.url()).post('/api/multitable/automation/resume')
      .send({ resumeToken: 'tok', confirmSideEffects: true }).expect(200)
    expect(res.body.statusLegacy).toBe('success')
    expect(res.body.initiatedBy).toBe('admin1')
  })
})

// AOI-13 — with ATTENDANCE_SESSION_ORG_ENFORCE_V1 exactly on, a stored run whose sheet is an attendance mirror the
// session organization (the verified claim, nothing else) may not read is treated like an absent one, for an
// administrator too, and the refusal comes before any job read, name lookup or view. The real-database cases (the
// trigger paths, retry and resume side effects) live in attendance-mirror-fence-session-org.db.test.ts.
describe('AOI-13 — the attendance mirror fence on the runs API (switch on)', () => {
  const OWNER = 'org_aoi13_owner'
  const FOREIGN = 'org_aoi13_foreign'
  const PROJECT = OWNER + ATTENDANCE_MIRROR_PROJECT_SUFFIX
  const OBJECT = 'attendance_report_records'
  const MIRROR = deriveAttendanceMirrorSheetId(PROJECT, OBJECT)
  const VALUE = 'MIRROR-ROW-VALUE'
  const mirrorRun = (id: string) => ({ ...sampleExec, id, ruleId: 'rule-m', sheetId: MIRROR, triggerEvent: { recordId: 'rec-m', data: { fld_name: VALUE } } })
  const plainRun = (id: string) => ({ ...sampleExec, id, ruleId: 'rule-1', sheetId: 'sheet-a' })
  const nullSheetRun = (id: string) => ({ ...sampleExec, id, ruleId: 'rule-0', sheetId: undefined })

  beforeEach(() => {
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    fenceState.registryRows = [{ sheet_id: MIRROR, project_id: PROJECT, object_id: OBJECT }]
    fenceState.registryReads = []
    fenceState.fieldIds = { [MIRROR]: ['fld_name'], 'sheet-a': ['fld_title'] }
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  /** An administrator session; `claim` is the verified organization (absent: a claimless token). */
  function appFor(service: unknown, claim: string | undefined) {
    const app = express()
    app.use(express.json())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res, next) => {
      req.user = { id: 'admin1', role: 'admin', roles: ['admin'] }
      if (claim !== undefined) req.authenticatedTenantId = claim
      next()
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use('/api/multitable', createAutomationRoutes(service as any))
    return app
  }
  const NAMING_THE_OWNER = { 'x-tenant-id': OWNER, 'x-org-id': OWNER }
  const OWNER_QUERY = `orgId=${OWNER}&tenantId=${OWNER}`

  it('detail: another organization gets the absent body, before any job read; the claim alone decides', async () => {
    const absent = makeMockService({ getById: vi.fn().mockResolvedValue(undefined) })
    pinned.setApp(appFor(absent, FOREIGN))
    const absentRes = await request(pinned.url()).get('/api/multitable/automation-executions/axe_none').expect(404)

    for (const claim of [FOREIGN, undefined, '', OWNER.toUpperCase(), ` ${OWNER}x`]) {
      const svc = makeMockService({ getById: vi.fn().mockResolvedValue(mirrorRun('axe_m1')) })
      pinned.setApp(appFor(svc, claim))
      const res = await request(pinned.url())
        .get(`/api/multitable/automation-executions/axe_m1?${OWNER_QUERY}`)
        .set(NAMING_THE_OWNER)
      expect(res.status, String(claim)).toBe(404)
      expect(res.text, String(claim)).toBe(absentRes.text)
      expect(res.text).not.toContain(VALUE)
      expect(svc.jobs.listByExecution, String(claim)).not.toHaveBeenCalled()
    }
    expect(fenceState.registryReads.length).toBeGreaterThan(0)
    for (const params of fenceState.registryReads) expect(params).toEqual([[MIRROR], 'plugin-attendance'])
  })

  it('detail: the owning organization still reads the run, trigger event included', async () => {
    const svc = makeMockService({ getById: vi.fn().mockResolvedValue(mirrorRun('axe_m1')) })
    pinned.setApp(appFor(svc, OWNER))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions/axe_m1').expect(200)
    expect(res.text).toContain(VALUE)
    expect(svc.jobs.listByExecution).toHaveBeenCalledWith('axe_m1')
  })

  it('list: refused runs leave before the name lookup; runs without a sheet and of other sheets stay', async () => {
    const rows = [mirrorRun('axe_m1'), plainRun('axe_p1'), nullSheetRun('axe_n1')]
    const svc = makeMockService({ listExecutions: vi.fn().mockResolvedValue(rows) })
    pinned.setApp(appFor(svc, FOREIGN))
    const res = await request(pinned.url())
      .get(`/api/multitable/automation-executions?${OWNER_QUERY}`)
      .set(NAMING_THE_OWNER)
      .expect(200)
    expect(res.body.executions.map((run: { id: string }) => run.id)).toEqual(['axe_p1', 'axe_n1'])
    expect(res.text).not.toContain(MIRROR)
    expect(resolveExecutionNameMaps).toHaveBeenCalledTimes(1)
    const [, ruleIds, sheetIds] = vi.mocked(resolveExecutionNameMaps).mock.calls[0]
    expect(ruleIds).toEqual(['rule-1', 'rule-0'])
    expect(sheetIds).toEqual(['sheet-a', undefined])
    // Not a full page (3 < 50): no second read.
    expect(svc.logs.listExecutions).toHaveBeenCalledTimes(1)

    const owner = makeMockService({ listExecutions: vi.fn().mockResolvedValue(rows) })
    pinned.setApp(appFor(owner, OWNER))
    const ownerRes = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    expect(ownerRes.body.executions.map((run: { id: string }) => run.id)).toEqual(['axe_m1', 'axe_p1', 'axe_n1'])
  })

  it('list: a full page that held refused runs is read again without their sheets, so it refills', async () => {
    const listExecutions = vi.fn()
      .mockResolvedValueOnce([mirrorRun('axe_m2'), mirrorRun('axe_m1')])
      .mockResolvedValueOnce([nullSheetRun('axe_n1'), plainRun('axe_p1')])
    const svc = makeMockService({ listExecutions })
    pinned.setApp(appFor(svc, FOREIGN))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions?limit=2&status=success').expect(200)
    expect(res.body.executions.map((run: { id: string }) => run.id)).toEqual(['axe_n1', 'axe_p1'])
    expect(listExecutions).toHaveBeenCalledTimes(2)
    expect(listExecutions.mock.calls[0]).toEqual([{ sheetId: undefined, ruleId: undefined, status: 'success', limit: 2 }])
    expect(listExecutions.mock.calls[1]).toEqual([{ sheetId: undefined, ruleId: undefined, status: 'success', limit: 2, excludeSheetIds: [MIRROR] }])
    // One registry read: the second batch holds no derived-shape sheet id.
    expect(fenceState.registryReads).toEqual([[[MIRROR], 'plugin-attendance']])
  })

  it('list: the refill stops after its last round and the page is filtered as read (may be short)', async () => {
    // Every read brings a new refused mirror (a different organization each time), so the rounds run out.
    const orgs = Array.from({ length: 12 }, (_, index) => `org_aoi13_r${index}`)
    fenceState.registryRows = orgs.map((org) => ({
      sheet_id: deriveAttendanceMirrorSheetId(org + ATTENDANCE_MIRROR_PROJECT_SUFFIX, OBJECT),
      project_id: org + ATTENDANCE_MIRROR_PROJECT_SUFFIX,
      object_id: OBJECT,
    }))
    let call = 0
    const listExecutions = vi.fn(async () => {
      const sheetId = fenceState.registryRows[call].sheet_id
      call += 1
      return [{ ...sampleExec, id: `axe_r${call}`, sheetId }, plainRun(`axe_p${call}`)]
    })
    const svc = makeMockService({ listExecutions })
    pinned.setApp(appFor(svc, FOREIGN))
    const res = await request(pinned.url()).get('/api/multitable/automation-executions?limit=2').expect(200)
    // 1 read + 8 re-reads; the last read's readable row is the page.
    expect(listExecutions).toHaveBeenCalledTimes(9)
    expect(res.body.executions.map((run: { id: string }) => run.id)).toEqual(['axe_p9'])
  })

  it('retry and resume: the route hands the service a read check bound to the claim, not to a header or the query', async () => {
    for (const [claim, expected] of [[FOREIGN, false], [undefined, false], [OWNER, true]] as const) {
      const svc = makeMockService({}, {
        retryExecution: vi.fn().mockResolvedValue({ status: 404, code: 'NOT_FOUND', message: 'Execution axe_m1 not found' }),
        resumeExecution: vi.fn().mockResolvedValue({ status: 404, code: 'NOT_FOUND', message: 'Unknown resume token' }),
      })
      pinned.setApp(appFor(svc, claim))
      await request(pinned.url()).post(`/api/multitable/automation-executions/axe_m1/retry?${OWNER_QUERY}`)
        .set(NAMING_THE_OWNER).send({ confirmSideEffects: true, orgId: OWNER, tenantId: OWNER }).expect(404)
      await request(pinned.url()).post(`/api/multitable/automation/resume?${OWNER_QUERY}`)
        .set(NAMING_THE_OWNER).send({ resumeToken: 'tok', confirmSideEffects: true, orgId: OWNER, tenantId: OWNER }).expect(404)
      const retryCheck = svc.retryExecution.mock.calls[0][2] as (sheetId: unknown) => Promise<boolean>
      const resumeCheck = (svc.resumeExecution as ReturnType<typeof vi.fn>).mock.calls[0][2] as (sheetId: unknown) => Promise<boolean>
      for (const check of [retryCheck, resumeCheck]) {
        expect(await check(MIRROR), String(claim)).toBe(expected)
        expect(await check('sheet-a'), String(claim)).toBe(true)
        expect(await check(null), String(claim)).toBe(true)
        expect(await check(undefined), String(claim)).toBe(true)
      }
    }
  })

  it('a broken registry row refuses everyone, the owning organization included', async () => {
    fenceState.registryRows = [{ sheet_id: MIRROR, project_id: PROJECT, object_id: 'attendance_not_an_object' }]
    const svc = makeMockService({ getById: vi.fn().mockResolvedValue(mirrorRun('axe_m1')) })
    pinned.setApp(appFor(svc, OWNER))
    await request(pinned.url()).get('/api/multitable/automation-executions/axe_m1').expect(404)
    expect(svc.jobs.listByExecution).not.toHaveBeenCalled()
  })

  it('list: a broken registry row drops the run for everyone, the owning organization included', async () => {
    // The row of the detail case above: the attendance plugin's, at the mirror's id, with an object the plugin does
    // not have. Its verdict is "unreadable", which no session organization reads.
    fenceState.registryRows = [{ sheet_id: MIRROR, project_id: PROJECT, object_id: 'attendance_not_an_object' }]
    const rows = [mirrorRun('axe_m1'), plainRun('axe_p1'), nullSheetRun('axe_n1')]
    for (const claim of [OWNER, FOREIGN, undefined]) {
      vi.mocked(resolveExecutionNameMaps).mockClear()
      const svc = makeMockService({ listExecutions: vi.fn().mockResolvedValue(rows) })
      pinned.setApp(appFor(svc, claim))
      const res = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
      expect(res.body.executions.map((run: { id: string }) => run.id), String(claim)).toEqual(['axe_p1', 'axe_n1'])
      expect(res.text, String(claim)).not.toContain(MIRROR)
      expect(res.text, String(claim)).not.toContain(VALUE)
      // Dropped before the name lookup: the mirror run's rule is not looked up.
      const [, ruleIds] = vi.mocked(resolveExecutionNameMaps).mock.calls[0]
      expect(ruleIds, String(claim)).toEqual(['rule-1', 'rule-0'])
    }
    expect(fenceState.registryReads.length).toBeGreaterThan(0)
    for (const params of fenceState.registryReads) expect(params).toEqual([[MIRROR], 'plugin-attendance'])

    // Control: the same runs, with the well-formed row of the same mirror, are the owning organization's to read.
    fenceState.registryRows = [{ sheet_id: MIRROR, project_id: PROJECT, object_id: OBJECT }]
    const owner = makeMockService({ listExecutions: vi.fn().mockResolvedValue(rows) })
    pinned.setApp(appFor(owner, OWNER))
    const ownerRes = await request(pinned.url()).get('/api/multitable/automation-executions').expect(200)
    expect(ownerRes.body.executions.map((run: { id: string }) => run.id)).toEqual(['axe_m1', 'axe_p1', 'axe_n1'])
  })

  it('a failed registry read is a 500 with no run in it (never an open answer)', async () => {
    fenceState.registryRows = null as unknown as Array<Record<string, string>>
    const svc = makeMockService({ getById: vi.fn().mockResolvedValue(mirrorRun('axe_m1')), listExecutions: vi.fn().mockResolvedValue([mirrorRun('axe_m1')]) })
    pinned.setApp(appFor(svc, OWNER))
    const detail = await request(pinned.url()).get('/api/multitable/automation-executions/axe_m1').expect(500)
    const list = await request(pinned.url()).get('/api/multitable/automation-executions').expect(500)
    for (const res of [detail, list]) expect(res.text).not.toContain(VALUE)
    expect(svc.jobs.listByExecution).not.toHaveBeenCalled()
    expect(resolveExecutionNameMaps).not.toHaveBeenCalled()
  })
})

// AOI-13 — retry and resume read the mirror check from their THIRD argument, and the service treats an absent check as
// "no check" (the parameter is optional). So the fence holds only while every production call passes it. This census
// reads the source files under src (fs and a recursive walk, no shell) and pins the complete list of the places that
// name the two methods: the two definitions in the service and the two calls in the runs routes, each passing the
// route's read check as its third argument. A new call in a file the walk reads, an alias of either method, or a route
// call without the check changes the list. What it cannot see is listed at COMMENT_LINE below.
describe('AOI-13 — census of the production calls of AutomationService.retryExecution and resumeExecution', () => {
  const SRC_ROOT = join(__dirname, '..', '..', 'src')
  /**
   * A call, matched on the raw text: a member access (`.`, which `?.` ends with), optional whitespace, either name,
   * optional whitespace, an optional `?.` and the opening parenthesis.
   */
  const CALL = /\.\s*(retryExecution|resumeExecution)\s*(?:\?\.\s*)?\(/g
  /** Any mention of either name. Each one outside a comment line must be a call above or a definition below. */
  const MENTION = /\b(retryExecution|resumeExecution)\b/g
  /** A method definition: the line starts with `async` and the name. */
  const DEFINITION = /^\s*async\s+(retryExecution|resumeExecution)\s*\(/
  /**
   * Comments are recognized by LINE, never by span. A comment line starts with `//`, or starts with `/*` or `*` and
   * holds nothing but blanks after the close of a block comment on it; its mentions are not counted. Every other line
   * counts in full, comment text included, so such a misread adds an entry and fails the census. Still unseen: a call
   * on a continuation line that starts with `*` (read as a comment line), a method name computed at run time, and a
   * file with an extension the walk does not read (it reads .ts, .tsx, .js, .cjs, .mjs and .vue).
   */
  const COMMENT_LINE = /^\s*\/\/|^(?!.*\*\/\s*\S)\s*(?:\/\*|\*)/

  function sourceFiles(dir: string, found: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') sourceFiles(path, found)
      } else if (/\.(?:[cm]?[jt]s|tsx|vue)$/.test(entry.name)) {
        found.push(path)
      }
    }
    return found
  }

  /**
   * The top-level arguments of the call whose `(` is at `open`: brackets are balanced and string and template
   * literals are skipped, so a call inside an argument is one argument. A trailing comma adds no argument, so an
   * empty third argument counts as missing.
   */
  function callArguments(text: string, open: number): string[] {
    const parts: string[] = []
    let depth = 0
    let start = open + 1
    for (let index = open; index < text.length; index += 1) {
      const char = text[index]
      if (char === '"' || char === '\'' || char === '`') {
        for (index += 1; index < text.length && text[index] !== char; index += 1) {
          if (text[index] === '\\') index += 1
        }
      } else if (char === '(' || char === '[' || char === '{') {
        depth += 1
      } else if (char === ')' || char === ']' || char === '}') {
        depth -= 1
        if (depth === 0) {
          parts.push(text.slice(start, index).trim())
          if (parts[parts.length - 1] === '') parts.pop()
          return parts
        }
      } else if (char === ',' && depth === 1) {
        parts.push(text.slice(start, index).trim())
        start = index + 1
      }
    }
    throw new Error(`unbalanced call at offset ${open}`)
  }

  const lineStarts = (text: string): number[] => [0, ...[...text.matchAll(/\n/g)].map((match) => (match.index ?? 0) + 1)]
  const lineAt = (starts: number[], offset: number): number => {
    let line = 0
    while (line + 1 < starts.length && starts[line + 1] <= offset) line += 1
    return line
  }

  function census(): { files: string[]; sites: string[] } {
    const files = sourceFiles(SRC_ROOT).map((file) => relative(SRC_ROOT, file).split(sep).join('/')).sort()
    const sites: string[] = []
    for (const file of files) {
      const text = readFileSync(join(SRC_ROOT, file), 'utf8')
      if (!text.includes('retryExecution') && !text.includes('resumeExecution')) continue
      const starts = lineStarts(text)
      const lines = text.split('\n')
      const isCode = (offset: number) => !COMMENT_LINE.test(lines[lineAt(starts, offset)])
      const inCalls = new Set<number>()
      for (const match of text.matchAll(CALL)) {
        const at = match.index ?? 0
        if (!isCode(at)) continue
        const name = match[1]
        inCalls.add(at + match[0].indexOf(name))
        const args = callArguments(text, at + match[0].length - 1)
        sites.push(`${file} call ${name} args=${args.length} third=${args[2] ?? ''}`)
      }
      for (const match of text.matchAll(MENTION)) {
        const at = match.index ?? 0
        if (!isCode(at) || inCalls.has(at)) continue
        const line = lines[lineAt(starts, at)]
        sites.push(DEFINITION.test(line) ? `${file} definition ${match[1]}` : `${file} other ${match[1]}: ${line.trim()}`)
      }
    }
    return { files, sites: sites.sort() }
  }

  it('the walk reads the whole source tree, the two files that hold the methods and the calls included', () => {
    const { files } = census()
    expect(files.length).toBeGreaterThan(1000)
    expect(files).toEqual(expect.arrayContaining(['multitable/automation-service.ts', 'routes/automation.ts']))
  })

  it('the only calls are the two route calls, each passing the route\'s mirror read check as its third argument', () => {
    expect(census().sites).toEqual([
      'multitable/automation-service.ts definition resumeExecution',
      'multitable/automation-service.ts definition retryExecution',
      'routes/automation.ts call resumeExecution args=3 third=runsSheetReadCheck(req)',
      'routes/automation.ts call retryExecution args=3 third=runsSheetReadCheck(req)',
    ])
  })
})
