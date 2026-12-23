import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE stock_prep_manual_parents (
    sheet_id text NOT NULL REFERENCES meta_sheets(id) ON DELETE CASCADE,
    id uuid NOT NULL,
    component_record_id text REFERENCES meta_records(id) ON DELETE SET NULL,
    created_by text NOT NULL,
    name text NOT NULL CHECK (length(trim(name)) > 0),
    code text CHECK (length(trim(code)) > 0),
    PRIMARY KEY (sheet_id, id),
    UNIQUE (sheet_id, component_record_id)
  )`.execute(db)
  await sql`CREATE TABLE stock_prep_manual_parent_links (
    sheet_id text NOT NULL,
    record_id text PRIMARY KEY REFERENCES meta_records(id) ON DELETE CASCADE,
    parent_id uuid NOT NULL,
    FOREIGN KEY (sheet_id, parent_id) REFERENCES stock_prep_manual_parents(sheet_id, id) ON DELETE CASCADE
  )`.execute(db)
  await sql`CREATE INDEX stock_prep_manual_parent_children ON stock_prep_manual_parent_links(sheet_id, parent_id)`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM stock_prep_manual_parent_links) THEN
      RAISE EXCEPTION 'Manual parent associations must be preserved';
    END IF;
  END $$`.execute(db)
  await sql`DROP TABLE stock_prep_manual_parent_links`.execute(db)
  await sql`DROP TABLE stock_prep_manual_parents`.execute(db)
}
