import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`INSERT INTO permissions (code,name,description)
    VALUES ('attendance:roster-edit','维护人员花名册','修改考勤花名册中人员的正式职能部门')
    ON CONFLICT (code) DO NOTHING`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM user_permissions WHERE permission_code='attendance:roster-edit'`.execute(db)
  await sql`DELETE FROM role_permissions WHERE permission_code='attendance:roster-edit'`.execute(db)
  await sql`DELETE FROM permissions WHERE code='attendance:roster-edit'`.execute(db)
}
