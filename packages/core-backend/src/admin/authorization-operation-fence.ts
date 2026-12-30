import { createHash } from 'node:crypto'
import type { AuthorizationInputQueryable } from '../rbac/authorization-input-brand'

/** Closure of command inputs, its writes, and the vetted trigger/FK dependencies. */
export const AUTHORIZATION_OPERATION_FENCE_TABLES = Object.freeze([
  'authorization_operation_audit', 'authorization_operation_receipts',
  'delegated_role_admin_activation', 'delegated_role_admin_member_groups', 'delegated_role_admin_scopes',
  'directory_account_departments', 'directory_account_links', 'directory_accounts',
  'directory_departments', 'directory_deprovision_effects', 'directory_deprovision_events',
  'directory_integrations', 'directory_sync_runs', 'permissions', 'platform_member_group_members',
  'platform_member_groups', 'role_permissions', 'roles', 'user_namespace_admissions',
  'user_permissions', 'user_roles', 'users',
] as const)

/** Exact profiles measured with the delegation activation migration applied. */
// UTF-8 C with the verified Windows checkout function body bytes.
export const AUTHORIZATION_OPERATION_SCHEMA_PROFILE = 'eb063ac64c15cc8072093aa37ae546509eebdd3d0d8ee46233096869ab19e0fe'
// PG 17.12, Windows Chinese (Simplified)_China.936, UTF8. Measured on a clean
// 537-migration database with a non-superuser database and public schema owner.
// Keep the original owner_trusted=false bits for the 224 extension functions.
const PG17_WINDOWS_EXTENSION_BASE = '5d42135220f7f6e1ff7b3db8a634a39da111321b0804de03727086da6740d5aa'
const PG17_WINDOWS_EXTENSION_MEMBERS = 'fbf1553f105f1f76b45594c8da262eb6c149a9370cb0b0ac0318de9af9438756'
const SUPPORTED_SCHEMA_PROFILES = new Set([
  AUTHORIZATION_OPERATION_SCHEMA_PROFILE,
  PG17_WINDOWS_EXTENSION_BASE,
  // PostgreSQL 14, UTF-8 C with LF bodies and trusted public schema CREATE grants.
  '19ef5b595d055ebd269bf58a4b8cd4312d95d022f4a2dcb9285c55d82346607d',
  // PostgreSQL 15, UTF-8 C with LF bodies.
  'f29f6b75a23223a5784ea86ad9dac74deeb02ffbe17e89af3dff87ce799f7f02',
  // PostgreSQL 15, en_US.utf8 without a collation version (musl) with LF bodies: postgres:15-alpine in our compose files.
  '9ea4ef31f0f8bb1bdf314c977e9582e689bd8bd4d7bec2a6b66259983c353843',
  // PostgreSQL 16, UTF-8 C with LF bodies on clean and in-place Windows upgrades.
  '619f688920f9dfd66bd7a4bb3b4fd093251878409c82e66ef0f56b45c2420740',
  // PostgreSQL 16, en_US.utf8/2.41 with LF bodies.
  '1f2b2c96c6854cc87d374bf136f43f1b441a8dc8ed563cdd25a8a8fd0175adb1',
  // PostgreSQL 17, UTF-8 C with LF bodies.
  '052c717a45feea6acd4cf5f2711917f4b1e59eef8d1c31aa3bb82c6c1a3e037f',
])
export class AuthorizationOperationFenceUnavailable extends Error {
  readonly status = 503
  readonly code = 'AUTHORIZATION_OPERATION_FENCE_UNAVAILABLE'
  constructor() { super('Authorization operation input fence is unavailable') }
}

const TABLES = [...AUTHORIZATION_OPERATION_FENCE_TABLES]
export const AUTHORIZATION_OPERATION_FENCE_LOCK_SQL = `LOCK TABLE ${TABLES.map(name => `"public"."${name}"`).join(', ')} IN EXCLUSIVE MODE NOWAIT`

export const AUTHORIZATION_OPERATION_SCHEMA_QUERIES = [
  `SELECT c.relname, c.relkind, c.relpersistence, c.relispartition, c.relhassubclass,
          c.relrowsecurity, c.relforcerowsecurity, c.reloptions,
          (c.relowner=d.datdba OR c.relowner=n.nspowner) AS owner_trusted
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     JOIN pg_catalog.pg_database d ON d.datname=pg_catalog.current_database()
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname`,
  `SELECT c.relname, a.attnum, a.attname, pg_catalog.format_type(a.atttypid,a.atttypmod) AS type,
          a.attnotnull, a.attidentity, a.attgenerated, co.collname AS collation,
          pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_expression
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
     JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
     LEFT JOIN pg_catalog.pg_collation co ON co.oid=a.attcollation
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,a.attnum`,
  `SELECT sn.nspname AS source_schema, s.relname AS source, c.conname, c.contype,
          c.convalidated,c.condeferrable,c.condeferred,c.connoinherit,
          dn.nspname AS target_schema, d.relname AS target, pg_catalog.pg_get_constraintdef(c.oid,true) AS definition
     FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class s ON s.oid=c.conrelid
     JOIN pg_catalog.pg_namespace sn ON sn.oid=s.relnamespace
     LEFT JOIN pg_catalog.pg_class d ON d.oid=c.confrelid
     LEFT JOIN pg_catalog.pg_namespace dn ON dn.oid=d.relnamespace
    WHERE (sn.nspname='public' AND s.relname=ANY($1::text[]))
       OR (c.contype='f' AND dn.nspname='public' AND d.relname=ANY($1::text[]))
    ORDER BY sn.nspname,s.relname,c.conname`,
  `SELECT t.relname AS table_name, i.relname AS index_name, x.indisunique,x.indisprimary,x.indisvalid,x.indisready,x.indislive,
          pg_catalog.pg_get_indexdef(i.oid) AS definition
     FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class t ON t.oid=x.indrelid
     JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace JOIN pg_catalog.pg_class i ON i.oid=x.indexrelid
    WHERE n.nspname='public' AND t.relname=ANY($1::text[]) ORDER BY t.relname,i.relname`,
  `SELECT c.relname,t.tgname,t.tgenabled,t.tgtype,pg_catalog.pg_get_triggerdef(t.oid,true) AS definition,
          fn.nspname AS function_schema,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments
     FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
     JOIN pg_catalog.pg_namespace fn ON fn.oid=p.pronamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`,
  `SELECT c.relname,r.rulename,pg_catalog.pg_get_ruledef(r.oid,true) AS definition
     FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class c ON c.oid=r.ev_class
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,r.rulename`,
  `SELECT c.relname,p.polname,p.polpermissive,p.polcmd,pg_catalog.pg_get_expr(p.polqual,p.polrelid) AS using_expression,
          pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid) AS check_expression
     FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid=p.polrelid
     JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname,p.polname`,
  // Pin every public function: triggers, constraints, defaults and index expressions can call
  // functions indirectly, and PL/pgSQL bodies do not expose all dependencies to pg_depend.
  `SELECT n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments,
          l.lanname,p.prosecdef,p.provolatile,p.proparallel,p.proconfig,pg_catalog.pg_get_functiondef(p.oid) AS definition,
          (p.proowner=d.datdba OR p.proowner=n.nspowner) AS owner_trusted
     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
     JOIN pg_catalog.pg_database d ON d.datname=pg_catalog.current_database()
     JOIN pg_catalog.pg_language l ON l.oid=p.prolang
    WHERE n.nspname='public' AND p.prokind='f' ORDER BY n.nspname,p.proname,arguments`,
] as const

// The eight B2 migrations only add catalog rows to the accepted profiles.
// Hash the entire B2 addition separately so each previously qualified PostgreSQL
// version/locale still has to match its own original exact catalog profile.
const B2_CATALOG_ADDITIONS = 'c8b8994bc64060dde36280a452662854741816a88091d1b2280d7f3f1ca0f743'
const B2_FOREIGN_KEY_SOURCES = new Set([
  'admin_grant_target_ceremony_challenges', 'directory_connection_application_pins',
  'directory_connection_login_scope', 'user_external_identity_evidence', 'user_external_identity_login_grants',
])
// Measured with B2 on PostgreSQL 14-17, C/UTF8. Source names only partition
// rows; the complete N78 addition must match before the original profile is used.
const N78_CATALOG_ADDITIONS = 'ebb4eb31cb35209de3785b867c41c17093032eaf2eccc7ebd3912f56f0b3f515'
const N78_FOREIGN_KEY_SOURCES = new Set(['notification_connection_verifications'])

type CatalogRow = Record<string, unknown>

function belongsToB2Catalog(section: number, row: CatalogRow): boolean {
  switch (section) {
    case 1: return row.relname === 'users' && row.attname === 'local_credential_version'
    case 2: return B2_FOREIGN_KEY_SOURCES.has(String(row.source))
    case 4: return row.tgname === 'admin_grant_integration_invalidate' || row.tgname === 'admin_grant_local_credential_version'
    case 7: return /^(admin_grant_|strict_login_grant_|security_action_session_flight_)/.test(String(row.proname))
    default: return false
  }
}

// D21 (zzzz20261106110500, Y5a #6786) only adds catalog rows too: one subject authorization
// version trigger on each of five fenced tables (two on users) and the two public trigger functions.
// It is hashed as its own addition, exactly like B2, so the base profile stays the one each
// PostgreSQL version/locale was qualified with. On this base path an absent or partial D21
// addition is refused: this code bumps subject_authorization_versions, so a database that lost
// D21's triggers or functions is not one it was qualified against. (A database matching one of the
// pre-B2 exact profiles above has neither addition. Its exact digest is still recognised, and it is
// refused all the same: `d21Ready` is required on every path, see isSupportedAuthorizationOperationSchema.)
const D21_CATALOG_ADDITIONS = '829ae23e6dab95d660cb84902adcafe02dc982109568f23b1e0627760f73bb76'
/**
 * The D21 version table is profiled with the same table-scoped catalog queries as the fenced tables
 * (relation, columns, constraints, indexes, triggers, rules, policies) but is not locked: every D21
 * trigger upserts it with `ON CONFLICT (subject_id)`, and the migration creates it `IF NOT EXISTS`,
 * so a pre-existing table of that name with another shape (no primary key, other column types) would
 * otherwise pass the fence and fail inside the operation's DML.
 */
export const AUTHORIZATION_OPERATION_D21_PROFILE_TABLES = Object.freeze(['subject_authorization_versions'] as const)
const D21_TRIGGERS = new Set([
  'trg_platform_member_group_members_zz_authz_subject_version', 'trg_user_namespace_admissions_zz_authz_subject_version',
  'trg_user_permissions_zz_authz_subject_version', 'trg_user_roles_zz_authz_subject_version',
  'trg_users_zz_authz_subject_version_lifecycle', 'trg_users_zz_authz_subject_version_update',
])
const D21_FUNCTIONS = new Set(['metasheet_authz_bump_sheet_permission_version', 'metasheet_authz_bump_subject_authorization_version'])

function belongsToD21Catalog(section: number, row: CatalogRow): boolean {
  switch (section) {
    case 4: return D21_TRIGGERS.has(String(row.tgname))
    case 7: return D21_FUNCTIONS.has(String(row.proname))
    default: return false
  }
}

// Y6 (zzzz20261108120000, #6797) adds one public function, the generated-layout immutability guard.
// It touches no fenced table, but the fence pins every public function, so it is a reviewed addition
// of its own, hashed and required on the base path like D21.
const YIDA_LAYOUT_CATALOG_ADDITIONS = 'bcd3224cc13d9701dc2da0f16b708e7ba012b4c22efc57f73d694b3b0ccf9432'
const YIDA_LAYOUT_FUNCTIONS = new Set(['integration_yida_generated_layout_immutable_guard'])

// The three project-cleanup migrations add 37 public functions and no triggers on the fenced
// authorization tables. Pin the entire ordered pg_proc projection, including bodies and settings.
const PROJECT_DELETE_FUNCTION_PROFILE = '2704da5fa9cf8526d653851a30faef18a7df8971524ff9fa072cd0e2045b062f'

// This trigger belongs to meta_records and cannot run from an authorization write.
// Pin its complete pg_proc projection for both the original and project-retention migrations.
const STOCK_PREP_HANDOFF_FUNCTION_PROFILES = new Set([
  'f52748190e1a8979ffc3ea75fcc1f3a46330d0d9400e6dd178b13740901319bb',
  '78079e3e6d7c769adca578fe69bf1b936570bcfca1355506ab96fae71b373071',
])

// Both functions belong to the native approval assignment/CC guard. Its triggers are on
// approval tables outside the command's write closure. Pin their complete ordered catalog
// rows as one addition so a partial install or extra overload cannot match either profile.
const HANDOFF_RECIPIENT_FUNCTIONS = new Set([
  'check_stock_prep_handoff_approval_recipient', 'stock_prep_handoff_recipient_in_org',
])
const HANDOFF_RECIPIENT_FUNCTION_PROFILE = 'deab19fdf0dd388da6fb5c69a7e63dfdb987e8ac10ed1d7d134bb572485539eb'

// Measured after zzzz20261209120000_directory_web_login on PostgreSQL 15, C/UTF8.
// The only new dependency on a fenced table is the inbound RESTRICT FK to directory_integrations.
const DIRECTORY_WEB_LOGIN_FOREIGN_KEY_PROFILE = '58596a7e88c444ff2418a1eb63408aef2959e8157ae271a3b9e81bf05d464873'

// A permission operation only reads the three directory parents. Its writes cannot trigger
// these three DELETE CASCADE edges or the run history's DELETE SET NULL edge.
const DIRECTORY_OWNER_REVIEW_FOREIGN_KEY_PROFILE = 'cf5084a0f2c37b2a97f633c3c2630f6a3d1ec1586853d66faa66f10c5310f375'

function belongsToYidaLayoutCatalog(section: number, row: CatalogRow): boolean {
  return section === 7 && YIDA_LAYOUT_FUNCTIONS.has(String(row.proname))
}

// MO-A1a directory sources (zzzz20261211120100_org_directory_sources, ADR v5 B.0/B.2) adds to the two fenced
// directory tables: five columns that pin a connection and a sync run to their source, three foreign keys to
// org_directory_sources, seven triggers, and the seven public trigger functions they call. Everything else the
// slice adds lives outside `public` (schema `mo`) or on unfenced tables. A permission operation only reads these
// tables, so it never fires the triggers. As with the precedents above: the addition may be absent (an image that
// runs before the migration), and when present it must match one of these digests in full, measured on PostgreSQL 14:
// - MO-A1a as merged;
// - after its case-fold repair (zzzz20261223090000_org_directory_sources_case_fold): two more generated columns on
//   directory_integrations (`source_provider`, `source_tenant_key`, the folded key the connection hangs under), the two
//   connection foreign keys moved onto them, new bodies for public.mo_di_triple_change / public.mo_dsr_pin_source /
//   public.mo_dsr_source_fixed, and the dsr_pin_source trigger firing on UPDATE OF status as well.
//   Both shapes are accepted, so an image of either side runs against a database on either side of the repair.
const DIRECTORY_SOURCES_CATALOG_ADDITIONS = new Set([
  '9974214b8f5f0bd9e84ca3c8508a46d32d65241a3fb76e4368b8cfa0a6e12e07',
  '17c9b8df22b6fec67289d41cc51f5939762f40e10066967c0eb4a0fa44441824',
])
const DIRECTORY_SOURCES_COLUMNS = new Set([
  'directory_integrations.source_live',
  'directory_integrations.source_provider', 'directory_integrations.source_tenant_key',
  'directory_sync_runs.source_org_id', 'directory_sync_runs.source_provider',
  'directory_sync_runs.source_tenant_key', 'directory_sync_runs.source_run_live',
])
const DIRECTORY_SOURCES_FOREIGN_KEYS = new Set(['di_source_fk', 'di_source_live_fk', 'dsr_source_live_fk'])
const DIRECTORY_SOURCES_TRIGGERS = new Set([
  '00_di_source_autocreate', '00_di_triple_change', 'di_sync_enable', 'di_source_reclaim',
  'dsr_pin_source', 'dsr_source_fixed', 'dsr_first_sync',
])
const DIRECTORY_SOURCES_FUNCTIONS = new Set([
  'mo_di_source_autocreate', 'mo_di_triple_change', 'mo_di_sync_enable', 'mo_di_source_reclaim_on_delete',
  'mo_dsr_pin_source', 'mo_dsr_source_fixed', 'mo_dsr_first_sync',
])

function belongsToDirectorySourcesCatalog(section: number, row: CatalogRow): boolean {
  switch (section) {
    case 1: return DIRECTORY_SOURCES_COLUMNS.has(`${String(row.relname)}.${String(row.attname)}`)
    case 2: return (row.source === 'directory_integrations' || row.source === 'directory_sync_runs')
      && DIRECTORY_SOURCES_FOREIGN_KEYS.has(String(row.conname))
    case 4: return DIRECTORY_SOURCES_TRIGGERS.has(String(row.tgname))
    case 7: return DIRECTORY_SOURCES_FUNCTIONS.has(String(row.proname))
    default: return false
  }
}

// MO-A2a organization registry (zzzz20261217100000_org_registry, ADR v5 B.1) adds to the fenced
// directory_integrations: the foreign key `di_org_fk` to `orgs`, the registration trigger `di_org_register`, and
// the public trigger function `mo_org_autoregister` it calls (the same function registers memberships on the
// unfenced user_orgs). Everything else the slice adds lives in schema `mo` or on unfenced tables. A permission
// operation only reads directory_integrations, so it never fires the trigger. As with MO-A1a: the addition may be
// absent (an image that runs before the migration), and when present it must match this digest in full, measured
// on PostgreSQL 14.
const ORG_REGISTRY_CATALOG_ADDITIONS = '7a2ed074c1365f5c6f1ceec09385f76259d59dcfc70e1df889472f12a891f760'

function belongsToOrgRegistryCatalog(section: number, row: CatalogRow): boolean {
  switch (section) {
    case 2: return row.source === 'directory_integrations' && row.conname === 'di_org_fk'
    case 4: return row.tgname === 'di_org_register'
    case 7: return row.proname === 'mo_org_autoregister'
    default: return false
  }
}

// The organization on member groups adds nine catalog rows on PostgreSQL 14. Accept the whole
// addition or none of it. The deployment-wide name index remains part of the original profile.
// The attribute number of the column is left out: a migration that was taken back and run again gives it another
// one, and no statement addresses the column by its position.
const MEMBER_GROUP_ORG_CATALOG_ADDITIONS = 'dba17b3d46289b4493eac87a550b43d432ea47cc74d19fb1f35964007c3c1685'
const MEMBER_GROUP_ORG_TRIGGERS = new Set(['pmg_org_fill', 'pmg_org_immutable', 'pmg_org_open'])
const MEMBER_GROUP_ORG_FUNCTIONS = new Set(['mo_pmg_org_fill', 'mo_pmg_org_immutable', 'mo_pmg_org_open'])

function belongsToMemberGroupOrgCatalog(section: number, row: CatalogRow): boolean {
  switch (section) {
    case 1: return row.relname === 'platform_member_groups' && row.attname === 'org_id'
    case 2: return row.source === 'platform_member_groups' && row.conname === 'pmg_org_fk'
    case 3: return row.table_name === 'platform_member_groups' && row.index_name === 'idx_platform_member_groups_org_name'
    case 4: return MEMBER_GROUP_ORG_TRIGGERS.has(String(row.tgname))
    case 7: return MEMBER_GROUP_ORG_FUNCTIONS.has(String(row.proname))
    default: return false
  }
}

// zzzz20261225140000 gives the ten functions that CHECK constraints call a fixed search_path, so that a plain
// pg_restore keeps the rows of their tables. A row that carries exactly this one setting is compared as if it had
// none, so the profiles measured without it match before and after the migration. Another value, a second setting,
// another body or the same setting on any other function stays in the row and is refused.
const CHECK_FUNCTIONS = new Set([
  'attendance_w4_uuidv5', 'attendance_w4_item_name_bytes', 'attendance_w4_scheduled_name_bytes',
  'attendance_w4_segment_reasons_valid', 'attendance_w4_job_proof_vector_valid', 'attendance_w4c3a_exact_object_keys',
  'attendance_w4c3a_batch_plan_valid', 'attendance_w4c3a_chunk_body_valid', 'attendance_w4c3a_async_job_summary_valid',
  'elearning_assignment_target_snapshot_valid',
])
const CHECK_FUNCTION_SETTING = 'search_path=pg_catalog, public'
const CHECK_FUNCTION_SETTING_LINE = "\n SET search_path TO 'pg_catalog', 'public'"

function withoutCheckFunctionSetting(section: number, row: CatalogRow): CatalogRow {
  if (section !== 7 || !CHECK_FUNCTIONS.has(String(row.proname))) return row
  const config = row.proconfig
  if (!Array.isArray(config) || config.length !== 1 || config[0] !== CHECK_FUNCTION_SETTING) return row
  // Only the first match goes: the settings come before the body in pg_get_functiondef.
  return { ...row, proconfig: null, definition: String(row.definition).replace(CHECK_FUNCTION_SETTING_LINE, '') }
}

/** The MO-A2a rows of a catalog (section order as in the schema queries); empty sections when absent. */
export function authorizationOperationOrgRegistryAdditionRows(rows: CatalogRow[][]): CatalogRow[][] {
  return rows.map((catalog, section) => catalog.filter(row => belongsToOrgRegistryCatalog(section, row)))
}

/** The MO-A2a addition's digest over raw catalog rows; used to measure and pin ORG_REGISTRY_CATALOG_ADDITIONS. */
export function authorizationOperationOrgRegistryAdditionDigest(rows: CatalogRow[][]): string {
  return schemaDigest(authorizationOperationOrgRegistryAdditionRows(rows))
}

/** The MO-A1a rows of a catalog (section order as in the schema queries); empty sections when absent. */
export function authorizationOperationDirectorySourcesAdditionRows(rows: CatalogRow[][]): CatalogRow[][] {
  return rows.map((catalog, section) => catalog.filter(row => belongsToDirectorySourcesCatalog(section, row)))
}

/** The MO-A1a addition's digest over raw catalog rows; used to measure and pin DIRECTORY_SOURCES_CATALOG_ADDITIONS. */
export function authorizationOperationDirectorySourcesAdditionDigest(rows: CatalogRow[][]): string {
  return schemaDigest(authorizationOperationDirectorySourcesAdditionRows(rows))
}

/** The member-group rows of a catalog (section order as in the schema queries); empty sections when absent. */
export function authorizationOperationMemberGroupOrgAdditionRows(rows: CatalogRow[][]): CatalogRow[][] {
  return rows.map((catalog, section) => catalog
    .filter(row => belongsToMemberGroupOrgCatalog(section, row)).map(row => ({ ...row, attnum: undefined })))
}

/** The member-group addition's digest over raw catalog rows; used to measure and pin MEMBER_GROUP_ORG_CATALOG_ADDITIONS. */
export function authorizationOperationMemberGroupOrgAdditionDigest(rows: CatalogRow[][]): string {
  return schemaDigest(authorizationOperationMemberGroupOrgAdditionRows(rows))
}

function schemaDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function d21Addition(rows: CatalogRow[][], versionTable: CatalogRow[][]): string {
  return schemaDigest({
    catalog: rows.map((catalog, section) => catalog.filter(row => !belongsToB2Catalog(section, row) && belongsToD21Catalog(section, row))),
    versionTable,
  })
}

function readBaseProfile(database: CatalogRow | null, rows: CatalogRow[][]): string | undefined {
  const base = rows.map(() => [] as CatalogRow[])
  const additions = rows.map(() => [] as CatalogRow[])
  const n78 = rows.map(() => [] as CatalogRow[])
  const d21 = rows.map(() => [] as CatalogRow[])
  const yidaLayout = rows.map(() => [] as CatalogRow[])
  const projectDeleteFunctions: CatalogRow[] = []
  const handoffRecordFunctions: CatalogRow[] = []
  const handoffRecipientFunctions: CatalogRow[] = []
  const webLoginForeignKeys: CatalogRow[] = []
  const ownerReviewForeignKeys: CatalogRow[] = []
  const directorySources = rows.map(() => [] as CatalogRow[])
  const orgRegistry = rows.map(() => [] as CatalogRow[])
  const memberGroupOrg = authorizationOperationMemberGroupOrgAdditionRows(rows)
  for (const [section, catalog] of rows.entries()) {
    for (const row of catalog) {
      if (belongsToDirectorySourcesCatalog(section, row)) {
        directorySources[section].push(row)
        continue
      }
      if (belongsToOrgRegistryCatalog(section, row)) {
        orgRegistry[section].push(row)
        continue
      }
      if (belongsToMemberGroupOrgCatalog(section, row)) continue
      if (section === 2 && row.source === 'directory_account_owner_reviews') {
        ownerReviewForeignKeys.push(row)
        continue
      }
      if (section === 2 && row.source === 'directory_web_login') {
        webLoginForeignKeys.push(row)
        continue
      }
      if (section === 7 && /^(?:stock_prep_project_delete_|sp_delete_business_)/.test(String(row.proname))) {
        projectDeleteFunctions.push(row)
        continue
      }
      if (section === 7 && row.proname === 'guard_stock_prep_handoff_record') {
        handoffRecordFunctions.push(row)
        continue
      }
      if (section === 7 && HANDOFF_RECIPIENT_FUNCTIONS.has(String(row.proname))) {
        handoffRecipientFunctions.push(row)
        continue
      }
      const partition = section === 2 && N78_FOREIGN_KEY_SOURCES.has(String(row.source)) ? n78
        : belongsToB2Catalog(section, row) ? additions
          : belongsToD21Catalog(section, row) ? d21
            : belongsToYidaLayoutCatalog(section, row) ? yidaLayout
              : base
      partition[section].push(withoutCheckFunctionSetting(section, row))
    }
  }
  // Empty N78 preserves B2-only history. B2 remains mandatory on this path;
  // when both additions exist, each must match its own complete digest.
  if (n78[2].length > 0 && schemaDigest(n78) !== N78_CATALOG_ADDITIONS) return undefined
  if (projectDeleteFunctions.length > 0 && schemaDigest(projectDeleteFunctions) !== PROJECT_DELETE_FUNCTION_PROFILE) return undefined
  if (handoffRecordFunctions.length > 0 && !STOCK_PREP_HANDOFF_FUNCTION_PROFILES.has(schemaDigest(handoffRecordFunctions))) return undefined
  if (handoffRecipientFunctions.length > 0 && schemaDigest(handoffRecipientFunctions) !== HANDOFF_RECIPIENT_FUNCTION_PROFILE) return undefined
  if (ownerReviewForeignKeys.length > 0 && schemaDigest(ownerReviewForeignKeys) !== DIRECTORY_OWNER_REVIEW_FOREIGN_KEY_PROFILE) return undefined
  if (webLoginForeignKeys.length > 0 && schemaDigest(webLoginForeignKeys) !== DIRECTORY_WEB_LOGIN_FOREIGN_KEY_PROFILE) return undefined
  if (directorySources.some(section => section.length > 0)
    && !DIRECTORY_SOURCES_CATALOG_ADDITIONS.has(schemaDigest(directorySources))) return undefined
  if (orgRegistry.some(section => section.length > 0)
    && schemaDigest(orgRegistry) !== ORG_REGISTRY_CATALOG_ADDITIONS) return undefined
  if (memberGroupOrg.some(section => section.length > 0)
    && schemaDigest(memberGroupOrg) !== MEMBER_GROUP_ORG_CATALOG_ADDITIONS) return undefined
  if (schemaDigest(additions) === B2_CATALOG_ADDITIONS
    && schemaDigest(yidaLayout) === YIDA_LAYOUT_CATALOG_ADDITIONS) return schemaDigest({ database, rows: base })
}

/** The Y6 generated-layout addition's digest over raw catalog rows; used to measure and pin YIDA_LAYOUT_CATALOG_ADDITIONS. */
export function authorizationOperationYidaLayoutAdditionDigest(rows: CatalogRow[][]): string {
  return schemaDigest(rows.map((catalog, section) => catalog.filter(row => belongsToYidaLayoutCatalog(section, row))))
}

/**
 * The D21 addition's digest: its catalog rows on the fenced tables (section order as in the schema
 * queries) plus the version table's own profile (the table-scoped queries run for
 * AUTHORIZATION_OPERATION_D21_PROFILE_TABLES). Used to measure and pin D21_CATALOG_ADDITIONS.
 */
export function authorizationOperationD21AdditionDigest(rows: CatalogRow[][], versionTable: CatalogRow[][]): string {
  return d21Addition(rows, versionTable)
}

// PostgreSQL installs trusted extensions for a non-superuser with functions owned
// by the bootstrap superuser (OID 10). The base profile pins all function bodies
// and owner flags. Separately attest the exact extension membership and versions
// (btree_gist 1.7 and pgcrypto 1.3), not just the count or the owner's privileges.
const PG17_WINDOWS_EXTENSION_QUERY = `
  SELECT p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments,
           e.extname, e.extversion
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_catalog.pg_database d ON d.datname=pg_catalog.current_database()
      JOIN pg_catalog.pg_roles r ON r.oid=p.proowner
      JOIN pg_catalog.pg_depend dep ON dep.classid='pg_catalog.pg_proc'::regclass
        AND dep.objid=p.oid AND dep.objsubid=0 AND dep.deptype='e'
        AND dep.refclassid='pg_catalog.pg_extension'::regclass AND dep.refobjsubid=0
      JOIN pg_catalog.pg_extension e ON e.oid=dep.refobjid AND e.extnamespace=n.oid
     WHERE n.nspname='public' AND p.prokind='f' AND p.proowner=10 AND r.rolsuper
       AND p.proowner<>d.datdba AND p.proowner<>n.nspowner AND e.extowner=d.datdba
       AND pg_catalog.current_setting('server_encoding')='UTF8'
     ORDER BY p.proname, arguments, e.extname`

/** Compute only structural metadata. Never reads customer rows or emits SQL values. */
export async function inspectAuthorizationOperationSchema(query: AuthorizationInputQueryable['query']): Promise<{ digest: string; tableCount: number; ordinary: boolean; baseDigest?: string; d21Ready: boolean }> {
  const version = await query(`SELECT pg_catalog.current_setting('server_version_num')::int / 10000 AS version, pg_catalog.current_schema() AS schema, d.datcollate,d.datctype,
    pg_catalog.to_jsonb(d)->>'datlocprovider' AS datlocprovider,
    pg_catalog.to_jsonb(d)->>'datcollversion' AS datcollversion,
    NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(n.nspacl,pg_catalog.acldefault('n',n.nspowner))) a
      WHERE a.privilege_type='CREATE' AND a.grantee<>n.nspowner AND a.grantee<>d.datdba) AS schema_create_trusted
    FROM pg_catalog.pg_database d JOIN pg_catalog.pg_namespace n ON n.nspname='public' WHERE d.datname=pg_catalog.current_database()`)
  const rows: CatalogRow[][] = []
  for (const statement of AUTHORIZATION_OPERATION_SCHEMA_QUERIES) rows.push((await query(statement, statement.includes('$1') ? [TABLES] : undefined)).rows)
  const versionTable: CatalogRow[][] = []
  for (const statement of AUTHORIZATION_OPERATION_SCHEMA_QUERIES) {
    if (statement.includes('$1')) versionTable.push((await query(statement, [[...AUTHORIZATION_OPERATION_D21_PROFILE_TABLES]])).rows)
  }
  const tables = rows[0] as Array<Record<string, unknown>>
  const ordinaryTables = tables.length === TABLES.length && tables.every(row => row.relkind === 'r' && row.relpersistence === 'p' && row.relispartition === false && row.relhassubclass === false && row.relrowsecurity === false && row.relforcerowsecurity === false && row.owner_trusted === true)
    && version.rows[0]?.schema_create_trusted === true
  const database = version.rows[0] ?? null
  const digest = schemaDigest({ database, rows })
  const baseDigest = ordinaryTables && !SUPPORTED_SCHEMA_PROFILES.has(digest) ? readBaseProfile(database, rows) : undefined
  const ordinary = ordinaryTables && (rows[7].every(row => row.owner_trusted === true)
    || (baseDigest === PG17_WINDOWS_EXTENSION_BASE
      && schemaDigest((await query(PG17_WINDOWS_EXTENSION_QUERY)).rows) === PG17_WINDOWS_EXTENSION_MEMBERS))
  // This code bumps D21's version rows in every authorization write, so the D21 addition (its rows on
  // the fenced tables and the version table's profile) must match on every path, including a
  // database that matches one of the exact pre-B2 profiles above (which has no D21 at all).
  const d21Ready = d21Addition(rows, versionTable) === D21_CATALOG_ADDITIONS
  return { digest, tableCount: tables.length, ordinary, baseDigest: ordinary ? baseDigest : undefined, d21Ready }
}

/** `d21Ready` is required and only a literal `true` passes: an omitted or non-boolean value refuses. */
export function isSupportedAuthorizationOperationSchema(result: { digest: string; ordinary: boolean; baseDigest?: string; d21Ready: boolean }): boolean {
  return result.ordinary === true && result.d21Ready === true && SUPPORTED_SCHEMA_PROFILES.has(result.baseDigest ?? result.digest)
}
export async function assertAuthorizationOperationSchema(query: AuthorizationInputQueryable['query']): Promise<void> {
  const result = await inspectAuthorizationOperationSchema(query)
  if (!isSupportedAuthorizationOperationSchema(result)) throw new AuthorizationOperationFenceUnavailable()
}

/** Caller already holds R0 and operation locks. Locking before inspection closes the data race. */
export async function acquireAuthorizationOperationFence(query: AuthorizationInputQueryable['query']): Promise<void> {
  const schema = await query('SELECT pg_catalog.current_schema() AS schema')
  if (schema.rows[0]?.schema !== 'public') throw new AuthorizationOperationFenceUnavailable()
  await query("SELECT pg_catalog.set_config('search_path', 'pg_catalog,public,pg_temp', true)")
  await query(AUTHORIZATION_OPERATION_FENCE_LOCK_SQL)
  await assertAuthorizationOperationSchema(query)
}

/** Read-only preview/receipt paths hold R0 while inspecting the same known schema. */
export async function assertAuthorizationOperationReadReady(
  query: AuthorizationInputQueryable['query'],
  worldSharedTry: string,
): Promise<boolean> {
  const schema = await query('SELECT pg_catalog.current_schema() AS schema')
  if (schema.rows[0]?.schema !== 'public') throw new AuthorizationOperationFenceUnavailable()
  const acquired = await query(worldSharedTry.replace('SELECT pg_', 'SELECT pg_catalog.pg_'))
  if (acquired.rows[0]?.acquired !== true) return false
  await query("SELECT pg_catalog.set_config('search_path', 'pg_catalog,public,pg_temp', true)")
  await assertAuthorizationOperationSchema(query)
  return true
}
