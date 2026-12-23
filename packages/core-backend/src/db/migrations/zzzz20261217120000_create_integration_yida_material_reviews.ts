import { sql, type Kysely } from 'kysely'

// A receipt belongs to one acknowledged delivery and one observed revision. It has no
// authority over the delivery, its approval, the material row or any remote system.
export const YIDA_MATERIAL_REVIEWS_UP_SQL = `
CREATE INDEX yida_setting_history_by_record ON public.integration_yida_setting_operations
  (tenant_id, owner_id, sheet_id, target_ref, record_id);
CREATE TABLE public.integration_yida_material_reviews (
  ledger_id text NOT NULL REFERENCES public.integration_yida_delivery_ledger(id) ON DELETE RESTRICT,
  review_digest text NOT NULL CHECK (review_digest ~ '^[0-9a-f]{64}$'),
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 128),
  setting_version integer NOT NULL CHECK (setting_version > 0),
  record_version integer NOT NULL CHECK (record_version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (ledger_id, review_digest)
);
CREATE TRIGGER trg_yida_material_reviews_immutable BEFORE INSERT OR UPDATE OR DELETE
  ON public.integration_yida_material_reviews FOR EACH ROW
  EXECUTE FUNCTION public.integration_yida_send_approval_immutable_guard();
CREATE TRIGGER trg_yida_material_reviews_truncate BEFORE TRUNCATE
  ON public.integration_yida_material_reviews FOR EACH STATEMENT
  EXECUTE FUNCTION public.integration_yida_send_approval_immutable_guard();
REVOKE ALL ON TABLE public.integration_yida_material_reviews FROM PUBLIC;
`

export const YIDA_MATERIAL_REVIEWS_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE public.integration_yida_material_reviews IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.integration_yida_material_reviews) THEN
    RAISE EXCEPTION 'YIDA_MATERIAL_REVIEWS_PRESENT' USING ERRCODE = '55000';
  END IF;
END $$;
DROP TABLE public.integration_yida_material_reviews;
DROP INDEX public.yida_setting_history_by_record;
`

export async function up(db: Kysely<unknown>) {
  await sql.raw(YIDA_MATERIAL_REVIEWS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>) {
  await sql.raw(YIDA_MATERIAL_REVIEWS_DOWN_SQL).execute(db)
}
