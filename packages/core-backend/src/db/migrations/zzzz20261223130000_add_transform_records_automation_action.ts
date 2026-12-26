/**
 * iPaaS S4-a — the `transform_records` automation action: widen the action_type CHECK by one value, chained from
 * zzzz20261223120000 (read its header first: the last of these migrations to run decides the whole set). The action is
 * save-gated by the default-OFF INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED and AUTOMATION_STEP_OUTPUTS_ENABLED.
 * down() fails while a transform_records rule exists; delete those rules first.
 */
import { sql, type Kysely } from 'kysely'
import { AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION } from './zzzz20261223120000_add_call_connection_automation_action'

export const AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS = [
  ...AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION,
  'transform_records',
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
  await replaceActionCheck(db, AUTOMATION_ACTION_TYPES_WITH_TRANSFORM_RECORDS)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Before the look: a rule being saved right now must be seen, or it would stay behind without its action type.
  await sql`LOCK TABLE automation_rules IN ACCESS EXCLUSIVE MODE`.execute(db)
  // At any depth: the step may stand in a branch.
  const { rows } = await sql`
    SELECT 1 FROM automation_rules
    WHERE action_type = 'transform_records'
      OR jsonb_path_exists(action_config::jsonb, '$.** ? (@.type == "transform_records")')
      OR jsonb_path_exists(actions::jsonb, '$.** ? (@.type == "transform_records")')
    LIMIT 1
  `.execute(db)
  if (rows.length > 0) throw new Error('transform_records rules still exist; delete them before undoing this migration')
  await replaceActionCheck(db, AUTOMATION_ACTION_TYPES_WITH_CALL_CONNECTION)
}
