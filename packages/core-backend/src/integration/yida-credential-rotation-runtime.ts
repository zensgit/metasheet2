import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { appendYidaConfigAction } from './yida-config-actions'
import { registeredYidaReceipt } from './yida-effective-binding'
import { YidaInitializationError, yidaInitializationRecord as record, type YidaInitializationCode } from './yida-initialization-bootstrap'
import type { YidaInitializationActor } from './yida-initialization-runtime'
import { yidaOperator, type YidaIdentity } from './yida-owner-identity'
import type { YidaSavedConnectionMaterial, YidaSavedConnectionResolved, YidaSavedConnectionResolver } from './yida-saved-connection-runtime'

export type YidaRotationInput = Readonly<{
  commandId: string; targetRef: string; connectionId: string; expectedGeneration: number; executor: string; confirm: true
}>
export type YidaRotationResult = Readonly<{ commandId: string; targetRef: string; credentialGeneration: number }>
export type YidaRotationFormCheck = (operator: YidaInitializationActor, anchorCommand: string,
  formUuid: string, saved: YidaSavedConnectionResolved) => boolean
export type YidaRotationProducer = {
  readRotationTargetInTransaction(trx: Queryable, input: YidaRotationInput): Promise<unknown>
  rotateCredentialsInTransaction(trx: Queryable, change: Readonly<{
    commandId: string; targetRef: string; credentialRef: string; connectionId: string; expectedGeneration: number
    material: YidaSavedConnectionMaterial; executionIdentity: string; organizationId?: string
  }>): Promise<unknown>
}

function fail(code: YidaInitializationCode): never { throw new YidaInitializationError(code) }

// Admission holds the same target lock. A post-admission claim locks only the ledger,
// so lock pending rows too. Use the database clock after waiting for those locks.
async function requireIdle(trx: Queryable, targetRef: string) {
  const { rows } = await trx.query(`WITH pending AS MATERIALIZED (
    SELECT id,status FROM integration_yida_delivery_ledger
    WHERE target_ref=$1 AND status IN ('dispatching','prepared') ORDER BY id FOR UPDATE
  )
  SELECT count(*) FILTER (WHERE p.status='dispatching') > 0 AS sending,
    count(*) FILTER (WHERE p.status='prepared'
      AND a.expires_at_ms > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint - 300000) > 0 AS authorized
  FROM pending p LEFT JOIN integration_yida_send_admissions d ON d.ledger_id=p.id
  LEFT JOIN integration_yida_send_approvals a ON a.grant_id=d.grant_id`, [targetRef])
  if (rows[0]?.sending === true) fail('SENDING_IN_PROGRESS')
  if (rows[0]?.authorized === true) fail('OPEN_AUTHORIZATIONS')
  if (rows.length !== 1 || rows[0].sending !== false || rows[0].authorized !== false) fail('UNAVAILABLE')
}

// The initialization runtime owns the transaction, live authority, slot lock and cancellation.
export async function rotateYidaCredentials(trx: Queryable, identity: YidaIdentity, anchorCommand: string,
  input: YidaRotationInput, dependencies: YidaRotationProducer & {
    resolveSaved: YidaSavedConnectionResolver; verified: YidaRotationFormCheck
    requireEnabled: () => void; requireSeal: () => void
  }): Promise<YidaRotationResult> {
  const { readRotationTargetInTransaction, rotateCredentialsInTransaction, resolveSaved, verified, requireEnabled, requireSeal } = dependencies
  const { commandId, targetRef, connectionId, expectedGeneration, executor } = input
  const { fixedOwnerId, tenantId } = identity
  const scope = { tenantId, workspaceId: null, ownerId: fixedOwnerId }
  const receipt = await registeredYidaReceipt(trx, scope, anchorCommand, targetRef)
  if (!receipt) fail('TARGET_UNAVAILABLE')
  const required = ['slot', 'targetRef', 'operationId', 'credentialRef', 'credentialGeneration', 'command', 'appType', 'formUuid']
  let target: Record<string, unknown>
  try {
    // Locks target, material and original draft, authenticating the full chain before replay.
    target = record(await readRotationTargetInTransaction(trx, input), [...required, 'organizationId'], required)
  } catch { fail('TARGET_UNAVAILABLE') }
  if (target.slot !== receipt.slot || target.targetRef !== targetRef || target.credentialRef !== receipt.credentialRef
    || target.operationId !== receipt.operationId || typeof target.appType !== 'string' || typeof target.formUuid !== 'string'
    || typeof target.credentialGeneration !== 'number' || !Number.isInteger(target.credentialGeneration)
    || target.credentialGeneration < 1 || target.credentialGeneration > 2147483647) fail('TARGET_UNAVAILABLE')
  const credentialGeneration = expectedGeneration + 1, credentialRef = receipt.credentialRef
  // A replay can name an older link. Verify both the original audit and the current head.
  async function confirmed(current: number) {
    const audit = await trx.query(`SELECT 1 FROM integration_yida_target_reanchors r
      JOIN integration_yida_credential_materials m ON m.credential_ref=r.credential_ref
      WHERE r.command_id=$1 AND r.target_ref=$2 AND r.credential_ref=$3 AND r.new_generation=$4
        AND r.tenant_id=$5 AND r.owner_id=$6 AND r.actor_id=$6 AND m.status='current' AND m.generation=$7`,
    [commandId, targetRef, credentialRef, credentialGeneration, tenantId, fixedOwnerId, current])
    if (audit.rows.length !== 1) fail('UNAVAILABLE')
    requireEnabled()
    return Object.freeze({ commandId, targetRef, credentialGeneration })
  }
  if (target.command === 'replay' && target.credentialGeneration >= credentialGeneration) return confirmed(target.credentialGeneration)
  if (target.command === 'conflict') fail('COMMAND_CONFLICT')
  if (target.command !== 'new') fail('UNAVAILABLE')
  if (target.credentialGeneration !== expectedGeneration) fail('GENERATION_CHANGED')
  const saved = await resolveSaved(trx, tenantId, connectionId)
  if (!saved) fail('CONNECTION_REVOKED')
  if (saved.connectionId !== connectionId) fail('UNAVAILABLE')
  if (target.appType !== saved.appType) fail('APP_MISMATCH')
  if (Object.hasOwn(target, 'organizationId') !== Object.hasOwn(saved, 'organizationId')
    || target.organizationId !== saved.organizationId) fail('ORGANIZATION_MISMATCH')
  if (executor !== saved.material.userId) fail('EXECUTOR_MISMATCH')
  await requireIdle(trx, targetRef)
  requireEnabled()
  if (verified(yidaOperator(identity), anchorCommand, target.formUuid, saved) !== true) fail('CONNECTION_TEST_REQUIRED')
  requireSeal()
  const written = await rotateCredentialsInTransaction(trx, Object.freeze({
    commandId, targetRef, credentialRef, connectionId, expectedGeneration, executionIdentity: executor, material: saved.material,
    ...(Object.hasOwn(saved, 'organizationId') ? { organizationId: saved.organizationId } : {}),
  }))
  if (written === false) fail('SAME_CREDENTIALS')
  try {
    const reply = record(written, ['commandId', 'targetRef', 'credentialRef', 'credentialGeneration'])
    if (reply.commandId !== commandId || reply.targetRef !== targetRef || reply.credentialRef !== credentialRef
      || reply.credentialGeneration !== credentialGeneration) fail('UNAVAILABLE')
  } catch { fail('UNAVAILABLE') }
  const result = await confirmed(credentialGeneration)
  await appendYidaConfigAction(trx, identity, { action: 'change_credential', targetRef, commandId, resultVersion: credentialGeneration })
  requireEnabled()
  return result
}
