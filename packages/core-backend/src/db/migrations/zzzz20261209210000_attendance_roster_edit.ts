import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`INSERT INTO permissions (code,name,description)
    VALUES ('attendance:roster-edit','维护人员花名册','修改考勤花名册中人员的正式职能部门')
    ON CONFLICT (code) DO NOTHING`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const rollback = async (trx: Kysely<unknown>): Promise<void> => {
    await sql`DO $$ DECLARE attempt int := 0; BEGIN LOOP EXIT WHEN pg_try_advisory_xact_lock(20261106, 1); attempt := attempt + 1; IF attempt >= 25 THEN RAISE EXCEPTION USING ERRCODE = '55P03'; END IF; PERFORM pg_sleep(0.2); END LOOP; END $$`.execute(trx)
    await sql`DELETE FROM user_permissions WHERE permission_code='attendance:roster-edit'`.execute(trx)
    await sql`DELETE FROM role_permissions WHERE permission_code='attendance:roster-edit'`.execute(trx)
    await sql`DELETE FROM permissions WHERE code='attendance:roster-edit'`.execute(trx)
  }
  if (db.isTransaction) await rollback(db)
  else await db.transaction().execute(rollback)
}
