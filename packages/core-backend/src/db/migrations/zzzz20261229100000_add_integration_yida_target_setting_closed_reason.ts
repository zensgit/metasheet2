import { sql, type Kysely } from 'kysely'

// Keep the strict definition format readable by earlier servers. The constraint
// also prevents an earlier server from enabling a setting awaiting verification.
export const YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL = `
ALTER TABLE public.integration_yida_target_settings
  ADD COLUMN closed_reason TEXT,
  ADD CONSTRAINT yida_target_setting_closed_reason CHECK (
    closed_reason IS NULL OR (NOT enabled AND closed_reason IN (
      'FORM_READ_REQUIRED', 'CONNECTION_CHANGED', 'CONNECTION_REVOKED',
      'TARGET_CREDENTIAL_UNAVAILABLE', 'KEY_MISMATCH', 'ORGANIZATION_MISMATCH'
    ))
  );
`

export const YIDA_TARGET_SETTING_CLOSED_REASON_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE public.integration_yida_target_settings IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.integration_yida_target_settings WHERE closed_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'YIDA_TARGET_SETTING_CLOSED_REASONS_PRESENT' USING ERRCODE = '55000';
  END IF;
  ALTER TABLE public.integration_yida_target_settings DROP COLUMN closed_reason;
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_SETTING_CLOSED_REASON_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_SETTING_CLOSED_REASON_DOWN_SQL).execute(db)
}
