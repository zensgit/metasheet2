/**
 * Request-scoped context shared across async boundaries.
 *
 * A dedicated AsyncLocalStorage keyed on the end-to-end correlation id so
 * downstream services can annotate logs, errors, and outbound calls without
 * prop-drilling `req`.
 */

import { AsyncLocalStorage } from 'async_hooks'

export interface RequestContext {
  correlationId: string
  /** Server-selected log privacy only; never an authority or capability. */
  readonly privateObservationSurface?: 'yida-owner-http'
  userId?: string
  tenantId?: string
  /** The verified organization of the session. `tenantId` above can also come from a request header. */
  authenticatedTenantId?: string
  /** Epoch milliseconds at which the request reached the first middleware. */
  readonly receivedAt?: number
}

const storage = new AsyncLocalStorage<RequestContext>()

export function runWithRequestContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn)
}

export function getRequestContext(): RequestContext | undefined {
  return storage.getStore()
}

export function enrichRequestContext(patch: Partial<Pick<RequestContext, 'userId' | 'tenantId' | 'authenticatedTenantId'>>): RequestContext | undefined {
  const current = storage.getStore()
  if (!current) return undefined
  if (typeof patch.userId === 'string' && patch.userId.trim().length > 0) {
    current.userId = patch.userId.trim()
  }
  if (typeof patch.tenantId === 'string' && patch.tenantId.trim().length > 0) {
    current.tenantId = patch.tenantId.trim()
  }
  if (patch.authenticatedTenantId) current.authenticatedTenantId = patch.authenticatedTenantId
  return current
}

/** For a request that goes on without its session: from here on it works for no organization. */
export function clearAuthenticatedTenant(): void {
  const current = storage.getStore()
  if (current) delete current.authenticatedTenantId
}

/** When the request this code runs for arrived; undefined outside a request. */
export function getRequestReceivedAt(): number | undefined {
  const receivedAt = storage.getStore()?.receivedAt
  return typeof receivedAt === 'number' && Number.isFinite(receivedAt) ? receivedAt : undefined
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId
}

export function getRequestContextStorage(): AsyncLocalStorage<RequestContext> {
  return storage
}
