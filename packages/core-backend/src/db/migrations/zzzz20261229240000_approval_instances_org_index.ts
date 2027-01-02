import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

/**
 * In strict organization mode approvals are listed for one organization at a time. This index holds them in the order
 * of the list: without it a small organization's list reads the approvals of every other one. The approvals without an
 * organization are found by it too.
 *
 * Building it reads the table once. Approvals can be read meanwhile, their writers wait. The lock and statement bounds
 * apply to this migration only and are restored afterwards.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql`CREATE INDEX IF NOT EXISTS idx_approval_instances_org_updated
    ON approval_instances (org_id, COALESCE(source_updated_at, updated_at) DESC, updated_at DESC, id DESC)`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql`DROP INDEX IF EXISTS idx_approval_instances_org_updated`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}
