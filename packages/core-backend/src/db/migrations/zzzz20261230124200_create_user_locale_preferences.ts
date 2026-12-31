import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // Incoming foreign keys to users are part of the authorization catalog fence.
  // The writer locks the account and the purge removes its preference in the same transaction.
  await sql`
    CREATE TABLE user_locale_preferences (
      user_id text PRIMARY KEY,
      locale text COLLATE "C" NOT NULL CHECK (locale IN ('en', 'zh-CN'))
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE user_locale_preferences IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM user_locale_preferences) THEN
        RAISE EXCEPTION 'ACCOUNT_LOCALE_PREFERENCES_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE user_locale_preferences;
    END $$;
  `.execute(db)
}
