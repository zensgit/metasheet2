import { sql, type Kysely } from 'kysely'

// A platform administrator may confirm the archive scope of one registered project sheet whose base has no
// workspace. The scope is the tenant already recorded by the plugin registry; nobody types it.
// The base keeps workspace_id NULL. A moved, deleted or re-registered sheet makes its row inert.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.stock_prep_archive_sheet_scopes (
      sheet_id text PRIMARY KEY REFERENCES public.meta_sheets(id) ON DELETE CASCADE,
      base_id text NOT NULL CHECK (base_id <> ''),
      project_id text NOT NULL,
      object_id text NOT NULL CHECK (object_id ~ '^plm_stock_preparation_sandbox_p_[0-9a-f]{24}$'),
      workspace_id text NOT NULL CHECK (workspace_id <> '' AND workspace_id = btrim(workspace_id)),
      enabled_by text NOT NULL CHECK (enabled_by <> ''),
      enabled_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT stock_prep_archive_sheet_scopes_tenant CHECK (project_id = workspace_id || ':integration-core')
    );

    -- Authorization pins all public functions. Refuse a pre-existing namespace.
    CREATE SCHEMA stock_prep_archive_scope;
    REVOKE ALL ON SCHEMA stock_prep_archive_scope FROM PUBLIC;

    CREATE FUNCTION stock_prep_archive_scope.refuse_scope_update() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
    BEGIN
      RAISE EXCEPTION 'STOCK_PREP_ARCHIVE_SHEET_SCOPE_IMMUTABLE' USING ERRCODE = '55000';
    END $$;
    REVOKE ALL ON FUNCTION stock_prep_archive_scope.refuse_scope_update() FROM PUBLIC;
    CREATE TRIGGER stock_prep_archive_sheet_scopes_immutable
      BEFORE UPDATE ON public.stock_prep_archive_sheet_scopes
      FOR EACH STATEMENT EXECUTE FUNCTION stock_prep_archive_scope.refuse_scope_update();

    -- The one answer to "which workspace owns the archives of this sheet". NULL means none: refuse.
    CREATE FUNCTION stock_prep_archive_scope.sheet_workspace(target_sheet_id text) RETURNS text
      LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
    DECLARE
      resolved text;
    BEGIN
      SELECT base.workspace_id INTO resolved
        FROM public.meta_sheets sheet
        JOIN public.meta_bases base ON base.id = sheet.base_id
       WHERE sheet.id = target_sheet_id;
      IF NOT FOUND OR resolved IS NOT NULL THEN
        RETURN resolved;
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM public.stock_prep_archive_sheet_scopes scope WHERE scope.sheet_id = target_sheet_id
      ) THEN
        RETURN NULL;
      END IF;

      SELECT scope.workspace_id INTO resolved
        FROM public.stock_prep_archive_sheet_scopes scope
        JOIN public.meta_sheets sheet
          ON sheet.id = scope.sheet_id AND sheet.base_id = scope.base_id
         AND sheet.deleted_at IS NULL AND sheet.system_kind IS NULL
        JOIN public.meta_bases base
          ON base.id = scope.base_id AND base.deleted_at IS NULL AND base.workspace_id IS NULL
        JOIN public.plugin_multitable_object_registry registry
          ON registry.sheet_id = scope.sheet_id AND registry.plugin_name = 'plugin-integration-core'
         AND registry.project_id = scope.project_id AND registry.object_id = scope.object_id
       WHERE scope.sheet_id = target_sheet_id;
      RETURN resolved;
    END $$;
    REVOKE ALL ON FUNCTION stock_prep_archive_scope.sheet_workspace(text) FROM PUBLIC;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.stock_prep_archive_sheet_scopes IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.stock_prep_archive_sheet_scopes) THEN
        RAISE EXCEPTION 'STOCK_PREP_ARCHIVE_SHEET_SCOPES_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.stock_prep_archive_sheet_scopes;
      DROP FUNCTION stock_prep_archive_scope.sheet_workspace(text) RESTRICT;
      DROP FUNCTION stock_prep_archive_scope.refuse_scope_update() RESTRICT;
      DROP SCHEMA stock_prep_archive_scope RESTRICT;
    END $$
  `.execute(db)
}
