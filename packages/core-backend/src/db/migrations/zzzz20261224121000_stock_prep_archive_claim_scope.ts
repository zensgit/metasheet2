import { sql, type Kysely } from 'kysely'

// New archive generations take their workspace from stock_prep_archive_scope.sheet_workspace.
// The public guard keeps its pinned text and keeps judging UPDATE and DELETE; only its INSERT arm moves
// here, and only the workspace comparison differs from it. This must be the last amendment installed on
// meta_recovery_archives and the first one removed: earlier amendments audit the original trigger.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE public.meta_recovery_archives IN ACCESS EXCLUSIVE MODE;

    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_trigger t
          JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
         WHERE t.tgrelid = 'public.meta_recovery_archives'::pg_catalog.regclass
           AND t.tgname = 'trg_meta_recovery_archives_claim_anchor_guard_row'
           AND t.tgenabled = 'O' AND NOT t.tgisinternal AND t.tgtype = 31
           AND t.tgqual IS NULL AND t.tgnargs = 0 AND t.tgconstraint = 0
           AND p.oid = 'public.meta_recovery_archives_claim_anchor_guard_row()'::pg_catalog.regprocedure
           AND pg_catalog.md5(p.prosrc) = '1c5962ba357fa0bebaae23cd258b7bc5'
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_ARCHIVE_CLAIM_SCOPE_SCHEMA_DRIFT' USING ERRCODE = '55000';
      END IF;
    END $$;
  `.execute(db)

  await sql`
    CREATE FUNCTION stock_prep_archive_scope.guard_archive_claim() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
    BEGIN
      -- KEY SHARE only: an absent parent is the claim path.
      PERFORM 1
        FROM public.meta_record_history_operations operation
       WHERE operation.sheet_id = NEW.sheet_id
         AND operation.operation_id = NEW.anchor_operation_id
       FOR KEY SHARE;

      IF NEW.workspace_id IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'recovery_archive_binding_invalid';
      END IF;

      IF NEW.generation_id IS NULL
         OR NEW.base_id IS NULL
         OR NEW.sheet_id IS NULL
         OR NEW.anchor_operation_id IS NULL
         OR NEW.anchor_seq IS NULL
         OR NEW.anchor_seq < 1
         OR NEW.checkpoint_id IS NULL
         OR NEW.format_version IS NULL
         OR NEW.format_version <> 1
         OR NEW.state IS NULL
         OR NEW.build_status IS NULL
         OR NEW.coverage_status IS NULL
         OR NEW.source_vector_hash IS NULL
         OR NEW.source_vector_hash !~ '^[0-9a-f]{64}$'
         OR NEW.key_id IS NULL
         OR length(btrim(NEW.key_id)) = 0
         OR (NEW.root_hash IS NOT NULL AND NEW.root_hash !~ '^[0-9a-f]{64}$')
         OR (
           NEW.coverage_section_hash IS NOT NULL AND
           NEW.coverage_section_hash !~ '^[0-9a-f]{64}$'
         )
         OR (NEW.coverage_row_count IS NOT NULL AND NEW.coverage_row_count < 0)
         OR (NEW.manifest_mac IS NOT NULL AND octet_length(NEW.manifest_mac) = 0)
         OR NEW.owner_kind IS NULL
         OR length(btrim(NEW.owner_kind)) = 0
         OR NEW.owner_id IS NULL
         OR length(btrim(NEW.owner_id)) = 0
         OR NEW.owner_fence IS NULL
         OR NEW.owner_fence < 1
         OR NEW.lease_expires_at IS NULL
         OR NEW.expires_at IS NULL
         OR NEW.created_at IS NULL
         OR NEW.updated_at IS NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'recovery_archive_catalog_shape_invalid';
      END IF;

      IF NOT EXISTS (
        SELECT 1
          FROM public.meta_sheets sheet
          JOIN public.meta_bases base ON base.id = sheet.base_id
          JOIN public.meta_history_trust_checkpoints checkpoint
            ON checkpoint.id = NEW.checkpoint_id
           AND checkpoint.sheet_id = sheet.id
           AND checkpoint.state IN ('active', 'superseded')
           AND checkpoint.pruned_at IS NULL
           AND checkpoint.trusted_since_seq <= NEW.anchor_seq
         WHERE sheet.id = NEW.sheet_id
           AND sheet.base_id = NEW.base_id
           AND base.id = NEW.base_id
           AND stock_prep_archive_scope.sheet_workspace(sheet.id) = NEW.workspace_id
           AND sheet.system_kind IS NULL
      ) THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'recovery_archive_binding_invalid';
      END IF;

      IF NEW.state <> 'building'
         OR NEW.build_status <> 'active'
         OR NEW.coverage_status <> 'incomplete' THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'recovery_archive_initial_posture_invalid';
      END IF;

      IF NEW.superseded_by_generation_id IS NOT NULL THEN
        RAISE EXCEPTION USING
          ERRCODE = '23514',
          MESSAGE = 'recovery_archive_supersession_invalid';
      END IF;

      RETURN NEW;
    END $$;
    REVOKE ALL ON FUNCTION stock_prep_archive_scope.guard_archive_claim() FROM PUBLIC;
  `.execute(db)

  await sql`
    DROP TRIGGER trg_meta_recovery_archives_claim_anchor_guard_row ON public.meta_recovery_archives;
    CREATE TRIGGER trg_meta_recovery_archives_claim_anchor_guard_row
      BEFORE UPDATE OR DELETE ON public.meta_recovery_archives
      FOR EACH ROW EXECUTE FUNCTION public.meta_recovery_archives_claim_anchor_guard_row();
    CREATE TRIGGER trg_meta_recovery_archives_claim_scope_guard_insert
      BEFORE INSERT ON public.meta_recovery_archives
      FOR EACH ROW EXECUTE FUNCTION stock_prep_archive_scope.guard_archive_claim();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE public.meta_recovery_archives, public.stock_prep_archive_sheet_scopes IN ACCESS EXCLUSIVE MODE;

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.stock_prep_archive_sheet_scopes) THEN
        RAISE EXCEPTION 'STOCK_PREP_ARCHIVE_SHEET_SCOPES_PRESENT' USING ERRCODE = '55000';
      END IF;
      IF (
        SELECT count(*)
          FROM pg_catalog.pg_trigger t
         WHERE t.tgrelid = 'public.meta_recovery_archives'::pg_catalog.regclass
           AND t.tgenabled = 'O' AND NOT t.tgisinternal AND t.tgqual IS NULL
           AND (
             (t.tgname = 'trg_meta_recovery_archives_claim_anchor_guard_row' AND t.tgtype = 27
               AND t.tgfoid = 'public.meta_recovery_archives_claim_anchor_guard_row()'::pg_catalog.regprocedure)
             OR (t.tgname = 'trg_meta_recovery_archives_claim_scope_guard_insert' AND t.tgtype = 7
               AND t.tgfoid = 'stock_prep_archive_scope.guard_archive_claim()'::pg_catalog.regprocedure)
           )
      ) <> 2 THEN
        RAISE EXCEPTION 'STOCK_PREP_ARCHIVE_CLAIM_SCOPE_SCHEMA_DRIFT' USING ERRCODE = '55000';
      END IF;
    END $$;

    DROP TRIGGER trg_meta_recovery_archives_claim_scope_guard_insert ON public.meta_recovery_archives;
    DROP TRIGGER trg_meta_recovery_archives_claim_anchor_guard_row ON public.meta_recovery_archives;
    CREATE TRIGGER trg_meta_recovery_archives_claim_anchor_guard_row
      BEFORE INSERT OR UPDATE OR DELETE ON public.meta_recovery_archives
      FOR EACH ROW EXECUTE FUNCTION public.meta_recovery_archives_claim_anchor_guard_row();
    DROP FUNCTION stock_prep_archive_scope.guard_archive_claim() RESTRICT;
  `.execute(db)
}
