/**
 * D21 authorization version protocol (slice Y5a) — the no-database half of the proof.
 *
 *   T — the trigger set the migration installs (which tables, which events, which names);
 *   B — the explicit bump helpers (canonical order, one statement, no statement for nothing);
 *   L — the admission lock helper on a recording fake (statement order = the documented lock order,
 *       admin-ness from locked rows only, 40P01 / 40001 / 55P03 → typed CONFLICT, never success,
 *       posture / transaction / input failures closed and values-free);
 *   W — the writers that bump FIRST (source-level order of the access-graph mutex);
 *   D — the live-authority drift guard (the six statements equal automation-live-authority.ts);
 *   C — the census: no plugin root writes a covered table; only the migration and the protocol
 *       module write the two version tables;
 *   R — the hard-condition registry;
 *   X — the CI wiring of the real-DB half.
 *
 * The real-PostgreSQL half (trigger coverage per writer incl. raw SQL and an FK cascade, the
 * two-connection barriers, the deadlock → CONFLICT mapping) is tests/integration/authz-version-protocol.db.test.ts.
 */
import { requiredSuiteJob } from '../../../../scripts/ops/plugin-tests-workflow-contract.mjs'
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import ts from 'typescript'
import { RECOVERY_AUTHORITY_TRIGGERS } from '../../src/db/migrations/zzzz20260721121000_add_recovery_authority_locks'
import {
  down as migrationDown,
  up as migrationUp,
} from '../../src/db/migrations/zzzz20261106110500_add_authorization_version_rows'
import {
  AUTHORIZATION_VERSION_COVERED_TABLES,
  AUTHORIZATION_VERSION_TRIGGERS,
  AUTHZ_SHEET_VERSION_BUMP_FUNCTION,
  AUTHZ_SUBJECT_VERSION_BUMP_FUNCTION,
  META_SHEETS_AUTHORITY_COLUMNS,
  SHEET_PERMISSION_VERSIONS_TABLE,
  SUBJECT_AUTHORIZATION_VERSIONS_TABLE,
  USERS_AUTHORITY_COLUMNS,
  ADMISSION_LOCK_ORDER,
  AUTHORIZATION_PROTOCOL_GAPS,
  AUTHORIZATION_VERSION_CONFLICT_SQLSTATES,
  AUTHORIZATION_VERSION_TRIGGER_POSTURE_SQL,
  AuthorizationVersionProtocolError,
  LIVE_AUTHORITY_LOCK_ORDER,
  SHEET_PERMISSION_VERSIONS_BUMP_SQL,
  SHEET_ROW_KEY_SHARE_SQL,
  SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL,
  SUBJECT_AUTHORIZATION_VERSIONS_LOCK_SQL,
  authorizationProtocolGapsFor,
  bumpAuthorizationVersions,
  bumpSheetPermissionVersionBehindSheetRow,
  bumpSheetPermissionVersions,
  bumpSubjectAuthorizationVersions,
  lockSubjectAuthorizationVersions,
  canonicalAuthorizationIds,
  fieldVisibilityTriggerWouldFire,
  isAuthorizationVersionConflict,
  lockAuthorizationVersionsForAdmission,
  verifyAuthorizationVersionTriggerPosture,
} from '../../src/multitable/authz-version-protocol'
import { normalizeJson } from '../../src/multitable/field-codecs'
import { isFieldPermissionHidden } from '../../src/multitable/permission-derivation'

const ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const BACKEND = path.join(ROOT, 'packages', 'core-backend')
const SRC = path.join(BACKEND, 'src')
const DB_SPEC = 'tests/integration/authz-version-protocol.db.test.ts'
const MIGRATION = 'zzzz20261106110500_add_authorization_version_rows'

const COVERED = [
  'spreadsheet_permissions', 'field_permissions', 'record_permissions', 'meta_sheets', 'meta_fields',
  'user_roles', 'platform_member_group_members', 'user_permissions', 'user_orgs', 'user_namespace_admissions', 'users',
] as const

const collapse = (sql: string) => sql.replace(/\s+/g, ' ').trim()

function postureRows(options: { omit?: string[]; disable?: string[]; wrongFunction?: string[] } = {}) {
  return AUTHORIZATION_VERSION_TRIGGERS
    .filter((entry) => !(options.omit ?? []).includes(entry.trigger))
    .map((entry) => ({
      table_name: entry.table,
      trigger_name: entry.trigger,
      function_name: (options.wrongFunction ?? []).includes(entry.trigger) ? 'something_else' : entry.fn,
      enabled: (options.disable ?? []).includes(entry.trigger) ? 'D' : 'O',
    }))
}

type Fixture = {
  xids?: [string, string]
  isolation?: string
  posture?: Array<Record<string, unknown>>
  roles?: string[]
  rolePermissions?: Array<{ role_id: string; permission_code: string }>
  directPermissions?: string[]
  user?: Record<string, unknown> | null
  membership?: Record<string, unknown> | null
  admission?: Record<string, unknown> | null
  record?: Record<string, unknown> | null
  sheetVersion?: string
  subjectVersion?: string
  failWith?: { when: RegExp; error: unknown }
}

/** A recording transaction fake that answers every statement of the lock order. */
function createTrx(fixture: Fixture = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  let probes = 0
  const xids = fixture.xids ?? ['801', '801']
  const query = async (sql: string, params: unknown[] = []) => {
    const text = collapse(sql)
    calls.push({ sql: text, params })
    if (fixture.failWith && fixture.failWith.when.test(text)) throw fixture.failWith.error
    if (text.includes('current_setting')) return { rows: [{ isolation: fixture.isolation ?? 'read committed' }], rowCount: 1 }
    if (text.includes('pg_current_xact_id')) return { rows: [{ xid: xids[Math.min(probes++, 1)] }], rowCount: 1 }
    if (text.startsWith('SELECT rel.relname AS table_name')) return { rows: fixture.posture ?? postureRows(), rowCount: 0 }
    if (text.startsWith(`INSERT INTO ${SHEET_PERMISSION_VERSIONS_TABLE} (sheet_id)`)) return { rows: [], rowCount: 0 }
    if (text.startsWith(`INSERT INTO ${SUBJECT_AUTHORIZATION_VERSIONS_TABLE} (subject_id)`)) return { rows: [], rowCount: 0 }
    if (text.startsWith(`SELECT sheet_id, version::text AS version FROM ${SHEET_PERMISSION_VERSIONS_TABLE}`)) {
      return { rows: [{ sheet_id: params[0], version: fixture.sheetVersion ?? '7' }], rowCount: 1 }
    }
    if (text.startsWith(`SELECT subject_id, version::text AS version FROM ${SUBJECT_AUTHORIZATION_VERSIONS_TABLE}`)) {
      return { rows: [{ subject_id: params[0], version: fixture.subjectVersion ?? '3' }], rowCount: 1 }
    }
    if (/FROM user_roles\s/.test(text)) return { rows: (fixture.roles ?? ['viewer']).map((role_id) => ({ role_id })), rowCount: 0 }
    if (/FROM role_permissions\s/.test(text)) return { rows: fixture.rolePermissions ?? [{ role_id: 'viewer', permission_code: 'multitable:read' }], rowCount: 0 }
    if (/FROM user_permissions\s/.test(text)) return { rows: (fixture.directPermissions ?? []).map((permission_code) => ({ permission_code })), rowCount: 0 }
    if (/FROM users\s/.test(text)) {
      const user = fixture.user === undefined
        ? { id: params[0], role: 'user', is_active: true, activation_status: 'activated', permissions: [] }
        : fixture.user
      return { rows: user ? [user] : [], rowCount: user ? 1 : 0 }
    }
    if (/FROM user_orgs\s/.test(text)) {
      const membership = fixture.membership === undefined ? { user_id: params[0], org_id: params[1], is_active: true } : fixture.membership
      return { rows: membership ? [membership] : [], rowCount: membership ? 1 : 0 }
    }
    if (/FROM user_namespace_admissions\s/.test(text)) {
      const admission = fixture.admission === undefined ? { namespace: 'integration', enabled: true } : fixture.admission
      return { rows: admission ? [admission] : [], rowCount: admission ? 1 : 0 }
    }
    if (/FROM meta_records\s/.test(text)) {
      const record = fixture.record === undefined ? { id: params[0], sheet_id: 'sheet-a', data: { k: 1 }, deleted_at: null } : fixture.record
      return { rows: record ? [record] : [], rowCount: record ? 1 : 0 }
    }
    throw new Error(`unscripted statement: ${text}`)
  }
  return { query, calls }
}

const INPUT = { sheetIds: ['sheet-b', 'sheet-a'], actorId: 'actor-1', tenantId: 'tenant-1', recordId: 'rec-1' }

describe('T — the trigger set', () => {
  it('T-01 covers exactly the eleven tables of the three layers, and nothing on meta_records / meta_view_permissions / role_permissions', () => {
    expect([...AUTHORIZATION_VERSION_COVERED_TABLES].sort()).toEqual([...COVERED].sort())
    for (const table of ['meta_records', 'meta_view_permissions', 'meta_views', 'role_permissions', 'roles', 'permissions']) {
      expect(AUTHORIZATION_VERSION_TRIGGERS.some((entry) => entry.table === table), table).toBe(false)
    }
    expect(AUTHORIZATION_VERSION_TRIGGERS).toHaveLength(13)
    expect(new Set(AUTHORIZATION_VERSION_TRIGGERS.map((entry) => entry.trigger)).size).toBe(13)
    expect(Object.isFrozen(AUTHORIZATION_VERSION_TRIGGERS)).toBe(true)
  })

  it('T-02 row tables fire on INSERT, UPDATE and DELETE; meta_sheets / users fire on their authority columns and lifecycle; meta_fields only on the visibility derivation', () => {
    for (const table of ['spreadsheet_permissions', 'field_permissions', 'record_permissions']) {
      const entry = AUTHORIZATION_VERSION_TRIGGERS.find((candidate) => candidate.table === table)
      expect(entry).toMatchObject({ layer: 'sheet', keyColumn: 'sheet_id', events: 'BEFORE INSERT OR UPDATE OR DELETE' })
    }
    for (const table of ['user_roles', 'platform_member_group_members', 'user_permissions', 'user_orgs', 'user_namespace_admissions']) {
      const entry = AUTHORIZATION_VERSION_TRIGGERS.find((candidate) => candidate.table === table)
      expect(entry).toMatchObject({ layer: 'subject', keyColumn: 'user_id', events: 'BEFORE INSERT OR UPDATE OR DELETE' })
    }
    // Whole-row UPDATE triggers: the watched columns travel as a TG_ARGV text list and are compared
    // inside the function (an `UPDATE OF` list or a WHEN clause would put a pg_depend edge on the
    // columns and block the DROP COLUMN of an earlier migration's down()).
    const usersEvents = AUTHORIZATION_VERSION_TRIGGERS.filter((entry) => entry.table === 'users').map((entry) => entry.events)
    expect(usersEvents).toEqual([`BEFORE UPDATE (bump when any of ${USERS_AUTHORITY_COLUMNS.join(', ')} changes)`, 'BEFORE INSERT OR DELETE'])
    expect([...USERS_AUTHORITY_COLUMNS]).toEqual(['role', 'is_active', 'activation_status', 'permissions', 'is_admin'])
    const sheetsEvents = AUTHORIZATION_VERSION_TRIGGERS.filter((entry) => entry.table === 'meta_sheets').map((entry) => entry.events)
    expect(sheetsEvents).toEqual([`BEFORE UPDATE (bump when any of ${META_SHEETS_AUTHORITY_COLUMNS.join(', ')} changes)`, 'BEFORE DELETE'])
    expect([...META_SHEETS_AUTHORITY_COLUMNS]).toEqual(['row_level_read_permissions_enabled', 'conditional_read_rules', 'grid_export_closure', 'deleted_at', 'system_kind'])
    const fields = AUTHORIZATION_VERSION_TRIGGERS.filter((entry) => entry.table === 'meta_fields')
    expect(fields).toHaveLength(1)
    expect(fields[0]!.events).toBe('BEFORE UPDATE (bump when the hidden/visible derivation of property changes)')
    const migration = readFileSync(path.join(SRC, 'db', 'migrations', `${MIGRATION}.ts`), 'utf8').replace(/\r\n/g, '\n')
    const ddlStart = migration.indexOf('async function createAuthorizationVersionTriggers')
    expect(ddlStart).toBeGreaterThan(0)
    const ddl = migration.slice(ddlStart)
    expect(ddl).not.toMatch(/UPDATE OF /)
    expect(ddl).not.toMatch(/\bWHEN \(/)
    // The watched columns are written literally in the trigger argument, equal to the metadata lists.
    expect(ddl).toContain(`BEFORE UPDATE ON public.meta_sheets\n      FOR EACH ROW\n      EXECUTE FUNCTION public.${AUTHZ_SHEET_VERSION_BUMP_FUNCTION}('id', '${META_SHEETS_AUTHORITY_COLUMNS.join(',')}')`)
    expect(ddl).toContain(`BEFORE UPDATE ON public.users\n      FOR EACH ROW\n      EXECUTE FUNCTION public.${AUTHZ_SUBJECT_VERSION_BUMP_FUNCTION}('id', '${USERS_AUTHORITY_COLUMNS.join(',')}')`)
    expect(ddl).toMatch(/BEFORE UPDATE ON public\.meta_fields[\s\S]*?\('sheet_id', 'field-visibility'\)/)
  })

  it('T-03 every name sorts AFTER its recovery-authority sibling on the same table (same-event BEFORE ROW triggers fire in name order, so a BUSY refusal fails fast)', () => {
    for (const [table, recoveryTrigger] of RECOVERY_AUTHORITY_TRIGGERS) {
      for (const entry of AUTHORIZATION_VERSION_TRIGGERS.filter((candidate) => candidate.table === table)) {
        expect(entry.trigger > recoveryTrigger, `${entry.trigger} must sort after ${recoveryTrigger}`).toBe(true)
        expect(entry.trigger).not.toBe(recoveryTrigger)
      }
    }
  })

  it('T-04 the migration module exports up/down and the hardening precedent is in its DDL text (fixed search_path, schema-qualified table, DROP TRIGGER IF EXISTS before CREATE)', () => {
    expect(typeof migrationUp).toBe('function')
    expect(typeof migrationDown).toBe('function')
    const source = readFileSync(path.join(SRC, 'db', 'migrations', `${MIGRATION}.ts`), 'utf8')
    expect(source).toContain('SET search_path = pg_catalog, public')
    expect(source).toContain(`INSERT INTO public.${SHEET_PERMISSION_VERSIONS_TABLE} AS v (sheet_id, version, updated_at)`)
    expect(source).toContain(`INSERT INTO public.${SUBJECT_AUTHORIZATION_VERSIONS_TABLE} AS v (subject_id, version, updated_at)`)
    expect(source).toContain('DROP TRIGGER IF EXISTS')
    expect(source).toContain('CREATE OR REPLACE FUNCTION public.')
    expect(source).toContain('CREATE TABLE IF NOT EXISTS public.')
    // Visibility derivation exactly as permission-derivation.ts: hidden === true, visible === false —
    // computed inside the function on to_jsonb(OLD) / to_jsonb(NEW) (no WHEN clause: see the docblock).
    expect(source).toContain(`COALESCE((old_row -> 'property' -> 'hidden') = 'true'::jsonb, FALSE)`)
    expect(source).toContain(`COALESCE((new_row -> 'property' -> 'visible') = 'false'::jsonb, FALSE)`)
    expect(source).toContain(`IF watched = 'field-visibility' THEN`)
    // Installed ENABLED, never ALWAYS (restore rehearsals under session_replication_role = replica stay trigger-free).
    expect(source).not.toMatch(/ENABLE ALWAYS TRIGGER/)
    expect(source).not.toMatch(/DISABLE TRIGGER/)
  })

  it('T-05 the migration is complete literal statements (no substitution, no EXECUTE, imports only kysely), and its DDL equals the trigger metadata statement by statement', () => {
    const source = readFileSync(path.join(SRC, 'db', 'migrations', `${MIGRATION}.ts`), 'utf8').replace(/\r\n/g, '\n')
    expect(migrationLiteralProblems(source)).toEqual([])
    expect(migrationParityProblems(source)).toEqual([])
  })

  it('T-05 POSITIVE CONTROL — a substituted or EXECUTEd statement, an import of the metadata, a renamed / missing / extra trigger, a changed watched list or key, a drifted drop, a function body that drifts or writes elsewhere, and a down that misses an object are problems', () => {
    const source = readFileSync(path.join(SRC, 'db', 'migrations', `${MIGRATION}.ts`), 'utf8').replace(/\r\n/g, '\n')
    const once = (from: string, to: string) => {
      expect(source.split(from).length - 1, from).toBeGreaterThanOrEqual(1)
      return source.replace(from, to)
    }
    const literal = (mutant: string) => expect(migrationLiteralProblems(mutant).length, 'literal').toBeGreaterThan(0)
    const parity = (mutant: string) => expect(migrationParityProblems(mutant).length, 'parity').toBeGreaterThan(0)
    literal(once('CREATE TRIGGER trg_users_zz_authz_subject_version_lifecycle', 'CREATE TRIGGER ${"trg_users_zz_authz_subject_version_lifecycle"}'))
    literal(once('ON public.user_roles\n', 'ON public.${sql.raw(\'user_roles\')}\n'))
    literal(once('        DROP TRIGGER IF EXISTS trg_users_zz_authz_subject_version_update ON public.users;', "        EXECUTE 'DROP TRIGGER IF EXISTS trg_users_zz_authz_subject_version_update ON public.users';"))
    literal(once("import { sql, type Kysely } from 'kysely'\n", "import { sql, type Kysely } from 'kysely'\nimport { AUTHORIZATION_VERSION_TRIGGERS } from '../../multitable/authz-version-protocol'\n"))
    parity(once('CREATE TRIGGER trg_user_permissions_zz_authz_subject_version\n', 'CREATE TRIGGER trg_user_permissions_zz_authz_subject_version_x\n'))
    parity(once("'role,is_active,activation_status,permissions,is_admin'", "'role,is_active,activation_status,is_admin'"))
    parity(once("metasheet_authz_bump_subject_authorization_version('user_id')\n  `.execute(db)\n  await sql`\n    CREATE TRIGGER trg_platform_member_group_members", "metasheet_authz_bump_subject_authorization_version('id')\n  `.execute(db)\n  await sql`\n    CREATE TRIGGER trg_platform_member_group_members"))
    parity(once('BEFORE INSERT OR DELETE ON public.users', 'BEFORE INSERT OR UPDATE OR DELETE ON public.users'))
    parity(once('DROP TRIGGER IF EXISTS trg_user_namespace_admissions_zz_authz_subject_version ON public.user_namespace_admissions;', 'DROP TRIGGER IF EXISTS trg_user_namespace_admissions_zz_authz_subject_version ON public.user_orgs;'))
    parity(once("IF to_regclass('public.users') IS NOT NULL THEN\n        DROP TRIGGER IF EXISTS trg_users_zz_authz_subject_version_lifecycle", "IF to_regclass('public.user_roles') IS NOT NULL THEN\n        DROP TRIGGER IF EXISTS trg_users_zz_authz_subject_version_lifecycle"))
    // An extra trigger on an input table (a fourteenth CREATE TRIGGER statement).
    parity(once('async function createAuthorizationVersionTriggers(db: Kysely<unknown>): Promise<void> {\n', 'async function createAuthorizationVersionTriggers(db: Kysely<unknown>): Promise<void> {\n  await sql`\n    CREATE TRIGGER trg_users_zz_authz_extra\n      BEFORE UPDATE ON public.users\n      FOR EACH ROW EXECUTE FUNCTION public.metasheet_authz_bump_subject_authorization_version(\'id\')\n  `.execute(db)\n'))
    // A body drift in one of the two written-out functions, and a body that writes another table.
    parity(once("        INSERT INTO public.subject_authorization_versions AS v (subject_id, version, updated_at)\n        VALUES (key_value, 1, now())", "        INSERT INTO public.subject_authorization_versions AS v (subject_id, version, updated_at)\n        VALUES (key_value, 2, now())"))
    parity(once('      IF TG_OP = \'DELETE\' THEN RETURN OLD; END IF;\n      RETURN NEW;\n    END;\n    $$\n  `.execute(db)\n}\n\nasync function createSubjectBumpFunction', '      UPDATE public.users SET role = role WHERE false;\n      IF TG_OP = \'DELETE\' THEN RETURN OLD; END IF;\n      RETURN NEW;\n    END;\n    $$\n  `.execute(db)\n}\n\nasync function createSubjectBumpFunction'))
    parity(once('  await sql`DROP TABLE IF EXISTS public.subject_authorization_versions`.execute(db)\n', ''))
    parity(once('  await sql`DROP FUNCTION IF EXISTS public.metasheet_authz_bump_sheet_permission_version()`.execute(db)\n', ''))
  })
})

/* ───────────── T-05: literal-statement and metadata-parity reading of the migration ───────────── */

/**
 * Problems with the migration's literal form: every `sql` template is a no-substitution template,
 * `sql.raw` / `sql.lit` / `sql.ref` / `EXECUTE '…'` / `EXECUTE format` never appear, and the only
 * import is kysely (the migration reads no metadata module).
 */
function migrationLiteralProblems(source: string): string[] {
  const problems: string[] = []
  const tree = ts.createSourceFile('m.ts', source, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(tree) === 'sql' && !ts.isNoSubstitutionTemplateLiteral(node.template)) {
      problems.push(`substituted sql template at offset ${node.getStart(tree)}`)
    }
    if (ts.isPropertyAccessExpression(node) && node.expression.getText(tree) === 'sql') problems.push(`sql.${node.name.text}`)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) && (statement.moduleSpecifier as ts.StringLiteral).text !== 'kysely') problems.push(`imports ${(statement.moduleSpecifier as ts.StringLiteral).text}`)
  }
  if (/\bEXECUTE\s+(?:'|format\b|\$)/i.test(source)) problems.push('dynamic EXECUTE')
  return problems
}

type DdlTrigger = { trigger: string; events: string; table: string; fn: string; args: string[] }

/** The SQL text of every `sql` tagged template of the migration, in source order. */
function migrationSqlTexts(source: string): string[] {
  const tree = ts.createSourceFile('m.ts', source, ts.ScriptTarget.Latest, true)
  const texts: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(tree) === 'sql') {
      texts.push(ts.isNoSubstitutionTemplateLiteral(node.template) ? node.template.text : node.template.getText(tree))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return texts
}

/**
 * Problems with the parity of the literal DDL and the protocol metadata: the CREATE TRIGGER
 * statements (name, events, table, function, arguments, in order), the tolerant DROP TRIGGER blocks
 * (guarded table = dropped table, in order), the two written-out bump functions (each writes only
 * its version table, and the two bodies are the same text up to the table and key), and down()
 * dropping both functions and both tables.
 */
function migrationParityProblems(source: string): string[] {
  const problems: string[] = []
  const texts = migrationSqlTexts(source)
  const all = texts.join('\n;\n')
  const created: DdlTrigger[] = []
  for (const match of all.matchAll(/CREATE\s+TRIGGER\s+(\w+)\s+(BEFORE\s+[A-Z ]+?)\s+ON\s+public\.(\w+)\s+FOR\s+EACH\s+ROW\s+EXECUTE\s+FUNCTION\s+public\.(\w+)\(([^)]*)\)/g)) {
    created.push({
      trigger: match[1],
      events: match[2].replace(/\s+/g, ' '),
      table: match[3],
      fn: match[4],
      args: [...match[5].matchAll(/'([^']*)'/g)].map((arg) => arg[1]),
    })
  }
  if ((all.match(/CREATE\s+TRIGGER\b/g) ?? []).length !== created.length) problems.push('a CREATE TRIGGER statement is not in the read shape')
  const watchedOf = (entry: (typeof AUTHORIZATION_VERSION_TRIGGERS)[number]): string[] => {
    if (entry.trigger === 'trg_users_zz_authz_subject_version_update') return [USERS_AUTHORITY_COLUMNS.join(',')]
    if (entry.trigger === 'trg_meta_sheets_zz_authz_sheet_version_update') return [META_SHEETS_AUTHORITY_COLUMNS.join(',')]
    if (entry.trigger === 'trg_meta_fields_zz_authz_sheet_version_visibility') return ['field-visibility']
    return []
  }
  const expected: DdlTrigger[] = AUTHORIZATION_VERSION_TRIGGERS.map((entry) => ({
    trigger: entry.trigger,
    events: entry.events.replace(/ \(.*\)$/, ''),
    table: entry.table,
    fn: entry.fn,
    args: [entry.keyColumn, ...watchedOf(entry)],
  }))
  if (JSON.stringify(created) !== JSON.stringify(expected)) problems.push(`CREATE TRIGGER statements differ from the metadata: ${JSON.stringify(created)}`)

  const dropped: Array<{ guarded: string; trigger: string; table: string }> = []
  for (const match of all.matchAll(/DO \$\$ BEGIN\s+IF to_regclass\('public\.(\w+)'\) IS NOT NULL THEN\s+DROP TRIGGER IF EXISTS (\w+) ON public\.(\w+);\s+END IF;\s+END \$\$/g)) {
    dropped.push({ guarded: match[1], trigger: match[2], table: match[3] })
  }
  if ((all.match(/DROP\s+TRIGGER\b/g) ?? []).length !== dropped.length) problems.push('a DROP TRIGGER statement is not in the tolerant block shape')
  const expectedDrops = AUTHORIZATION_VERSION_TRIGGERS.map((entry) => ({ guarded: entry.table, trigger: entry.trigger, table: entry.table }))
  if (JSON.stringify(dropped) !== JSON.stringify(expectedDrops)) problems.push(`DROP TRIGGER blocks differ from the metadata: ${JSON.stringify(dropped)}`)

  const bodies = new Map<string, string>()
  for (const match of all.matchAll(/CREATE OR REPLACE FUNCTION public\.(\w+)\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$/g)) bodies.set(match[1], match[2])
  const layers = [
    [AUTHZ_SHEET_VERSION_BUMP_FUNCTION, SHEET_PERMISSION_VERSIONS_TABLE, 'sheet_id'],
    [AUTHZ_SUBJECT_VERSION_BUMP_FUNCTION, SUBJECT_AUTHORIZATION_VERSIONS_TABLE, 'subject_id'],
  ] as const
  if (bodies.size !== layers.length) problems.push(`expected ${layers.length} functions, found ${[...bodies.keys()].join(', ')}`)
  const normalized: string[] = []
  for (const [fn, table, key] of layers) {
    const body = bodies.get(fn)
    if (body === undefined) {
      problems.push(`${fn}: not defined`)
      continue
    }
    const targets = [...body.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|MERGE\s+INTO)\s+(?:ONLY\s+)?([\w.]+)/gi)].map((target) => target[1])
    // `DO UPDATE` of the upsert is its conflict action, not a second target.
    const written = targets.filter((target) => target.toUpperCase() !== 'SET')
    if (JSON.stringify(written) !== JSON.stringify([`public.${table}`])) problems.push(`${fn}: writes ${written.join(', ')}`)
    normalized.push(body.split(`public.${table}`).join('<table>').split(key).join('<key>'))
  }
  if (normalized.length === 2 && normalized[0] !== normalized[1]) problems.push('the two bump function bodies differ beyond their table and key')

  for (const [fn, table] of layers) {
    if (!all.includes(`DROP FUNCTION IF EXISTS public.${fn}()`)) problems.push(`down does not drop ${fn}`)
    if (!all.includes(`DROP TABLE IF EXISTS public.${table}`)) problems.push(`down does not drop ${table}`)
    if (!all.includes(`CREATE TABLE IF NOT EXISTS public.${table} (`)) problems.push(`up does not create ${table}`)
  }
  return problems
}

describe('B — the explicit bump helpers', () => {
  it('B-01 canonical order: trimmed, blanks dropped, de-duplicated, byte-ascending', () => {
    expect(canonicalAuthorizationIds([' u-b ', 'u-a', 'u-b', '', '  ', 'U-0', 'u-a'])).toEqual(['U-0', 'u-a', 'u-b'])
    expect(canonicalAuthorizationIds([])).toEqual([])
  })

  it('B-02 sheet and subject bumps are ONE statement each with the sorted array; nothing is issued for an empty list', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = []
    const query = async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return { rows: [] } }
    expect(await bumpSheetPermissionVersions(query, ['s-2', 's-1', 's-2'])).toEqual(['s-1', 's-2'])
    expect(await bumpSubjectAuthorizationVersions({ query }, ['u-9', 'u-1'])).toEqual(['u-1', 'u-9'])
    expect(statements).toEqual([
      { sql: SHEET_PERMISSION_VERSIONS_BUMP_SQL, params: [['s-1', 's-2']] },
      { sql: SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL, params: [['u-1', 'u-9']] },
    ])
    statements.length = 0
    expect(await bumpSheetPermissionVersions(query, [])).toEqual([])
    expect(await bumpSubjectAuthorizationVersions(query, [' '])).toEqual([])
    expect(statements).toEqual([])
  })

  it('B-02b the lock-only form (CONSUME plans) is one statement in the bump\'s canonical order, never in database collation order, and writes nothing', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = []
    const query = async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return { rows: [] } }
    // Code-unit order: 'Bob' < 'alice'; an en_US / ICU collation would sort them the other way round.
    expect(await lockSubjectAuthorizationVersions({ query }, ['alice', 'Bob', 'alice'])).toEqual(['Bob', 'alice'])
    expect(statements).toEqual([{ sql: SUBJECT_AUTHORIZATION_VERSIONS_LOCK_SQL, params: [['Bob', 'alice']] }])
    const compact = SUBJECT_AUTHORIZATION_VERSIONS_LOCK_SQL.replace(/\s+/g, ' ')
    expect(compact).toMatch(/FROM unnest\(\$1::text\[\]\) WITH ORDINALITY AS s\(subject_id, ord\)/)
    expect(compact).toMatch(/ORDER BY s\.ord FOR UPDATE OF v$/)
    expect(compact).not.toMatch(/ORDER BY (v\.)?subject_id/)
    expect(compact).not.toMatch(/\b(INSERT|UPDATE\s+\w|DELETE|NOWAIT)\b/)
    statements.length = 0
    expect(await lockSubjectAuthorizationVersions({ query }, [' '])).toEqual([])
    expect(statements).toEqual([])
  })

  it('B-03 the bump statement is an ordered upsert-and-increment on the version table (the same shape the triggers run)', () => {
    for (const [sql, table, key] of [
      [SHEET_PERMISSION_VERSIONS_BUMP_SQL, SHEET_PERMISSION_VERSIONS_TABLE, 'sheet_id'],
      [SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL, SUBJECT_AUTHORIZATION_VERSIONS_TABLE, 'subject_id'],
    ] as const) {
      const text = collapse(sql)
      expect(text).toContain(`INSERT INTO ${table} AS v (${key}, version, updated_at)`)
      expect(text).toContain('WITH ORDINALITY')
      expect(text).toContain('ORDER BY s.ord')
      expect(text).toContain(`ON CONFLICT (${key}) DO UPDATE SET version = v.version + 1`)
    }
  })

  it('B-04 the combined bump takes sheets ascending first, then subjects ascending', async () => {
    const order: Array<[string | undefined, unknown]> = []
    const query = async (sql: string, params: unknown[] = []) => {
      order.push([/INSERT INTO (\w+)/.exec(sql)?.[1], params[0]])
      return { rows: [] }
    }
    expect(await bumpAuthorizationVersions(query, { sheetIds: ['s-b', 's-a'], userIds: ['u-b', 'u-a'] })).toEqual({ sheetIds: ['s-a', 's-b'], userIds: ['u-a', 'u-b'] })
    expect(order).toEqual([
      [SHEET_PERMISSION_VERSIONS_TABLE, ['s-a', 's-b']],
      [SUBJECT_AUTHORIZATION_VERSIONS_TABLE, ['u-a', 'u-b']],
    ])
  })

  it('B-05 the bump behind the sheet row: meta_sheets FOR KEY SHARE first, then the version row — two statements, one sheet; nothing for a blank id', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = []
    const query = async (sql: string, params: unknown[] = []) => { statements.push({ sql, params }); return { rows: [] } }
    expect(await bumpSheetPermissionVersionBehindSheetRow(query, ' s-1 ')).toEqual(['s-1'])
    expect(await bumpSheetPermissionVersionBehindSheetRow({ query }, 's-2')).toEqual(['s-2'])
    expect(statements).toEqual([
      { sql: SHEET_ROW_KEY_SHARE_SQL, params: ['s-1'] },
      { sql: SHEET_PERMISSION_VERSIONS_BUMP_SQL, params: [['s-1']] },
      { sql: SHEET_ROW_KEY_SHARE_SQL, params: ['s-2'] },
      { sql: SHEET_PERMISSION_VERSIONS_BUMP_SQL, params: [['s-2']] },
    ])
    // the lock an FK child insert takes on its own — no stronger (it must not queue behind ordinary meta_sheets UPDATEs)
    expect(collapse(SHEET_ROW_KEY_SHARE_SQL)).toBe('SELECT id FROM meta_sheets WHERE id = $1 FOR KEY SHARE')
    statements.length = 0
    expect(await bumpSheetPermissionVersionBehindSheetRow(query, '  ')).toEqual([])
    expect(statements).toEqual([])
  })
})

describe('L — the admission lock helper', () => {
  it('L-01 statement order IS the documented lock order: probes, posture, sheet rows ascending (ensure + FOR SHARE), subject row, the six live-authority reads, the bound record', async () => {
    const trx = createTrx()
    const result = await lockAuthorizationVersionsForAdmission(trx, INPUT)
    const kinds = trx.calls.map(({ sql }) => {
      if (sql.includes('current_setting')) return 'isolation'
      if (sql.includes('pg_current_xact_id')) return 'xid'
      if (sql.startsWith('SELECT rel.relname AS table_name')) return 'posture'
      if (sql.startsWith(`INSERT INTO ${SHEET_PERMISSION_VERSIONS_TABLE}`)) return 'sheet:ensure'
      if (sql.includes(`FROM ${SHEET_PERMISSION_VERSIONS_TABLE}`)) return 'sheet:share'
      if (sql.startsWith(`INSERT INTO ${SUBJECT_AUTHORIZATION_VERSIONS_TABLE}`)) return 'subject:ensure'
      if (sql.includes(`FROM ${SUBJECT_AUTHORIZATION_VERSIONS_TABLE}`)) return 'subject:share'
      const table = /FROM (\w+)/.exec(sql)?.[1]
      return table ?? sql
    })
    expect(kinds).toEqual([
      'isolation', 'xid', 'xid', 'posture',
      'sheet:ensure', 'sheet:share', 'sheet:ensure', 'sheet:share',
      'subject:ensure', 'subject:share',
      ...LIVE_AUTHORITY_LOCK_ORDER,
      'meta_records',
    ])
    // Sheets ascending even though the input listed them the other way round.
    expect(trx.calls.filter(({ sql }) => sql.startsWith(`INSERT INTO ${SHEET_PERMISSION_VERSIONS_TABLE}`)).map(({ params }) => params[0])).toEqual(['sheet-a', 'sheet-b'])
    expect(trx.calls.filter(({ sql }) => sql.includes(`FROM ${SHEET_PERMISSION_VERSIONS_TABLE}`)).map(({ params }) => params[0])).toEqual(['sheet-a', 'sheet-b'])
    // Every version row and every authority row is held FOR SHARE; the only writes are the DO NOTHING ensures.
    const shares = trx.calls.filter(({ sql }) => /FOR SHARE$/.test(sql))
    expect(shares).toHaveLength(2 + 1 + LIVE_AUTHORITY_LOCK_ORDER.length + 1)
    expect(trx.calls.filter(({ sql }) => /^(UPDATE|DELETE)\b/.test(sql))).toEqual([])
    expect(trx.calls.filter(({ sql }) => /^INSERT\b/.test(sql)).every(({ sql }) => sql.endsWith('DO NOTHING'))).toBe(true)
    // The record is addressed by the bound id within the locked sheets, never by id alone.
    const record = trx.calls.find(({ sql }) => sql.includes('FROM meta_records'))
    expect(record?.params).toEqual(['rec-1', ['sheet-a', 'sheet-b']])
    expect(record?.sql).toContain('FOR SHARE')
    expect(result).toMatchObject({
      sheetVersions: [{ sheetId: 'sheet-a', version: 7 }, { sheetId: 'sheet-b', version: 7 }],
      subjectVersion: { subjectId: 'actor-1', version: 3 },
      record: { recordId: 'rec-1', sheetId: 'sheet-a', data: { k: 1 }, deletedAt: null },
      lockOrder: ADMISSION_LOCK_ORDER,
    })
    expect([...ADMISSION_LOCK_ORDER]).toEqual([SHEET_PERMISSION_VERSIONS_TABLE, SUBJECT_AUTHORIZATION_VERSIONS_TABLE, ...LIVE_AUTHORITY_LOCK_ORDER, 'meta_records'])
  })

  it('L-02 the six live-authority statements are issued with the live-authority parameters and no JOIN back into user_roles', async () => {
    const trx = createTrx({ roles: ['z_role', 'a_role'] })
    await lockAuthorizationVersionsForAdmission(trx, INPUT)
    const byTable = (table: string) => trx.calls.find(({ sql }) => new RegExp(`FROM ${table}\\s`).test(sql))!
    expect(byTable('user_roles').params).toEqual(['actor-1'])
    expect(byTable('role_permissions').params).toEqual([['a_role', 'z_role']])
    expect(byTable('role_permissions').sql).not.toContain('JOIN')
    expect(byTable('user_permissions').params).toEqual(['actor-1'])
    expect(byTable('users').params).toEqual(['actor-1'])
    expect(byTable('user_orgs').params).toEqual(['actor-1', 'tenant-1'])
    expect(byTable('user_namespace_admissions').params).toEqual(['actor-1', 'integration'])
    expect(trx.calls.filter(({ sql }) => /FROM user_roles\s/.test(sql))).toHaveLength(1)
  })

  it('L-03 no record requested → no meta_records statement and record = null; an absent record row → null, never a fabricated one', async () => {
    const without = createTrx()
    const result = await lockAuthorizationVersionsForAdmission(without, { ...INPUT, recordId: null })
    expect(without.calls.some(({ sql }) => sql.includes('meta_records'))).toBe(false)
    expect(result.record).toBeNull()
    const absent = createTrx({ record: null })
    expect((await lockAuthorizationVersionsForAdmission(absent, INPUT)).record).toBeNull()
  })

  it('L-04 admin-ness comes from LOCKED ROWS only, the live-authority contract: admin role, users.role = admin, or the role:admin code — never users.is_admin or the request', async () => {
    const cases: Array<[Fixture, boolean]> = [
      [{ roles: ['admin'] }, true],
      [{ roles: ['viewer'], user: { id: 'actor-1', role: 'admin', is_active: true, activation_status: 'activated', permissions: [], is_admin: false } }, true],
      [{ roles: ['viewer'], directPermissions: ['role:admin'] }, true],
      [{ roles: ['viewer'], user: { id: 'actor-1', role: 'user', is_active: true, activation_status: 'activated', permissions: ['role:admin'] } }, true],
      [{ roles: ['viewer'], user: { id: 'actor-1', role: 'user', is_active: true, activation_status: 'activated', permissions: [], is_admin: true } }, false],
      [{ roles: ['viewer'] }, false],
      [{ roles: [], user: null, membership: null, admission: null }, false],
    ]
    for (const [fixture, expected] of cases) {
      const trx = createTrx(fixture)
      const result = await lockAuthorizationVersionsForAdmission(trx, INPUT)
      expect(result.authority.isAdmin, JSON.stringify(fixture)).toBe(expected)
    }
    const facts = await lockAuthorizationVersionsForAdmission(createTrx({ roles: ['viewer', 'editor'], rolePermissions: [{ role_id: 'viewer', permission_code: 'multitable:read' }, { role_id: 'editor', permission_code: 'multitable:write' }], directPermissions: ['crm:read'], user: { id: 'actor-1', role: 'user', is_active: true, activation_status: 'activated', permissions: ['legacy:code'] } }), INPUT)
    expect(facts.authority).toMatchObject({
      roleIds: ['editor', 'viewer'],
      permissionCodes: ['crm:read', 'legacy:code', 'multitable:read', 'multitable:write'],
      directPermissionCodes: ['crm:read'],
      user: { id: 'actor-1', role: 'user', isActive: true, activationStatus: 'activated', permissions: ['legacy:code'] },
      membership: { orgId: 'tenant-1', isActive: true },
      integrationAdmission: { enabled: true },
      isAdmin: false,
    })
  })

  it('L-05 40P01 / 40001 / 55P03 on ANY statement → typed CONFLICT (retryable, sqlState kept), never a resolved result', async () => {
    expect([...AUTHORIZATION_VERSION_CONFLICT_SQLSTATES]).toEqual(['40P01', '40001', '55P03'])
    for (const code of AUTHORIZATION_VERSION_CONFLICT_SQLSTATES) {
      for (const when of [/FROM sheet_permission_versions/, /FROM subject_authorization_versions/, /FROM users\s/, /FROM meta_records/, /^INSERT INTO sheet_permission_versions/]) {
        const trx = createTrx({ failWith: { when, error: Object.assign(new Error('synthetic_private_detail'), { code }) } })
        const outcome = await lockAuthorizationVersionsForAdmission(trx, INPUT).then(() => 'resolved', (error: unknown) => error)
        expect(outcome).toBeInstanceOf(AuthorizationVersionProtocolError)
        const error = outcome as AuthorizationVersionProtocolError
        expect(error.code).toBe('AUTHZ_VERSION_CONFLICT')
        expect(error.retryable).toBe(true)
        expect(error.sqlState).toBe(code)
        expect(isAuthorizationVersionConflict(error)).toBe(true)
        expect(JSON.stringify(error) + error.message + String(error.stack)).not.toContain('synthetic_private_detail')
      }
    }
  })

  it('L-06 any other database failure → AUTHZ_VERSION_UNAVAILABLE, not retryable, values-free; a posture-query failure is mapped the same way', async () => {
    for (const when of [/FROM role_permissions/, /^SELECT rel.relname/]) {
      const trx = createTrx({ failWith: { when, error: Object.assign(new Error('relation "x" does not exist synthetic_private_detail'), { code: '42P01' }) } })
      const error = await lockAuthorizationVersionsForAdmission(trx, INPUT).catch((caught: unknown) => caught) as AuthorizationVersionProtocolError
      expect(error).toBeInstanceOf(AuthorizationVersionProtocolError)
      expect(error.code).toBe('AUTHZ_VERSION_UNAVAILABLE')
      expect(error.retryable).toBe(false)
      expect(isAuthorizationVersionConflict(error)).toBe(false)
      expect(error.message + JSON.stringify(error)).not.toContain('synthetic_private_detail')
    }
    // A version row that cannot be read after the ensure is unavailable, not silently version 0.
    const zero = createTrx({ sheetVersion: '0' })
    await expect(lockAuthorizationVersionsForAdmission(zero, INPUT)).rejects.toMatchObject({ code: 'AUTHZ_VERSION_UNAVAILABLE' })
  })

  it('L-07 the posture is verified BEFORE any lock: a missing, disabled or re-pointed trigger closes the admission with the gap named, and no version row is touched', async () => {
    for (const posture of [
      postureRows({ omit: ['trg_meta_fields_zz_authz_sheet_version_visibility'] }),
      postureRows({ disable: ['trg_users_zz_authz_subject_version_update'] }),
      postureRows({ wrongFunction: ['trg_record_permissions_zz_authz_sheet_version'] }),
    ]) {
      const trx = createTrx({ posture })
      const error = await lockAuthorizationVersionsForAdmission(trx, INPUT).catch((caught: unknown) => caught) as AuthorizationVersionProtocolError
      expect(error).toBeInstanceOf(AuthorizationVersionProtocolError)
      expect(error.code).toBe('AUTHZ_VERSION_PROTOCOL_UNAVAILABLE')
      expect(error.missingTriggers).toHaveLength(1)
      expect(trx.calls.some(({ sql }) => sql.includes('_versions') && !sql.startsWith('SELECT rel.relname'))).toBe(false)
      expect(trx.calls.some(({ sql }) => /FOR SHARE/.test(sql))).toBe(false)
    }
    expect(await verifyAuthorizationVersionTriggerPosture(createTrx().query)).toEqual({ ok: true, triggers: 13 })
    expect(await verifyAuthorizationVersionTriggerPosture(createTrx({ posture: postureRows({ omit: ['trg_users_zz_authz_subject_version_lifecycle'] }) }).query))
      .toEqual({ ok: false, missing: ['users.trg_users_zz_authz_subject_version_lifecycle'] })
    // The posture query asks the catalog for exactly the expected trigger names, by name, in public.
    const posture = createTrx()
    await verifyAuthorizationVersionTriggerPosture(posture.query)
    expect(posture.calls[0]!.params).toEqual([AUTHORIZATION_VERSION_TRIGGERS.map((entry) => entry.trigger)])
    expect(collapse(AUTHORIZATION_VERSION_TRIGGER_POSTURE_SQL)).toContain("ns.nspname = 'public'")
    expect(collapse(AUTHORIZATION_VERSION_TRIGGER_POSTURE_SQL)).toContain('NOT trg.tgisinternal')
  })

  it('L-08 the helper refuses outside a READ COMMITTED transaction (two xid probes must agree) and refuses malformed input before issuing anything', async () => {
    const autocommit = createTrx({ xids: ['11', '12'] })
    await expect(lockAuthorizationVersionsForAdmission(autocommit, INPUT)).rejects.toMatchObject({ code: 'AUTHZ_VERSION_TRANSACTION_REQUIRED' })
    expect(autocommit.calls.some(({ sql }) => sql.includes('_versions'))).toBe(false)
    const serializable = createTrx({ isolation: 'serializable' })
    await expect(lockAuthorizationVersionsForAdmission(serializable, INPUT)).rejects.toMatchObject({ code: 'AUTHZ_VERSION_TRANSACTION_REQUIRED' })
    for (const input of [
      { ...INPUT, sheetIds: [] },
      { ...INPUT, sheetIds: [' sheet-a'] },
      { ...INPUT, actorId: '' },
      { ...INPUT, actorId: 'a\u0000b' },
      { ...INPUT, tenantId: 'x'.repeat(256) },
      { ...INPUT, recordId: 'r\u001f' },
      null,
      [],
    ]) {
      const trx = createTrx()
      await expect(lockAuthorizationVersionsForAdmission(trx, input as never)).rejects.toMatchObject({ code: 'AUTHZ_VERSION_INPUT_INVALID' })
      expect(trx.calls).toEqual([])
    }
  })
})

describe('W — writers bump FIRST', () => {
  it('W-01 the access-graph mutex bumps the subject version rows (sorted, one statement) BEFORE the first users FOR UPDATE', () => {
    const source = readFileSync(path.join(SRC, 'directory', 'access-graph-mutex.ts'), 'utf8')
    const bumpAt = source.indexOf('else await bumpSubjectAuthorizationVersions(client, normalizedUserIds)')
    // #6924's operation intent (nowait): the lock-only NOWAIT form of the same first step.
    const nowaitAt = source.indexOf('if (options.nowait === true) await lockSubjectAuthorizationVersionsNowait(client, normalizedUserIds)')
    expect(nowaitAt).toBeGreaterThan(0)
    expect(bumpAt).toBeGreaterThan(nowaitAt)
    // The statement text (the template literal's lock clause, #6924 added its NOWAIT switch), not
    // the docblock that explains it.
    const lockAt = source.indexOf("FOR UPDATE${options.nowait === true ? ' NOWAIT' : ''}`,")
    expect(bumpAt).toBeGreaterThan(0)
    expect(lockAt).toBeGreaterThan(bumpAt)
    expect(source.match(/bumpSubjectAuthorizationVersions\(/g)).toHaveLength(1)
    expect(source.match(/lockSubjectAuthorizationVersionsNowait\(/g)).toHaveLength(1)
  })

  it('W-02 role assignment bumps between the roles FOR SHARE review and the membership write; the autocommit routes now write inside a transaction whose mutex bumps first', () => {
    const roleAssignment = readFileSync(path.join(SRC, 'rbac', 'role-assignment.ts'), 'utf8')
    // Every membership write in the file, each checked inside the function that issues it: a bump
    // in another writer earlier in the file does not cover this one.
    const writers: string[] = []
    for (const match of roleAssignment.matchAll(/(INSERT INTO|DELETE FROM) user_roles\b/g)) {
      const writeAt = match.index!
      const fnAt = roleAssignment.lastIndexOf('\nexport async function ', writeAt)
      expect(fnAt, `${match[0]} at ${writeAt}`).toBeGreaterThan(0)
      const fn = roleAssignment.slice(fnAt, writeAt)
      writers.push(/^\nexport async function (\w+)\(/.exec(fn)?.[1] ?? '')
      // A scoped writer bumps exactly the users it writes; the ordinary role writer's argument is pinned below.
      const scoped = fn.includes('options.scope')
      const bumpAt = fn.lastIndexOf(scoped
        ? 'await bumpSubjectAuthorizationVersions(executor, userIds)'
        : 'await bumpSubjectAuthorizationVersions(executor, ')
      expect(bumpAt, `${writers.at(-1)}: ${match[0]}`).toBeGreaterThan(0)
      // No other statement between the bump and the write (the one query call is the write's own).
      expect(fn.slice(bumpAt).match(/executor\.query\(/g), `${writers.at(-1)}: ${match[0]}`).toHaveLength(1)
      const reviewAt = fn.lastIndexOf("await assertDelegatedRoleCodesAssignable(executor, roleId, options.scope")
      if (scoped) {
        expect(reviewAt, `${writers.at(-1)}: ${match[0]}`).toBeGreaterThan(0)
        expect(bumpAt).toBeGreaterThan(reviewAt)
      }
    }
    expect(writers).toEqual(['assignUserRoles', 'unassignUserRoles', 'unassignOrdinaryRoleMembers'])
    // The ordinary role delete bumps exactly the members it read, by the id of the role it deletes.
    const ordinary = roleAssignment.slice(roleAssignment.indexOf('\nexport async function unassignOrdinaryRoleMembers('))
    expect(ordinary).toMatch(/const members = await executor\.query\(\s*'SELECT user_id FROM user_roles WHERE role_id = \$1',\s*\[roleId\],\s*\)\s*const memberIds = readAffectedUserIds\(members\.rows\)\s*checkMembers\?\.\(memberIds\)\s*await bumpSubjectAuthorizationVersions\(executor, memberIds\)\s*const result = await executor\.query\(\s*'DELETE FROM user_roles WHERE role_id = \$1 RETURNING user_id',/)
    const permissions = readFileSync(path.join(SRC, 'routes', 'permissions.ts'), 'utf8')
    // #6924 moved the direct grant / revoke, the template apply and the legacy revoke into
    // writeLegacyAuthorizationException: one withAuthorizationInputTransaction whose R5 step is the
    // access-graph mutex (W-01), so the subject bump precedes the users rows and every DML. The
    // statement order through the real contract entry is pinned in
    // authz-version-authorization-exception.test.ts.
    expect(permissions.match(/await writeLegacyAuthorizationException\(\{/g)).toHaveLength(4)
    expect(permissions).not.toMatch(/(INSERT INTO|DELETE FROM) user_permissions|UPDATE users/)
    const compat = readFileSync(path.join(SRC, 'admin', 'authorization-exception-compat.ts'), 'utf8')
    // #6938 froze the compatibility plan first (actor + target sorted as `subjects`, both as R3 admission
    // and R5 user subjects), then enters the contract with it: the R5 step is the mutex (W-01).
    expect(compat).toMatch(/const plan = Object\.freeze\(\{\s*intent: revoking \? 'REVOKE_DIRECT' as const : 'GRANT_DIRECT' as const,\s*roleIds: Object\.freeze\(\[\] as string\[\]\),\s*userIds: targets,\s*admissionUserIds: targets,\s*witness: Object\.freeze\(\{ userIds: subjects, admissionUserIds: subjects \}\),/)
    expect(compat).toMatch(/const result = await withAuthorizationInputTransaction\(plan, async \(tx\) => \{/)
    const exceptionWrite = readFileSync(path.join(SRC, 'admin', 'authorization-exception-write.ts'), 'utf8')
    expect(exceptionWrite).toMatch(/Caller holds the shared access-subject locks for both users through commit/)
    // #6833 moved the member-group route and syncLegacyAdminProfile into transactions behind the
    // access-graph mutex (lockSharedAccessSubjects: namespace-admission advisory → subject version
    // rows, sorted → users FOR UPDATE; W-01), so the bump comes first by construction there.
    // With an organization its members are asked for again in between: a read that takes no lock.
    const adminUsers = readFileSync(path.join(SRC, 'routes', 'admin-users.ts'), 'utf8')
    expect(adminUsers).toMatch(/await transaction\(async \(client\) => \{\s*const subjects = await lockSharedAccessSubjects\(client, \[userId, adminUserId\]\)\s*requireWritableTarget\(subjects, userId\)\s*await assertPlatformActorAuthority\(client, subjects\.get\(adminUserId\)\)\s*(?:if \(orgId && [^{]*\{(?:(?!await client\.query\(|FOR (?:UPDATE|SHARE)|\n {8}\})[\s\S])*\n {8}\}\s*)?if \(action === 'assign'\) \{\s*await client\.query\(\s*`INSERT INTO platform_member_group_members/)
    expect(adminUsers).not.toMatch(/await query\(\s*`(INSERT INTO|DELETE FROM) platform_member_group_members/)
    // #6938 moved syncLegacyAdminProfile into admin/legacy-admin-profile.ts (still only the caller's
    // runQuery). Its callers: the two member-group/role routes below (transaction + mutex), the two
    // platform role commands and the authorization operation, all on a withAuthorizationInputTransaction
    // client whose R5 step is the mutex (W-01) or, under the operation, its lock-only NOWAIT form.
    const legacyProfile = readFileSync(path.join(SRC, 'admin', 'legacy-admin-profile.ts'), 'utf8')
    const syncLegacy = /export async function syncLegacyAdminProfile\([\s\S]*?\n\}/.exec(legacyProfile)?.[0] ?? ''
    expect(syncLegacy).toMatch(/await runQuery\(\s*`UPDATE users/)
    expect(syncLegacy).not.toMatch(/\bawait (query|transaction|pool\.)/)
    for (const file of ['platform-role-assign-command.ts', 'platform-role-unassign-command.ts']) {
      const command = readFileSync(path.join(SRC, 'admin', file), 'utf8')
      expect(command, file).toMatch(/withAuthorizationInputTransaction\(/)
      expect(command, file).toMatch(/await syncLegacyAdminProfile\(context\.userId, (?:true|false), \(sql, params\) => tx\.query\(sql, params\)\)/)
    }
    expect(readFileSync(path.join(SRC, 'admin', 'authorization-operation-service.ts'), 'utf8')).toMatch(/await syncLegacyAdminProfile\(request\.targetUserId, kind === 'role\.assign', tx\.query\)/)
    const syncCalls = Array.from(adminUsers.matchAll(/await syncLegacyAdminProfile\(userId, (?:true|false), /g)).map((match) => match.index!)
    expect(syncCalls).toHaveLength(2)
    for (const at of syncCalls) {
      const txnAt = adminUsers.lastIndexOf('await transaction(async (client) => {', at)
      const mutexAt = adminUsers.lastIndexOf('await lockSharedAccessSubjects(client, ', at)
      expect(txnAt).toBeGreaterThan(0)
      expect(mutexAt).toBeGreaterThan(txnAt)
    }
    // #6872's legacy users.permissions revoke. #6938 removed the self-locking wrapper: the locked half
    // (revokeLockedLegacyUserPermission) is reached only through the exception writer, inside the
    // contract transaction above (W-01 mutex first), and takes no lock or transaction of its own.
    const legacy = readFileSync(path.join(SRC, 'admin', 'legacy-permission-revoke.ts'), 'utf8')
    expect(legacy).not.toMatch(/lockSharedAccessSubjects|lockUsersForAccessGraphWrite|\btransaction\(|bumpSubjectAuthorizationVersions/)
    expect(legacy.indexOf('`UPDATE users')).toBeGreaterThan(legacy.indexOf('export async function revokeLockedLegacyUserPermission('))
    expect(exceptionWrite).toMatch(/await revokeLockedLegacyUserPermission\(tx, /)
    expect(permissions).toMatch(/action: \{ kind: 'legacy\.revoke', code: permission \}/)
  })

  it('W-03 sheet layer: every route bumps AFTER its meta_sheets row lock and BEFORE any exclusive record lock — the record-permission routes between record-link phases 1–4 (shared) and phase 5, the grant / configuration routes right after assertSheetLiveForUpdate', () => {
    const univer = readFileSync(path.join(SRC, 'routes', 'univer-meta.ts'), 'utf8')
    for (const outcome of ['PutRecordPermissionTxnOutcome', 'DeleteRecordPermissionTxnOutcome']) {
      const start = univer.indexOf(`pool.transaction(async ({ query }): Promise<${outcome}> => {`)
      expect(start).toBeGreaterThan(0)
      const body = univer.slice(start, start + 1600)
      const phasesAt = body.indexOf('await lockRecordLinkAuthorityRowsOnQuery(query, {')
      const bumpAt = body.indexOf('await bumpSheetPermissionVersions(query, [sheetId])')
      const rowAuthAt = body.indexOf('await acquireRecordLinkRowAuthLockOnQuery(query, sheetId, recordId)')
      expect(phasesAt).toBeGreaterThan(0)
      expect(bumpAt).toBeGreaterThan(phasesAt)
      expect(rowAuthAt).toBeGreaterThan(bumpAt)
      // Nothing but the shared phases precedes the bump; nothing exclusive is taken before it
      // (code only — the comments explaining the order name the exclusive locks).
      expect(body.slice(0, bumpAt).replace(/\/\/[^\n]*/g, '')).not.toMatch(/FOR UPDATE|pg_advisory_xact_lock|INSERT INTO|DELETE FROM|UPDATE /)
    }
    // The four sheet-configuration / grant routes bump right after the sheet row lock.
    expect(univer.match(/await assertSheetLiveForUpdate\(query, sheetId\)\s*(?:\/\/[^\n]*\n\s*)?await bumpSheetPermissionVersions\(query, \[sheetId\]\)/g)).toHaveLength(4)
    const spreadsheet = readFileSync(path.join(SRC, 'routes', 'spreadsheet-permissions.ts'), 'utf8')
    expect(spreadsheet.match(/await assertSheetLiveForUpdate\(query, req\.params\.id\)\s*(?:\/\/[^\n]*\n\s*)?await bumpSheetPermissionVersions\(query, \[req\.params\.id\]\)/g)).toHaveLength(2)
  })

  it('W-04 the controlled handover bumps the subject rows BEFORE its table fences and its users FOR UPDATE NOWAIT probe, which precedes the mutex', () => {
    const source = readFileSync(path.join(SRC, 'directory', 'controlled-handover.ts'), 'utf8')
    const lockPair = source.slice(source.indexOf('async function lockPair('), source.indexOf('async function snapshot('))
    // Code only: the comments that explain the order name the locks.
    const code = lockPair.replace(/\/\/[^\n]*/g, '')
    const maintenanceAt = code.indexOf('await lockDirectoryIdentitySources(c, [p.sourceIntegrationId, p.targetIntegrationId])')
    const bumpAt = code.indexOf('await bumpSubjectAuthorizationVersions(c, versionedUserIds)')
    const fenceAt = code.indexOf('IN SHARE MODE NOWAIT')
    const linksHeldAt = code.indexOf('userIds.every((id) => versionedUserIds.includes(id))')
    const probeAt = code.indexOf("'SELECT id FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE NOWAIT'")
    const mutexAt = code.indexOf('await lockUsersForAccessGraphWrite(c, userIds)')
    expect(maintenanceAt).toBeGreaterThan(0)
    expect(bumpAt).toBeGreaterThan(maintenanceAt)
    // The version-row wait runs before any table fence or row lock is held.
    expect(code.slice(0, bumpAt)).not.toMatch(/LOCK TABLE|FOR UPDATE|FOR SHARE/)
    expect(code.match(/bumpSubjectAuthorizationVersions\(/g)).toHaveLength(1)
    expect(fenceAt).toBeGreaterThan(bumpAt)
    // Under the fences: every user the handover goes on to lock has its version row held already.
    expect(linksHeldAt).toBeGreaterThan(fenceAt)
    expect(probeAt).toBeGreaterThan(linksHeldAt)
    expect(mutexAt).toBeGreaterThan(probeAt)
  })

  it('W-05 the deprovision ledger and the evidence-API restore bump the subject row before their own users FOR UPDATE', () => {
    const ledger = readFileSync(path.join(SRC, 'directory', 'deprovision-ledger.ts'), 'utf8')
    const ledgerBumpAt = ledger.indexOf('await bumpSubjectAuthorizationVersions(client, [localUserId])')
    const ledgerLockAt = ledger.indexOf('`SELECT id FROM users WHERE id = $1::text FOR UPDATE`')
    expect(ledgerBumpAt).toBeGreaterThan(0)
    expect(ledgerLockAt).toBeGreaterThan(ledgerBumpAt)
    const evidence = readFileSync(path.join(SRC, 'directory', 'deprovision-evidence-api.ts'), 'utf8')
    const bumpAt = evidence.indexOf('await bumpSubjectAuthorizationVersions(client, [eventOwner])')
    expect(bumpAt).toBeGreaterThan(0)
    const txnStart = evidence.lastIndexOf('transaction(async (client) => {', bumpAt)
    expect(txnStart).toBeGreaterThan(0)
    expect(evidence.slice(txnStart, bumpAt)).not.toMatch(/FOR UPDATE|lockUsersForAccessGraphWrite/)
    const lockAfter = evidence.slice(bumpAt).search(/FROM users\s+WHERE id = \$1::text\s+FOR UPDATE`/)
    expect(lockAfter).toBeGreaterThan(0)
  })

  it('W-06 every namespace admission upsert runs inside an authorization-input command (advisory, then the bump-first mutex); the two user_orgs helpers bump before their first statement', () => {
    const admission = readFileSync(path.join(SRC, 'rbac', 'namespace-admission.ts'), 'utf8')
    // #6938 removed setUserNamespaceAdmission: every admission upsert is writeUserNamespaceAdmission on
    // the client of a withAuthorizationInputTransaction command (R3 admission advisory, then the R5
    // access-graph mutex: subject version rows first, W-01). Pin that set of six caller modules.
    expect(admission).not.toMatch(/export async function setUserNamespaceAdmission\(/)
    const admissionCallers = [
      'admin/admin-user-batch-birth-command.ts', 'admin/admin-user-birth-command.ts', 'admin/authorization-operation-service.ts',
      'admin/platform-namespace-admission-bulk-command.ts', 'admin/platform-namespace-admission-command.ts', 'admin/role-delegation-namespace-admission-command.ts',
    ]
    for (const file of admissionCallers) {
      const source = readFileSync(path.join(SRC, ...file.split('/')), 'utf8')
      expect(source.match(/await writeUserNamespaceAdmission\(/g), file).toHaveLength(1)
      expect(source, file).toMatch(/withAuthorizationInputTransaction\(/)
    }
    const mutex = readFileSync(path.join(SRC, 'directory', 'access-graph-mutex.ts'), 'utf8')
    expect(mutex).toMatch(/export async function lockVisibleUsersForAccessGraphWrite\([^)]*\)[^{]*\{\s*const locked = await lockUsersForAccessGraphWrite\(client, userIds\)/)
    const sync = readFileSync(path.join(SRC, 'directory', 'directory-sync.ts'), 'utf8')
    for (const helper of ['upsertActiveUserOrgMembership', 'deactivateUserOrgMembershipIfNoOtherActiveBinding']) {
      const start = sync.indexOf(`export async function ${helper}(`)
      expect(start).toBeGreaterThan(0)
      const body = sync.slice(start, start + 900)
      const bumpAt = body.indexOf('await bumpSubjectAuthorizationVersions(client, [options.userId])')
      const firstQueryAt = body.indexOf('await client.query(')
      expect(bumpAt).toBeGreaterThan(0)
      expect(firstQueryAt).toBeGreaterThan(bumpAt)
    }
  })

  it('W-07 role delete: the members\' subject bump sits after the namespace-admission locks (#6827) and before the role row DELETE (the cascade)', () => {
    const roles = readFileSync(path.join(SRC, 'routes', 'roles.ts'), 'utf8')
    const start = roles.indexOf("r.delete('/api/roles/:id'")
    const roleDelete = "await client.query('DELETE FROM roles WHERE id=$1', [id])"
    const end = roles.indexOf(roleDelete, start)
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    const body = roles.slice(start, end + roleDelete.length)
    const bumpAt = body.indexOf('await bumpSubjectAuthorizationVersions(client, memberIds)')
    // Since #6971 a protected role's admission locks (the actor's and every member's) are taken by
    // lockRoleCatalogAuthority, through lockSharedAccessSubjects: admission advisories first, then
    // the access-graph mutex (version rows, then users rows). The route body takes none on its own.
    const lockAt = body.lastIndexOf('await lockRoleCatalogAuthority(client, actorId, memberIds)')
    expect(lockAt).toBeGreaterThan(0)
    expect(bumpAt).toBeGreaterThan(lockAt)
    expect(body.indexOf(roleDelete)).toBeGreaterThan(bumpAt)
    expect(body.match(/bumpSubjectAuthorizationVersions\(/g)).toHaveLength(1)
    expect(body).not.toContain('lockNamespaceAdmissionWrites(')
    const helper = roles.slice(roles.indexOf('async function lockRoleCatalogAuthority('), roles.indexOf('async function assertRoleGrantAuthority('))
    expect(helper).toContain('const locked = await lockSharedAccessSubjects(client, [actorId, ...memberIds])')
    const authority = readFileSync(path.join(SRC, 'admin', 'platform-actor-authority.ts'), 'utf8')
    const shared = authority.slice(authority.indexOf('export async function lockSharedAccessSubjects('), authority.indexOf('export async function assertPlatformActorAuthority('))
    const admissionAt = shared.indexOf('await lockNamespaceAdmissionWrites(client, id)')
    expect(admissionAt).toBeGreaterThan(0)
    expect(shared.indexOf('return lockUsersForAccessGraphWrite(client, sorted)')).toBeGreaterThan(admissionAt)
  })
})

describe('F — the field-row writer rule (sheet version row before the first meta_fields row lock; the #6792 follow-up)', () => {
  it('F-01 fieldVisibilityTriggerWouldFire is the trigger\'s own test: the M-05 matrix of the real-DB file, step for step', () => {
    // Same sequence as authz-version-protocol.db.test.ts M-05 (each step's expected trigger delta: 1 = bump).
    const steps: Array<[unknown, unknown, boolean]> = [
      [{ options: [] }, { options: ['a'] }, false],
      [{ options: ['a'] }, { options: ['a'], hidden: false }, false],
      [{ options: ['a'], hidden: false }, { options: ['a'], hidden: true }, true],
      [{ options: ['a'], hidden: true }, { options: ['b'], hidden: true }, false],
      [{ options: ['b'], hidden: true }, { options: ['b'] }, true],
      [{ options: ['b'] }, { visible: false }, true],
      [{ visible: false }, { visible: false, format: 'x' }, false],
      [{ visible: false, format: 'x' }, { visible: true }, true],
    ]
    for (const [stored, next, fires] of steps) expect(fieldVisibilityTriggerWouldFire(stored, next), JSON.stringify([stored, next])).toBe(fires)
  })

  it('F-02 the flags, not the derivation; JSON true / false only; a non-object property has neither flag', () => {
    // already hidden: adding visible:false changes no derivation, and the trigger still fires
    expect(fieldVisibilityTriggerWouldFire({ hidden: true }, { hidden: true, visible: false })).toBe(true)
    // `= 'true'::jsonb` / `= 'false'::jsonb`: a string or a number is neither flag
    expect(fieldVisibilityTriggerWouldFire({ hidden: 'true' }, {})).toBe(false)
    expect(fieldVisibilityTriggerWouldFire({ hidden: 1, visible: 0 }, {})).toBe(false)
    expect(fieldVisibilityTriggerWouldFire({ visible: 'false' }, { visible: null })).toBe(false)
    // `property -> 'hidden'` is NULL for an array, a string, a number or null
    for (const nonObject of [null, undefined, [], ['hidden'], 'x', JSON.stringify({ hidden: true }), 7]) {
      expect(fieldVisibilityTriggerWouldFire(nonObject, {}), JSON.stringify(nonObject)).toBe(false)
      expect(fieldVisibilityTriggerWouldFire(nonObject, { hidden: true }), JSON.stringify(nonObject)).toBe(true)
      expect(fieldVisibilityTriggerWouldFire({ visible: false }, nonObject), JSON.stringify(nonObject)).toBe(true)
    }
  })

  it('F-03 source order: every meta_fields writer that can trip the trigger bumps after its fence and before its first field-row lock', () => {
    // LF-normalized: a Windows checkout is CRLF, CI is LF.
    const readLf = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    const univer = readLf(path.join(SRC, 'routes', 'univer-meta.ts'))
    const at = (source: string, needle: string, from = 0) => {
      const index = source.indexOf(needle, from)
      expect(index, needle).toBeGreaterThan(0)
      return index
    }
    // config-restore, generic branch: the bump precedes the snapshot's FOR NO KEY UPDATE
    const genericBump = at(univer, 'if (configRevertCanTripFieldVisibility(rev)) await bumpSheetPermissionVersions(query, [sheetId])\n        // A field snapshot')
    expect(at(univer, 'await loadEntityConfigSnapshot(query, rev, { lockField: true })', genericBump)).toBeGreaterThan(genericBump)
    // config-restore, lossy-retype branch: the bump precedes the FOR UPDATE field read (and therefore its cell locks)
    const lossyRead = at(univer, 'const fieldRow = await loadLossyRetypeFieldRow(query, rev.entity_id, true)')
    const lossyBump = univer.lastIndexOf('if (configRevertCanTripFieldVisibility(rev)) await bumpSheetPermissionVersions(query, [sheetId])', lossyRead)
    expect(lossyBump).toBeGreaterThan(univer.lastIndexOf('await fenceWriterEntry(query, sheetId)', lossyRead))
    expect(univer.match(/if \(configRevertCanTripFieldVisibility\(rev\)\) await bumpSheetPermissionVersions\(query, \[sheetId\]\)/g)).toHaveLength(2)
    // PATCH /fields: the conditional bump precedes the sibling shift and the late locked re-read, and goes BEHIND the
    // sheet row (a conversion to autoNumber inserts an FK child of meta_sheets after it: verifier r1 F1, the twin)
    const patchBump = at(univer, 'if (fieldVisibilityTriggerWouldFire(validated.property, nextProperty)) await bumpSheetPermissionVersionBehindSheetRow(query, sheetId)')
    expect(at(univer, 'UPDATE meta_fields SET "order" = "order" + 1', patchBump)).toBeGreaterThan(patchBump)
    expect(at(univer, 'await query(PATCH_FIELD_LOCKED_REREAD_SQL, [fieldId])', patchBump)).toBeGreaterThan(patchBump)
    expect(at(univer, 'await backfillAutoNumberField(query, sheetId, fieldId, nextProperty, { overwrite: true })', patchBump)).toBeGreaterThan(patchBump)
    expect(univer.lastIndexOf('await fenceWriterEntry(query, preflightSheetId)', patchBump)).toBeGreaterThan(0)
    expect(univer.match(/fieldVisibilityTriggerWouldFire\(/g)).toHaveLength(1)
    // the plugin property port (no FK child insert after its bump: the plain bump) and an overwriting ensureFields
    // (its INSERT of a new field takes FOR KEY SHARE on the sheet row: the bump goes behind the sheet row, verifier r1 F1)
    const provisioning = readLf(path.join(SRC, 'multitable', 'provisioning.ts'))
    const portBump = at(provisioning, 'await bumpSheetPermissionVersions(input.query, [sheetId])\n  const existing = await input.query(PATCH_OBJECT_FIELD_PROPERTY_READ_SQL')
    expect(provisioning.lastIndexOf('await fenceWriterEntry(input.query, sheetId)', portBump)).toBeGreaterThan(0)
    const ensureBump = at(provisioning, "if (fields.length > 0 && (overwriteMode === 'overwrite' || overwriteMode === 'observe')) {\n    await bumpSheetPermissionVersionBehindSheetRow(input.query, input.sheetId)\n  }")
    expect(at(provisioning, 'for (const [index, field] of fields.entries()) {', ensureBump)).toBeGreaterThan(ensureBump)
    expect(provisioning.lastIndexOf('if (fields.length > 0) await fenceWriterEntry(input.query, input.sheetId)', ensureBump)).toBeGreaterThan(0)
    // the field retype convert and its undo (verifier r1 F2): the plain bump after the fence and the in-transaction gate,
    // before each function's first row lock — the field row FOR UPDATE (convert), the job row FOR UPDATE (undo)
    const convert = readLf(path.join(SRC, 'multitable', 'field-retype-convert-execute.ts'))
    const convertBumps = Array.from(convert.matchAll(/await bumpSheetPermissionVersions\(query, \[sheetId\]\)/g)).map((match) => match.index!)
    expect(convertBumps).toHaveLength(2)
    const executeAt = at(convert, 'export async function executeFieldRetypeConvert(')
    const undoAt = at(convert, 'export async function undoFieldRetypeConvert(')
    for (const [label, start, bump, firstLock] of [
      ['execute', executeAt, convertBumps[0]!, at(convert, `'SELECT id, sheet_id, name, type, property, "order" FROM meta_fields WHERE id = $1 FOR UPDATE'`, executeAt)],
      ['undo', undoAt, convertBumps[1]!, at(convert, 'FROM meta_field_retype_conversions\n      WHERE convert_revision_id = $1::uuid AND field_id = $2 AND sheet_id = $3\n      FOR UPDATE', undoAt)],
    ] as const) {
      expect([label, bump > at(convert, 'await enterFence(query, sheetId)', start)]).toEqual([label, true])
      expect([label, bump > at(convert, 'if (gate) return { ok: false, gate }', start)]).toEqual([label, true])
      expect([label, bump < firstLock]).toEqual([label, true])
      expect([label, convert.slice(start, bump).includes('FOR UPDATE\'') || /FOR UPDATE`/.test(convert.slice(start, bump))]).toEqual([label, false])
    }
    expect(convertBumps[0]!).toBeLessThan(undoAt)
    expect(convertBumps[1]!).toBeGreaterThan(undoAt)
  })
})

describe('D — the live-authority drift guard', () => {
  it('D-01 the helper issues the live-authority reads in the order automation-live-authority.ts locks them (statement text normalized)', async () => {
    const source = readFileSync(path.join(SRC, 'integration', 'automation-live-authority.ts'), 'utf8')
    const liveStatements = Array.from(source.matchAll(/`([^`]*FOR SHARE)`/g)).map((match) => collapse(match[1]!))
    expect(liveStatements).toHaveLength(LIVE_AUTHORITY_LOCK_ORDER.length)
    expect(liveStatements.map((sql) => /FROM (\w+)/.exec(sql)?.[1])).toEqual([...LIVE_AUTHORITY_LOCK_ORDER])
    const trx = createTrx()
    await lockAuthorizationVersionsForAdmission(trx, INPUT)
    const helperStatements = trx.calls
      .map(({ sql }) => sql)
      .filter((sql) => LIVE_AUTHORITY_LOCK_ORDER.some((table) => new RegExp(`FROM ${table}\\s`).test(sql)))
    expect(helperStatements).toEqual(liveStatements)
    expect(source).toContain('Lock order: user_roles -> role_permissions -> user_permissions -> users -> user_orgs')
  })
})

describe('C — the census', () => {
  const CENSUS_ROOTS = ['plugins', 'packages/core-backend/plugins'] as const
  const DML = new RegExp(
    `(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM|TRUNCATE(\\s+TABLE)?)\\s+"?(public\\.)?(${COVERED.join('|')})\\b`,
    'i',
  )
  const walk = (dir: string, files: string[]) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === '.git' || name === '__tests__') continue
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) walk(full, files)
      else if (/\.(ts|cts|mts|cjs|mjs|js|sql)$/.test(name) && !/\.(test|spec)\./.test(name)) files.push(full)
    }
    return files
  }
  /** Code only: block comments, `//` lines and SQL `--` lines are prose (a docblock may quote a statement). */
  const codeOf = (file: string) => readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*--.*$/gm, '')

  it('C-01 the DML regex catches the writer shapes and leaves reads alone', () => {
    for (const writer of [
      'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)',
      'UPDATE users SET is_active = false WHERE id = $1',
      'DELETE FROM\n  platform_member_group_members WHERE user_id = $1',
      'TRUNCATE TABLE record_permissions',
      'insert into "field_permissions" (sheet_id) values ($1)',
      'UPDATE public.meta_sheets SET deleted_at = now()',
    ]) expect(DML.test(writer), writer).toBe(true)
    for (const reader of [
      'SELECT user_id FROM platform_member_group_members WHERE group_id = $1',
      'LEFT JOIN user_orgs uo ON uo.user_id = u.id',
      'SELECT * FROM users_view',
      'UPDATE users_audit SET x = 1',
    ]) expect(DML.test(reader), reader).toBe(false)
  })

  it('C-02 no in-tree plugin root writes a covered table through its raw database handle (the triggers would cover it; the census says there is none to cover)', () => {
    const writers: string[] = []
    for (const root of CENSUS_ROOTS) {
      const files = walk(path.join(ROOT, root), [])
      expect(files.length, `${root} walk found files`).toBeGreaterThan(0)
      for (const file of files) {
        if (DML.test(codeOf(file))) writers.push(path.relative(ROOT, file).replace(/\\/g, '/'))
      }
    }
    expect(writers).toEqual([])
  })

  it('C-02a cleanup requires an active D21 trigger set and origin session before the host writes shared grants', async () => {
    const { prepareProjectDeleteSheetWrites } = await import('../../src/services/stock-preparation-project-delete-sheet-writes')
    const selected = new Map([['shared', { recordIds: ['mine'] }]])
    for (const fault of ['replica', 'disabled', 'foreign', 'none']) {
      const calls: Array<{ statement: string; args?: unknown[] }> = []
      const tx = { async query(statement: string, args?: unknown[]) {
        calls.push({ statement, args })
        if (statement.startsWith('SELECT DISTINCT sheet_id')) return [{ sheet_id: 'shared' }]
        if (statement.includes("current_setting('session_replication_role')")) return [{ origin: fault !== 'replica' }]
        if (statement === AUTHORIZATION_VERSION_TRIGGER_POSTURE_SQL) return fault === 'disabled' ? [] : AUTHORIZATION_VERSION_TRIGGERS.map(t =>
          ({ enabled: 'O', trigger_name: t.trigger, table_name: t.table, function_name: t.fn }))
        if (statement.includes('FOR KEY SHARE')) return fault === 'foreign' ? [] : [{ id: 'shared' }]
        if (statement === SHEET_PERMISSION_VERSIONS_BUMP_SQL) return []
        if (statement.startsWith('DELETE FROM public.record_permissions ')) return [{ n: 1 }]
        throw new Error('unexpected statement')
      } }
      const prepare = prepareProjectDeleteSheetWrites(tx, 'tenant', 'project', { selected, dedicatedSheetId: null })
      if (fault !== 'none') {
        await expect(prepare).rejects.toMatchObject({ code: 'STOCK_PREPARATION_PROJECT_DELETE_' + (fault === 'foreign' ? 'AMBIGUOUS' : 'UNAVAILABLE') })
        expect(calls.some(c => c.statement === SHEET_PERMISSION_VERSIONS_BUMP_SQL || c.statement.startsWith('DELETE FROM'))).toBe(false)
        continue
      }
      const actions = await prepare
      expect(await actions.deleteDependency('record_permissions')).toBe(1)
      expect(calls.slice(-3).map(call => call.args?.[0])).toEqual(['shared', ['shared'], null])
      expect(calls.at(-1)?.args).toEqual([null, ['shared'], ['mine']])
      await expect(actions.deleteDedicatedSheet()).rejects.toMatchObject({ status: 409 })
      // Runtime callers include JS plugins. Reject a string outside the compile-time enum.
      await expect(actions.deleteDependency('users' as 'record_permissions')).rejects.toMatchObject({ status: 409 })
    }
  })

  it('C-03 only the migration and the protocol module write the two version tables (one-writer census over core-backend/src and the plugin roots)', () => {
    // Literal table names, the module's `${…_TABLE}` placeholders, and the migration's identifier() form.
    const VERSION_DML = /(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+"?(public\.)?((sheet_permission_versions|subject_authorization_versions)\b|\$\{(SHEET_PERMISSION_VERSIONS_TABLE|SUBJECT_AUTHORIZATION_VERSIONS_TABLE)\})|\$\{sql\.raw\(identifier\(table\)\)\}/i
    const writers: string[] = []
    for (const root of ['packages/core-backend/src', ...CENSUS_ROOTS]) {
      for (const file of walk(path.join(ROOT, root), [])) {
        if (VERSION_DML.test(codeOf(file))) writers.push(path.relative(ROOT, file).replace(/\\/g, '/'))
      }
    }
    expect(writers.sort()).toEqual([
      `packages/core-backend/src/db/migrations/${MIGRATION}.ts`,
      'packages/core-backend/src/multitable/authz-version-protocol.ts',
    ])
  })
})

describe('R — the hard-condition registry', () => {
  it('R-01 names the project registry (check 1), the request cache (checks 2-4), the replica / TRUNCATE window and the not-installed posture; it is frozen data', () => {
    expect(Object.isFrozen(AUTHORIZATION_PROTOCOL_GAPS)).toBe(true)
    expect(AUTHORIZATION_PROTOCOL_GAPS.map((gap) => gap.id)).toEqual([
      'stock-prep-project-registry',
      'request-cache-admin-and-codes',
      'session-replication-role-replica',
      'triggers-not-installed',
      'field-property-jsonb-string-encoding',
    ])
    for (const gap of AUTHORIZATION_PROTOCOL_GAPS) {
      expect(Object.isFrozen(gap)).toBe(true)
      expect(gap.handling.length).toBeGreaterThan(20)
      expect(gap.input.length).toBeGreaterThan(20)
      // Values-free: locations, never hosts, credentials or ids.
      expect(gap.input + gap.handling).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|password|appKey|authorityCode/i)
    }
    expect(authorizationProtocolGapsFor([1]).map((gap) => gap.id)).toEqual(['stock-prep-project-registry'])
    expect(authorizationProtocolGapsFor([3]).map((gap) => gap.id)).toEqual(['request-cache-admin-and-codes', 'session-replication-role-replica', 'triggers-not-installed', 'field-property-jsonb-string-encoding'])
    expect(authorizationProtocolGapsFor([4]).map((gap) => gap.id)).toEqual(['request-cache-admin-and-codes', 'session-replication-role-replica', 'triggers-not-installed'])
    expect(authorizationProtocolGapsFor([]).map((gap) => gap.id)).toEqual([])
    expect(AUTHORIZATION_PROTOCOL_GAPS.find((gap) => gap.id === 'request-cache-admin-and-codes')?.kind).toBe('forbidden-input')
  })

  it('R-02 the legacy jsonb-STRING property encoding is listed while the trigger and the readers disagree on it (verifier r1 F4; the real-DB premise is M-10 in authz-version-protocol.db.test.ts)', () => {
    const gap = AUTHORIZATION_PROTOCOL_GAPS.find((entry) => entry.id === 'field-property-jsonb-string-encoding')
    expect(gap).toBeDefined()
    expect(gap!.checks).toEqual([3])
    expect(gap!.kind).toBe('bypass-window')
    // the premise, at unit level: the trigger's own test reads no flag from a string-encoded property …
    const hiddenAsString = JSON.stringify({ hidden: true })
    expect(fieldVisibilityTriggerWouldFire({}, hiddenAsString)).toBe(false)
    expect(fieldVisibilityTriggerWouldFire(JSON.stringify({}), hiddenAsString)).toBe(false)
    // … while the readers' derivation parses it (normalizeJson → hidden)
    expect(isFieldPermissionHidden({ property: normalizeJson(hiddenAsString) })).toBe(true)
    expect(isFieldPermissionHidden({ property: normalizeJson({}) })).toBe(false)
    // the handling names the operational rule and the closing normalization, values-free
    expect(gap!.handling).toMatch(/raw SQL writes meta_fields\.property as a JSON object/)
    expect(gap!.handling).toMatch(/normalization/)
    expect(gap!.input).toMatch(/property -> 'hidden' is NULL for a string/)
  })
})

describe('X — CI wiring of the real-DB half', () => {
  it('X-01 the whole file runs once in the approval real-DB step, is excluded from the no-DB runner, exists, and is pinned by the parallel contract', () => {
    const workflow = yaml.load(readFileSync(path.join(ROOT, '.github/workflows/plugin-tests.yml'), 'utf8')) as Parameters<typeof requiredSuiteJob>[0]
    const step = requiredSuiteJob(workflow, 'approval-db').steps.find((entry: { id?: string }) => entry.id === 'approval-real-db-integration') as
      { id?: string; if?: string; env?: Record<string, string>; run?: string; 'continue-on-error'?: unknown } | undefined
    expect(step?.if).toBe("matrix.node-version == '20.x'")
    expect(step?.env?.EXPECT_DB).toBe('1')
    expect(step?.['continue-on-error']).toBeUndefined()
    const command = (step?.run ?? '').replace(/\\\r?\n/g, ' ')
    expect(command).toMatch(/vitest --config vitest\.integration\.config\.ts run /)
    expect(command.split(/\s+/).filter((token) => token === DB_SPEC)).toHaveLength(1)
    const config = ts.createSourceFile('vitest.config.ts', readFileSync(path.join(BACKEND, 'vitest.config.ts'), 'utf8'), ts.ScriptTarget.Latest, true)
    let excluded = false
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText(config) === 'exclude' && ts.isArrayLiteralExpression(node.initializer)) {
        excluded ||= node.initializer.elements.some((entry) => ts.isStringLiteral(entry) && entry.text === DB_SPEC)
      }
      ts.forEachChild(node, visit)
    }
    visit(config)
    expect(excluded).toBe(true)
    expect(existsSync(path.join(BACKEND, DB_SPEC))).toBe(true)
    const contract = readFileSync(path.join(ROOT, 'scripts/ops/plugin-tests-parallel-contract.test.mjs'), 'utf8')
    expect(contract.match(/authz-version-protocol\.db\.test\.ts/g)?.length ?? 0).toBeGreaterThanOrEqual(3)
    // The contract strips this exact line (two spaces, the path, a backslash, a newline) from the parsed
    // step; a literal 'backslash n' never matches and the contracts lane fails on Linux only.
    expect(contract).toContain("const authzVersionAddition = '  tests/integration/authz-version-protocol.db.test.ts \\\\\\n'")
  })
})
