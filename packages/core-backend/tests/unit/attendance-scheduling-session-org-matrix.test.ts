import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { cases, routes, runMatrix } from '../utils/attendance-scheduling-session-org-matrix'
import type { Outputs, Variant } from '../utils/attendance-scheduling-session-org-matrix'
import type { Call } from '../utils/attendance-session-org-matrix-harness'
import { DAY, MIXED_CASE_SESSION, SESSION } from '../utils/attendance-session-org-matrix-harness'
import { mismatch, needsClaim, needsPrincipal, readOrgMatrixOracle, selectorTuples } from '../utils/attendance-session-org-matrix-oracle'

const { fixture, base } = readOrgMatrixOracle<Variant>(resolve(__dirname, '../fixtures/attendance/scheduling-session-org-aoi3a.json'))

// Pin the additional enforce-only predicates and reads independently of the frozen off-mode oracle.
const activeUsersSql = `SELECT uo.user_id
    FROM user_orgs uo
    JOIN users u ON u.id = uo.user_id
   WHERE uo.org_id = $1
     AND uo.user_id = ANY($2::text[])
     AND uo.is_active = true
     AND u.is_active = true`

function matchedSuccess(id: string, key: Variant) {
  const run = base(id, key)
  if (id === 'P49435' || id === 'P49502') {
    const org = key === 'mixedCaseClaim' ? MIXED_CASE_SESSION : key === 'defaultClaim' ? 'default' : SESSION
    const guard: Call = [id === 'P49502' ? activeUsersSql + '\n   FOR SHARE OF uo, u' : activeUsersSql, [org, ['balance-target']]]
    const active = !['defaultClaim', 'missingUser', 'foreignUser'].includes(key)
    if (id === 'P49435') {
      // First call reads settings, second loads org shifts. Inactive targets
      // stop before group or punch data; active targets then take the base path.
      if (!active) run.calls.splice(2)
      run.calls.splice(1, 0, guard)
    } else {
      const lock = run.calls.findIndex(([sql]) => sql.startsWith('SELECT pg_advisory_xact_lock(hashtext($1::text)'))
      expect(lock, 'per-user assignment lock in base').toBeGreaterThan(0)
      if (active) run.calls.splice(lock, 0, guard)
      else run.calls.splice(lock, run.calls.length - lock - 1, guard) // keep COMMIT
    }
  }
  if (id === 'P52696') {
    for (const call of run.calls) {
      call[0] = call[0].replace('ri.id::text = b.source_id', 'ri.id::text = b.source_id AND ri.org_id = b.org_id')
        .replace('r.id = ri.run_id', 'r.id = ri.run_id AND r.org_id = b.org_id')
    }
  }
  return run
}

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

// These schemas parse the raw body before selecting an org. Scheduler-scope writes
// reject even a string orgId in the body (strict schema); preview, apply and
// expiry backfill accept strings only. Invalid inputs never reach the observer.
function beforeDecision(id: string, key: Variant) {
  if (['invalidForeign', 'invalidMatching', 'zeroForeign', 'zeroMatching'].includes(key)) return true
  if (['P48769', 'P48820', 'P48820-post'].includes(id)) {
    return ['bodySelector', 'blankBody', 'matchingBody', 'bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull'].includes(key)
  }
  if (['P49435', 'P49502', 'P52696'].includes(id)) return ['bodyNumber', 'bodyArray', 'bodyObject', 'bodyNull'].includes(key)
  return false
}

const tuples: Record<Variant, readonly string[] | null> = {
  ...selectorTuples,
  invalidForeign: null, invalidMatching: null, zeroForeign: null, zeroMatching: null,
  invalidAfterForeign: selectorTuples.selector, invalidAfterMatching: selectorTuples.matching,
  foreignRow: selectorTuples.unnamed, missingRow: selectorTuples.matching,
  foreignUser: selectorTuples.matching, missingUser: selectorTuples.matching,
  foreignRun: selectorTuples.matching, missingRun: selectorTuples.matching,
  dryUnnamed: selectorTuples.plain, dryMatching: selectorTuples.matching,
}

describe('AOI-3b scheduling and annual leave org matrix', () => {
  it('covers all 11 census IDs and 12 mounts and every frozen variant', () => {
    expect(fixture.base).toBe('2676436b57ef45f8403d0594362aba569325d975')
    expect(new Set(routes.map(route => route.id.split('-')[0])).size).toBe(11)
    expect(routes).toHaveLength(12)
    expect(Object.fromEntries(routes.map(route => [route.id, route.method + ' /api/attendance' + route.path])))
      .toStrictEqual(Object.fromEntries(Object.entries(fixture.routes).map(([id, row]) => [id, row.route])))
    for (const route of routes) expect(cases(route)).toEqual(Object.keys(fixture.routes[route.id].cases))
  })

  describe.each(routes)('$id $method $path', route => {
    const { id } = route
    const keys = cases(route)
    if (route.path.endsWith('/update')) {
      it('mounts the PUT handler on the POST alias', () => {
        expect(enforce[id].plain?.sharesPutHandler).toBe(true)
      })
    }

    it('matches frozen-base bytes, headers, SQL, binds and port calls off and in shadow', () => {
      for (const key of keys) {
        expect(off[id][key]?.run, key).toStrictEqual(base(id, key))
        expect(shadow[id][key]?.run, 'shadow ' + key).toStrictEqual(base(id, key))
      }
    })

    it('keeps uppercase TRUE on the frozen-base leg', () => {
      for (const key of keys) expect(upper[id][key]?.run, key).toStrictEqual(base(id, key))
    })

    it('records exactly the seven shadow fields at the org decision', () => {
      const mount = fixture.routes[id].route
      const family = mount.endsWith('/update') ? 'PUT ' + mount.slice(5, -7) : mount
      for (const key of keys) {
        const expected = beforeDecision(id, key) ? null : tuples[key]
        const rows = shadow[id][key]!.deltas
        expect(rows.filter(row => row.outcome === 'attempted').map(row => [row.routeFamily, row.count]), key)
          .toEqual(expected ? [[family, 1]] : [])
        const classified = rows.filter(row => ['trivial', 'started', 'deduped', 'dropped'].includes(row.outcome))
        if (expected) {
          const [claim, selector, legacy, proposed] = expected
          expect(classified.map(row => [row.routeFamily, row.count, row.categories]), key).toStrictEqual([
            [family, 1, { claim, selector, legacy, proposed, row: 'na', derivation: 'na', txn: 'na' }],
          ])
        } else expect(classified, key).toEqual([])
      }
    })

    it('binds exact SESS on success and refuses invalid principals, claims and selectors', () => {
      const matched = matchedSuccess(id, 'matching')
      expect(matched.status).toBe(200)
      expect(JSON.stringify(matched.calls)).toContain(SESSION)
      const mixed = matchedSuccess(id, 'mixedCaseClaim')
      expect(mixed.status).toBe(200)
      expect(JSON.stringify(mixed.calls)).toContain(MIXED_CASE_SESSION)
      expect(enforce[id].mixedCaseClaim?.run).toStrictEqual(mixed)
      expect(enforce[id].defaultClaim?.run).toStrictEqual(matchedSuccess(id, 'defaultClaim'))
      expect(enforce[id].noPrincipal?.run).toEqual(needsPrincipal)
      expect(enforce[id].headerPrincipal?.run).toEqual(needsPrincipal)
      expect(enforce[id].claimless?.run).toEqual(needsClaim)
      for (const key of ['unnamed', 'plain', 'matching', 'matchingBody', 'blankSelector', 'blankBody', 'bodyArray', 'bodyNull'] as const) {
        if (!beforeDecision(id, key)) expect(enforce[id][key]?.run, key).toStrictEqual(matched)
      }
      for (const key of ['selector', 'bodySelector', 'headerSelector', 'arraySelector', 'numericSelector', 'bodyNumber', 'bodyObject'] as const) {
        if (!beforeDecision(id, key)) expect(enforce[id][key]?.run, key).toEqual(mismatch)
      }
      for (const key of keys) expect(enforce[id][key]?.foreignRowsUnchanged, key).toBe(true)
    })

    if (route.invalid || route.invalidAfter || route.path.includes('/:id')) {
      it('preserves validation before the org decision and refuses mismatches before later validation', () => {
        for (const key of keys.filter(key => beforeDecision(id, key))) {
          const invalid = base(id, key)
          expect(invalid.status, key).toBe(400)
          expect(invalid.calls, key).toEqual([])
          expect(enforce[id][key]?.run, key).toStrictEqual(invalid)
        }
        if (keys.includes('invalidAfterMatching')) {
          expect(base(id, 'invalidAfterMatching').status).toBe(400)
          expect(base(id, 'invalidAfterForeign').status).toBe(400)
          expect(enforce[id].invalidAfterMatching?.run).toStrictEqual(base(id, 'invalidAfterMatching'))
          expect(enforce[id].invalidAfterForeign?.run).toEqual(mismatch)
        }
      })
    }

    if (keys.includes('dryMatching')) {
      it('previews the same SESS population and ledgers without a selector', () => {
        const expected = matchedSuccess(id, 'dryMatching')
        expect(JSON.parse(expected.bytes).data.dryRun).toBe(true)
        expect(JSON.stringify(expected.calls)).toContain(SESSION)
        expect(enforce[id].dryMatching?.run).toStrictEqual(expected)
        expect(enforce[id].dryUnnamed?.run).toStrictEqual(expected)
      })
    }
    if (keys.includes('foreignRow')) {
      it('returns the missing scope response for a foreign id', () => {
        expect(base(id, 'foreignRow').status).toBe(200)
        const missing = base(id, 'missingRow')
        expect(missing.status).toBe(404)
        expect(enforce[id].foreignRow?.run).toStrictEqual(missing)
        expect(enforce[id].missingRow?.run).toStrictEqual(missing)
      })
    }
    if (id === 'P52481') {
      it('reads session-org balance history for a transferred user', () => {
        const history = base(id, 'foreignUser')
        expect(JSON.parse(history.bytes).data).toMatchObject({
          summary: { grantedMinutes: 45, remainingMinutes: 45 },
          activeLots: [{ remaining_minutes: 45 }],
          recentEvents: [{ event_type: 'grant', delta_minutes: 45 }],
        })
        expect(enforce[id].foreignUser?.run).toStrictEqual(history)
        const missing = base(id, 'missingUser')
        expect(JSON.parse(missing.bytes).data).toMatchObject({
          summary: { grantedMinutes: 0, remainingMinutes: 0 },
          activeLots: [],
          recentEvents: [],
        })
        expect(enforce[id].missingUser?.run).toStrictEqual(missing)
      })
    } else if (keys.includes('foreignUser')) {
      it('gives a foreign user the missing-user response with zero writes', () => {
        const missing = matchedSuccess(id, 'missingUser')
        expect(missing.status).toBe(id === 'P52640' ? 404 : 200)
        expect(missing.bytes).not.toBe(base(id, 'matching').bytes)
        expect(missing.calls.some(([name]) => /^(INSERT|UPDATE|DELETE)\b/.test(name))).toBe(false)
        expect(enforce[id].foreignUser?.run).toStrictEqual(missing)
        expect(enforce[id].missingUser?.run).toStrictEqual(missing)
      })
    }
    if (keys.includes('foreignRun')) {
      it('gives foreign and missing run ids the same result', () => {
        const missing = base(id, 'missingRun')
        expect(missing.status).toBe(id === 'P52640' ? 422 : 200)
        expect(missing.bytes).not.toBe(base(id, 'matching').bytes)
        expect(enforce[id].foreignRun?.run).toStrictEqual(missing)
        expect(enforce[id].missingRun?.run).toStrictEqual(missing)
      })
    }
  })
})
