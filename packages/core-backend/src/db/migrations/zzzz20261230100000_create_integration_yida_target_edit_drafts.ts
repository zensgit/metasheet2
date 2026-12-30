import { sql, type Kysely } from 'kysely'

// NULL is the one pending registration. A registration moves that draft to its new target.
export const YIDA_TARGET_EDIT_DRAFTS_UP_SQL = `
CREATE TABLE public.integration_yida_target_edit_drafts (
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  sheet_id TEXT NOT NULL REFERENCES public.integration_stock_prep_project_target(sheet_id) ON DELETE CASCADE
    CHECK (length(sheet_id) BETWEEN 1 AND 128 AND sheet_id = btrim(sheet_id) AND sheet_id !~ '[[:cntrl:]]'),
  target_ref TEXT REFERENCES public.integration_yida_approved_target(target_ref) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version > 0),
  payload_encrypted TEXT NOT NULL CHECK (length(payload_encrypted) BETWEEN 5 AND 1048576 AND payload_encrypted LIKE 'enc:%'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX yida_target_edit_scope ON public.integration_yida_target_edit_drafts
  (tenant_id, owner_id, sheet_id, (COALESCE(target_ref,'')));
CREATE INDEX yida_target_edit_age ON public.integration_yida_target_edit_drafts (tenant_id, updated_at);
REVOKE ALL ON TABLE public.integration_yida_target_edit_drafts FROM PUBLIC;
`

export const YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE public.integration_yida_target_edit_drafts IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.integration_yida_target_edit_drafts) THEN
    RAISE EXCEPTION 'YIDA_TARGET_EDIT_DRAFT_ROWS_PRESENT' USING ERRCODE = '55000';
  END IF;
  DROP TABLE public.integration_yida_target_edit_drafts;
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_EDIT_DRAFTS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_TARGET_EDIT_DRAFTS_DOWN_SQL).execute(db)
}
