import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { byId, cases, DAY, ID, MIXED_CASE_SESSION, routes, runMatrix, SESSION } from '../utils/attendance-report-session-org-matrix'
import type { Outputs, Run, Variant } from '../utils/attendance-report-session-org-matrix'

// The oracle is the output of these registered handlers from the AOI-1 git archive.
// Statements, complete port calls, responses and body fragments are interned losslessly.
type Fixture = {
  base: string
  routes: Record<string, { route: string; cases: Record<Variant, number> }>
  statements: string[]
  calls: [number, ...unknown[]][]
  fragments: string[]
  bodies: number[][]
  results: { status: number; headers: Record<string, string>; body: number; calls: number[] }[]
}
const fixture: Fixture = JSON.parse(readFileSync(resolve(__dirname, '../fixtures/attendance/report-session-org-aoi1.json'), 'utf8'))
function base(id: string, key: Variant): Run {
  const entry = fixture.results[fixture.routes[id].cases[key]]
  return {
    status: entry.status, headers: entry.headers,
    bytes: fixture.bodies[entry.body].map(index => fixture.fragments[index]).join('},'),
    calls: entry.calls.map(index => {
      const [statement, ...args] = fixture.calls[index]
      return [fixture.statements[statement], ...args]
    }),
  }
}

function enforcedSuccess(id: string, key: Variant): Run {
  const expected = base(id, key)
  if (id === 'P52128') {
    // AOI-2T moves the employee lookup on populated allUsers pages to immediately after
    // selection, and binds the selected IDs to the active SESS membership join.
    const lookup = expected.calls.findIndex(([sql]) => sql.includes('FROM users u'))
    if (lookup >= 0) {
      const [userId, orgId, from, to] = expected.calls.splice(lookup, 1)[0][1] as string[]
      expected.calls.splice(2, 0, [expect.stringContaining('SELECT uo.org_id, uo.user_id, u.name AS user_name'),
        [orgId, [userId], from, to]])
    }
  }
  return expected
}

function refusal(status: number, code: string, message: string): Run {
  return { status, bytes: JSON.stringify({ ok: false, error: { code, message } }), headers: {}, calls: [] }
}
const mismatch = refusal(404, 'NOT_FOUND', 'Organization not found')
const needsClaim = refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
const needsPrincipal = refusal(401, 'UNAUTHORIZED', 'User ID not found')

let off: Outputs, shadow: Outputs, enforce: Outputs
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
  const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
  off = await runMatrix('off', pluginDir)
  shadow = await runMatrix('shadow', pluginDir)
  enforce = await runMatrix('enforce', pluginDir)
})
afterAll(() => { vi.useRealTimers() })

// The header-only legacy principal reaches the observer. A request with neither
// principal nor header cannot be sampled. All other tuples describe the org decision,
// including those whose payload is later rejected by the legacy handler.
const tuples: Record<Variant, readonly string[] | null> = {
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

describe('AOI-2 S2 matrix', () => {
  it('includes exactly the 24 census IDs and registered method/path pairs from the base oracle', () => {
    expect(routes).toHaveLength(24)
    expect(Object.fromEntries(routes.map(route => [route.id, route.method + ' /api/attendance' + route.path])))
      .toEqual(Object.fromEntries(Object.entries(fixture.routes).map(([id, row]) => [id, row.route])))
    for (const route of routes) expect(cases(route)).toEqual(Object.keys(fixture.routes[route.id].cases))
  })

  describe.each(routes)('$id $method $path', route => {
    const { id } = route
    it('matches the base response bytes, headers, SQL, binds and port calls off and in shadow', () => {
      for (const key of cases(route)) {
        expect(off[id][key]?.run, key).toStrictEqual(base(id, key))
        expect(shadow[id][key]?.run, 'shadow ' + key).toStrictEqual(base(id, key))
      }
    })

    it('records the full shadow category tuple at the decision point', () => {
      const family = fixture.routes[id].route
      for (const key of cases(route)) {
        const rows = shadow[id][key]!.deltas
        const attempted = rows.filter(row => row.outcome === 'attempted')
        expect(attempted.map(row => [row.routeFamily, row.count]), key).toEqual(tuples[key] ? [[family, 1]] : [])
        const classified = rows.filter(row => ['trivial', 'started', 'deduped', 'dropped'].includes(row.outcome))
        expect(classified.map(({ routeFamily, categories, count }) =>
          [routeFamily, count, categories.claim, categories.selector, categories.legacy, categories.proposed]), key)
          .toEqual(tuples[key] ? [[family, 1, ...tuples[key]!]] : [])
      }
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
      // independent expectation even for derived keys, catalog sheets and digests.
      const matched = enforcedSuccess(id, 'matching')
      expect(matched.status).toBeGreaterThanOrEqual(200)
      expect(matched.status).toBeLessThan(300)
      expect(JSON.stringify(matched.calls)).toContain(SESSION)
      for (const key of ['unnamed', 'matching', 'matchingBody', 'blankSelector', 'blankBody', 'bodyArray', 'bodyNull'] as const) {
        expect(enforce[id][key]?.run, key).toStrictEqual(matched)
      }
      expect(enforce[id].defaultClaim?.run).toStrictEqual(enforcedSuccess(id, 'defaultClaim'))
    })

    if (cases(route).includes('mixedCaseClaim')) {
      it('preserves the exact mixed-case session org in SQL and port calls', () => {
        const matched = enforcedSuccess(id, 'mixedCaseClaim')
        expect(matched.status).toBeGreaterThanOrEqual(200)
        expect(matched.status).toBeLessThan(300)
        expect(JSON.stringify(matched.calls)).toContain(MIXED_CASE_SESSION)
        expect(enforce[id].mixedCaseClaim?.run).toStrictEqual(matched)
      })
    }

    if (cases(route).includes('invalidForeign')) {
      it('observes before validation and preserves legacy errors for authorized invalid requests', () => {
        expect(base(id, 'invalidForeign').status).toBe(400)
        expect(base(id, 'invalidMatching').status).toBe(400)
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
        if (id === 'P52293') {
          expect(JSON.parse(missing.bytes).data.operation).toBe('created')
          expect(JSON.parse(ownedByLegacyOrg.bytes).data.operation).toBe('patched')
        }
      })
    }
  })

  it('P32391 rejects every non-string body org selector with its legacy validation error', () => {
    for (const key of ['bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull'] as const) {
      const expected = base('P32391', key)
      expect(expected.status, key).toBe(400)
      expect(JSON.parse(expected.bytes).error.code, key).toBe('VALIDATION_ERROR')
      expect(expected.calls, key).toEqual([])
      expect(off.P32391[key]?.run, key).toStrictEqual(expected)
    }
  })

  it.each(['P31768', 'P31859'])('%s scopes both the scheduler actor and the candidate rows to SESS', id => {
    const calls = enforce[id].unnamed!.run.calls
    const orgBind = (table: string) => calls.filter(([sql]) => sql.includes('FROM ' + table))
      .map(([, params]) => (params as unknown[])[0])
    expect(orgBind('attendance_scheduler_scopes')).toEqual([SESSION])
    expect(orgBind(id === 'P31768' ? 'attendance_current_records r' : 'attendance_records r')).toEqual([SESSION])
  })

  it.each(['P46842', 'P46848'])('%s exports only the selected session cycle in the CSV and download headers', id => {
    const { headers, bytes } = enforce[id].unnamed!.run
    expect(headers['Content-Disposition']).toBe('attachment; filename="payroll-cycle-' + ID + '.csv"')
    expect(headers['Content-Type']).toBe('text/csv; charset=utf-8')
    expect(bytes.startsWith('\uFEFF')).toBe(true)
    expect(bytes).toContain('payroll-' + SESSION)
    expect(bytes).not.toContain('payroll-org-profile')
  })

  it('P32383 passes SESS to both cleaning authority reads and the W4 cleaning command', () => {
    const calls = enforce.P32383.unnamed!.run.calls
    for (const method of ['readSeed', 'readCompleted']) {
      expect(calls.filter(([name]) => name === method).map(call => call[1])).toEqual([expect.objectContaining({ orgId: SESSION })])
    }
    expect(calls.find(([name]) => name === 'executeAttendanceCleaning')?.[1])
      .toMatchObject({ routeInput: { orgId: SESSION } })
  })
})
