import { AsyncLocalStorage } from 'node:async_hooks'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { lockSubjectAuthorizationVersionForAdmission, type AuthorizationVersionLockResult } from '../multitable/authz-version-protocol'
import type { YidaInitializationActor as Actor } from './yida-initialization-runtime'
import { assertAutomationIntegrationActor, lockAutomationIntegrationActor } from './automation-live-authority'

export type YidaIdentity = Readonly<{ fixedOwnerId: string; operatorId: string; tenantId: string }>
export type YidaOwnerScope = Pick<YidaIdentity, 'fixedOwnerId' | 'tenantId'>

export const yidaOwnerRoleEnabled = () => process.env.INTEGRATION_YIDA_OWNER_ROLE_ENABLED === 'true'
export const YIDA_OPERATE_PERMISSION = 'admin:yida-operate'
export type YidaMembership = Readonly<{
  trx: Queryable
  operatorId: string
  tenantId: string
  member: boolean
  platformAdmin: boolean
}> | undefined

// A request-local hint only. Keep each runtime's closed errors intact and do
// not infer missing membership from a generic sheet, tenant or owner refusal.
const membershipHint = new AsyncLocalStorage<{ missing: boolean }>()
export function observeYidaMembership<T>(hint: { missing: boolean }, work: () => Promise<T>) {
  return membershipHint.run(hint, work)
}

// Use the live prerequisite's own FOR SHARE rows. A second read could see a
// different role assignment. Neither direct grants nor admin status appoints
// an operator. The caller keeps its existing owner-mismatch refusal.
export async function lockYidaOperator(trx: Queryable, operator: Actor,
  heldSubject?: AuthorizationVersionLockResult['subjectVersion']): Promise<YidaMembership> {
  // Access-graph writers lock users before user_roles, the reverse of the live
  // check. Both take the subject version first, before any YiDa resource lock.
  // The writeback verdict already holds it through D21 on this transaction.
  if (heldSubject?.subjectId !== operator.actorId) await lockSubjectAuthorizationVersionForAdmission(trx, operator.actorId)
  if (!yidaOwnerRoleEnabled()) {
    await assertAutomationIntegrationActor(trx, operator)
    return undefined
  }
  const { actorId: operatorId, tenantId } = operator
  const { roleCodes, platformAdmin } = await lockAutomationIntegrationActor(trx, operator)
  return Object.freeze({ trx, operatorId, tenantId, member: roleCodes.includes(YIDA_OPERATE_PERMISSION), platformAdmin })
}

// Use the registration already read by the caller (anchor or permanent target).
// The synchronous send factories precede BEGIN. A candidate scopes those
// factories and owner-filtered lookups only. It grants no authority. Always
// check the actual row inside the caller's transaction before using it.
export function resolveYidaIdentity(trx: Queryable | null, operator: Actor,
  registration: { owner_id?: unknown; tenant_id?: unknown } | 'candidate', membership?: YidaMembership): YidaIdentity | null {
  const { actorId: operatorId, tenantId } = operator
  if (operator.workspaceId !== null) return null
  if (registration !== 'candidate' && (!trx || registration.tenant_id !== tenantId)) return null
  const fixedOwnerId = registration === 'candidate' ? operatorId : registration.owner_id
  if (typeof fixedOwnerId !== 'string') return null
  if (registration !== 'candidate') {
    if (yidaOwnerRoleEnabled()) {
      if (!membership || membership.trx !== trx || membership.operatorId !== operatorId || membership.tenantId !== tenantId) return null
      if (!membership.member) {
        const hint = membershipHint.getStore()
        if (hint) hint.missing = true
        return null
      }
      if (!fixedOwnerId || fixedOwnerId.length > 128 || fixedOwnerId.trim() !== fixedOwnerId
        || Array.from(fixedOwnerId).some(char => char < ' ' || char === '\u007f')) return null
    } else if (membership || operatorId !== fixedOwnerId) return null
  }
  return Object.freeze({ fixedOwnerId, operatorId, tenantId })
}

// Only this closed projection crosses the plugin boundary.
export function yidaFixedActor({ fixedOwnerId, tenantId }: YidaOwnerScope): Actor {
  return Object.freeze({ actorId: fixedOwnerId, tenantId, workspaceId: null })
}

export function yidaOperator({ operatorId, tenantId }: YidaIdentity): Actor {
  return Object.freeze({ actorId: operatorId, tenantId, workspaceId: null })
}
