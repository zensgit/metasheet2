import { sql, type Kysely } from 'kysely'

// Transactional handoff for ordinary edits. Separate from the per-formula
// retry queue so older workers cannot consume a different kind of work.
// Keep references and permission ceilings only. Never retain cell values,
// expressions, request headers or the cleartext permissions of the editor.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE meta_patch_formula_edits (
      ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      due_at timestamptz NOT NULL,
      sheet_id text NOT NULL,
      -- The collaboration document can rotate on an unrelated PATCH.
      -- Only a physical deletion should retire this row's pending work.
      record_id text NOT NULL REFERENCES meta_records(id) ON DELETE CASCADE,
      version integer NOT NULL,
      changed_field_ids text[] NOT NULL CHECK (cardinality(changed_field_ids) > 0),
      actor_id text NOT NULL,
      tenant_id text,
      api_token_id text,
      access_mode text NOT NULL CHECK (access_mode IN ('database', 'limited', 'admin')),
      permission_digests text[] NOT NULL
    )
  `.execute(db)
  await sql`CREATE INDEX meta_patch_formula_edits_due ON meta_patch_formula_edits (due_at, ticket)`.execute(db)
  await sql`CREATE INDEX meta_patch_formula_edits_record ON meta_patch_formula_edits (record_id)`.execute(db)
  await sql`REVOKE ALL ON TABLE meta_patch_formula_edits FROM PUBLIC`.execute(db)

  // A transferred field may outlive a collaboration-document rotation, too.
  // Keep the legacy identity for old writers and for a target locked FOR
  // UPDATE. Only a confirmed link to this physical record can survive one.
  await sql`
    ALTER TABLE meta_patch_formula_repairs ADD COLUMN protected_record_id text
      REFERENCES meta_records(id) ON DELETE CASCADE CHECK (protected_record_id = record_id)
  `.execute(db)
  await sql`CREATE INDEX meta_patch_formula_repairs_record
    ON meta_patch_formula_repairs (protected_record_id) WHERE protected_record_id IS NOT NULL`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE meta_patch_formula_edits IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM meta_patch_formula_edits) THEN
        RAISE EXCEPTION 'PATCH_FORMULA_EDITS_PENDING' USING ERRCODE = '55000';
      END IF;
      LOCK TABLE meta_patch_formula_repairs IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM meta_patch_formula_repairs WHERE protected_record_id IS NOT NULL) THEN
        RAISE EXCEPTION 'PATCH_FORMULA_REPAIRS_PENDING' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE meta_patch_formula_repairs DROP COLUMN protected_record_id;
      DROP TABLE meta_patch_formula_edits;
    END $$
  `.execute(db)
}
