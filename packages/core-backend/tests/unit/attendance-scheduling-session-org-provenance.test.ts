import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { captureOrgMatrix, ID, PROFILE, selectorRequest, SESSION } from '../utils/attendance-session-org-matrix-harness'
import type { MatrixMode, Run } from '../utils/attendance-session-org-matrix-harness'

const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const lotId = '22222222-2222-4222-8222-222222222222'
const runId = '33333333-3333-4333-8333-333333333333'
const backfill = { id: 'P52696', method: 'POST', path: '/annual-leave-expiry-backfill' }
const cases = ['local', 'foreignItem', 'missingItem', 'foreignRun', 'missingRun'] as const
type Provenance = typeof cases[number]

async function runBackfill(mode: MatrixMode, dryRun: boolean) {
  let provenance: Provenance = 'local'
  return captureOrgMatrix(mode, pluginDir, {
    routes: [backfill],
    cases: () => [...cases],
    seed: (_route, key) => { provenance = key },
    request: () => selectorRequest('matching', { dryRun }, {}),
    foreignSnapshot: () => '',
    async query(sql, params) {
      if (sql.includes('FROM attendance_leave_balances b')) {
        // Resolve the joins over a fixed local lot. In the two hostile fixtures
        // either its referenced item or that item's referenced run lives in PROFILE.
        expect(sql).toContain('WHERE b.org_id = $1')
        expect(params).toEqual([SESSION])
        const itemOrg = provenance === 'foreignItem' ? PROFILE : SESSION
        const runOrg = provenance === 'foreignRun' ? PROFILE : SESSION
        const hasItem = provenance !== 'missingItem' && (itemOrg === SESSION || !sql.includes('AND ri.org_id = b.org_id'))
        const hasRun = hasItem && provenance !== 'missingRun' && (runOrg === SESSION || !sql.includes('AND r.org_id = b.org_id'))
        return [{
          id: lotId, source_id: ID, source_type: 'annual_accrual',
          ri_id: hasItem ? ID : null, ri_org: hasItem ? itemOrg : null, ri_ltc: 'annual', ri_status: 'granted',
          r_id: hasRun ? runId : null, r_org: hasRun ? runOrg : null, r_ltc: 'annual', r_dry: false,
          policy_version: '{"carryover":{"enabled":false}}', period_key: 'annual:2026', timezone: 'UTC',
        }]
      }
      if (sql.startsWith('UPDATE attendance_leave_balances SET expires_at')) return [{ id: lotId }]
      return []
    },
  })
}

describe('expiry backfill provenance', () => {
  it.each([false, true])('conceals foreign run and item IDs in the response and never updates those lots (dryRun=%s)', async dryRun => {
    const results = (await runBackfill('enforce', dryRun)).P52696
    for (const [missing, foreign, reason] of [
      ['missingItem', 'foreignItem', 'MISSING_RUN_ITEM'],
      ['missingRun', 'foreignRun', 'MISSING_RUN'],
    ] as const) {
      const run = results[missing]!.run
      expect(results[foreign]!.run).toEqual(run)
      expect(run.status).toBe(200)
      expect(JSON.parse(run.bytes).data).toEqual({ scanned: 1, updated: 0, skipped: 1, dryRun, reasons: { [reason]: 1 } })
      expect(run.calls.filter(([sql]) => sql.startsWith('UPDATE'))).toEqual([])
    }

    const local = results.local!.run
    expect(JSON.parse(local.bytes).data).toEqual({ scanned: 1, updated: 1, skipped: 0, dryRun, reasons: {} })
    const updates = local.calls.filter(([sql]) => sql.startsWith('UPDATE'))
    if (dryRun) expect(updates).toEqual([])
    else expect(updates).toEqual([[
      expect.stringContaining('WHERE id = $2 AND org_id = $3 AND expires_at IS NULL'),
      [{ $date: '2027-01-01T00:00:00.000Z' }, lotId, SESSION],
    ]])
  })

  it('keeps legacy skip reasons and update SQL off and in shadow', async () => {
    const off = (await runBackfill('off', false)).P52696
    const shadow = (await runBackfill('shadow', false)).P52696
    for (const key of cases) expect(shadow[key]!.run).toEqual(off[key]!.run)
    expect(JSON.parse(off.foreignItem!.run.bytes).data.reasons).toEqual({ INVALID_RUN_ITEM: 1 })
    expect(JSON.parse(off.foreignRun!.run.bytes).data.reasons).toEqual({ INVALID_RUN: 1 })
    expect(off.local!.run.calls.filter(([sql]) => sql.startsWith('UPDATE'))).toEqual([[
      'UPDATE attendance_leave_balances SET expires_at = $1, updated_at = now() WHERE id = $2 AND expires_at IS NULL RETURNING id',
      [{ $date: '2027-01-01T00:00:00.000Z' }, lotId],
    ]])
  })
})

describe('scheduler scope subject and target configuration', () => {
  it('stores the supplied references without dereferencing them on create and update', async () => {
    const scope = { userIds: ['subject-fixture'], scheduleGroupIds: [ID], attendanceGroupIds: [lotId] }
    const body = { subjectType: 'user', subjectRef: 'subject-fixture', actions: ['dispatch'], scope }
    const row = { id: ID, org_id: SESSION, subject_type: 'user', subject_ref: body.subjectRef, actions: body.actions, scope }
    const results = await captureOrgMatrix('enforce', pluginDir, {
      routes: [
        { id: 'P48769', method: 'POST', path: '/scheduler-scopes' },
        { id: 'P48820', method: 'PUT', path: '/scheduler-scopes/:id' },
      ],
      cases: (): 'unnamed'[] => ['unnamed'],
      seed: () => {},
      request: () => selectorRequest('unnamed', { ...body }, {}),
      foreignSnapshot: () => '',
      async query(sql) { return sql.includes('attendance_scheduler_scopes') ? [row] : [] },
    })
    function check(run: Run, writes: string[]) {
      expect(run.status).toBe(200)
      expect(JSON.parse(run.bytes).data).toMatchObject({ orgId: SESSION, subjectRef: body.subjectRef, scope })
      expect(run.calls.map(([sql]) => sql.trim().split(/\s+/)[0])).toEqual(writes)
      for (const [sql] of run.calls) expect(sql).toContain('attendance_scheduler_scopes')
      const bind = run.calls.at(-1)![1] as unknown[]
      expect(bind).toContain(SESSION)
      expect(bind).toContain(body.subjectRef)
      const configJson = bind.find(param => typeof param === 'string' && param.startsWith('{')) as string
      expect(JSON.parse(configJson)).toMatchObject(scope)
    }
    check(results.P48769.unnamed!.run, ['INSERT'])
    check(results.P48820.unnamed!.run, ['SELECT', 'UPDATE'])
  })
})
