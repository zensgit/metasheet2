import { createHash } from 'node:crypto'
import { types } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { assertAutomationIntegrationActor } from './automation-live-authority'
import { lockYidaInitializationSlot } from './yida-initialization-bootstrap'
import { resolveYidaIdentity, type YidaOwnerScope } from './yida-owner-identity'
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
    || row.credential_generation !== 1 || typeof row.slot !== 'number' || !Number.isInteger(row.slot)) return null
  return { slot: row.slot, commandId: row.command_id, targetRef: row.target_ref,
    operationId: row.operation_id, credentialRef: row.credential_ref }
}

async function additionalReceipt(trx: Queryable, scope: Scope, targetRef: string, firstCommandId: unknown) {
  const rows = await trx.query('SELECT * FROM integration_yida_target_registrations WHERE target_ref=$1', [targetRef])
  const selected = receipt(rows.rows, scope)
  if (!selected || selected.slot < 2 || selected.slot > 16 || selected.targetRef !== targetRef || selected.commandId === firstCommandId) return null
  return selected
}

async function verifyReceipt(trx: Queryable, scope: Scope, selected: NonNullable<ReturnType<typeof receipt>>, verify: YidaBindingVerifier) {
  const verified = await verify(trx, scope, selected.targetRef)
  // The receipt and its command always identify the original registration.
  // Only the plugin can authenticate the entire chain under the material lock.
  const fields = ['tenantId', 'workspaceId', 'ownerId', 'slot', 'targetRef', 'draftTargetRef',
    'operationId', 'credentialRef', 'credentialGeneration', 'evidenceVersion']
  if (!verified || types.isProxy(verified)) fail()
  const reanchored = Object.hasOwn(verified, 'reanchorCommandId')
  if (!exact(verified, reanchored ? [...fields, 'reanchorCommandId'] : fields)) fail()
  const { slot, targetRef, draftTargetRef, operationId, credentialRef, credentialGeneration, evidenceVersion } = verified
  if (verified.tenantId !== scope.tenantId || verified.workspaceId !== null || verified.ownerId !== scope.ownerId
    || slot !== selected.slot || targetRef !== selected.targetRef || operationId !== selected.operationId
    || credentialRef !== selected.credentialRef || evidenceVersion !== 1 || !uuid(draftTargetRef)
    || !Number.isInteger(credentialGeneration) || credentialGeneration < 1 || credentialGeneration > 2147483647
    || (credentialGeneration === 1 ? reanchored : !reanchored || !uuid(verified.reanchorCommandId))) fail()
  return { slot, targetRef, draftTargetRef, operationId, credentialRef, credentialGeneration, evidenceVersion }
}

export type YidaCredentialGeneration = Readonly<{ credentialGeneration: number; credentialChangedAt?: string }>

// A saved connection or candidate can test a new form. For a registered form, authenticate
// that exact target before the probe, even when it still has its original credentials.
export async function yidaFormBindingForTest(trx: Queryable, { tenantId, fixedOwnerId }: YidaOwnerScope, commandId: string,
  { appType, formUuid }: { appType: string; formUuid: string }, verify?: YidaBindingVerifier) {
  // Canonical key order of yida-draft-compiler.mjs targetDefinition().
  const locator = JSON.stringify({ appType, formUuid, kind: 'yida-local-locator', version: 1 })
  const { rows } = await trx.query(`SELECT slot,target_ref FROM integration_yida_approved_target
    WHERE tenant_id=$1 AND owner_id=$2 AND workspace_id IS NULL AND locator_digest=$3`,
  [tenantId, fixedOwnerId, createHash('sha256').update(locator).digest('hex')])
  if (!rows.length) return 'unregistered'
  if (rows.length !== 1 || !verify || !uuid(rows[0].target_ref)) return null
  const scope = Object.freeze({ tenantId, workspaceId: null, ownerId: fixedOwnerId })
  const selected = rows[0].slot === 1
    ? receipt((await trx.query('SELECT * FROM integration_yida_initializations WHERE slot=1')).rows, scope)
    : await additionalReceipt(trx, scope, rows[0].target_ref, commandId)
  if (!selected || selected.slot !== rows[0].slot || selected.targetRef !== rows[0].target_ref
    || (selected.slot === 1 && selected.commandId !== commandId)) return null
  return await verifyReceipt(trx, scope, selected, verify).catch(() => null) ? 'verified' : null
}

// Both callers already hold the live ACL and initialization locks. Keep generation one on the
// original metadata-only path, but never ignore a surplus link or trust a higher counter alone.
export async function readYidaCredentialGeneration(trx: Queryable, { tenantId, fixedOwnerId }: YidaOwnerScope, first: Record<string, unknown>,
  verify?: YidaBindingVerifier, additional?: Pick<Target, 'slot' | 'targetRef'>): Promise<YidaCredentialGeneration | null> {
  const scope = Object.freeze({ tenantId, workspaceId: null, ownerId: fixedOwnerId })
  const selected = additional ? await additionalReceipt(trx, scope, additional.targetRef, first.command_id) : receipt([first], scope)
  if (!selected || selected.slot !== (additional?.slot ?? 1)) return null
  const { slot, targetRef } = selected
  const material = await trx.query(`SELECT m.tenant_id,m.workspace_id,m.owner_id,m.generation,m.status,m.updated_at,t.draft_target_ref
    FROM integration_yida_credential_materials m JOIN integration_yida_approved_target t ON t.credential_ref=m.credential_ref
    WHERE m.credential_ref=$1 AND t.target_ref=$2 AND t.slot=$3 AND t.operation_id=$4
      AND t.tenant_id=m.tenant_id AND t.workspace_id IS NULL AND t.owner_id=m.owner_id
      AND t.credential_generation=1 AND t.evidence_version=1 AND t.status='manually_confirmed'
      AND (m.generation<>1 OR NOT EXISTS (SELECT 1 FROM integration_yida_target_reanchors WHERE target_ref=t.target_ref))`,
  [selected.credentialRef, targetRef, slot, selected.operationId])
  const row = material.rows[0]
  if (material.rows.length !== 1 || row.tenant_id !== scope.tenantId || row.workspace_id !== null
    || row.owner_id !== scope.ownerId || row.status !== 'current') return null
  if (row.generation === 1) return { credentialGeneration: 1 }
  if (!verify || typeof row.generation !== 'number' || !Number.isInteger(row.generation)
    || row.generation < 2 || row.generation > 2147483647) return null
  const verified = await verifyReceipt(trx, scope, selected, verify).catch(() => null)
  if (!verified || row.generation !== verified.credentialGeneration || row.draft_target_ref !== verified.draftTargetRef) return null
  // Migration 092 stamps updated_at on each transition. Only an authenticated, current successor gets a date.
  if (!types.isDate(row.updated_at) || !Number.isFinite(row.updated_at.valueOf())) return null
  return { credentialGeneration: verified.credentialGeneration, credentialChangedAt: row.updated_at.toISOString() }
}

// The caller already proved the live actor and locked the initialization slot.
export async function registeredYidaReceipt(trx: Queryable, scope: Scope, anchorCommand: string, requested?: string) {
  const first = receipt((await trx.query('SELECT * FROM integration_yida_initializations WHERE slot=1')).rows, scope)
  if (!first || first.slot !== 1 || first.commandId !== anchorCommand) return null
  if (requested === undefined || requested === first.targetRef) return first
  return additionalReceipt(trx, scope, requested, anchorCommand)
}

/** Private composition. The caller owns the READ COMMITTED transaction and its locks. */
export function createYidaBindingResolver(verify: YidaBindingVerifier) {
  return async function resolveYidaBinding(trx: Queryable, actor: YidaActor, selector: Selector,
    purpose: 'inspect' | 'use'): Promise<YidaBinding> {
    try {
      if (!exact(actor, ['actorId', 'tenantId', 'workspaceId']) || (purpose !== 'inspect' && purpose !== 'use')) fail()
      const { actorId: operatorId, tenantId, workspaceId } = actor
      const operator = { actorId: operatorId, tenantId, workspaceId }
      let requested: string | undefined
      if (exact(selector, ['kind', 'targetRef']) && selector.kind === 'target' && uuid(selector.targetRef)) {
        requested = selector.targetRef
      } else if (!exact(selector, ['kind']) || (selector.kind !== 'first' && selector.kind !== 'anchor')) fail()
      const anchorOnly = selector.kind === 'anchor'
      if (anchorOnly && purpose !== 'inspect') fail()

      await assertAutomationIntegrationActor(trx, operator)
      await lockYidaInitializationSlot(trx)
      const anchors = await trx.query('SELECT slot,command_id,owner_id,tenant_id,workspace_id FROM integration_yida_initialization_anchor WHERE slot=1')
      const anchor = anchors.rows[0]
      if (anchors.rows.length !== 1 || anchor.slot !== 1 || anchor.workspace_id !== null || !uuid(anchor.command_id)) fail()
      const resolved = resolveYidaIdentity(trx, operator, anchor)
      if (!resolved) fail()
      const { fixedOwnerId } = resolved
      const identity = { tenantId, workspaceId: null, fixedOwnerId, actingUserId: resolved.operatorId }
      if (anchorOnly) return Object.freeze({ kind: 'anchor', ...identity })

      // The immutable receipts select the exact target before the plugin locks and opens any material.
      const scope = Object.freeze({ tenantId, workspaceId: null, ownerId: fixedOwnerId })
      const selected = await registeredYidaReceipt(trx, scope, anchor.command_id, requested)
      if (!selected) fail()

      const { operationId, evidenceVersion, ...target } = await verifyReceipt(trx, scope, selected, verify)
      return Object.freeze({ kind: 'target', ...identity, ...target,
        evidenceStatus: 'current', evidence: Object.freeze({ version: evidenceVersion, commandId: selected.commandId, operationId }) })
    } catch { fail() }
  }
}
