/**
 * MO-S2a: what the global session gate does with a path, asked of the same predicates `index.ts` asks
 * (jwt gate: api path, declared exceptions, the `mst_` method-bound allowlist, the public-form bypass).
 *
 * Nothing from `src` is imported when this module loads: those predicates reach the database pool, which takes its
 * connection string the moment it is first imported. `loadGateClass` is for a caller that has already cleared the
 * environment (collect-runtime.ts).
 */

/** `oapi` and `form` are behind the gate for a session and have a second way in. */
export type GateClass = 'non-api' | 'exception' | 'oapi' | 'form' | 'session'

/** A concrete path for a mounted pattern: every parameter gets the given value. */
export function concretePath(pattern: string, param: (name: string) => string = () => '00000000-0000-4000-8000-000000000000'): string {
  return pattern.replace(/:(\w+)(\([^)]*\))?\??/g, (_all, name: string, constraint: string | undefined) => {
    // `:action(assign|unassign)` accepts only those words; any other constraint takes the given value.
    const words = constraint?.match(/^\(([a-z-]+)(\|[a-z-]+)+\)$/)
    return words ? words[1]! : param(name)
  }).replace(/\*/g, 'x')
}

export async function loadGateClass(): Promise<(method: string, pattern: string) => GateClass> {
  const { isApiPath, isGateException } = await import('../../../src/auth/api-path-policy')
  const { isPublicFormAuthBypass } = await import('../../../src/auth/jwt-middleware')
  const { isOapiAllowlistRequest } = await import('../../../src/multitable/oapi-read-allowlist')
  return (method, pattern) => {
    const path = concretePath(pattern)
    if (!isApiPath(path)) return 'non-api'
    if (isGateException(path)) return 'exception'
    if (isOapiAllowlistRequest(method, path, 'Bearer mst_probe')) return 'oapi'
    const publicForm = { method, path, query: { publicToken: 'probe' }, body: { publicToken: 'probe' }, headers: {} }
    if (isPublicFormAuthBypass(publicForm)) return 'form'
    return 'session'
  }
}
