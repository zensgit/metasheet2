/**
 * Migration: #7094 S1a — one launch = one batch of sheet rows handed to ONE approval instance.
 *
 * Purpose: "发起流程" from a sheet selects rows and starts exactly one approval instance for them.
 * The launch row records the initiator, the linked flow, the rows, and what was FROZEN when the
 * instance was created (the template version the instance pinned, and the position → seat →
 * required-field map resolved against that version). S2/S3 read only from here.
 *
 * Tables: sheet_approval_launches, sheet_approval_launch_rows (new). Breaking: No — new tables only.
 *
 * THE LOAD-BEARING INDEXES
 *   1. `uniq_sheet_approval_launches_request` — UNIQUE (sheet_id, client_request_id). This IS the
 *      idempotency ruling: the claim is `INSERT … ON CONFLICT ON CONSTRAINT … DO NOTHING`, so of two
 *      requests carrying the same key exactly one inserts and the other reads the winner's row (a
 *      retry/double click returns the SAME launch and instance). FULL, not partial: a launch whose
 *      create failed is DELETED (its claim released), never left behind as a terminal row.
 *   2. `uniq_sheet_approval_launches_instance` — UNIQUE (approval_instance_id). One instance belongs
 *      to at most one launch. NULL while the claim is in flight (NULLs are distinct).
 *
 * TWO STATES, ONE CHECK. In flight: instance, frozen version and frozen positions are all NULL.
 * Attached: all three are set. `chk_sheet_approval_launches_attached_atomically` forbids anything in
 * between, so a reader never sees an instance without its freeze.
 *
 * `flow_id` is ON DELETE SET NULL: removing a sheet ↔ template link must not erase or block launch
 * history (the issue: "移除表与模板的关联后 … 既有批次仍可查"); the launch keeps its own
 * `approval_template_id`. No FK to approval_instances (its id is TEXT, cross-product; same as the
 * automation bridge and record-approval tables). `base_id` / `workspace_id` are derived from the sheet
 * inside the claim transaction, never from a header.
 *
 * Idempotent: information_schema guards around CREATE TABLE, indexes IF NOT EXISTS, constraints
 * DROP-then-ADD.
 */

import { sql, type Kysely } from 'kysely'
import { checkTableExists } from './_patterns'

export const SHEET_APPROVAL_LAUNCHES_TABLE = 'sheet_approval_launches'
export const SHEET_APPROVAL_LAUNCH_ROWS_TABLE = 'sheet_approval_launch_rows'

export async function up(db: Kysely<unknown>): Promise<void> {
  if (!(await checkTableExists(db, SHEET_APPROVAL_LAUNCHES_TABLE))) {
    await sql`
      CREATE TABLE IF NOT EXISTS sheet_approval_launches (
        id TEXT PRIMARY KEY,
        sheet_id TEXT NOT NULL,
        base_id TEXT NOT NULL,
        workspace_id TEXT,
        flow_id TEXT REFERENCES sheet_approval_flows(id) ON DELETE SET NULL,
        approval_template_id TEXT NOT NULL,
        approval_instance_id TEXT,
        initiator_id TEXT NOT NULL,
        client_request_id TEXT NOT NULL,
        frozen_template_version_id TEXT,
        frozen_published_definition_id TEXT,
        frozen_position_assignments JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        attached_at TIMESTAMPTZ
      )
    `.execute(db)
  }

  await sql`
    ALTER TABLE sheet_approval_launches
    DROP CONSTRAINT IF EXISTS uniq_sheet_approval_launches_request
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    ADD CONSTRAINT uniq_sheet_approval_launches_request UNIQUE (sheet_id, client_request_id)
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    DROP CONSTRAINT IF EXISTS uniq_sheet_approval_launches_instance
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    ADD CONSTRAINT uniq_sheet_approval_launches_instance UNIQUE (approval_instance_id)
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    DROP CONSTRAINT IF EXISTS chk_sheet_approval_launches_client_request_id
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    ADD CONSTRAINT chk_sheet_approval_launches_client_request_id
    CHECK (char_length(client_request_id) BETWEEN 1 AND 200)
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    DROP CONSTRAINT IF EXISTS chk_sheet_approval_launches_attached_atomically
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_launches
    ADD CONSTRAINT chk_sheet_approval_launches_attached_atomically
    CHECK (
      (approval_instance_id IS NULL AND frozen_template_version_id IS NULL
        AND frozen_position_assignments IS NULL AND attached_at IS NULL)
      OR (approval_instance_id IS NOT NULL AND frozen_template_version_id IS NOT NULL
        AND frozen_position_assignments IS NOT NULL AND attached_at IS NOT NULL)
    )
  `.execute(db)
  await sql`
    CREATE INDEX IF NOT EXISTS idx_sheet_approval_launches_sheet_created
      ON sheet_approval_launches (sheet_id, created_at DESC)
  `.execute(db)

  if (!(await checkTableExists(db, SHEET_APPROVAL_LAUNCH_ROWS_TABLE))) {
    await sql`
      CREATE TABLE IF NOT EXISTS sheet_approval_launch_rows (
        launch_id TEXT NOT NULL REFERENCES sheet_approval_launches(id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        CONSTRAINT uniq_sheet_approval_launch_rows_launch_record UNIQUE (launch_id, record_id)
      )
    `.execute(db)
  }
  await sql`
    CREATE INDEX IF NOT EXISTS idx_sheet_approval_launch_rows_record
      ON sheet_approval_launch_rows (record_id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_sheet_approval_launch_rows_record`.execute(db)
  await sql`DROP TABLE IF EXISTS sheet_approval_launch_rows`.execute(db)
  await sql`DROP INDEX IF EXISTS idx_sheet_approval_launches_sheet_created`.execute(db)
  await sql`DROP TABLE IF EXISTS sheet_approval_launches`.execute(db)
}
