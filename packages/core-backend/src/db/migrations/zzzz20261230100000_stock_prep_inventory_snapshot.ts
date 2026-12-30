import { sql, type Kysely } from 'kysely'

// One verified snapshot per row. Freshness starts at the earlier of data_as_of and started_at.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_inventory_snapshot (
      tenant_id text NOT NULL,
      ledger text NOT NULL,
      id text NOT NULL,
      source text NOT NULL,
      data_as_of timestamptz NOT NULL,
      started_at timestamptz NOT NULL,
      finished_at timestamptz NOT NULL,
      complete boolean NOT NULL,
      inventory jsonb NOT NULL,
      PRIMARY KEY (tenant_id, ledger, id),
      CONSTRAINT stock_prep_inventory_snapshot_shape CHECK (
        tenant_id ~ '[^[:space:]]' AND ledger ~ '[^[:space:]]' AND id ~ '[^[:space:]]'
        AND source = 'erp:k3-wise-sqlserver' AND isfinite(data_as_of) AND data_as_of <= finished_at
        AND isfinite(started_at) AND isfinite(finished_at) AND started_at <= finished_at
        AND complete IS TRUE AND jsonb_typeof(inventory) = 'array' AND inventory <> '[]'::jsonb
      )
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_inventory_snapshot IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_inventory_snapshot) THEN
        RAISE EXCEPTION 'STOCK_PREP_INVENTORY_SNAPSHOTS_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.integration_stock_prep_inventory_snapshot;
    END $$
  `.execute(db)
}
