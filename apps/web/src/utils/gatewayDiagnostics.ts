/**
 * "Was this request intercepted by a network security device?" (#6867)
 *
 * Observed on a customer LAN (A/B against a tunnel straight to the same server): a gateway resets
 * native DELETE and bodies containing `<script>` / SQL fragments, and rewrites this server's JSON
 * 4xx/5xx into `text/html` padded with NUL bytes. `utils/api.ts` asks this module, for every `/api`
 * request, whether a failure looks like that, and if so throws `GatewayInterferenceError` (copy in
 * utils/networkErrors.ts) instead of the generic sentence.
 *
 * THE DISCRIMINATOR IS THE SERVER'S OWN STAMP. apiFetch sends a fresh `x-request-id` with every
 * `/api` request and the backend echoes exactly that value as `X-Request-ID` on every response it
 * writes (packages/core-backend/src/middleware/request-id.ts). Only the ECHO of the id we sent
 * counts: a proxy that adds its own request id (Envoy, F5, nginx `$request_id`) to a page it
 * substituted does not. So a non-JSON error is called interference ONLY when the echo is missing —
 * which keeps our own non-JSON answers out of it:
 *   - NUL bytes in the body → interference, always (no server or proxy of ours pads with NUL);
 *   - 502/503/504 → NOT interference: nginx's own page while the backend restarts / maintenance
 *     (`error_page 503`) / upstream timeout. The existing "service temporarily unavailable" copy
 *     applies (utils/networkErrors.ts SERVICE_UNAVAILABLE_COPY);
 *   - 413 → NOT interference: nginx `client_max_body_size`, the caller's "too large" handling applies;
 *   - 400/408/414/431/494 → NOT interference: nginx's own request-level refusals (oversized header
 *     or cookie, slow client, long URI) answer before the backend and carry no echo either;
 *   - an empty body → no evidence either way, left alone;
 *   - any other non-JSON 4xx/5xx without a server stamp → interference.
 * And only once this page has seen at least one server-stamped response: before that there is no
 * evidence the server is reachable at all (and an older backend that stamps nothing never trips it).
 *
 * NO RESPONSE AT ALL (status 0) is ambiguous — the user's network may simply be down. It is called
 * interference only when the server was reachable earlier in this page AND a fresh `GET /api/health`
 * answers right now WITH the echo of its own id (a captive portal's 200 does not count): the server is
 * reachable, this particular request was not. Concurrent failures share one probe, and a caller that
 * aborts while the probe runs gets its original error back.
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
const NOT_INTERFERENCE_STATUSES = new Set([400, 408, 413, 414, 431, 494, 502, 503, 504])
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

/** Did this server write the response? Only the echo of the id this request sent counts. */
export function hasServerStamp(response: Response, sentRequestId: string): boolean {
  return isSafeRequestId(sentRequestId) && serverRequestIdOf(response) === sentRequestId
}

/** Remember that the server itself answered on this page (proof the path to it works). */
export function noteGatewayResponse(response: Response, sentRequestId: string): void {
  if (hasServerStamp(response, sentRequestId)) serverSeenAt = Date.now()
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
    serverStamped: hasServerStamp(response, sentRequestId),
    serverSeen: hasSeenServer(),
  })
  if (!reason) return undefined
  return createGatewayInterferenceError({
    status: response.status,
    reason,
    // Always the id WE sent (the one the server logged, if it saw the request). A different id on
    // the substituted page belongs to the hop that wrote it and is reported separately, labelled.
    requestId: sentRequestId,
    responseRequestId: serverRequestIdOf(response),
  })
}

let inflightProbe: Promise<boolean> | null = null

function serverAnswersHealthProbe(
  apiBase: string,
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
): Promise<boolean> {
  if (inflightProbe) return inflightProbe
  inflightProbe = (async () => {
    const probeId = newGatewayRequestId()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = setTimeout(() => controller?.abort(), GATEWAY_HEALTH_PROBE_TIMEOUT_MS)
    try {
      const probe = await fetchFn(`${apiBase}${GATEWAY_HEALTH_PROBE_PATH}`, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'x-request-id': probeId },
        signal: controller?.signal ?? undefined,
      })
      return hasServerStamp(probe, probeId)
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  })().finally(() => {
    inflightProbe = null
  })
  return inflightProbe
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
  const reachable = await serverAnswersHealthProbe(opts.apiBase, fetchFn)
  // The caller may have given up while the probe ran: an abort is not an interception.
  if (!reachable || opts.signal?.aborted) return error
  return createGatewayInterferenceError({
    status: 0,
    reason: 'connection-reset',
    requestId: opts.sentRequestId,
    cause: error,
  })
}
