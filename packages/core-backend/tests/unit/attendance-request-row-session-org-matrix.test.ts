import { resolve } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  captureOrgMatrix, ID, PROFILE, SESSION,
  type Call, type MatrixData, type MatrixMode, type MatrixOutputs,
} from '../utils/attendance-session-org-matrix-harness'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const routes = [
  { id: 'P39210', method: 'PUT', path: '/requests/:id', kind: 'request_pending_edit' },
  { id: 'P40330', method: 'POST', path: '/requests/:id/approve', kind: 'request_decision', action: 'approve' },
  { id: 'P40336', method: 'POST', path: '/requests/:id/reject', kind: 'request_decision', action: 'reject' },
  { id: 'P40342', method: 'POST', path: '/requests/:id/cancel', kind: 'request_cancel' },
  { id: 'P40348', method: 'DELETE', path: '/requests/:id', kind: 'request_cancel' },
] as const
const editAlias = { ...routes[0], id: 'editAlias', method: 'POST', path: '/requests/:id/update' } as const
type Route = typeof routes[number] | typeof editAlias
const cases = ['ordinary', 'identity', 'selector', 'claimless', 'trip', 'tripRefusal', 'foreignTrip', 'foreignRow', 'legacy', 'legacy_compat', 'replay'] as const
type Case = typeof cases[number]
const unavailableCases = ['ordinary', 'selector', 'claimless'] as const
type Command = { kind: string; routeInput: MatrixData }
type Query = (sql: string, binds?: unknown[]) => Promise<MatrixData[]>
type Prepare = (trx: { query: Query }, input: MatrixData, operation: Command) => Promise<unknown>
type Adapters = Record<string, {
  prepareIdentity: Prepare
  prepare: Prepare
  observeFreshWritePosture?(posture: string): void
  prepareFreshTimezoneContext(trx: { query: Query }, identity: unknown, input: MatrixData, operation: Command): Promise<unknown>
}>

const tripProbe = "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'"
const platformAdminLookup = 'SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1'
const actor = 'actor'
const subject = 'subject'
const legacyBody = { comment: 'synthetic decision' }
const editBody = { reason: 'synthetic edit' }
const notFound = JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'Request not found' } })
// The legacy edit response carries the database's snake-case row fields. Its HTTP
// event historically looks for camel-case keys, so the fallback values are significant.
function completedResponse(kind: string, action: unknown) {
  if (kind === 'request_pending_edit') return { ok: true, data: {
    request: { id: ID, org_id: PROFILE, user_id: subject, status: 'pending', reason: editBody.reason },
  } }
  if (kind === 'request_cancel') return { ok: true, data: {
    requestId: ID, status: 'cancelled', orgId: PROFILE, userId: subject, reversal: null,
  } }
  return { ok: true, data: {
    requestId: ID, status: action === 'approve' ? 'approved' : 'rejected',
    record: null, orgId: null, userId: subject, approvalStep: { index: 0, total: 1 },
  } }
}

function expectedEvent(route: Route): Call {
  if (route.kind === 'request_pending_edit') {
    // captureOrgMatrix serializes an explicitly undefined property to this sentinel.
    return ['attendance.request.updated', { requestId: ID, orgId: 'default', userId: { $undefined: true } }]
  }
  if (route.kind === 'request_cancel') {
    return ['attendance.request.cancelled', { requestId: ID, status: 'cancelled', orgId: PROFILE, userId: subject }]
  }
  return ['attendance.resolved', {
    requestId: ID, status: route.action === 'approve' ? 'approved' : 'rejected', orgId: null, userId: subject,
  }]
}

function request(route: Route, key: Case) {
  return {
    params: { id: ID },
    user: { id: actor, name: 'Actor', role: 'admin', roles: ['admin'], ...(key === 'trip' ? {} : { orgId: PROFILE }) },
    authenticatedTenantId: key === 'claimless' ? undefined : SESSION,
    body: {
      ...(route.kind === 'request_pending_edit' ? editBody : legacyBody),
      ...(key === 'legacy_compat' || key === 'replay' ? { operationId: '22222222-2222-4222-8222-222222222222' } : {}),
    },
    query: key === 'selector' ? { orgId: PROFILE } : {},
    headers: {}, ip: null, get: () => 'synthetic-agent', correlationId: 'synthetic-request',
  }
}

function command(route: Route, orgId: string | null, named: string | null) {
  const routeInput = route.kind === 'request_pending_edit'
    ? {
        actorId: actor, tokenSubjectUserId: actor, requesterName: 'Actor',
        orgId, requestId: ID, requestBody: editBody, requestNamedOrgId: named,
      }
    : {
        actorId: actor, tokenSubjectUserId: actor, actorName: 'Actor',
        orgId, requestId: ID, ...('action' in route ? { action: route.action } : {}),
        requestBody: legacyBody, ipAddress: null, userAgent: 'synthetic-agent',
      }
  return { kind: route.kind, operationId: null, correlationId: 'synthetic-request', routeVariant: null, routeInput }
}

// The statement text (including identity-query whitespace), bind positions and frame above are
// from 7c083767f. Exercise both preparation entry points independently so a scoped identity read
// cannot mask an unscoped full-row read later in preparation.
function lookup(route: Route, key: Case, orgId: string | null): Call {
  const predicate = orgId ? ' AND org_id = $2' : ''
  const cast = route.kind === 'request_pending_edit' ? '' : '::uuid'
  const sql = key === 'identity'
    ? `SELECT id, org_id, user_id, approval_instance_id, request_type
               FROM attendance_requests
              WHERE id = $1::uuid${predicate}
              LIMIT 1`
    : `SELECT * FROM attendance_requests WHERE id = $1${cast}${predicate}`
  return [sql, orgId ? [ID, orgId] : [ID]]
}

function capture(mode: MatrixMode, boundaryAvailable = true) {
  let key: Case = 'ordinary'
  return captureOrgMatrix(mode, pluginDir, {
    routes: [...routes, editAlias], cases: () => boundaryAvailable ? [...cases] : [...unavailableCases], request,
    seed(_route, variant) {
      key = variant
      // Exercise the real RBAC checks in the enforce capture. The plugin reads
      // user_roles for platform admins, independently of the JWT role claims.
      if (mode === 'enforce') vi.stubEnv('RBAC_BYPASS', 'false')
    },
    foreignSnapshot: () => '',
    query: async (sql, binds) => {
      if (mode === 'enforce' && sql === platformAdminLookup && binds[0] === actor && binds[1] === 'admin') {
        return [{ '?column?': 1 }]
      }
      if (sql === tripProbe) {
        if (key === 'trip' || key === 'tripRefusal') return [{ org_id: SESSION }]
        if (key === 'foreignTrip') return [{ org_id: PROFILE }]
      }
      return []
    },
    services: !boundaryAvailable ? undefined : (record) => ({
      attendanceW4SegmentCalculation: {
        resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy' }),
        createRequestOperationBoundary: ({ adapters }: { adapters: Adapters }) => ({
          async execute(input: Command) {
            record('execute', input)
            if (key === 'legacy' || key === 'legacy_compat' || key === 'replay') {
              return { kind: key, response: completedResponse(input.kind, input.routeInput.action) }
            }
            const query: Query = async (sql, binds = []) => {
              record(sql, binds)
              if (mode === 'enforce' && binds[0] === actor
                  && sql.includes("ur.role_id = 'admin'") && sql.includes('AS platform_admin')) {
                return [{ platform_admin: true }]
              }
              if (key !== 'foreignRow' && key !== 'foreignTrip') return []
              // Model the foreign row being visible only to the unscoped query or to its own org.
              if (sql.includes('FROM attendance_requests') && binds[0] === ID
                && (!/AND org_id\s*=\s*\$2/.test(sql) || binds[1] === PROFILE)) {
                return [{
                  id: ID, org_id: PROFILE, user_id: subject, status: 'rejected',
                  request_type: key === 'foreignTrip' ? 'business_trip' : 'leave',
                }]
              }
              return []
            }
            const adapter = adapters[input.kind]
            if (key === 'foreignRow' && input.kind === 'request_pending_edit') {
              const identity = await adapter.prepareIdentity({ query }, input.routeInput, input)
              adapter.observeFreshWritePosture?.('legacy_projection_only')
              await adapter.prepareFreshTimezoneContext({ query }, identity, input.routeInput, input)
            }
            const prepare = key === 'identity' ? adapter.prepareIdentity : adapter.prepare
            await prepare({ query }, input.routeInput, input)
            throw new Error('synthetic rollback after preparation')
          },
        }),
      },
    }),
  })
}

const results = {} as Record<'off' | 'shadow' | 'enforce', MatrixOutputs<Case>>
const withoutBoundary = {} as typeof results
beforeAll(async () => {
  for (const mode of ['off', 'shadow', 'enforce'] as const) {
    results[mode] = await capture(mode)
    withoutBoundary[mode] = await capture(mode, false)
  }
})

it('POST /requests/:id/update shares the PUT handler and its route family in all modes', () => {
  for (const mode of ['off', 'shadow', 'enforce'] as const) {
    for (const key of cases) {
      const alias = results[mode][editAlias.id][key]!
      expect(alias.sharesPutHandler, mode + ' ' + key).toBe(true)
      expect(alias.run).toEqual(results[mode][routes[0].id][key]!.run)
      if (mode === 'shadow') {
        const counts = alias.deltas.filter(d => d.outcome === 'attempted')
        expect(counts.map(d => [d.routeFamily, d.count])).toEqual([['PUT /api/attendance/requests/:id', 1]])
      }
    }
  }
})

describe.each(routes)('AOI-5 $id $method $path', route => {
  const cell = (mode: keyof typeof results, key: Case) => results[mode][route.id][key]!
  const routeFamily = route.method + ' /api/attendance' + route.path
  // Edit, cancel and delete run the route permission guard before resolving the scope.
  const enforceRbacCalls: Call[] = route.kind === 'request_decision' ? [] : [[platformAdminLookup, [actor, 'admin']]]

  it('preserves the baseline boundary input, SQL text and binds with enforcement off', () => {
    for (const key of ['ordinary', 'identity', 'selector', 'claimless', 'trip'] as const) {
      const orgId = key === 'trip' ? SESSION : null
      const expected = {
        calls: [
          [tripProbe, [ID]],
          ['execute', command(route, orgId, key === 'selector' ? PROFILE : null)],
          lookup(route, key, orgId),
        ],
        status: 404, headers: {}, bytes: notFound,
      }
      expect(cell('off', key).run, key).toEqual(expected)
      expect(cell('shadow', key).run, key).toEqual(expected)
    }
  })

  it('preserves baseline success response bytes, legacy event arguments and silent replays', () => {
    const bytes = JSON.stringify(completedResponse(route.kind, 'action' in route ? route.action : null))
    for (const key of ['legacy', 'legacy_compat', 'replay'] as const) {
      const events = key === 'replay' ? [] : [expectedEvent(route)]
      for (const mode of ['off', 'shadow'] as const) {
        const { run } = cell(mode, key)
        expect({ status: run.status, headers: run.headers, bytes: run.bytes }, mode + ' ' + key)
          .toEqual({ status: 200, headers: {}, bytes })
        expect(run.calls[0]).toEqual([tripProbe, [ID]])
        expect(run.calls[1][0]).toBe('execute')
        expect(run.calls.slice(2), mode + ' ' + key).toEqual(events)
      }
    }
  })

  it('filters foreign rows by the session org, including for a platform admin', () => {
    for (const key of ['foreignRow', 'foreignTrip', 'tripRefusal', 'identity', 'ordinary'] as const) {
      const phase = key === 'foreignRow' && route.kind === 'request_pending_edit' ? 'identity' : key
      expect(cell('enforce', key).run, key).toEqual({
        calls: [...enforceRbacCalls, ['execute', command(route, SESSION, SESSION)], lookup(route, phase, SESSION)],
        status: 404, headers: {}, bytes: notFound,
      })
    }
  })

  it('rejects an absent claim and a mismatched selector before reading or executing', () => {
    for (const [key, status, code, message] of [
      ['claimless', 403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required'],
      ['selector', 404, 'NOT_FOUND', 'Organization not found'],
    ] as const) {
      expect(cell('enforce', key).run).toEqual({
        status, bytes: JSON.stringify({ ok: false, error: { code, message } }), headers: {}, calls: enforceRbacCalls,
      })
    }
  })

  it('preserves the unavailable-boundary 503 and still enforces session refusals before access', () => {
    const unavailable = {
      status: 503, headers: {}, calls: [], bytes: JSON.stringify({
        ok: false, error: { code: 'W4_WRITE_BOUNDARY_UNAVAILABLE', message: 'Canonical attendance write boundary unavailable' },
      }),
    }
    for (const key of unavailableCases) {
      for (const mode of ['off', 'shadow'] as const) {
        expect(withoutBoundary[mode][route.id][key]!.run, mode + ' ' + key).toEqual(unavailable)
      }
      const expected = key === 'ordinary' ? { ...unavailable, calls: enforceRbacCalls } : cell('enforce', key).run
      expect(withoutBoundary.enforce[route.id][key]!.run, key).toEqual(expected)
    }
  })

  it('counts the prepared row of another org once under its own route family on rollback', () => {
    const { run, deltas } = cell('shadow', 'foreignRow')
    expect(run).toEqual(cell('off', 'foreignRow').run)
    const counted = deltas.filter(d => d.outcome === 'attempted')
    expect(counted.map(d => [d.routeFamily, d.count])).toEqual([[routeFamily, 1]])
    const rows = deltas.filter(d => ['started', 'deduped'].includes(d.outcome))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      routeFamily, count: 1, categories: { row: 'different', proposed: 'not_found', txn: 'rollback' },
    })
  })

  it('arms the request before the legacy trip refusal and counts a replay as unreached', () => {
    for (const [key, txn] of [['tripRefusal', 'refused_pre_txn'], ['replay', 'commit']] as const) {
      const { run, deltas } = cell('shadow', key)
      expect(run).toEqual(cell('off', key).run)
      expect(run.status).toBe(key === 'tripRefusal' ? 404 : 200)
      const attempts = deltas.filter(d => d.outcome === 'attempted')
      expect(attempts.map(d => [d.routeFamily, d.count])).toEqual([[routeFamily, 1]])
      const rows = deltas.filter(d => ['started', 'deduped'].includes(d.outcome))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        routeFamily, count: 1, categories: {
          row: 'unreached', derivation: route.kind === 'request_pending_edit' ? 'unreached' : 'na', txn,
        },
      })
    }
  })
})
