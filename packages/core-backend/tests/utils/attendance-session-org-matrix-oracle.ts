import { readFileSync } from 'node:fs'
import type { Run, selectorVariants } from './attendance-session-org-matrix-harness'

type Fixture<V extends string> = {
  base: string
  routes: Record<string, { route: string; cases: Record<V, number> }>
  statements: string[]
  calls: [number, ...unknown[]][]
  bodies: string[]
  results: { status: number; headers: Record<string, string>; body: number; calls: number[] }[]
}
export function readOrgMatrixOracle<V extends string>(path: string) {
  const fixture: Fixture<V> = JSON.parse(readFileSync(path, 'utf8'))
  function base(id: string, key: V): Run {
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
  return { fixture, base }
}

function refusal(status: number, code: string, message: string): Run {
  return { status, bytes: JSON.stringify({ ok: false, error: { code, message } }), headers: {}, calls: [] }
}
export const mismatch = refusal(404, 'NOT_FOUND', 'Organization not found')
export const needsClaim = refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
export const needsPrincipal = refusal(401, 'UNAUTHORIZED', 'User ID not found')

export const selectorTuples: Record<typeof selectorVariants[number] | 'plain' | 'mixedCaseClaim', readonly string[] | null> = {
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
}

