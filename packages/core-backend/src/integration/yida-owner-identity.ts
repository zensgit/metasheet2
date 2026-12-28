import type { Queryable } from '../multitable/automation-durable-dispatcher'
import type { YidaInitializationActor as Actor } from './yida-initialization-runtime'

export type YidaIdentity = Readonly<{ fixedOwnerId: string; operatorId: string; tenantId: string }>
export type YidaOwnerScope = Pick<YidaIdentity, 'fixedOwnerId' | 'tenantId'>

// Use the registration already read by the caller (anchor or permanent target).
// The synchronous send factories precede BEGIN. A candidate scopes those
// factories and owner-filtered lookups only. It grants no authority. Always
// check the actual row inside the caller's transaction before using it.
export function resolveYidaIdentity(trx: Queryable | null, operator: Actor,
  registration: { owner_id?: unknown; tenant_id?: unknown } | 'candidate'): YidaIdentity | null {
  const { actorId: operatorId, tenantId } = operator
  if (operator.workspaceId !== null) return null
  if (registration !== 'candidate' && (!trx || registration.tenant_id !== tenantId)) return null
  const fixedOwnerId = registration === 'candidate' ? operatorId : registration.owner_id
  if (typeof fixedOwnerId !== 'string' || operatorId !== fixedOwnerId) return null
  return Object.freeze({ fixedOwnerId, operatorId, tenantId })
}

// Only this closed projection crosses the plugin boundary.
export function yidaFixedActor({ fixedOwnerId, tenantId }: YidaOwnerScope): Actor {
  return Object.freeze({ actorId: fixedOwnerId, tenantId, workspaceId: null })
}

export function yidaOperator({ operatorId, tenantId }: YidaIdentity): Actor {
  return Object.freeze({ actorId: operatorId, tenantId, workspaceId: null })
}
