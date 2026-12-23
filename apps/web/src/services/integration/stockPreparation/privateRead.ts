import { onAuthPrincipalChange, readAuthSessionSignature } from '../../../composables/authPrincipal'
import { apiFetch } from '../../../utils/api'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'

/** Bind both transport side effects and body parsing to the requesting session. */
async function privateRequest<T>(
  path: string,
  parse: (response: Response) => Promise<T>,
  sessionError: string,
  scopeCurrent: (() => boolean) | undefined,
  request: { kind: 'read'; includeSnapshotSpec: boolean } | { kind: 'decision'; body: Record<string, unknown> },
): Promise<T> {
  const session = readAuthSessionSignature()
  const scope = readStockPrepBrowserScope()
  const controller = new AbortController()
  const unsubscribe = onAuthPrincipalChange(() => controller.abort())
  const checkScope = () => {
    if (session === 'invalid' || scope === null || readAuthSessionSignature() !== session
      || readStockPrepBrowserScope() !== scope || (scopeCurrent && !scopeCurrent())) controller.abort()
  }
  let unauthorized = false
  const assertSession = () => {
    checkScope()
    if (!controller.signal.aborted) return
    // apiFetch may already have signed out the expired session. Preserve only
    // the refusal status, never a stale code, payload or retry instruction.
    if (unauthorized) throw Object.assign(new Error(sessionError), { status: 401 })
    throw new Error(sessionError)
  }
  if (typeof window !== 'undefined') window.addEventListener('storage', checkScope)
  try {
    assertSession()
    const response = await apiFetch(path, request.kind === 'read' ? {
      cache: 'no-store', signal: controller.signal, assertSession,
      ...(request.includeSnapshotSpec ? { headers: { 'X-Stock-Prep-Snapshot-Spec': '1' } } : {}),
    } : {
      // Never cancel or retry a submitted decision. A session switch only
      // invalidates the receipt. A fresh read establishes the actual outcome.
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body), assertSession,
    })
    unauthorized = response.status === 401
    assertSession()
    return await parse(response)
  } finally {
    unsubscribe()
    if (typeof window !== 'undefined') window.removeEventListener('storage', checkScope)
    // A stale error code can trigger a re-read just as a stale success can display private values.
    assertSession()
  }
}

export function readPrivatePage<T>(
  path: string,
  parse: (response: Response) => Promise<T>,
  sessionError = 'Refresh page session changed',
  scopeCurrent?: () => boolean,
  includeSnapshotSpec = false,
): Promise<T> {
  return privateRequest(path, parse, sessionError, scopeCurrent, { kind: 'read', includeSnapshotSpec })
}

export function postPrivateDecision<T>(
  path: string,
  body: Record<string, unknown>,
  parse: (response: Response) => Promise<T>,
  scopeCurrent: () => boolean,
  sessionError = 'Refresh decision session changed',
): Promise<T> {
  return privateRequest(path, parse, sessionError, scopeCurrent, { kind: 'decision', body })
}
