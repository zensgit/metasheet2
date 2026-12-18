/**
 * Request id + `/api` JSON 404 — the two server-side halves of on-prem gateway diagnostics
 * (#6867 / #6868).
 *
 * WHY. A customer security gateway between the client LAN and this server was observed rewriting
 * 4xx/5xx JSON into NUL-padded `text/html`. The web client tells "a page this server wrote" from "a
 * page a hop wrote" by the `X-Request-ID` response header: this server stamps it on EVERY response
 * that passes the request-context middleware, a rewritten page normally does not carry it. The same
 * id is shown to the user next to the "may have been blocked by a network security device" copy so a
 * network administrator can match it against server and gateway logs.
 *
 * The id is client-suppliable (`x-request-id`), so it is validated BEFORE it reaches the log context,
 * downstream readers of `req.headers['x-request-id']` (audit, OAPI write audit) or the response
 * header: anything outside `REQUEST_ID_PATTERN` is replaced with a fresh UUID instead of being logged
 * or echoed verbatim.
 *
 * `/api` JSON 404. Express answers an unmatched route with its default HTML 404. For `/api/**` that
 * HTML is indistinguishable from a gateway-rewritten error page, and the on-prem self-check probes a
 * reserved unknown `/api` path expecting the JSON error contract. `withApiJsonNotFound` supplies the
 * `done` callback Express calls when NO layer matched, so the fallback can never shadow a route —
 * including plugin routes registered at runtime after startup (`registerPluginRoute` appends to the
 * stack; a terminal `app.use('/api', …)` registered at startup would sit in front of them). Non-API
 * paths keep Express's own final handler untouched.
 */
import crypto from 'crypto'
import type { IncomingMessage, RequestListener, ServerResponse } from 'http'
import type { Application, NextFunction, Request, Response } from 'express'
import { isApiPath } from '../auth/api-path-policy'
import { Logger } from '../core/logger'

const fallbackLogger = new Logger('ApiFinalHandler')

export const REQUEST_ID_HEADER = 'X-Request-ID'
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

export function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value)
}

/** A client-supplied id when it is safe to log and echo; otherwise a fresh UUID. */
export function resolveRequestId(incoming: unknown): string {
  const candidate = Array.isArray(incoming) ? incoming[0] : incoming
  return isSafeRequestId(candidate) ? candidate : crypto.randomUUID()
}

/**
 * Stamp the (validated) id on the request header downstream readers use and on the response.
 * Returns the id so the caller can put it into its log context.
 */
export function applyRequestId(req: Request, res: Response, requestId: string): string {
  if (!isSafeRequestId(requestId)) return requestId
  req.headers['x-request-id'] = requestId
  res.setHeader(REQUEST_ID_HEADER, requestId)
  return requestId
}

function requestPath(req: IncomingMessage): string {
  const url = req.url ?? ''
  const end = url.search(/[?#]/)
  return end === -1 ? url : url.slice(0, end)
}

export function writeApiNotFound(res: ServerResponse): void {
  const body = JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'API route not found' } })
  res.statusCode = 404
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.end(body)
}

/**
 * Only reached for an error no error-handling middleware answered (e.g. before the global handler is
 * installed during startup). Keeps an http-errors style status (body-parser 400/413) but never echoes
 * the error message.
 */
function writeApiUnhandledError(res: ServerResponse, err: unknown): void {
  const carrier = (err ?? {}) as { status?: unknown; statusCode?: unknown }
  const raw = typeof carrier.status === 'number' ? carrier.status : carrier.statusCode
  const status = typeof raw === 'number' && Number.isInteger(raw) && raw >= 400 && raw <= 599 ? raw : 500
  const code = status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'
  const message = status >= 500 ? 'Internal server error' : 'Request error'
  const body = JSON.stringify({ ok: false, error: { code, message } })
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

/** The HTTP listener: the Express app, with a JSON 404 for unmatched `/api/**` routes. */
export function withApiJsonNotFound(app: Application): RequestListener {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (!isApiPath(requestPath(req))) {
      app(req as Request, res as Response)
      return
    }
    const done: NextFunction = (err?: unknown) => {
      if (err) {
        // finalhandler logged the error; keep that (plugin routes registered after the global error
        // handler hand errors straight here via `next(err)`).
        fallbackLogger.error(
          `Unhandled /api error reached the final handler: ${req.method ?? ''} ${requestPath(req)}`,
          err instanceof Error ? err : new Error(String(err)),
        )
      }
      if (res.headersSent) {
        // Same as Express's finalhandler: a response that already started cannot be turned into an
        // error response, so drop the connection rather than let a half-written body (a failed
        // stream mid-download) end as a clean, complete-looking response.
        req.socket?.destroy()
        return
      }
      if (err) writeApiUnhandledError(res, err)
      else writeApiNotFound(res)
    }
    app(req as Request, res as Response, done)
  }
}
