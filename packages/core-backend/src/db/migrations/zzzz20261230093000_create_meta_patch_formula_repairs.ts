import { sql, type Kysely } from 'kysely'

// Pending materializations only. No payload, expression, user tokens or cell values.
// No FK to a record/field: inserting while that very row is locked must not wait on
// the holder. The consumer checks live parents and the record incarnation instead.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE meta_patch_formula_repairs (
      work_key text PRIMARY KEY,
      ticket uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
      due_at timestamptz NOT NULL,
      sheet_id text NOT NULL,
      record_id text NOT NULL,
      incarnation uuid,
      source_sheet_id text,
      field_id text NOT NULL,
      field_digest text NOT NULL,
      input_field_ids text[] NOT NULL,
      actor_id text NOT NULL,
      tenant_id text,
      api_token_id text,
      access_mode text NOT NULL CHECK (access_mode IN ('database', 'limited', 'admin')),
      permission_digests text[] NOT NULL,
      CHECK (field_id = ANY(input_field_ids))
    )
  `.execute(db)
  await sql`CREATE INDEX meta_patch_formula_repairs_due ON meta_patch_formula_repairs (due_at, work_key)`.execute(db)
  await sql`REVOKE ALL ON TABLE meta_patch_formula_repairs FROM PUBLIC`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Rolling back the code before draining must not silently discard accepted work.
  await sql`
    DO $$
    BEGIN
      LOCK TABLE meta_patch_formula_repairs IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM meta_patch_formula_repairs) THEN
        RAISE EXCEPTION 'PATCH_FORMULA_REPAIRS_PENDING' USING ERRCODE = '55000';
      END IF;
      DROP TABLE meta_patch_formula_repairs;
    END $$
  `.execute(db)
}
