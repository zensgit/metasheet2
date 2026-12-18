import { sql, type Kysely } from 'kysely'

/**
 * R-107 (owner revision 2026-12-04): the DingTalk organization ID (CorpId) is optional for a YiDa target, so a saved
 * application connection (issue #7066) may also be saved without one.
 *
 * "Without an organization" is SQL NULL here — never '' and never a default organization. The existing
 * CHECK (length(organization_id) BETWEEN 1 AND 128) still refuses '' and over-long text; it passes NULL by SQL rules.
 * The host runtime is still the only writer, never updates organization_id after the INSERT (更换 replaces the material
 * only), and reads only NULL as "omitted".
 *
 * Down refuses while any row holds NULL: restoring NOT NULL would need an invented organization for those rows.
 * Forward-fix instead. No public function is created: a plain catalog change.
 */

export const YIDA_SAVED_CONNECTION_ORGANIZATION_DOWN_REFUSED_CODE = 'YIDA_SAVED_CONNECTION_ORGANIZATION_OMITTED_ROWS_PRESENT'

export const YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL = `
ALTER TABLE integration_yida_saved_connections ALTER COLUMN organization_id DROP NOT NULL;
`

export const YIDA_SAVED_CONNECTION_ORGANIZATION_DOWN_SQL = `
DO $yida_saved_connection_organization_down$
BEGIN
  IF to_regclass('integration_yida_saved_connections') IS NOT NULL
    AND EXISTS (SELECT 1 FROM integration_yida_saved_connections WHERE organization_id IS NULL) THEN
    RAISE EXCEPTION '${YIDA_SAVED_CONNECTION_ORGANIZATION_DOWN_REFUSED_CODE}' USING ERRCODE = '55000';
  END IF;
END;
$yida_saved_connection_organization_down$;
ALTER TABLE integration_yida_saved_connections ALTER COLUMN organization_id SET NOT NULL;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTION_ORGANIZATION_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTION_ORGANIZATION_DOWN_SQL).execute(db)
}
