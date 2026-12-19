import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE elearning_assignment_result_sheets (
      org_id text NOT NULL CHECK (org_id = btrim(org_id) AND char_length(org_id) BETWEEN 1 AND 256),
      actor_id text NOT NULL CHECK (actor_id = btrim(actor_id) AND char_length(actor_id) BETWEEN 1 AND 256),
      assignment_id uuid NOT NULL,
      base_id text NOT NULL UNIQUE REFERENCES meta_bases(id) ON DELETE RESTRICT
        CHECK (base_id ~ '^base_el_res_[0-9a-f]{32}$'),
      sheet_id text NOT NULL UNIQUE REFERENCES meta_sheets(id) ON DELETE RESTRICT
        CHECK (sheet_id ~ '^sht_el_res_[0-9a-f]{32}$'),
      learner_ids text[] NOT NULL CHECK (array_ndims(learner_ids) = 1 AND cardinality(learner_ids) BETWEEN 1 AND 10000
        AND array_position(learner_ids, NULL) IS NULL),
      PRIMARY KEY (org_id, actor_id, assignment_id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Keep the binding with its native learner data. An operator can disable access immediately without
  // dropping the only durable attribution for a populated projection.
  await sql`
    DO $$ BEGIN
      LOCK TABLE elearning_assignment_result_sheets IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM elearning_assignment_result_sheets)
        OR EXISTS (SELECT 1 FROM meta_sheets WHERE system_kind = 'elearning_assignment_results') THEN
        RAISE EXCEPTION 'ELEARNING_RESULT_SNAPSHOT_RETAINED';
      END IF;
      DROP TABLE elearning_assignment_result_sheets;
    END $$
  `.execute(db)
}
