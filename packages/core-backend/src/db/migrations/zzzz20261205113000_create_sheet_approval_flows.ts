/**
 * Migration: #7094 S1a — which published approval flows a multitable sheet may launch.
 *
 * Purpose: an administrator links one or more PUBLISHED approval templates to a sheet ("表设置 →
 * 关联流程"). A launch from that sheet may only use a linked template. Each link also stores the
 * position map S2 needs (岗位 → { seat label, the template seat it binds, the sheet fields that
 * position must fill before it may submit}); S1 stores and validates it, S2 enforces it.
 *
 * Tables: sheet_approval_flows (new). Breaking: No — new table only.
 *
 * SCOPE COLUMNS. `base_id` / `workspace_id` are DERIVED from the sheet's own `meta_sheets.base_id` →
 * `meta_bases.workspace_id` row inside the writing transaction; no request header or token claim ever
 * reaches them. Sheets carry no tenant column, so there is no tenant id to derive (`workspace_id` is
 * nullable for the same reason `meta_bases.workspace_id` is).
 *
 * THE LOAD-BEARING CONSTRAINT: `uniq_sheet_approval_flows_sheet_template` — one link per
 * (sheet, template). The admin PUT is a full replace that upserts on exactly this key, so a kept link
 * keeps its id (launches point at it) and a removed one is deleted (launches keep their own copy of
 * the template id and are still readable; see the launches migration's ON DELETE SET NULL).
 *
 * `approval_template_id` is TEXT (approval_templates.id is uuid) — the same choice as
 * multitable_record_approval_submissions.template_id; no cross-product FK, like the bridge tables.
 *
 * Idempotent: information_schema guard around CREATE TABLE, indexes IF NOT EXISTS, constraints
 * DROP-then-ADD (the zzzz20260610150000 automation-bridge migration's shape).
 */

import { sql, type Kysely } from 'kysely'
import { checkTableExists } from './_patterns'

export const SHEET_APPROVAL_FLOWS_TABLE = 'sheet_approval_flows'

export async function up(db: Kysely<unknown>): Promise<void> {
  const exists = await checkTableExists(db, SHEET_APPROVAL_FLOWS_TABLE)
  if (!exists) {
    await sql`
      CREATE TABLE IF NOT EXISTS sheet_approval_flows (
        id TEXT PRIMARY KEY,
        sheet_id TEXT NOT NULL,
        base_id TEXT NOT NULL,
        workspace_id TEXT,
        approval_template_id TEXT NOT NULL,
        position_field_map JSONB NOT NULL DEFAULT '{}'::jsonb,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL,
        updated_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `.execute(db)
  }

  await sql`
    ALTER TABLE sheet_approval_flows
    DROP CONSTRAINT IF EXISTS uniq_sheet_approval_flows_sheet_template
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_flows
    ADD CONSTRAINT uniq_sheet_approval_flows_sheet_template UNIQUE (sheet_id, approval_template_id)
  `.execute(db)

  await sql`
    ALTER TABLE sheet_approval_flows
    DROP CONSTRAINT IF EXISTS chk_sheet_approval_flows_position_map_object
  `.execute(db)
  await sql`
    ALTER TABLE sheet_approval_flows
    ADD CONSTRAINT chk_sheet_approval_flows_position_map_object
    CHECK (jsonb_typeof(position_field_map) = 'object')
  `.execute(db)

  await sql`
    CREATE INDEX IF NOT EXISTS idx_sheet_approval_flows_sheet_order
      ON sheet_approval_flows (sheet_id, sort_order)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS idx_sheet_approval_flows_sheet_order`.execute(db)
  await sql`DROP TABLE IF EXISTS sheet_approval_flows`.execute(db)
}
