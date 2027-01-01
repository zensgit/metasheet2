import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_default_warehouse (
      tenant_id text PRIMARY KEY,
      warehouse_code text,
      version integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT stock_prep_default_warehouse_code_check CHECK (
        warehouse_code IS NULL OR (
          btrim(warehouse_code) = warehouse_code
          AND char_length(warehouse_code) BETWEEN 1 AND 64
          AND warehouse_code !~ '[[:cntrl:]]'
        )
      ),
      CONSTRAINT stock_prep_default_warehouse_version_check CHECK (version >= 0)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_default_warehouse IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_default_warehouse) THEN
        RAISE EXCEPTION 'STOCK_PREP_DEFAULT_WAREHOUSE_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.integration_stock_prep_default_warehouse;
    END $$
  `.execute(db)
}
