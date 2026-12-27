import type { Kysely } from 'kysely'
import { sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE directory_member_contacts (
    user_id text NOT NULL,
    org_id text NOT NULL,
    work_email varchar(254),
    PRIMARY KEY (user_id, org_id),
    FOREIGN KEY (user_id, org_id) REFERENCES user_orgs(user_id, org_id) ON DELETE CASCADE
  )`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE directory_member_contacts`.execute(db)
}
