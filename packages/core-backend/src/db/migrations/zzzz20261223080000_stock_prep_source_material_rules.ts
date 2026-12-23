import { sql, type Kysely } from 'kysely'

// Older receipts retain NULL. Their payload, identity and evidence are immutable.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_selected_source
      ADD COLUMN material_rules_at_receipt jsonb
      CHECK (material_rules_at_receipt IS NULL OR (
        jsonb_typeof(material_rules_at_receipt) = 'object'
        AND material_rules_at_receipt ?& ARRAY['version', 'active']
        AND jsonb_typeof(material_rules_at_receipt->'version') = 'number'
        AND jsonb_typeof(material_rules_at_receipt->'active') = 'object'
      ))
  `.execute(db)
  await sql`
    CREATE FUNCTION public.stock_prep_preserve_receipt_rules() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'STOCK_PREP_SOURCE_MATERIAL_RULES_IMMUTABLE' USING ERRCODE = '55000';
    END $$
  `.execute(db)
  await sql`
    CREATE TRIGGER stock_prep_preserve_receipt_rules
    BEFORE UPDATE OF material_rules_at_receipt ON public.integration_stock_prep_selected_source
    FOR EACH ROW WHEN (OLD.material_rules_at_receipt IS DISTINCT FROM NEW.material_rules_at_receipt)
    EXECUTE FUNCTION public.stock_prep_preserve_receipt_rules()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_selected_source IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_selected_source WHERE material_rules_at_receipt IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_SOURCE_MATERIAL_RULES_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TRIGGER stock_prep_preserve_receipt_rules ON public.integration_stock_prep_selected_source;
      DROP FUNCTION public.stock_prep_preserve_receipt_rules();
      ALTER TABLE public.integration_stock_prep_selected_source DROP COLUMN material_rules_at_receipt;
    END $$
  `.execute(db)
}
