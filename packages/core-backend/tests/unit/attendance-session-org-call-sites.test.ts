import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AOI-0 call-site list (ADR census-and-adr v3.1 §3.5: each of the 11 `execute` call sites and the plugin-side
// `executeInExternalTransaction` is pinned as either wrapped or not wrapped, with the reason). Every call of the request boundary's
// two entries in the plugin is listed here with its status. A new call, a removed call, or a call
// whose wrapping changes without this table changing turns this file red.
//
// Sites are identified by entry + operation kind + route variant (never by line number).

const indexPath = fileURLToPath(new URL('../../../../plugins/plugin-attendance/index.cjs', import.meta.url))
const coreRedemptionPath = fileURLToPath(new URL('../../src/services/ApprovalProductService.ts', import.meta.url))
const source = readFileSync(indexPath, 'utf8')

type Status =
  | { status: 'wrapped'; slice: 'AOI-0' | 'AOI-1' }
  | { status: 'pending'; slice: 'AOI-5' }
  | { status: 'not_wrapped'; because: string }

// key = `${entry}|${kind}|${routeVariant}`; kind/variant '-' when the call passes a prepared object
const EXPECTED: Record<string, Status & { route: string }> = {
  'executeInExternalTransaction|-|-': {
    route: 'online outdoor punch (POST /api/attendance/punch, via the live-scheduled boundary port)',
    status: 'not_wrapped',
    because: 'subject is the operator and SESS is re-verified; only class e unnamed changes (422 -> 201); reaching the row point counts as no_slot',
  },
  'execute|-|-': {
    route: 'outdoor punch (POST /api/attendance/punch)',
    status: 'not_wrapped',
    because: 'subject is the operator and SESS is re-verified; only class e unnamed changes (422 -> 201); reaching the row point counts as no_slot',
  },
  "execute|request_create|'business_trip'": {
    route: 'POST /api/attendance/business-trip-requests',
    status: 'not_wrapped',
    because: 'T0: the named org is the route org (SESS) and operator and subject must be its members; no T1r row fetch; a stamp reached here counts as no_slot',
  },
  "execute|request_create|'generic'": { route: 'POST /api/attendance/requests', status: 'wrapped', slice: 'AOI-1' },
  "execute|request_create|'schedule_dispatch'": { route: 'POST /api/attendance/schedule-dispatch-requests', status: 'wrapped', slice: 'AOI-1' },
  "execute|request_cancel|'schedule_dispatch_cancel'": {
    route: 'POST /api/attendance/schedule-dispatch-requests/:id/cancel',
    status: 'not_wrapped',
    because: 'T1 route: the route org goes to the adapter and the row fetch filters AND org_id, so the row org is the route org; the route-level classification already sees it',
  },
  "execute|request_create|'shift_swap'": { route: 'POST /api/attendance/shift-swap-requests', status: 'wrapped', slice: 'AOI-1' },
  "execute|request_decision|decision === 'accepted' ? 'shift_swap_accept' : 'shift_swap_reject'": {
    route: 'POST /api/attendance/shift-swap-requests/:id/accept|reject',
    status: 'not_wrapped',
    because: 'T1 route: the route org goes to the adapter and the row fetch filters AND org_id, so the row org is the route org; the route-level classification already sees it',
  },
  "execute|request_cancel|'shift_swap_cancel'": {
    route: 'POST /api/attendance/shift-swap-requests/:id/cancel',
    status: 'not_wrapped',
    because: 'T1 route: the route org goes to the adapter and the row fetch filters AND org_id, so the row org is the route org; the route-level classification already sees it',
  },
  'execute|request_pending_edit|null': { route: 'PUT /api/attendance/requests/:id', status: 'pending', slice: 'AOI-5' },
  'execute|request_decision|null': { route: 'POST /api/attendance/requests/:id/approve|reject', status: 'wrapped', slice: 'AOI-0' },
  'execute|request_cancel|null': { route: 'POST /api/attendance/requests/:id/cancel, DELETE /api/attendance/requests/:id', status: 'pending', slice: 'AOI-5' },
}

type Site = { key: string; line: number; enclosingCall: string | null }

function lineOf(index: number) {
  return source.slice(0, index).split('\n').length
}

// Walks back from `index` to the innermost unclosed bracket. Returns the identifier called there
// when that bracket is a call's '(' and null when the call sits in a block, object or array.
// Line comments are skipped; string contents in this file region are bracket-balanced.
function enclosingCallOf(index: number): string | null {
  const text = source.slice(0, index).split('\n').map((line) => line.replace(/(^|\s)\/\/.*$/, '$1')).join('\n')
  let depth = 0
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i]
    if (ch === ')' || ch === '}' || ch === ']') depth += 1
    else if (ch === '(' || ch === '{' || ch === '[') {
      if (depth > 0) {
        depth -= 1
        continue
      }
      if (ch !== '(') return null
      const match = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, i - 200), i))
      return match ? match[1] : null
    }
  }
  return null
}

function readSites(): Site[] {
  const sites: Site[] = []
  const pattern = /w4RequestOperationBoundary\.(execute|executeInExternalTransaction)\(/g
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 900)
    let kind = '-'
    let variant = '-'
    if (after.trimStart().startsWith('{') && !after.trimStart().startsWith('{ ...')) {
      // the argument is an object literal: read its kind and routeVariant (first occurrence of each)
      const kindMatch = /kind:\s*'([a-z_]+)'/.exec(after)
      const variantMatch = /routeVariant:\s*([^,\n]+?)\s*,?\s*\n/.exec(after)
      kind = kindMatch ? kindMatch[1] : '?'
      variant = variantMatch ? variantMatch[1].replace(/\s+/g, ' ').replace(/,$/, '') : '?'
    }
    sites.push({ key: `${match[1]}|${kind}|${variant}`, line: lineOf(match.index), enclosingCall: enclosingCallOf(match.index) })
  }
  return sites
}

describe('AOI-0 call-site list: request boundary entries in the attendance plugin', () => {
  const sites = readSites()

  it('lists exactly 11 execute calls and 1 executeInExternalTransaction call, each classified once', () => {
    expect(sites.filter((site) => site.key.startsWith('execute|'))).toHaveLength(11)
    expect(sites.filter((site) => site.key.startsWith('executeInExternalTransaction|'))).toHaveLength(1)
    const keys = sites.map((site) => site.key)
    expect(new Set(keys).size, 'two sites share a key; split the key before classifying').toBe(keys.length)
    const unknown = keys.filter((key) => !(key in EXPECTED))
    expect(unknown, 'new call site: classify it as wrapped, pending (slice) or not_wrapped (because) in EXPECTED').toEqual([])
    const missing = Object.keys(EXPECTED).filter((key) => !keys.includes(key))
    expect(missing, 'a listed call site is gone: update EXPECTED with the change').toEqual([])
  })

  it('every wrapped site runs inside runAttendanceSessionOrgShadowSlotV1, and no other site does', () => {
    for (const site of sites) {
      const expected = EXPECTED[site.key]
      if (expected.status === 'wrapped') {
        expect(site.enclosingCall, `${site.key} at index.cjs:${site.line} must be wrapped`).toBe('runAttendanceSessionOrgShadowSlotV1')
      } else {
        expect(site.enclosingCall, `${site.key} at index.cjs:${site.line} is listed ${expected.status}`).not.toBe('runAttendanceSessionOrgShadowSlotV1')
      }
    }
    // AOI-0 decision, AOI-1 creation (three sites), AOI-5 edit/cancel (pending).
    expect(Object.values(EXPECTED).filter((entry) => entry.status === 'wrapped')).toHaveLength(4)
    expect(Object.values(EXPECTED).filter((entry) => entry.status === 'pending')).toHaveLength(2)
    expect(Object.values(EXPECTED).filter((entry) => entry.status === 'not_wrapped')).toHaveLength(6)
  })

  it('the four slots cover the decision row and the three Lock-11 creation routes', () => {
    const runners = source.match(/runAttendanceSessionOrgShadowSlotV1\(/g) ?? []
    expect(runners).toHaveLength(4)
    const decisionHandlerAt = source.indexOf('async function resolveRequest(req,')
    expect(decisionHandlerAt).toBeGreaterThan(-1)
    const decisionAt = source.indexOf('runAttendanceSessionOrgShadowSlotV1(', decisionHandlerAt)
    const decision = source.slice(decisionAt, decisionAt + 900)
    expect(decision).toContain('routeFamily: `POST /api/attendance/requests/:id/${action}`')
    expect(decision).toContain('expects: ATTENDANCE_SESSION_ORG_SHADOW_EXPECTS_ROW')
    expect(decision).toMatch(/\(\) => w4RequestOperationBoundary\.execute\(\{\s*kind: 'request_decision'/)
    const createAt = source.indexOf('function armCreateSessionOrgShadow(')
    expect(source.slice(createAt, createAt + 600)).toContain('expects: ATTENDANCE_SESSION_ORG_SHADOW_EXPECTS_DERIVATION')
    for (const route of ['requests', 'schedule-dispatch-requests', 'shift-swap-requests']) {
      const key = `'POST /api/attendance/${route}'`
      const registration = source.indexOf(`'/api/attendance/${route}',\n`, createAt)
      const handler = source.slice(registration, source.indexOf('context.api.http.addRoute(', registration))
      expect(handler).toContain(key)
      expect(handler).toContain('armCreateSessionOrgShadow(')
    }
  })

  it('row observations stay in the decision and cancel adapters, derivation in the stamp and route observation in the shared route wrapper', () => {
    expect(source.match(/observeAttendanceSessionOrgShadowRowV1\(/g)).toHaveLength(2)
    expect(source.match(/observeAttendanceSessionOrgShadowDerivationV1\(/g)).toHaveLength(1)
    expect(source.match(/observeAttendanceSessionOrgShadowRouteV1\(/g)).toHaveLength(1)
    const derivationAt = source.indexOf('observeAttendanceSessionOrgShadowDerivationV1(')
    const stampFunctionAt = source.lastIndexOf('function deriveAttendanceApprovalOrgStampV1(', derivationAt)
    expect(stampFunctionAt).toBeGreaterThan(-1)
    expect(source.slice(stampFunctionAt + 10, derivationAt)).not.toMatch(/\n\s*(async\s+)?function\s/)
    const observationAt = source.indexOf('observeAttendanceSessionOrgShadowRouteV1(')
    const resolverAt = source.lastIndexOf('function resolveAttendanceRouteScope(', observationAt)
    expect(resolverAt).toBeGreaterThan(-1)
    expect(source.slice(resolverAt + 10, observationAt)).not.toMatch(/\n\s*(async\s+)?function\s/)
    expect(source).toContain("resolveAttendanceRouteScope(req, res, 'POST /api/attendance/punch', 'punch')")
  })

  it('the boundary handed to the core (cancel-round redemption) is the shadow-wrapped one: no-session calls are counted, not sampled', () => {
    const wrapAt = source.indexOf('w4RequestOperationBoundary = wrapAttendanceRequestBoundaryForSessionOrgShadowV1(')
    const registerAt = source.indexOf('registerCancelRoundExecutionBoundary(w4RequestOperationBoundary)')
    expect(wrapAt).toBeGreaterThan(-1)
    expect(registerAt).toBeGreaterThan(wrapAt)
    // declared null once, assigned once (the wrapped boundary); nothing re-assigns it unwrapped
    expect(source.match(/let w4RequestOperationBoundary = null\n/g)).toHaveLength(1)
    expect(source.match(/(?<!let )w4RequestOperationBoundary = /g)).toHaveLength(1)
  })

  it('core side: the cancel-round redemption calls executeInExternalTransaction through the port and is not wrapped (no session)', () => {
    const core = readFileSync(coreRedemptionPath, 'utf8')
    expect(core.match(/port\.executeInExternalTransaction\(/g)).toHaveLength(1)
    expect(core).not.toContain('SessionOrgShadow')
  })
})
