/**
 * iPaaS S3-a1 — the `call_connection` automation action: widen the action_type CHECK by one value. Same shape as
 * zzzz20261106111300_add_run_integration_job_automation_action.ts. The action is save-gated by the default-OFF
 * INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED. The next migration of this CHECK must sort after this one and
 * chain from its list: each one drops and rebuilds the constraint, so the last to run decides the whole set.
 * down() fails while a call_connection rule exists, whichever step carries it (the CHECK sees only the first); delete
 * those rules first.
 */
import { sql, type Kysely } from 'kysely'
import { AUTOMATION_ACTION_TYPES_WITH_RUN_INTEGRATION_JOB } from './zzzz20261106111300_add_run_integration_job_automation_action'

export const AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION = [
  ...AUTOMATION_ACTION_TYPES_WITH_RUN_INTEGRATION_JOB,
  'call_connection',
] as const

async function replaceActionCheck(db: Kysely<unknown>, actions: readonly string[]): Promise<void> {
  await sql`ALTER TABLE automation_rules DROP CONSTRAINT IF EXISTS chk_automation_action_type`.execute(db)
  await sql.raw(`
    ALTER TABLE automation_rules
    ADD CONSTRAINT chk_automation_action_type
    CHECK (action_type IN (${actions.map((action) => `'${action}'`).join(', ')}))
  `).execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await replaceActionCheck(db, AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Before the look: a rule being saved right now must be seen, or it would stay behind without its action type.
  await sql`LOCK TABLE automation_rules IN ACCESS EXCLUSIVE MODE`.execute(db)
  // At any depth: the step may stand in a branch.
  const { rows } = await sql`
    SELECT 1 FROM automation_rules
    WHERE action_type = 'call_connection'
      OR jsonb_path_exists(action_config::jsonb, '$.** ? (@.type == "call_connection")')
      OR jsonb_path_exists(actions::jsonb, '$.** ? (@.type == "call_connection")')
    LIMIT 1
  `.execute(db)
  if (rows.length > 0) throw new Error('call_connection rules still exist; delete them before undoing this migration')
  await replaceActionCheck(db, AUTOMATION_ACTION_TYPES_WITH_RUN_INTEGRATION_JOB)
}
