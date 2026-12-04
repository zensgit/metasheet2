/**
 * "Was this request intercepted by a network security device?" (#6867)
 *
 * Observed on a customer LAN (A/B against a tunnel straight to the same server): a gateway resets
 * native DELETE and bodies containing `<script>` / SQL fragments, and rewrites this server's JSON
 * 4xx/5xx into `text/html` padded with NUL bytes. `utils/api.ts` asks this module, for every `/api`
 * request, whether a failure looks like that, and if so throws `GatewayInterferenceError` (copy in
 * utils/networkErrors.ts) instead of the generic sentence.
 *
 * THE DISCRIMINATOR IS THE SERVER'S OWN STAMP. The backend sets `X-Request-ID` on every response it
 * writes (packages/core-backend/src/middleware/request-id.ts) and `X-Correlation-ID` from its first
 * middleware. A page a gateway substituted normally carries neither. So a non-JSON error is called
 * interference ONLY when it lacks both — which keeps our own non-JSON answers out of it:
 *   - NUL bytes in the body → interference, always (no server or proxy of ours pads with NUL);
 *   - 502/503/504 → NOT interference: nginx's own page while the backend restarts / maintenance
 *     (`error_page 503`) / upstream timeout. The existing "service temporarily unavailable" copy
 *     applies (utils/networkErrors.ts SERVICE_UNAVAILABLE_COPY);
 *   - 413 → NOT interference: nginx `client_max_body_size`, the caller's "too large" handling applies;
 *   - an empty body → no evidence either way, left alone;
 *   - any other non-JSON 4xx/5xx without a server stamp → interference.
 * And only once this page has seen at least one server-stamped response: before that there is no
 * evidence the server is reachable at all (and an older backend that stamps nothing never trips it).
 *
 * NO RESPONSE AT ALL (status 0) is ambiguous — the user's network may simply be down. It is called
 * interference only when the server was reachable earlier in this page AND a fresh `GET /api/health`
 * answers right now: the server is reachable, this particular request was not.
 */
import {
  createGatewayInterferenceError,
  isNetworkUnavailableError,
  type GatewayInterferenceError,
  type GatewayInterferenceReason,
} from './networkErrors'
import { randomUuid } from './uuid'

/** Same shape the backend accepts (middleware/request-id.ts REQUEST_ID_PATTERN). */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const SERVER_STAMP_HEADERS = ['x-request-id', 'x-correlation-id'] as const
const NOT_INTERFERENCE_STATUSES = new Set([413, 502, 503, 504])
export const GATEWAY_HEALTH_PROBE_PATH = '/api/health'
export const GATEWAY_HEALTH_PROBE_TIMEOUT_MS = 4000

let serverSeenAt = 0

export function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value)
}

export function newGatewayRequestId(): string {
  try {
    return `web-${randomUuid()}`
  } catch {
    return `web-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  }
}

/** Is `path` (an apiFetch path or absolute URL) a `/api` route? Segment-anchored like the backend. */
export function isApiRequestPath(path: string): boolean {
  let pathname = path
  try {
    pathname = new URL(path, 'http://x').pathname
  } catch {
    return false
  }
  return /^\/api(?:\/|$)/i.test(pathname)
}

function headerOf(response: Response, name: string): string | null {
  try {
    return response.headers?.get?.(name) ?? null
  } catch {
    return null
  }
}

/** The server's own request id on this response, when present and well-formed. */
export function serverRequestIdOf(response: Response): string | undefined {
  const value = headerOf(response, 'x-request-id')
  return isSafeRequestId(value) ? value : undefined
}

/** Did this server write the response (carries its stamp)? */
export function hasServerStamp(response: Response): boolean {
  return SERVER_STAMP_HEADERS.some((name) => isSafeRequestId(headerOf(response, name)))
}

/** Remember that the server itself answered on this page (proof the path to it works). */
export function noteGatewayResponse(response: Response): void {
  if (hasServerStamp(response)) serverSeenAt = Date.now()
}

export function hasSeenServer(): boolean {
  return serverSeenAt > 0
}

/** Test seam: forget what this page has seen. */
export function resetGatewayDiagnostics(): void {
  serverSeenAt = 0
}

function looksLikeJson(contentType: string | null, body: string): boolean {
  if (contentType && /\bjson\b/i.test(contentType)) return true
  try {
    JSON.parse(body)
    return true
  } catch {
    return false
  }
}

/** Pure classification of an HTTP response; `null` = not interference. */
export function classifyGatewayResponse(input: {
  status: number
  contentType: string | null
  body: string
  serverStamped: boolean
  serverSeen: boolean
}): GatewayInterferenceReason | null {
  if (input.status < 400 || input.status > 599) return null
  if (input.body.includes('\u0000')) return 'nul-padded-body'
  if (NOT_INTERFERENCE_STATUSES.has(input.status)) return null
  if (input.body.trim() === '') return null
  if (looksLikeJson(input.contentType, input.body)) return null
  if (input.serverStamped || !input.serverSeen) return null
  return 'rewritten-error-page'
}

/**
 * Inspect an error response; returns the error to throw, or undefined to hand the response back
 * unchanged. Reads a CLONE, so the caller's body stays unread.
 */
export async function inspectGatewayResponse(
  response: Response,
  sentRequestId: string,
): Promise<GatewayInterferenceError | undefined> {
  if (response.status < 400) return undefined
  let body: string
  try {
    body = await response.clone().text()
  } catch {
    return undefined
  }
  const reason = classifyGatewayResponse({
    status: response.status,
    contentType: headerOf(response, 'content-type'),
    body,
    serverStamped: hasServerStamp(response),
    serverSeen: hasSeenServer(),
  })
  if (!reason) return undefined
  return createGatewayInterferenceError({
    status: response.status,
    reason,
    requestId: serverRequestIdOf(response) ?? sentRequestId,
  })
}

/**
 * A request got no response at all. Turn the transport error into `GatewayInterferenceError` when
 * the server is demonstrably reachable right now; otherwise return the original error.
 */
export async function explainTransportFailure(
  error: unknown,
  opts: {
    sentRequestId: string
    apiBase: string
    signal?: AbortSignal | null
    fetchFn?: (url: string, init: RequestInit) => Promise<Response>
  },
): Promise<unknown> {
  if (!isNetworkUnavailableError(error)) return error
  if (opts.signal?.aborted) return error
  if (!hasSeenServer()) return error
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return error
  const fetchFn = opts.fetchFn ?? ((url: string, init: RequestInit) => fetch(url, init))
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = setTimeout(() => controller?.abort(), GATEWAY_HEALTH_PROBE_TIMEOUT_MS)
  try {
    const probe = await fetchFn(`${opts.apiBase}${GATEWAY_HEALTH_PROBE_PATH}`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller?.signal ?? undefined,
    })
    if (!probe.ok && !hasServerStamp(probe)) return error
  } catch {
    return error
  } finally {
    clearTimeout(timer)
  }
  return createGatewayInterferenceError({
    status: 0,
    reason: 'connection-reset',
    requestId: opts.sentRequestId,
    cause: error,
  })
}
