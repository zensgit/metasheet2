/**
 * Correlation-id request tracing middleware.
 *
 * Reads the inbound `X-Correlation-ID` header (or generates a uuid when
 * absent/invalid), echoes it on the response, and runs the rest of the
 * request pipeline inside an AsyncLocalStorage scope so downstream code can
 * retrieve the id via `getCorrelationId()`.
 */

import crypto from 'crypto'
import type { NextFunction, Request, Response } from 'express'

import { enrichRequestContext, getCorrelationId, runWithRequestContext } from '../context/request-context'
import { forwardAsyncRouteRejections } from '../lifecycle/express-async-rejection-forwarding'
import { isYidaOwnerHttpObservationPath } from '../integration/yida-owner-http-observation'

const CORRELATION_HEADER = 'x-correlation-id'
const CORRELATION_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export function isValidCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_PATTERN.test(value)
}

export function resolveCorrelationId(headerValue: unknown): string {
  if (Array.isArray(headerValue)) {
    return resolveCorrelationId(headerValue[0])
  }
  if (isValidCorrelationId(headerValue)) {
    return headerValue
  }
  return crypto.randomUUID()
}

export function correlationIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.headers[CORRELATION_HEADER]
  const privateOwnerObservation = isYidaOwnerHttpObservationPath(req.path)
  const correlationId = privateOwnerObservation ? crypto.randomUUID() : resolveCorrelationId(incoming)

  req.correlationId = correlationId
  res.setHeader('X-Correlation-ID', correlationId)

  // NOTE: this middleware intentionally runs before auth so CORS preflights
  // and whitelisted routes still get a correlation id. `userId` / `tenantId`
  // are populated later by `correlationContextEnrichmentMiddleware`, after
  // authentication has attached `req.user`.
  runWithRequestContext({
    correlationId,
    // The arrival of the request: the budget of a write that must finish within it counts from here.
    receivedAt: Date.now(),
    ...(privateOwnerObservation ? { privateObservationSurface: 'yida-owner-http' as const } : {}),
  }, () => next())
}

export const CORRELATION_ID_HEADER = 'X-Correlation-ID'

function resolveRequestUserId(req: Request): string | undefined {
  const candidates = [req.user?.id, req.user?.userId, req.user?.sub]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate)
    }
  }
  return undefined
}

function resolveRequestTenantId(req: Request): string | undefined {
  const requestWithTenant = req as Request & {
    tenantId?: unknown
    tenant?: { id?: unknown } | null
  }
  const candidates = [
    requestWithTenant.tenantId,
    requestWithTenant.tenant?.id,
    req.user?.tenantId,
    req.user?.tenant_id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim()
    }
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return String(candidate)
    }
  }
  return undefined
}

export function correlationContextEnrichmentMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  enrichRequestContext({
    userId: resolveRequestUserId(req),
    tenantId: resolveRequestTenantId(req),
    authenticatedTenantId: req.authenticatedTenantId,
  })
  next()
}

export type CorrelationErrorLogger = {
  error(message: string, error: Error): void
}

/**
 * Closed set of body-parser / raw-body failure types, each with a fixed answer. Their own messages can
 * quote the request: JSON.parse quotes the body text, the charset and encoding refusals quote request
 * headers, and a verify failure carries whatever the verify callback threw. A Map, so a type that only
 * matches an inherited object key (`toString`, `__proto__`) is not a member.
 */
const BODY_PARSER_FAILURES: ReadonlyMap<string, { message: string; code: string }> = new Map([
  ['entity.parse.failed', { message: 'Request body is not valid JSON', code: 'INVALID_JSON_BODY' }],
  ['entity.too.large', { message: 'Request body is too large', code: 'REQUEST_BODY_TOO_LARGE' }],
  ['entity.verify.failed', { message: 'Request body failed verification', code: 'REQUEST_BODY_VERIFY_FAILED' }],
  ['request.aborted', { message: 'Request was aborted', code: 'REQUEST_ABORTED' }],
  ['request.size.invalid', { message: 'Request body size does not match Content-Length', code: 'REQUEST_SIZE_INVALID' }],
  ['encoding.unsupported', { message: 'Unsupported request content encoding', code: 'UNSUPPORTED_CONTENT_ENCODING' }],
  ['charset.unsupported', { message: 'Unsupported request charset', code: 'UNSUPPORTED_CHARSET' }],
  ['parameters.too.many', { message: 'Too many parameters in request body', code: 'TOO_MANY_PARAMETERS' }],
  ['stream.encoding.set', { message: 'Request body could not be read', code: 'REQUEST_BODY_UNREADABLE' }],
  ['stream.not.readable', { message: 'Request body could not be read', code: 'REQUEST_BODY_UNREADABLE' }],
  ['querystring.parse.rangeError', { message: 'Request body is nested too deeply', code: 'REQUEST_BODY_TOO_DEEP' }],
])

function bodyParserFailure(err: unknown): { message: string; code: string } | undefined {
  const type = (err as { type?: unknown } | null | undefined)?.type
  return typeof type === 'string' ? BODY_PARSER_FAILURES.get(type) : undefined
}

export function correlationErrorHandler(
  logger: CorrelationErrorLogger,
  nodeEnv: string | undefined = process.env.NODE_ENV,
) {
  // Without this, a rejected async handler never reaches the handler below: it ends the process.
  forwardAsyncRouteRejections()
  return (err: unknown, req: Request, res: Response, next: NextFunction): void => {
    const correlationId = req.correlationId ?? getCorrelationId()
    const message = err instanceof Error ? err.message : String(err)
    logger.error(`Unhandled route error: ${req.method} ${req.path}`, err instanceof Error ? err : new Error(message))
    if (res.headersSent) return next(err)
    const status = typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: number })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500
    // A body-parser failure keeps the parser's status but answers with fixed text, never its own message.
    // Every other error answers exactly as before: a 4xx carries the message the route chose for the client.
    const bodyFailure = bodyParserFailure(err)
    const clientMessage = bodyFailure ? bodyFailure.message : message
    res.status(status).json({
      success: false,
      error: status >= 500 ? 'Internal Server Error' : clientMessage,
      message: nodeEnv === 'production' && status >= 500 ? undefined : clientMessage,
      ...(bodyFailure ? { code: bodyFailure.code } : {}),
      correlationId,
    })
  }
}
