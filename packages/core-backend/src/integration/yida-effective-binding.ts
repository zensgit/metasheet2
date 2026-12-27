import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { assertAutomationIntegrationActor } from './automation-live-authority'
import { lockYidaInitializationSlot } from './yida-initialization-bootstrap'
import type { YidaInitializationActor as YidaActor } from './yida-initialization-runtime'

type Selector = { kind: 'anchor' } | { kind: 'first' } | { kind: 'target'; targetRef: string }
type Scope = Readonly<{ tenantId: string; workspaceId: null; ownerId: string }>
type Target = Readonly<{
  slot: number; targetRef: string; draftTargetRef: string; credentialRef: string; credentialGeneration: number
}>
export type YidaBindingVerifier = (trx: Queryable, scope: Scope, targetRef: string) =>
  Promise<Scope & Target & Readonly<{ operationId: string; evidenceVersion: 1; reanchorCommandId?: string }>>

export type YidaBinding = Readonly<{
  tenantId: string; workspaceId: null; fixedOwnerId: string; actingUserId: string
}> & (Readonly<{ kind: 'anchor' }> | Target & Readonly<{
  kind: 'target'; evidenceStatus: 'current'
  evidence: Readonly<{ version: 1; commandId: string; operationId: string }>
}>)

function fail(): never { throw new Error('YIDA_BINDING_UNAVAILABLE') }
function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
}
function exact(value: object, keys: string[]) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length) return false
  return keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    return field?.enumerable && Object.hasOwn(field, 'value')
  })
}

function receipt(rows: Record<string, unknown>[], scope: Scope) {
  const row = rows[0]
  if (rows.length !== 1 || row.tenant_id !== scope.tenantId || row.workspace_id !== null || row.owner_id !== scope.ownerId
    || !uuid(row.command_id) || !uuid(row.target_ref) || !uuid(row.operation_id) || !uuid(row.credential_ref)
    || row.credential_generation !== 1 || typeof row.slot !== 'number' || !Number.isInteger(row.slot)) fail()
  return { slot: row.slot, commandId: row.command_id, targetRef: row.target_ref,
    operationId: row.operation_id, credentialRef: row.credential_ref }
}

/** Private composition. The caller owns the READ COMMITTED transaction and its locks. */
export function createYidaBindingResolver(verify: YidaBindingVerifier) {
  return async function resolveYidaBinding(trx: Queryable, actor: YidaActor, selector: Selector,
    purpose: 'inspect' | 'use'): Promise<YidaBinding> {
    try {
      if (!exact(actor, ['actorId', 'tenantId', 'workspaceId']) || (purpose !== 'inspect' && purpose !== 'use')) fail()
      const { actorId: actingUserId, tenantId, workspaceId } = actor
      let requested: string | undefined
      if (exact(selector, ['kind', 'targetRef']) && selector.kind === 'target' && uuid(selector.targetRef)) {
        requested = selector.targetRef
      } else if (!exact(selector, ['kind']) || (selector.kind !== 'first' && selector.kind !== 'anchor')) fail()
      const anchorOnly = selector.kind === 'anchor'
      if (anchorOnly && purpose !== 'inspect') fail()

      await assertAutomationIntegrationActor(trx, { actorId: actingUserId, tenantId, workspaceId })
      await lockYidaInitializationSlot(trx)
      const anchors = await trx.query('SELECT slot,command_id,owner_id,tenant_id,workspace_id FROM integration_yida_initialization_anchor WHERE slot=1')
      const anchor = anchors.rows[0]
      if (anchors.rows.length !== 1 || anchor.slot !== 1 || anchor.workspace_id !== null || !uuid(anchor.command_id)
        || anchor.tenant_id !== tenantId || anchor.owner_id !== actingUserId) fail()
      const fixedOwnerId = anchor.owner_id
      const identity = { tenantId, workspaceId: null, fixedOwnerId, actingUserId }
      if (anchorOnly) return Object.freeze({ kind: 'anchor', ...identity })

      // The immutable receipts select the exact target before the plugin locks and opens any material.
      const scope = Object.freeze({ tenantId, workspaceId: null, ownerId: fixedOwnerId })
      let selected = receipt((await trx.query('SELECT * FROM integration_yida_initializations WHERE slot=1')).rows, scope)
      if (selected.slot !== 1 || selected.commandId !== anchor.command_id) fail()
      if (requested !== undefined && requested !== selected.targetRef) {
        selected = receipt((await trx.query('SELECT * FROM integration_yida_target_registrations WHERE target_ref=$1', [requested])).rows, scope)
        if (selected.slot < 2 || selected.slot > 16 || selected.targetRef !== requested || selected.commandId === anchor.command_id) fail()
      }

      const verified = await verify(trx, scope, selected.targetRef)
      // The receipt and its command always identify the original registration.
      // Only the plugin can authenticate the entire chain under the material lock.
      const fields = ['tenantId', 'workspaceId', 'ownerId', 'slot', 'targetRef', 'draftTargetRef',
        'operationId', 'credentialRef', 'credentialGeneration', 'evidenceVersion']
      if (!verified || types.isProxy(verified)) fail()
      const reanchored = Object.hasOwn(verified, 'reanchorCommandId')
      if (!exact(verified, reanchored ? [...fields, 'reanchorCommandId'] : fields)) fail()
      const { slot, targetRef, draftTargetRef, operationId, credentialRef, credentialGeneration, evidenceVersion } = verified
      if (verified.tenantId !== tenantId || verified.workspaceId !== null || verified.ownerId !== fixedOwnerId
        || slot !== selected.slot || targetRef !== selected.targetRef || operationId !== selected.operationId
        || credentialRef !== selected.credentialRef || evidenceVersion !== 1 || !uuid(draftTargetRef)
        || !Number.isInteger(credentialGeneration) || credentialGeneration < 1 || credentialGeneration > 2147483647
        || (credentialGeneration === 1 ? reanchored : !reanchored || !uuid(verified.reanchorCommandId))) fail()
      return Object.freeze({ kind: 'target', ...identity, slot, targetRef, draftTargetRef, credentialRef, credentialGeneration,
        evidenceStatus: 'current', evidence: Object.freeze({ version: evidenceVersion, commandId: selected.commandId, operationId }) })
    } catch { fail() }
  }
}
