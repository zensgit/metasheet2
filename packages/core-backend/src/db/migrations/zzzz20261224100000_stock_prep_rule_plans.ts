import { sql, type Kysely } from 'kysely'

/**
 * Shared material-rule plans of a tenant, and which plan a project sheet last received a copy of.
 *
 * A sheet keeps its own copy of the rules: nothing here changes a sheet when a plan changes. Plans are retired, never
 * deleted, so the reference from a registration stays readable. `name_key` is the lower-cased name computed by the
 * plugin (not by the database, whose locale differs per installation) and is unique among active plans.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_rule_plan (
      id text PRIMARY KEY,
      tenant_id text NOT NULL,
      name_key text NOT NULL,
      plan jsonb NOT NULL,
      version integer NOT NULL DEFAULT 1,
      status text NOT NULL DEFAULT 'active',
      created_by text,
      updated_by text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT stock_prep_rule_plan_tenant_id_key UNIQUE (tenant_id, id),
      CONSTRAINT stock_prep_rule_plan_shape CHECK (
        btrim(tenant_id) <> '' AND char_length(name_key) BETWEEN 1 AND 64
        AND jsonb_typeof(plan) = 'object' AND version > 0
        AND status IN ('active', 'retired')
      )
    )
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX stock_prep_rule_plan_active_name
      ON public.integration_stock_prep_rule_plan (tenant_id, name_key) WHERE status = 'active'
  `.execute(db)
  // All three columns or none. The composite key keeps a sheet to the plans of its own tenant.
  await sql`
    ALTER TABLE public.integration_stock_prep_project_target
      ADD COLUMN material_rule_plan_id text,
      ADD COLUMN material_rule_plan_version integer,
      ADD COLUMN material_rule_plan_digest text,
      ADD CONSTRAINT stock_prep_material_rule_plan_state CHECK (
        (material_rule_plan_id IS NULL AND material_rule_plan_version IS NULL AND material_rule_plan_digest IS NULL)
        OR (material_rule_plan_id IS NOT NULL
            AND material_rule_plan_version IS NOT NULL AND material_rule_plan_version > 0
            AND material_rule_plan_digest IS NOT NULL AND material_rule_plan_digest ~ '^[a-f0-9]{64}$'
            AND material_change_rules_version > 0)
      ),
      ADD CONSTRAINT stock_prep_material_rule_plan_fk
        FOREIGN KEY (tenant_id, material_rule_plan_id)
        REFERENCES public.integration_stock_prep_rule_plan (tenant_id, id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Without a plan row no registration can name one, so this check covers the three columns too.
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_project_target, public.integration_stock_prep_rule_plan
        IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_rule_plan) THEN
        RAISE EXCEPTION 'STOCK_PREP_RULE_PLANS_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_project_target
        DROP CONSTRAINT stock_prep_material_rule_plan_fk,
        DROP CONSTRAINT stock_prep_material_rule_plan_state,
        DROP COLUMN material_rule_plan_digest,
        DROP COLUMN material_rule_plan_version,
        DROP COLUMN material_rule_plan_id;
      DROP TABLE public.integration_stock_prep_rule_plan;
    END $$
  `.execute(db)
}
