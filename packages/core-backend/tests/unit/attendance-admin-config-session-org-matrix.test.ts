import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { byId, cases, DAY, MIXED_CASE_SESSION, PROFILE, routes, runMatrix, SESSION, SETTLEMENT_USER, TEMPLATE_ID } from '../utils/attendance-admin-config-session-org-matrix'
import type { Outputs, Run, Variant } from '../utils/attendance-admin-config-session-org-matrix'

// The oracle is the output of these registered handlers from the AOI-2 git archive.
// Statements, complete port calls and responses are interned losslessly.
type Fixture = {
  base: string
  routes: Record<string, { route: string; cases: Record<Variant, number> }>
  statements: string[]
  calls: [number, ...unknown[]][]
  bodies: string[]
  results: { status: number; headers: Record<string, string>; body: number; calls: number[] }[]
}
const fixture: Fixture = JSON.parse(readFileSync(resolve(__dirname, '../fixtures/attendance/admin-config-session-org-aoi2.json'), 'utf8'))
function base(id: string, key: Variant): Run {
  const entry = fixture.results[fixture.routes[id].cases[key]]
  return {
    status: entry.status, headers: entry.headers,
    bytes: fixture.bodies[entry.body],
    calls: entry.calls.map(index => {
      const [statement, ...args] = fixture.calls[index]
      return [fixture.statements[statement], ...args]
    }),
  }
}
function refusal(status: number, code: string, message: string): Run {
  return { status, bytes: JSON.stringify({ ok: false, error: { code, message } }), headers: {}, calls: [] }
}
const mismatch = refusal(404, 'NOT_FOUND', 'Organization not found')
const needsClaim = refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
const needsPrincipal = refusal(401, 'UNAUTHORIZED', 'User ID not found')

let off: Outputs, upper: Outputs, shadow: Outputs, enforce: Outputs
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
  const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
  off = await runMatrix('off', pluginDir)
  upper = await runMatrix('upper', pluginDir)
  shadow = await runMatrix('shadow', pluginDir)
  enforce = await runMatrix('enforce', pluginDir)
})
afterAll(() => { vi.useRealTimers() })

// The header-only legacy principal reaches the observer. A request with neither
// principal nor header cannot be sampled. All other tuples describe the org decision,
// including those whose payload is later rejected by the legacy handler.
const tuples: Record<Variant, readonly string[] | null> = {
  foreignTemplate: ['present', 'equal', 'equal', 'pass'],
  retainedForeignTemplate: ['present', 'equal', 'equal', 'pass'],
  missingTemplate: ['present', 'equal', 'equal', 'pass'],
  defaultTemplate: ['present', 'equal', 'equal', 'pass'],
  closedMatching: ['present', 'equal', 'equal', 'pass'],
  closedUnnamed: ['present', 'absent', 'different', 'pass'],
  plain: ['present', 'absent', 'different', 'pass'],
  unnamed: ['present', 'absent', 'different', 'pass'],
  selector: ['present', 'mismatch', 'different', 'not_found'],
  claimless: ['absent', 'absent', 'no_claim', 'session_org_required'],
  headerPrincipal: ['present', 'absent', 'different', 'pass'],
  noPrincipal: null,
  headerSelector: ['present', 'mismatch', 'different', 'not_found'],
  bodySelector: ['present', 'mismatch', 'different', 'not_found'],
  numericSelector: ['present', 'mismatch', 'different', 'not_found'],
  arraySelector: ['present', 'mismatch', 'different', 'not_found'],
  blankSelector: ['present', 'blank', 'different', 'pass'],
  blankBody: ['present', 'blank', 'different', 'pass'],
  defaultClaim: ['present', 'absent', 'equal', 'pass'],
  matching: ['present', 'equal', 'equal', 'pass'],
  matchingBody: ['present', 'equal', 'equal', 'pass'],
  bodyNumber: ['present', 'mismatch', 'different', 'not_found'],
  bodyArray: ['present', 'equal', 'different', 'pass'],
  bodyObject: ['present', 'mismatch', 'different', 'not_found'],
  bodyNull: ['present', 'absent', 'different', 'pass'],
  mixedCaseClaim: ['present', 'equal', 'equal', 'pass'],
  foreignRow: ['present', 'absent', 'different', 'pass'],
  missingRow: ['present', 'equal', 'equal', 'pass'],
  invalidForeign: ['present', 'mismatch', 'different', 'not_found'],
  invalidMatching: ['present', 'equal', 'equal', 'pass'],
}

describe('AOI-3a admin config matrix', () => {
  it('includes exactly 27 census IDs and 32 mounted method/path pairs from the base oracle', () => {
    expect(new Set(routes.map(route => route.id.split('-')[0])).size).toBe(27)
    expect(routes).toHaveLength(32)
    expect(Object.fromEntries(routes.map(route => [route.id, route.method + ' /api/attendance' + route.path])))
      .toEqual(Object.fromEntries(Object.entries(fixture.routes).map(([id, row]) => [id, row.route])))
    for (const route of routes) expect(cases(route)).toEqual(Object.keys(fixture.routes[route.id].cases))
  })

  describe.each(routes)('$id $method $path', route => {
    const { id } = route
    if (route.path.endsWith('/update')) {
      it('registers the same handler as the PUT mount', () => {
        expect(enforce[id].plain?.sharesPutHandler).toBe(true)
      })
    }

    it('matches the base response bytes, headers, SQL, binds and port calls off and in shadow', () => {
      for (const key of cases(route)) {
        expect(off[id][key]?.run, key).toStrictEqual(base(id, key))
        expect(shadow[id][key]?.run, 'shadow ' + key).toStrictEqual(base(id, key))
      }
    })

    it('keeps the uppercase TRUE switch on the base leg', () => {
      for (const key of cases(route)) expect(upper[id][key]?.run, key).toStrictEqual(base(id, key))
    })

    it('records the full shadow category tuple at the decision point', () => {
      const mount = fixture.routes[id].route
      const family = mount.endsWith('/update') ? 'PUT ' + mount.slice(5, -7) : mount
      for (const key of cases(route)) {
        const rows = shadow[id][key]!.deltas
        const attempted = rows.filter(row => row.outcome === 'attempted')
        expect(attempted.map(row => [row.routeFamily, row.count]), key).toEqual(tuples[key] ? [[family, 1]] : [])
        const classified = rows.filter(row => ['trivial', 'started', 'deduped', 'dropped'].includes(row.outcome))
        const expected = tuples[key]
        if (expected) {
          const [claim, selector, legacy, proposed] = expected
          expect(classified.map(row => [row.routeFamily, row.count, row.categories]), key).toStrictEqual([
            [family, 1, { claim, selector, legacy, proposed, row: 'na', derivation: 'na', txn: 'na' }],
          ])
        } else {
          expect(classified, key).toEqual([])
        }
      }
    })

    it('leaves foreign rows unchanged for every enforce request', () => {
      for (const key of cases(route)) expect(enforce[id][key]?.foreignRowsUnchanged, key).toBe(true)
    })

    it('refuses missing principals, claims and foreign selectors before business access', () => {
      expect(enforce[id].noPrincipal?.run).toEqual(needsPrincipal)
      expect(enforce[id].headerPrincipal?.run).toEqual(needsPrincipal)
      expect(enforce[id].claimless?.run).toEqual(needsClaim)
      for (const key of ['selector', 'bodySelector', 'headerSelector', 'arraySelector', 'numericSelector', 'bodyNumber', 'bodyObject'] as const) {
        expect(enforce[id][key]?.run, key).toEqual(mismatch)
      }
    })

    it('uses SESS for every bind and port handoff on the success path', () => {
      // The base request explicitly selected SESS. Its calls and result are an
      // independent expectation for every query, transaction and event.
      const matched = base(id, 'matching')
      expect(matched.status).toBeGreaterThanOrEqual(200)
      expect(matched.status).toBeLessThan(300)
      expect(JSON.stringify(matched.calls)).toContain(SESSION)
      for (const key of ['unnamed', 'plain', 'matching', 'matchingBody', 'blankSelector', 'blankBody', 'bodyArray', 'bodyNull'] as const) {
        expect(enforce[id][key]?.run, key).toStrictEqual(matched)
      }
      expect(enforce[id].defaultClaim?.run).toStrictEqual(base(id, 'defaultClaim'))
    })

    it('preserves the exact mixed-case session org in SQL and port calls', () => {
      const matched = base(id, 'mixedCaseClaim')
      expect(matched.status).toBeGreaterThanOrEqual(200)
      expect(matched.status).toBeLessThan(300)
      expect(JSON.stringify(matched.calls)).toContain(MIXED_CASE_SESSION)
      expect(enforce[id].mixedCaseClaim?.run).toStrictEqual(matched)
    })

    if (cases(route).includes('invalidForeign')) {
      it('observes before validation and preserves legacy errors for authorized invalid requests', () => {
        const status = route.body && route.path.startsWith('/approval-flows') ? 422 : 400
        expect(base(id, 'invalidForeign').status).toBe(status)
        expect(base(id, 'invalidMatching').status).toBe(status)
        expect(enforce[id].invalidForeign?.run).toEqual(mismatch)
        expect(enforce[id].invalidMatching?.run).toStrictEqual(base(id, 'invalidMatching'))
      })
    }
    if (byId(route)) {
      it('treats a foreign-only row exactly like a missing row in SESS', () => {
        const missing = base(id, 'missingRow')
        const ownedByLegacyOrg = base(id, 'foreignRow')
        expect(ownedByLegacyOrg.status).toBe(200)
        expect(ownedByLegacyOrg.bytes).not.toEqual(missing.bytes)
        expect(enforce[id].foreignRow?.run).toStrictEqual(missing)
        expect(enforce[id].missingRow?.run).toStrictEqual(missing)
        expect(missing.status).toBe(404)
      })
    }

    if (route.body?.templateId) {
      it('settles only the session org’s overtime and comp-time on close', () => {
        const expected = base(id, 'closedMatching')
        expect(expected.status).toBeGreaterThanOrEqual(200)
        expect(expected.status).toBeLessThan(300)
        const generated = id === 'P46305'
        const orgs = generated ? [SESSION, SESSION] : [SESSION]
        const perUser = orgs.map(org => [SETTLEMENT_USER, org])
        const settlements = [[SESSION, SETTLEMENT_USER, 'workday', 45, 120]]
        // The next generated period has no work or requests. The active comp-time lot still counts.
        if (generated) settlements.push([SESSION, SETTLEMENT_USER, 'workday', 45, 0])
        for (const key of ['closedMatching', 'closedUnnamed'] as const) {
          const actual = enforce[id][key]!.run
          const binds = (sqlPart: string) => actual.calls
            .filter(([sql]) => sql.includes(sqlPart))
            .map(([, params]) => params as unknown[])
          expect(binds('INSERT INTO attendance_payroll_cycle_settlements').map(params => [
            params[0], ...params.slice(4, 8),
          ]), key + ' settlement rows').toEqual(settlements)
          expect(binds('SELECT DISTINCT user_id FROM (').map(params => params[0]), key + ' population').toEqual(orgs)
          expect(binds('::int AS total_days').map(params => params.slice(0, 2)), key + ' summary').toEqual(perUser)
          expect(binds("metadata->'overtimeSegmentation' AS segmentation").map(params => params.slice(0, 2)),
            key + ' approved days').toEqual(perUser)
          expect(binds('SUM(remaining_minutes)').map(params => params.slice(0, 2)), key + ' comp-time')
            .toEqual(orgs.map(org => [org, SETTLEMENT_USER]))
          expect(JSON.stringify(actual.calls), key).not.toContain(PROFILE)
          expect(actual, key).toStrictEqual(expected)
        }
      })
      it('treats a foreign template reference exactly like a missing template before writing', () => {
        const missing = base(id, 'missingTemplate')
        expect(missing.status).toBe(404)
        expect(JSON.parse(missing.bytes).error).toEqual({ code: 'NOT_FOUND', message: 'Payroll template not found' })
        expect(missing.calls.some(([sql]) => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false)
        expect(enforce[id].foreignTemplate?.run).toStrictEqual(missing)
        expect(enforce[id].missingTemplate?.run).toStrictEqual(missing)
      })
      it('resolves the default template in SESS when the body omits templateId', () => {
        const expected = base(id, 'defaultTemplate')
        expect(expected.status).toBeLessThan(300)
        expect(expected.calls.filter(([sql]) => sql.includes('FROM attendance_payroll_templates')))
          .toEqual([['SELECT * FROM attendance_payroll_templates WHERE org_id = $1 AND is_default = true LIMIT 1', [SESSION]]])
        expect(enforce[id].defaultTemplate?.run).toStrictEqual(expected)
      })
    }

    if (cases(route).includes('retainedForeignTemplate')) {
      it('treats a retained foreign template as missing when the update omits templateId', () => {
        const missing = base(id, 'missingTemplate')
        expect(missing.status).toBe(404)
        expect(JSON.parse(missing.bytes).error).toEqual({ code: 'NOT_FOUND', message: 'Payroll template not found' })
        expect(base(id, 'retainedForeignTemplate')).toStrictEqual(missing)
        expect(enforce[id].retainedForeignTemplate?.run).toStrictEqual(missing)
      })
    }
  })

  it('P46305 writes each generated row with SESS and the selected template', () => {
    const generated = enforce.P46305.unnamed!.run
    expect(generated.calls.filter(([sql]) => sql.includes('INSERT INTO attendance_payroll_cycles'))
      .map(([, params]) => (params as unknown[]).slice(1, 3))).toEqual([[SESSION, TEMPLATE_ID], [SESSION, TEMPLATE_ID]])
    const created: { id: string; orgId: string }[] = JSON.parse(generated.bytes).data.created
    expect(new Set(created.map(row => row.id)).size).toBe(2)
    expect(created.map(row => row.orgId)).toEqual([SESSION, SESSION])
  })
})
