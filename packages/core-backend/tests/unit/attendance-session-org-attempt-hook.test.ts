import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  ATTENDANCE_REQUEST_OPERATION_KINDS_V1,
  createAttendanceRequestOperationBoundaryV1,
} from '../../src/attendance/w4c3b-request-operation-boundary'
import { runAttendanceResultOperationTransactionV1 } from '../../src/attendance/w4c0-operation-registry'

// AOI-0 round 2, H4: the final classification of a request never comes from an earlier transaction
// attempt, including an attempt that fails at BEGIN or set_config before its body runs. The core
// runner calls an optional attempt observer at the start of every attempt; the request boundary
// passes the plugin's hook to it; the plugin passes the hook only in shadow mode. Without a hook the
// runner calls nothing and sends exactly the same statements.

const require = createRequire(import.meta.url)
const shadow = require('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs') as any

const ORG = 'org-session-a'
const DECISION = 'POST /api/attendance/requests/:id/approve'
const AMPLE = { total: 1, idle: 1, waiting: 0, max: 20 }

const sqlError = (code: string) => Object.assign(new Error(`test: ${code}`), { code })

type Failure = { at: 'BEGIN' | 'set_config' | 'COMMIT'; code: string } | null

/** The runner's caller-supplied connection: idle on entry, scripted failures per attempt. */
function scriptedConnection(failures: Failure[], events: string[] = []) {
  const sent: string[] = []
  let attempt = -1
  const client = {
    async query(sql: string) {
      sent.push(sql)
      events.push(sql)
      if (sql === 'SAVEPOINT w4c5_idle_probe') throw { code: '25P01' }
      if (sql.startsWith('BEGIN')) attempt += 1
      const failure = failures[attempt] ?? null
      if (failure?.at === 'BEGIN' && sql.startsWith('BEGIN')) throw sqlError(failure.code)
      if (failure?.at === 'set_config' && sql.startsWith('SELECT set_config')) throw sqlError(failure.code)
      if (failure?.at === 'COMMIT' && sql === 'COMMIT') throw sqlError(failure.code)
      return { rows: [] }
    },
  }
  return { client, sent }
}

/** A shadow recorder whose day is known (its first beat answered), on a database that only answers the beat. */
async function calibratedRecorder() {
  const db = {
    poolHeadroom: () => AMPLE,
    async transaction(callback: (trx: { query: (sql: string) => Promise<unknown[]> }) => Promise<unknown>) {
      return callback({
        async query(sql: string) {
          if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
          if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
          return []
        },
      })
    },
  }
  const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db })
  expect(await recorder.flush()).toEqual({ ok: true })
  return recorder
}

/** What the recorder counted for the decision family, other than `attempted`. */
function decisionOutcomes(recorder: any) {
  return recorder.snapshotForTesting().deltas
    .filter((delta: { routeFamily: string; outcome: string }) => delta.routeFamily === DECISION && delta.outcome !== 'attempted')
    .map((delta: { outcome: string; categories: Record<string, string> }) => ({ outcome: delta.outcome, row: delta.categories.row, txn: delta.categories.txn }))
}

const inertAdapter = () => ({
  prepareIdentity: vi.fn(async () => { throw new Error('test: the body must not run') }),
  prepare: vi.fn(async () => { throw new Error('test: the body must not run') }),
  execute: vi.fn(async () => { throw new Error('test: the body must not run') }),
})
const inertAdapters = () => Object.fromEntries(ATTENDANCE_REQUEST_OPERATION_KINDS_V1.map((kind) => [kind, inertAdapter()])) as any

const decisionInput = { kind: 'request_decision', operationId: null, correlationId: 'aoi0-h4', routeVariant: null, routeInput: {} }

describe('AOI-0 H4: the runner\'s attempt observer, with the shadow recorder', () => {
  it.each([
    ['BEGIN', { at: 'BEGIN', code: '57P01' }],
    ['set_config', { at: 'set_config', code: '57P01' }],
  ] as const)('attempt one sees an equal row and loses serialization at COMMIT; attempt two fails at %s: the request is not trivial', async (_label, second) => {
    const recorder = await calibratedRecorder()
    const config = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1({ request_decision: inertAdapter() }, recorder)
    const { client, sent } = scriptedConnection([{ at: 'COMMIT', code: '40001' }, second])
    let bodies = 0
    await expect(shadow.runAttendanceSessionOrgShadowSlotV1(
      recorder,
      { routeFamily: DECISION, req: { authenticatedTenantId: ORG, body: {}, query: {}, headers: {} }, userId: 'approver-1', expects: shadow.EXPECTS_ROW },
      () => runAttendanceResultOperationTransactionV1(client, async () => {
        bodies += 1
        // the decision adapter's row fetch: a row of the session org
        shadow.observeAttendanceSessionOrgShadowRowV1(recorder, ORG)
        return 'decided'
      }, undefined, { onAttemptStart: config.onTransactionAttemptStart }),
    )).rejects.toMatchObject({ code: '57P01' })
    expect(bodies).toBe(1)
    expect(sent.filter((sql) => sql.startsWith('BEGIN'))).toHaveLength(2)
    expect(decisionOutcomes(recorder)).toEqual([{ outcome: 'started', row: 'unreached', txn: 'rollback' }])
  })

  it.each(['commit', 'rollback'] as const)('counts edit Lock-11 subject_check once after a serialization retry on %s', async (txn) => {
    const recorder = await calibratedRecorder()
    const routeFamily = 'PUT /api/attendance/requests/:id'
    const slot = {
      routeFamily, req: { authenticatedTenantId: ORG }, userId: 'editor', expects: shadow.EXPECTS_ROW_AND_DERIVATION,
    }
    const config = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1({ request_pending_edit: inertAdapter() }, recorder)
    const { client } = scriptedConnection([{ at: 'COMMIT', code: '40001' }, null])
    let attempts = 0
    const result = shadow.runAttendanceSessionOrgShadowSlotV1(recorder, slot, () =>
      runAttendanceResultOperationTransactionV1(client, async () => {
        attempts += 1
        shadow.observeAttendanceSessionOrgShadowRowV1(recorder, ORG)
        shadow.observeAttendanceSessionOrgShadowDerivationV1(recorder, { orgId: 'subject-org', subjectUserId: 'subject' })
        if (attempts === 2 && txn === 'rollback') throw sqlError('23514')
        return 'edited'
      }, undefined, { onAttemptStart: config.onTransactionAttemptStart }),
    )
    if (txn === 'rollback') await expect(result).rejects.toMatchObject({ code: '23514' })
    else await expect(result).resolves.toBe('edited')
    expect(attempts).toBe(2)
    await recorder.whenIdleForTesting()
    const deltas = recorder.snapshotForTesting().deltas.filter((delta: { routeFamily: string }) => delta.routeFamily === routeFamily)
    const attemptsCounted = deltas.filter((delta: { outcome: string }) => delta.outcome === 'attempted')
    expect(attemptsCounted).toHaveLength(1)
    expect(attemptsCounted[0].count).toBe(1)
    const classifications = deltas.filter((delta: { outcome: string }) => ['started', 'deduped', 'trivial'].includes(delta.outcome))
    expect(classifications).toHaveLength(1)
    expect(classifications[0]).toMatchObject({ count: 1, categories: {
      row: 'equal', derivation: 'different', proposed: 'subject_check', txn,
    } })
  })

  it('positive control: without the observer, the same run keeps attempt one\'s row and is classified trivial (the defect H4 removes)', async () => {
    const recorder = await calibratedRecorder()
    const { client } = scriptedConnection([{ at: 'COMMIT', code: '40001' }, { at: 'BEGIN', code: '57P01' }])
    await expect(shadow.runAttendanceSessionOrgShadowSlotV1(
      recorder,
      { routeFamily: DECISION, req: { authenticatedTenantId: ORG, body: {}, query: {}, headers: {} }, userId: 'approver-1', expects: shadow.EXPECTS_ROW },
      () => runAttendanceResultOperationTransactionV1(client, async () => {
        shadow.observeAttendanceSessionOrgShadowRowV1(recorder, ORG)
        return 'decided'
      }),
    )).rejects.toMatchObject({ code: '57P01' })
    expect(decisionOutcomes(recorder)).toEqual([{ outcome: 'trivial', row: 'equal', txn: 'rollback' }])
  })

  it('the observer runs before each attempt\'s first statement, adds no statement, and a throw from it changes nothing', async () => {
    const script: Failure[] = [{ at: 'set_config', code: '40001' }, { at: 'COMMIT', code: '40P01' }, null]
    const events: string[] = []
    const observed = scriptedConnection(script, events)
    const observer = { onAttemptStart: vi.fn(() => { events.push('<attempt>') }) }
    await expect(runAttendanceResultOperationTransactionV1(observed.client, async () => 'ok', undefined, observer)).resolves.toBe('ok')
    expect(observer.onAttemptStart).toHaveBeenCalledTimes(3)
    // each attempt marker sits right before that attempt's BEGIN
    events.forEach((event, index) => {
      if (event === '<attempt>') expect(events[index + 1]).toMatch(/^BEGIN/)
      if (event.startsWith('BEGIN')) expect(events[index - 1]).toBe('<attempt>')
    })
    const plain = scriptedConnection(script)
    await expect(runAttendanceResultOperationTransactionV1(plain.client, async () => 'ok')).resolves.toBe('ok')
    expect(observed.sent).toEqual(plain.sent)
    const throwing = scriptedConnection(script)
    await expect(runAttendanceResultOperationTransactionV1(throwing.client, async () => 'ok', undefined, {
      onAttemptStart: () => { throw new Error('test: observer failure') },
    })).resolves.toBe('ok')
    expect(throwing.sent).toEqual(plain.sent)
  })
})

describe('AOI-0 H4: the request boundary passes the hook to the runner, and only when given one', () => {
  const connectionProvider = (script: Failure[]) => {
    const connection = scriptedConnection(script)
    const release = vi.fn()
    return { ...connection, release, acquireConnection: async () => ({ client: connection.client, release }) }
  }

  it('calls onTransactionAttemptStart once per attempt, also for attempts that fail before the body', async () => {
    const provider = connectionProvider([{ at: 'set_config', code: '40001' }, { at: 'BEGIN', code: '57P01' }])
    const marks: number[] = []
    const onTransactionAttemptStart = vi.fn(() => { marks.push(provider.sent.length) })
    const adapters = inertAdapters()
    const boundary = createAttendanceRequestOperationBoundaryV1({ adapters, acquireConnection: provider.acquireConnection, onTransactionAttemptStart })
    await expect(boundary.execute(decisionInput as any)).rejects.toMatchObject({ code: '57P01' })
    expect(onTransactionAttemptStart).toHaveBeenCalledTimes(2)
    // before the first BEGIN (after the idle probe), and before the second (after the first ROLLBACK)
    expect(marks.map((count) => provider.sent[count])).toEqual([
      'BEGIN ISOLATION LEVEL SERIALIZABLE',
      'BEGIN ISOLATION LEVEL SERIALIZABLE',
    ])
    expect(adapters.request_decision.prepareIdentity).not.toHaveBeenCalled()
    expect(provider.release).toHaveBeenCalledTimes(1)
  })

  it('without a hook (mode off) the boundary sends exactly the same statements; a hook that is not a function is refused', async () => {
    const script: Failure[] = [{ at: 'set_config', code: '40001' }, { at: 'BEGIN', code: '57P01' }]
    const hooked = connectionProvider(script)
    await expect(createAttendanceRequestOperationBoundaryV1({
      adapters: inertAdapters(), acquireConnection: hooked.acquireConnection, onTransactionAttemptStart: () => undefined,
    }).execute(decisionInput as any)).rejects.toMatchObject({ code: '57P01' })
    const plain = connectionProvider(script)
    await expect(createAttendanceRequestOperationBoundaryV1({
      adapters: inertAdapters(), acquireConnection: plain.acquireConnection,
    }).execute(decisionInput as any)).rejects.toMatchObject({ code: '57P01' })
    expect(plain.sent).toEqual(hooked.sent)
    expect(() => createAttendanceRequestOperationBoundaryV1({
      adapters: inertAdapters(), acquireConnection: plain.acquireConnection, onTransactionAttemptStart: 'yes' as any,
    })).toThrow(expect.objectContaining({ code: 'W4C3B_REQUEST_ADAPTERS_INVALID' }))
  })

  it('the core port in src/index.ts hands the plugin\'s hook to the boundary', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../src/index.ts'), 'utf8')
    const start = source.indexOf('createRequestOperationBoundary: (config: {')
    expect(start).toBeGreaterThan(-1)
    const port = source.slice(start, source.indexOf('acquireConnection: async () =>', start))
    expect(port).toContain('onTransactionAttemptStart?: () => void')
    expect(port).toContain('createAttendanceRequestOperationBoundaryV1({')
    expect(port).toContain('onTransactionAttemptStart: config.onTransactionAttemptStart,')
  })
})
