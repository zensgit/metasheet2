/**
 * Request-scoped context shared across async boundaries.
 *
 * A dedicated AsyncLocalStorage keyed on the end-to-end correlation id so
 * downstream services can annotate logs, errors, and outbound calls without
 * prop-drilling `req`.
 */

import { AsyncLocalStorage } from 'async_hooks'
import { namedOrgId } from '../org/org-membership-at-home'

export interface RequestContext {
  correlationId: string
  /** Server-selected log privacy only; never an authority or capability. */
  readonly privateObservationSurface?: 'yida-owner-http'
  userId?: string
  tenantId?: string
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

export function enrichRequestContext(patch: Partial<Pick<RequestContext, 'userId' | 'tenantId'>>): RequestContext | undefined {
  const current = storage.getStore()
  if (!current) return undefined
  if (typeof patch.userId === 'string' && patch.userId.trim().length > 0) {
    current.userId = patch.userId.trim()
  }
  if (namedOrgId(patch.tenantId)) {
    current.tenantId = namedOrgId(patch.tenantId)
  }
  return current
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
