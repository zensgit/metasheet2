/**
 * Migration: the organization recorded on an automation rule (attendance org isolation, AOI-18).
 *
 * Two nullable columns on automation_rules, written by the rule's own save while the attendance session-organization
 * enforcement switch is on:
 *   mirror_saved_org_id  the verified organization of the session that last saved the rule's actions;
 *   mirror_saved_at      the `updated_at` of the save it was recorded with. The recorded organization counts only while
 *                        the two are equal, so a later change of the row that records nothing ends it.
 * A run of the rule reads them to decide which values that come from an attendance mirror it may hand on.
 *
 * NULL means no organization is recorded, and that is every rule that exists before this migration: who saved a rule was
 * not stored, so there is nothing to backfill from. Saving the rule again records it.
 *
 * Idempotent (migration-replay runs the stream twice): both adds are guarded by addColumnIfNotExists. The lock and
 * statement bounds apply to this migration only and are restored afterwards.
 *
 * Tables: automation_rules (two nullable columns, no default, no index)
 * Breaking: No
 */

import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'
import { addColumnIfNotExists, checkTableExists } from './_patterns'

const TABLE = 'automation_rules'

export async function up(db: Kysely<unknown>): Promise<void> {
  if (!(await checkTableExists(db, TABLE))) {
    console.log(`[Migration] Table ${TABLE} does not exist, skipping the recorded organization of a rule`)
    return
  }
  console.log('[Migration] Adding automation_rules.mirror_saved_org_id and automation_rules.mirror_saved_at (AOI-18)')
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await addColumnIfNotExists(db, TABLE, 'mirror_saved_org_id', 'text')
  await addColumnIfNotExists(db, TABLE, 'mirror_saved_at', 'timestamptz')
  await restoreMigrationTimeouts(db, previous)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!(await checkTableExists(db, TABLE))) return
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql`ALTER TABLE automation_rules DROP COLUMN IF EXISTS mirror_saved_at`.execute(db)
  await sql`ALTER TABLE automation_rules DROP COLUMN IF EXISTS mirror_saved_org_id`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}
