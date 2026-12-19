import { sql, type Kysely } from 'kysely'

// Only the current mapping and its version. Operations bind a particular version, never a row payload.
// No destructive cascade: a disabled mapping must continue to invalidate old approvals.
export const YIDA_TARGET_SETTINGS_UP_SQL = `
CREATE TABLE public.integration_yida_target_settings (
  tenant_id text NOT NULL, owner_id text NOT NULL, sheet_id text NOT NULL,
  target_ref text NOT NULL REFERENCES public.integration_yida_approved_target(target_ref),
  version integer NOT NULL CHECK (version > 0),
  enabled boolean NOT NULL,
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,owner_id,sheet_id,target_ref)
);
CREATE TABLE public.integration_yida_setting_operations (
  operation_id text PRIMARY KEY REFERENCES public.integration_yida_draft_operations(operation_id),
  tenant_id text NOT NULL, owner_id text NOT NULL, sheet_id text NOT NULL, target_ref text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  record_id text NOT NULL, source_digest text NOT NULL CHECK (source_digest ~ '^[a-f0-9]{64}$'),
  FOREIGN KEY (tenant_id,owner_id,sheet_id,target_ref)
    REFERENCES public.integration_yida_target_settings(tenant_id,owner_id,sheet_id,target_ref)
);
`

export async function up(db: Kysely<unknown>) {
  await sql.raw(YIDA_TARGET_SETTINGS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql`DO $$ BEGIN
    LOCK TABLE public.integration_yida_target_settings IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM public.integration_yida_target_settings) THEN
      RAISE EXCEPTION 'YiDa target settings in use';
    END IF;
  END $$`.execute(db)
  await sql`DROP TABLE public.integration_yida_setting_operations`.execute(db)
  await sql`DROP TABLE public.integration_yida_target_settings`.execute(db)
}
