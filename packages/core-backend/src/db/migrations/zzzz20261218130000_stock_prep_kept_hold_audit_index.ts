import { sql, type Kysely } from 'kysely'

// The existing tenant/action/time index cannot seek to a page's hold ids. Repeated
// keeps are distinct audit events, so this partial index must remain non-unique.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE INDEX IF NOT EXISTS idx_stock_prep_audit_kept_hold
      ON public.integration_stock_prep_audit (tenant_id, subject_id)
      WHERE action = 'exception_resolve' AND mode = 'continuation_hold_kept'
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS public.idx_stock_prep_audit_kept_hold`.execute(db)
}
