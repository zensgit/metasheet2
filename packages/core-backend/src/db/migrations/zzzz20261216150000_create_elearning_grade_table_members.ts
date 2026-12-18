import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE elearning_grade_table_members (
      org_id text NOT NULL,
      table_id uuid NOT NULL,
      user_id text NOT NULL,
      role text NOT NULL CHECK (role IN ('viewer', 'editor')),
      owner_global boolean NOT NULL,
      department_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
      PRIMARY KEY (table_id, user_id),
      CONSTRAINT elearning_grade_table_members_table_fk
        FOREIGN KEY (org_id, table_id) REFERENCES elearning_private_grade_tables (org_id, id) ON DELETE CASCADE,
      CONSTRAINT elearning_grade_table_members_user_fk
        FOREIGN KEY (user_id, org_id) REFERENCES user_orgs (user_id, org_id) ON DELETE CASCADE
    )
  `.execute(db)
  await sql`
    CREATE INDEX elearning_grade_table_members_org_user_idx ON elearning_grade_table_members (org_id, user_id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE elearning_grade_table_members IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM elearning_grade_table_members) THEN
        RAISE EXCEPTION 'Cannot drop nonempty elearning_grade_table_members';
      END IF;
      DROP TABLE elearning_grade_table_members;
    END $$;
  `.execute(db)
}
