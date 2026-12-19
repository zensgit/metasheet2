import { sql, type Kysely } from 'kysely'

// Keep teacher-defined columns and inputs separate from live grades. The service
// checks each attempt against the table's course version and the current scope.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE elearning_private_grade_tables (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id text NOT NULL,
      owner_id text NOT NULL,
      course_version_id uuid NOT NULL,
      revision integer NOT NULL DEFAULT 0,
      columns jsonb NOT NULL DEFAULT '[]'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT elearning_private_grade_tables_org_id_key UNIQUE (org_id, id),
      CONSTRAINT elearning_private_grade_tables_owner_version_key
        UNIQUE (org_id, owner_id, course_version_id),
      CONSTRAINT elearning_private_grade_tables_owner_fk
        FOREIGN KEY (owner_id, org_id) REFERENCES user_orgs (user_id, org_id) ON DELETE CASCADE,
      CONSTRAINT elearning_private_grade_tables_version_fk
        FOREIGN KEY (org_id, course_version_id) REFERENCES elearning_course_versions (org_id, id) ON DELETE CASCADE
    )
  `.execute(db)
  await sql`
    CREATE TABLE elearning_private_grade_rows (
      org_id text NOT NULL,
      table_id uuid NOT NULL,
      attempt_id uuid NOT NULL,
      cells jsonb NOT NULL DEFAULT '{}'::jsonb,
      PRIMARY KEY (table_id, attempt_id),
      CONSTRAINT elearning_private_grade_rows_table_fk
        FOREIGN KEY (org_id, table_id) REFERENCES elearning_private_grade_tables (org_id, id) ON DELETE CASCADE,
      CONSTRAINT elearning_private_grade_rows_attempt_fk
        FOREIGN KEY (org_id, attempt_id) REFERENCES elearning_exam_attempts (org_id, id) ON DELETE CASCADE
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE elearning_private_grade_tables, elearning_private_grade_rows IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM elearning_private_grade_tables)
         OR EXISTS (SELECT 1 FROM elearning_private_grade_rows) THEN
        RAISE EXCEPTION 'Cannot drop nonempty elearning_private_grade_tables';
      END IF;
      DROP TABLE elearning_private_grade_rows;
      DROP TABLE elearning_private_grade_tables;
    END $$;
  `.execute(db)
}
