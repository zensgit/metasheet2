import { randomUUID } from 'node:crypto'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import type { YidaIdentity } from './yida-owner-identity'

export const YIDA_CONFIG_ACTIONS = [
  'register_target', 'save_setting', 'enable_setting', 'disable_setting',
  'create_connection', 'replace_connection', 'revoke_connection', 'change_credential',
  'start_reconciliation', 'finish_reconciliation_step', 'abandon_reconciliation',
  'save_setup_draft', 'discard_setup_draft', 'initialize',
] as const

type ConfigAction = Readonly<{
  action: typeof YIDA_CONFIG_ACTIONS[number]
  targetRef?: string
  connectionId?: string
  resultVersion: number
  commandId?: string
  outcome?: 'started'
  runUpdatedAt?: string
}>

// Only these positional fields reach storage. The caller owns the transaction.
// Replays never replace the person recorded for the first attempt.
export async function appendYidaConfigAction(trx: Queryable, identity: YidaIdentity, event: ConfigAction): Promise<void> {
  const fields = [identity.tenantId, identity.fixedOwnerId, identity.operatorId, event.action,
    event.targetRef ?? null, event.connectionId ?? null, event.resultVersion, event.commandId ?? null,
    event.outcome ?? 'committed', event.runUpdatedAt ?? null]
  const { rowCount } = await trx.query(`INSERT INTO integration_yida_config_actions
    (id, tenant_id, owner_id, operator_id, action, target_ref, connection_id, result_version, command_id, outcome, run_updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [randomUUID(), ...fields])
  if (rowCount === 1) return
  // A separate READ COMMITTED statement can see the winner of a concurrent insert.
  // Without a command there is no replay key, even for two otherwise equal edits.
  if (rowCount === 0 && event.commandId) {
    const replay = await trx.query(`SELECT 1 FROM integration_yida_config_actions
      WHERE tenant_id=$1 AND owner_id=$2 AND operator_id=$3 AND action=$4
        AND target_ref IS NOT DISTINCT FROM $5 AND connection_id IS NOT DISTINCT FROM $6
        AND result_version=$7 AND command_id=$8 AND outcome=$9 AND run_updated_at IS NOT DISTINCT FROM $10`, fields)
    if (replay.rows.length === 1) return
  }
  throw new Error('YIDA_CONFIG_ACTION_CONFLICT')
}
