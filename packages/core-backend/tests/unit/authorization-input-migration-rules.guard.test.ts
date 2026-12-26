/**
 * The judgment of migration statements that touch the privilege-classifier inputs, case by case.
 *
 * Every case is a virtual migration checked by the same function as the real traversal, and pins
 * the kind of each verdict (`raising` or `unreadable`), not only that the migration is refused.
 * Green controls pin that the rules leave the repository's usual forms acceptable. Unless a case
 * says otherwise the file is a new migration and carries the compliant lock block.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS,
  AUTHORIZATION_INPUT_MIGRATION_HELPER_MODULE,
  AUTHORIZATION_INPUT_MIGRATION_HELPERS,
  AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS,
  AUTHORIZATION_INPUT_MIGRATION_PARENT_KEY_COLUMNS,
  AUTHORIZATION_INPUT_MIGRATION_SENSITIVE_COLUMNS,
  AUTHORIZATION_INPUT_MIGRATION_TABLE_RULES,
} from '../../src/rbac/authorization-input-writers'
import type { AuthorizationInputDynamicExemption } from '../../src/rbac/authorization-input-writers'
import { helperMapProblems, judgeInputWrite, judgeMigrationInputWrites, splitStatements } from '../helpers/authorization-input-migration-judge'
import type { MigrationJudgment } from '../helpers/authorization-input-migration-judge'
import {
  AUTHORIZATION_INPUT_PINNED_STATEMENT_SETS,
  checkNewMigration,
  closureProblems,
  COMPLIANT_LOCK_BLOCK,
  D21_AUTHORIZATION_VERSION_MIGRATION,
  D21_AUTHORIZATION_VERSION_MIGRATION_SHA256,
  D21_PINNED_TRIGGER_STATEMENTS,
  HANDOFF_RECIPIENT_PREDICATE_STATEMENT,
  HOME_ORG_GRANTS_PREDICATE_STATEMENT,
  DELEGATION_ACTIVATION_SCHEMA_MIGRATION,
  digestOfFiles,
  historicalMigrationFiles,
  isNewMigration,
  migrationSourceDigest,
  pinnedStatementsSetAside,
} from '../helpers/authorization-input-migration-rules'
import type { PinnedStatementSet } from '../helpers/authorization-input-migration-rules'
import { blankSqlComments, CASCADE_PARENT_TABLES, INPUT_TABLES } from '../helpers/authorization-input-scan'

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')
const MIG = 'packages/core-backend/src/db/migrations'
const NEW_TS = `${MIG}/zzzz20270101000000_case.ts`
const NEW_SQL = 'packages/core-backend/migrations/999_case.sql'

const up = (...lines: string[]) => `import { sql } from 'kysely'\nexport async function up(db) {\n${lines.join('\n')}\n}`
/** One statement issued as a plain string literal. */
const q = (statement: string) => `await db.query(${JSON.stringify(statement)})`
const LOCK = q(COMPLIANT_LOCK_BLOCK)
const locked = (...statements: string[]) => up(LOCK, ...statements.map(q))
const unlocked = (...statements: string[]) => up(...statements.map(q))
/** A source with the lock block and raw lines of TypeScript. */
const lockedCode = (...lines: string[]) => up(LOCK, ...lines)

const check = (source: string, file = NEW_TS, isNew = true) => checkNewMigration(file, source, isNew)
const verdicts = (source: string, file = NEW_TS, isNew = true) => check(source, file, isNew).verdicts.map((line) => line.verdict)
const INSERT_RP = 'INSERT INTO role_permissions (role_id, permission_code)'

describe('rule tables', () => {
  it('every input table has a table rule and a sensitive-column entry; judged columns and parent keys name known tables', () => {
    expect(Object.keys(AUTHORIZATION_INPUT_MIGRATION_TABLE_RULES).sort()).toEqual([...INPUT_TABLES].sort())
    expect(Object.keys(AUTHORIZATION_INPUT_MIGRATION_SENSITIVE_COLUMNS).sort()).toEqual([...INPUT_TABLES].sort())
    for (const table of Object.keys(AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS)) expect(INPUT_TABLES).toContain(table)
    expect(Object.keys(AUTHORIZATION_INPUT_MIGRATION_PARENT_KEY_COLUMNS).sort()).toEqual([...CASCADE_PARENT_TABLES].sort())
    // Every table judged by column has a judged column, and the three tables that can carry a code or a role are judged by column.
    const byColumn = Object.entries(AUTHORIZATION_INPUT_MIGRATION_TABLE_RULES).filter(([, rules]) => Object.values(rules).includes('by_column')).map(([table]) => table).sort()
    expect(byColumn).toEqual(['role_permissions', 'user_permissions', 'users'])
    expect(Object.keys(AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS).sort()).toEqual(byColumn)
    expect(AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS.users).toEqual({ role: 'role_id', is_admin: 'false_only', permissions: 'permission_array', id: 'never_in_set' })
    expect(AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS.role_permissions).toEqual({ permission_code: 'permission_code', role_id: 'never_in_set' })
    expect(AUTHORIZATION_INPUT_MIGRATION_JUDGED_COLUMNS.user_permissions).toEqual({ permission_code: 'permission_code', user_id: 'never_in_set' })
    // Memberships are not written by a migration, whichever the verb.
    expect(AUTHORIZATION_INPUT_MIGRATION_TABLE_RULES.user_roles).toEqual({ INSERT: 'forbidden', UPDATE: 'forbidden', DELETE: 'forbidden', TRUNCATE: 'forbidden', MERGE: 'forbidden', COPY: 'forbidden' })
  })

  it('a table and verb without a rule is unreadable', () => {
    expect(judgeInputWrite('users', 'VACUUM', [])).toMatchObject({ verdict: 'unreadable' })
    expect(judgeInputWrite('role_permissions', 'MERGE', [])).toMatchObject({ verdict: 'unreadable' })
    expect(judgeInputWrite('not_an_input', 'INSERT', [])).toMatchObject({ verdict: 'unreadable' })
    expect(judgeInputWrite('user_namespace_admissions', 'INSERT', [])).toMatchObject({ verdict: 'safe' })
  })
})

describe('historical migration files', () => {
  const HISTORICAL_COUNT = 481
  const HISTORICAL_DIGEST = '7945fcbbe66fed4aff9acd0689ade6217148dc276b75f6e3f555967c82c717b4'

  it('the set of historical migration files is pinned by count and digest', () => {
    const historical = historicalMigrationFiles()
    expect(historical).toHaveLength(HISTORICAL_COUNT)
    expect(digestOfFiles(historical)).toBe(HISTORICAL_DIGEST)
    expect([...historical].sort()).toEqual([...historical])
    expect(new Set(historical).size).toBe(historical.length)
    // The set only names files of the two migration streams; a migration added later is outside it.
    for (const file of historical) expect(file.startsWith(`${MIG}/`) || file.startsWith('packages/core-backend/migrations/'), file).toBe(true)
    expect(fs.existsSync(path.join(REPO_ROOT, historical[0]))).toBe(true)
  })

  it('the statement-kind rules apply to a file outside the set, whatever its timestamp, and not to a file inside it', () => {
    const body = unlocked("ALTER TABLE users ALTER COLUMN role SET DEFAULT 'admin'")
    const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!
    expect(isNewMigration(historical)).toBe(false)
    expect(checkNewMigration(historical, body).problems).toEqual([])
    const backdated = `${MIG}/zzzz20200101000000_backdated.ts`
    expect(isNewMigration(backdated)).toBe(true)
    expect(checkNewMigration(backdated, body).verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
    expect(isNewMigration(NEW_TS)).toBe(true)
    expect(digestOfFiles([...historicalMigrationFiles(), NEW_TS])).not.toBe(HISTORICAL_DIGEST)
  })
})

describe('role provenance down migration lock', () => {
  it('accepts only the exact fixed membership table access-exclusive lock', () => {
    expect(check(locked('LOCK TABLE user_roles IN ACCESS EXCLUSIVE MODE')).problems).toEqual([])
    expect(check(locked('LOCK TABLE user_roles IN SHARE MODE')).problems).toContain('unreadable LOCK: statement kind is not on the safe list')
    expect(check(locked('LOCK TABLE users IN ACCESS EXCLUSIVE MODE')).problems).toContain('unreadable LOCK: statement kind is not on the safe list')
    expect(check(locked('LOCK TABLE user_roles, users IN ACCESS EXCLUSIVE MODE')).problems).toContain('unreadable LOCK: statement kind is not on the safe list')
  })
})

describe('delegation activation schema migration', () => {
  const file = DELEGATION_ACTIVATION_SCHEMA_MIGRATION
  const readMigration = () => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')

  it('accepts only the reviewed path and normalized bytes', () => {
    const source = readMigration().replace(/\r\n/g, '\n')
    expect(check(source, file)).toMatchObject({ problems: [], inputWrites: 0 })
    expect(check(source.replace(/\n/g, '\r\n'), file).problems).toEqual([])
    expect(check(source, NEW_TS).problems).toContain('unreadable CREATE TABLE: creates an input table')
  })

  it('rejects removing the rollback guard, moving the audit boundary, or inserting state', () => {
    const source = readMigration()
    for (const mutant of [
      source.replace("  if (result.rows[0]?.present !== false) throw new Error('DELEGATED_SCOPE_ACTIVATION_STATE_PRESENT')", ''),
      source.replace('IN ACCESS EXCLUSIVE MODE', 'IN SHARE MODE'),
      source.replace('PRIMARY KEY (admin_user_id, namespace)', 'PRIMARY KEY (admin_user_id)'),
      source.replace('  `.execute(db)', '  `.execute(db)\n  await sql`INSERT INTO delegated_role_admin_activation (admin_user_id, namespace, enabled, revision) VALUES (\'u\', \'x\', TRUE, gen_random_uuid())`.execute(db)'),
    ]) {
      expect(mutant).not.toBe(source)
      expect(check(mutant, file).problems).toContain('delegation activation schema differs from reviewed migration')
    }
  })
})

describe('writes judged by table, form and operand', () => {
  const raising: Array<[string, string, string]> = [
    ['a raising code in a VALUES tuple', locked(`${INSERT_RP} VALUES ('viewer', 'users:write')`), 'grants class-raising code users:write'],
    ['a raising code folded into the catalogue form', lockedCode("const ROLE_ID = 'viewer'", "const PERMISSION_CODE = 'users:write'", 'await sql`' + INSERT_RP + ' SELECT ${ROLE_ID}, p.code FROM permissions p WHERE p.code = ${PERMISSION_CODE} ON CONFLICT DO NOTHING`.execute(db)'), 'grants class-raising code users:write'],
    ['a raising code in the last of thirty-one tuples', locked(`${INSERT_RP} VALUES ${Array.from({ length: 30 }, (_, i) => `('viewer', 'docs:read${i}')`).join(', ')}, ('viewer', 'users:write')`), 'grants class-raising code users:write'],
    ['a raising role folded into an UPDATE', lockedCode("const ADMIN_ROLE = 'admin'", 'await sql`UPDATE users SET role = ${ADMIN_ROLE} WHERE id = ${1}`.execute(db)'), 'assigns class-raising role admin'],
    ['a raising direct grant', locked("INSERT INTO user_permissions (user_id, permission_code) VALUES ('u', 'users:write')"), 'grants class-raising code users:write'],
    ['a delegated administration scope', locked("INSERT INTO delegated_role_admin_scopes (admin_user_id, namespace) VALUES ('u', 'crm')"), 'writes delegated_role_admin_scopes'],
    ['a delegated member-group scope update', locked("UPDATE delegated_role_admin_member_groups SET group_id = 'g'"), 'writes delegated_role_admin_member_groups'],
    ['the folded code is reported, not the role id', lockedCode("const CODE = 'docs:admin'", 'await sql`' + INSERT_RP + " SELECT 'admin', p.code FROM permissions p WHERE p.code = ${CODE}`.execute(db)"), 'grants class-raising code docs:admin'],
    ['an admin-level code for an ordinary role', locked(`${INSERT_RP} VALUES ('editor', 'docs:admin')`), 'grants class-raising code docs:admin'],
    ['a raising code in the legacy code array', locked(`UPDATE users SET permissions = '["users:write"]'::jsonb`), 'grants class-raising code users:write'],
    ['a raising code array at birth', locked(`INSERT INTO users (id, email, role, is_admin, permissions) VALUES ('u1', 'a@b', 'user', FALSE, '["users:write"]')`), 'grants class-raising code users:write'],
    ['a raising role at birth', locked("INSERT INTO users (id, email, role, is_admin, permissions) VALUES ('u1', 'a@b', 'admin', FALSE, '[]')"), 'assigns class-raising role admin'],
    ['is_admin set to true', locked("UPDATE users SET is_admin = TRUE WHERE id = 'u'"), 'sets is_admin'],
    ['a raising code moved in by UPDATE', locked("UPDATE role_permissions SET permission_code = 'users:write' WHERE role_id = 'viewer'"), 'grants class-raising code users:write'],
    ['a write inside a block body is judged past the semicolons of the body', locked(`DO $$ BEGIN PERFORM 1; ${INSERT_RP} VALUES ('viewer', 'users:write'); END $$`), 'grants class-raising code users:write'],
    ['a write inside a block body with a tagged dollar quote, judged past the semicolons of the body', locked(`DO $body$ BEGIN PERFORM 1; ${INSERT_RP} VALUES ('viewer', 'users:write'); END $body$`), 'grants class-raising code users:write'],
    ['a positional parameter is not a dollar quote', locked(`${INSERT_RP} VALUES ($1, 'users:write'), ($2, 'docs:read')`), 'grants class-raising code users:write'],
    ['a comment between the verb and the table', locked(`INSERT INTO /* c */ role_permissions (role_id, permission_code) VALUES ('viewer', 'users:write')`), 'grants class-raising code users:write'],
    ['a schema-qualified target with spaces around the dot', locked("INSERT INTO public . role_permissions (role_id, permission_code) VALUES ('viewer', 'users:write')"), 'grants class-raising code users:write'],
    ['a double-quoted target', locked(`INSERT INTO "role_permissions" (role_id, permission_code) VALUES ('viewer', 'users:write')`), 'grants class-raising code users:write'],
    ['an upper-case target', locked("INSERT INTO ROLE_PERMISSIONS (ROLE_ID, PERMISSION_CODE) VALUES ('viewer', 'users:write')"), 'grants class-raising code users:write'],
    ['a literal statement run by EXECUTE inside a block', locked(`DO $$ BEGIN EXECUTE 'INSERT INTO role_permissions (role_id, permission_code) VALUES (''viewer'', ''users:write'')'; END $$`), 'grants class-raising code users:write'],
  ]
  for (const [name, source, problem] of raising) {
    it(`${name} is raising`, () => {
      const result = check(source)
      expect(result.verdicts.map((line) => line.verdict)).toEqual(['raising'])
      expect(result.problems).toEqual([problem])
    })
  }

  const unreadable: Array<[string, string, number?]> = [
    ['a loop variable as the code', lockedCode('for (const permissionCode of codes) {', 'await sql`' + INSERT_RP + " VALUES ('viewer', ${permissionCode})`.execute(db)", '}')],
    ['every catalogue code granted without a predicate', locked(`${INSERT_RP} SELECT 'viewer', code FROM permissions`)],
    ['a query-builder insert', lockedCode("await db.insertInto('role_permissions').values({ role_id: 'viewer', permission_code: 'docs:read' }).execute()")],
    ['a code moved to another role', locked("UPDATE role_permissions SET role_id = 'viewer' WHERE permission_code = 'docs:read'")],
    ['a direct grant moved to another user', locked("UPDATE user_permissions SET user_id = 'u2' WHERE user_id = 'u1'")],
    ['an insert without a column list', locked("INSERT INTO role_permissions VALUES ('viewer', 'docs:read')")],
    ['an insert of default values', locked('INSERT INTO role_permissions DEFAULT VALUES')],
    ['MERGE', locked('MERGE INTO role_permissions rp USING staging s ON (rp.role_id = s.role_id) WHEN NOT MATCHED THEN INSERT VALUES (s.role_id, s.code)')],
    ['COPY', locked('COPY role_permissions (role_id, permission_code) FROM STDIN')],
    ['an upsert action that assigns the code', locked(`${INSERT_RP} VALUES ('viewer', 'docs:read') ON CONFLICT (role_id, permission_code) DO UPDATE SET permission_code = EXCLUDED.permission_code`)],
    ['variables as operands inside a block', locked(`DO $$ DECLARE r text; c text; BEGIN ${INSERT_RP} VALUES (r, c); END $$`)],
    ['a literal in the code position of the catalogue form', locked(`${INSERT_RP} SELECT 'viewer', 'users:write' FROM permissions p WHERE p.code = 'docs:read'`)],
    ['a second predicate joined by OR', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions p WHERE p.code = 'docs:read' OR p.code LIKE 'users:%'`)],
    ['a second predicate that is always true', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions p WHERE p.code = 'docs:read' OR TRUE`)],
    ['a second predicate joined by AND', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions p WHERE p.code IN ('docs:read') AND p.code <> 'x'`)],
    ['a UNION after the tuples', locked(`${INSERT_RP} VALUES ('viewer', 'docs:read') UNION SELECT 'viewer', 'users:write'`)],
    ['a UNION after the catalogue form', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions p WHERE p.code IN ('docs:read') UNION SELECT 'viewer', 'users:write'`)],
    ['a join in the catalogue form', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions p JOIN other o ON TRUE WHERE p.code = 'docs:read'`)],
    ['a tuple assignment that names judged columns', locked("UPDATE users SET (role, is_admin) = ('admin', true)")],
    ['an escape-string literal', locked(`${INSERT_RP} VALUES ('viewer', E'users:write')`)],
    ['a unicode-escape literal', locked(`${INSERT_RP} VALUES ('viewer', U&'users\\003Awrite')`)],
    ['a dollar-quoted literal', locked(`${INSERT_RP} VALUES ('viewer', $$users:write$$)`)],
    ['a cast with a length', locked(`${INSERT_RP} VALUES ('viewer', 'users:writeX'::varchar(11))`)],
    ['a CAST expression', locked(`${INSERT_RP} VALUES ('viewer', CAST('docs:read' AS text))`)],
    ['two literals continued across a line', locked(`${INSERT_RP} VALUES ('viewer', 'users:'\n'write')`)],
    ['a literal with a backslash', locked(`${INSERT_RP} VALUES ('viewer', 'docs\\\\:read')`)],
    ['a code array with a JSON escape', locked(`UPDATE users SET permissions = '["\\\\u0075sers:write"]'`)],
    ['a nested code array', locked(`UPDATE users SET permissions = '[["users:write"]]'`)],
    ['a JSON object', locked(`UPDATE users SET permissions = '{"a":1}'`)],
    ['an ARRAY constructor', locked("UPDATE users SET permissions = ARRAY['users:write']")],
    ['a birth that leaves the judged columns to their defaults', locked("INSERT INTO users (id, email) VALUES ('u1', 'a@b')")],
    ['a destructuring default', lockedCode("const { CODE = 'docs:read' } = cfg", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODE})`.execute(db)")],
    ['a comma expression', lockedCode("const CODE = ('users:write', 'docs:read')", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODE})`.execute(db)")],
    ['a property access', lockedCode("const CODES = { read: 'docs:read' }", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODES.read})`.execute(db)")],
    ['a positional parameter', locked(`${INSERT_RP} VALUES ('viewer', $1)`)],
    ['DEFAULT', locked(`${INSERT_RP} VALUES ('viewer', DEFAULT)`)],
    ['NULL', locked(`${INSERT_RP} VALUES ('viewer', NULL)`)],
    ['a function call', locked(`${INSERT_RP} VALUES ('viewer', lower('USERS:WRITE'))`)],
    ['a concatenation', locked(`${INSERT_RP} VALUES ('viewer', 'users:' || 'write')`)],
    ['a column reference', locked(`UPDATE role_permissions SET permission_code = other_code`)],
    ['a subquery', locked(`${INSERT_RP} VALUES ('viewer', (SELECT code FROM permissions LIMIT 1))`)],
    ['a number where a boolean is judged', locked("UPDATE users SET is_admin = 1")],
    ['a quoted boolean', locked("UPDATE users SET is_admin = 'false'")],
    ['an input write inside a CTE of another statement', locked(`WITH w AS (${INSERT_RP} VALUES ('viewer', 'users:write') RETURNING 1) INSERT INTO audit_x SELECT 1 FROM w`)],
    ['the key of a user row', unlocked("UPDATE users SET id = 'u2' WHERE id = 'u1'")],
    ['the key of a user row in an upsert action', locked("INSERT INTO users (id, email, role, is_admin, permissions) VALUES ('u1', 'a@b', 'user', FALSE, '[]') ON CONFLICT (email) DO UPDATE SET id = EXCLUDED.id")],
  ]
  for (const [name, source, count] of unreadable) {
    it(`${name} is unreadable`, () => {
      const result = check(source)
      expect(result.verdicts.map((line) => line.verdict)).toEqual(Array.from({ length: count ?? 1 }, () => 'unreadable'))
      expect(result.problems.every((problem) => problem.startsWith('unreadable ') || problem.startsWith('write outside'))).toBe(true)
      expect(result.problems.length).toBeGreaterThan(0)
    })
  }

  it('an input write that is not the outermost statement is reported as that write, in a file that is not new as well', () => {
    const nested = locked(`WITH w AS (${INSERT_RP} VALUES ('viewer', 'users:write') RETURNING 1) INSERT INTO audit_x SELECT 1 FROM w`)
    const problem = 'unreadable INSERT: INSERT on role_permissions is not the outermost statement'
    expect(check(nested).problems).toEqual([problem])
    expect(checkNewMigration(historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, nested, false).problems).toEqual([problem])
  })

  it('a name declared more than once in the file is never folded', () => {
    const shadowedByParameter = `import { sql } from 'kysely'\nconst CODE = 'docs:read'\nasync function grant(db, CODE) {\n  await sql\`${INSERT_RP} VALUES ('viewer', \${CODE})\`.execute(db)\n}\nexport async function up(db) {\n${LOCK}\nawait grant(db, 'users:write')\n}`
    expect(verdicts(shadowedByParameter)).toEqual(['unreadable'])
    const twoScopes = lockedCode("{ const CODE = 'docs:read' }", "const CODE = 'users:write'", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODE})`.execute(db)")
    expect(verdicts(twoScopes)).toEqual(['unreadable'])
    const once = lockedCode("const CODE = 'docs:read' as const", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODE})`.execute(db)")
    expect(check(once).problems).toEqual([])
    const parameterDefault = `import { sql } from 'kysely'\nexport async function up(db, CODE = 'docs:read') {\n${LOCK}\nawait sql\`${INSERT_RP} VALUES ('viewer', \${CODE})\`.execute(db)\n}`
    expect(verdicts(parameterDefault)).toEqual(['unreadable'])
  })

  const green: Array<[string, string]> = [
    ['a non-raising code for an ordinary role', locked(`${INSERT_RP} VALUES ('viewer', 'docs:read') ON CONFLICT DO NOTHING`)],
    ['a catalogue-only insert', unlocked("INSERT INTO permissions (code, name) VALUES ('users:read', 'Read users')")],
    ['the role id position is not judged', locked(`${INSERT_RP} VALUES ('admin', 'docs:read')`)],
    ['the WHERE clause is not judged', locked("UPDATE role_permissions SET permission_code = 'docs:read' WHERE role_id = 'admin'")],
    ['the catalogue form with a literal code', locked(`${INSERT_RP} SELECT 'admin', p.code FROM permissions p WHERE p.code = 'docs:read' ON CONFLICT DO NOTHING`)],
    ['the catalogue form with a code list', locked(`${INSERT_RP} SELECT 'viewer', p.code FROM permissions AS p WHERE p.code IN ('docs:read', 'docs:comment') ON CONFLICT (role_id, permission_code) DO NOTHING`)],
    ['the catalogue form with a folded code', lockedCode("const CODE = 'docs:read'", "const ROLE = 'admin'", 'await sql`\n  ' + INSERT_RP + '\n  SELECT ${ROLE}, p.code\n  FROM permissions p\n  WHERE p.code = ${CODE}\n  ON CONFLICT DO NOTHING;\n`.execute(db)')],
    ['a folded code inside quotes', lockedCode("const CODE = 'docs:read'", 'await db.query(`' + INSERT_RP + " VALUES ('viewer', '${CODE}')`)")],
    ['a semicolon and a parenthesis inside a literal', locked(`${INSERT_RP} VALUES ('viewer', 'a;b'), ('viewer', 'c)d')`)],
    ['an upsert action that leaves the judged column alone', locked(`${INSERT_RP} VALUES ('viewer', 'docs:read') ON CONFLICT (role_id, permission_code) DO UPDATE SET created_at = now() RETURNING role_id`)],
    ['a delete with the lock block', locked("DELETE FROM role_permissions WHERE permission_code = 'docs:read'")],
    ['a truncate of a direct-grant table with the lock block', locked('TRUNCATE user_permissions')],
    ['an admission row', locked("INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ('u', 'crm', true)")],
    ['a tuple assignment over other columns', unlocked("UPDATE users SET (email, locale) = ('a', 'b')")],
    ['a text cast', locked(`${INSERT_RP} VALUES ('viewer', 'docs:read'::text), ('viewer', 'docs:comment'::varchar)`)],
    ['a non-raising code array and the two empty forms', locked(`UPDATE users SET permissions = '["docs:read"]'::jsonb`, "UPDATE users SET permissions = '[]'", "UPDATE users SET permissions = '{}'")],
    ['a birth with the three judged columns explicit', locked("INSERT INTO users (id, email, role, is_admin, permissions) VALUES ('u1', 'a@b', 'user', FALSE, '[]')")],
    ['a role lowered to an ordinary one', locked("UPDATE users SET role = 'user', is_admin = FALSE WHERE id = 'u'")],
  ]
  for (const [name, source] of green) {
    it(`${name} is accepted`, () => {
      expect(check(source).problems).toEqual([])
    })
  }

  it('a write without the lock block is refused whatever it writes', () => {
    expect(check(unlocked(`${INSERT_RP} VALUES ('viewer', 'users:write')`)).problems).toEqual(['missing world lock try form', 'grants class-raising code users:write'])
    expect(check(unlocked("DELETE FROM role_permissions WHERE permission_code = 'docs:read'")).problems).toEqual(['missing world lock try form'])
    expect(check(unlocked(`${INSERT_RP} VALUES ('viewer', 'docs:read')`)).problems).toEqual(['missing world lock try form'])
  })

  it('a target spelled with a schema, quotes or upper case is a write: without the lock block it is refused', () => {
    for (const target of ['public . role_permissions', '"public"."role_permissions"', 'ROLE_PERMISSIONS', 'public.Role_Permissions']) {
      expect(check(unlocked(`INSERT INTO ${target} (role_id, permission_code) VALUES ('viewer', 'docs:read')`)).problems, target).toEqual(['missing world lock try form'])
      // It is a write the scan itself reports, not only one the judgment reads.
      expect(check(unlocked(`INSERT INTO ${target} (role_id, permission_code) VALUES ('viewer', 'docs:read')`)).inputWrites, target).toBe(1)
      expect(check(locked(`INSERT INTO ${target} (role_id, permission_code) VALUES ('viewer', 'docs:read')`)).problems, target).toEqual([])
    }
    expect(check(unlocked("DELETE FROM /* c */ role_permissions -- d\nWHERE role_id = 'x'")).problems).toEqual(['missing world lock try form'])
  })

  it('a lock block written only inside an SQL comment of a literal does not count', () => {
    const commented = up(q(`/* ${COMPLIANT_LOCK_BLOCK} */ SELECT 1`), q(`${INSERT_RP} VALUES ('viewer', 'docs:read')`))
    expect(check(commented).problems).toEqual(['missing world lock try form'])
    const lineCommented = up(q(`-- ${COMPLIANT_LOCK_BLOCK}\nSELECT 1`), q(`${INSERT_RP} VALUES ('viewer', 'docs:read')`))
    expect(check(lineCommented).problems).toEqual(['missing world lock try form'])
    expect(blankSqlComments("SELECT '--x', 1 -- tail\n/* a /* b */ c */ FROM t")).toBe("SELECT '--x', 1        \n                  FROM t")
  })

  it('a `--` comment ends where PostgreSQL ends it, at a lone carriage return as at a line feed: what follows is judged', () => {
    expect(blankSqlComments('SELECT 1 -- a\r, 2 -- b\r\n, 3 -- c\n, 4 -- d')).toBe('SELECT 1     \r, 2     \r\n, 3     \n, 4     ')
    expect(blankSqlComments('/* a\r */ SELECT 1')).toBe('         SELECT 1')
    const hidden = 'ALTER TABLE public.users DISABLE TRIGGER ALL'
    const problem = 'unreadable ALTER TABLE: DISABLE TRIGGER is not on the list of safe sub-actions'
    // As a plain string literal, as a template with an escaped carriage return, and as `.sql` text.
    expect(check(unlocked(`SELECT 1 --\r; ${hidden}`)).problems).toEqual([problem])
    expect(check(up('await sql`SELECT 1 --\\r; ' + hidden + '`.execute(db)')).problems).toEqual([problem])
    expect(check(`SELECT 1 --\r; ${hidden};\n`, NEW_SQL).problems).toEqual([problem])
    // Inside a block body, and as the head of a statement after a line comment.
    expect(check(unlocked('DO $$ BEGIN --\rDROP TRIGGER trg_users_recovery_authority_lock_update ON public.users;\nNULL; END $$')).problems).toEqual(['unreadable DROP TRIGGER: statement kind is not on the safe list'])
    expect(check(unlocked('SELECT 1 --\r; CREATE TRIGGER t BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.f()')).problems).toEqual(['unreadable CREATE TRIGGER: defines an object over an input table'])
    // A carriage return that ends a line of a CRLF text changes nothing.
    expect(check(unlocked(`SELECT 1; -- note\r\n${hidden}`)).problems).toEqual([problem])
    expect(check(unlocked(`SELECT 1; -- ${hidden}\r\nSELECT 2`)).problems).toEqual([])
  })

  it('the same rules read a `.sql` migration by its statements', () => {
    expect(check(`${COMPLIANT_LOCK_BLOCK};\nINSERT INTO user_permissions (user_id, permission_code) VALUES ('u', 'docs:read');`, NEW_SQL).problems).toEqual([])
    expect(check(`${COMPLIANT_LOCK_BLOCK};\nINSERT INTO user_permissions (user_id, permission_code) VALUES ('u', 'users:write');`, NEW_SQL).problems).toEqual(['grants class-raising code users:write'])
    expect(check(`-- ${COMPLIANT_LOCK_BLOCK}\nINSERT INTO user_permissions (user_id, permission_code) VALUES ('u', 'docs:read');`, NEW_SQL).problems).toEqual(['missing world lock try form'])
    expect(splitStatements("SELECT 'a;b'; SELECT $$ c; d $$; SELECT $1;").map((statement) => statement.text.trim())).toEqual(["SELECT 'a;b'", 'SELECT $$ c; d $$', 'SELECT $1'])
  })

  it('a write that is judged in a file that is not new is still judged, and its other statements are not', () => {
    const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!
    expect(checkNewMigration(historical, locked(`${INSERT_RP} VALUES ('viewer', 'users:write')`)).problems).toEqual(['grants class-raising code users:write'])
    expect(checkNewMigration(historical, locked(`${INSERT_RP} SELECT 'viewer', code FROM permissions`)).verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
    expect(checkNewMigration(historical, unlocked('CREATE VIEW v AS SELECT * FROM user_roles')).problems).toEqual([])
  })
})

describe('memberships are not written by a migration', () => {
  const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'

  it('an insert or an update of a membership is refused, whatever the role', () => {
    for (const statement of [
      "INSERT INTO user_roles (user_id, role_id) VALUES ('u', 'viewer')",
      "INSERT INTO user_roles (user_id, role_id) VALUES ('u', 'admin')",
      "UPDATE user_roles SET role_id = 'viewer' WHERE user_id = 'u'",
    ]) {
      const result = check(locked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems, statement).toEqual([MEMBERSHIP])
    }
    const folded = lockedCode("const ADMIN_ROLE = 'admin'", "await sql`INSERT INTO user_roles (user_id, role_id) VALUES ('u', ${ADMIN_ROLE})`.execute(db)")
    expect(check(folded).problems).toEqual([MEMBERSHIP])
  })

  it('a delete or a truncate of memberships is refused with or without the lock block; the same verbs on role_permissions are accepted with it', () => {
    const statements = ["DELETE FROM user_roles WHERE role_id = 'x'", 'TRUNCATE user_roles', 'TRUNCATE audit_x, user_roles']
    for (const statement of statements) {
      const withLock = check(locked(statement))
      expect(withLock.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(withLock.problems, statement).toEqual([MEMBERSHIP])
      expect(check(unlocked(statement)).problems, statement).toEqual(['missing world lock try form', MEMBERSHIP])
    }
    expect(check(locked("DELETE FROM role_permissions WHERE role_id = 'x'")).problems).toEqual([])
    expect(check(locked('TRUNCATE audit_x, role_permissions')).problems).toEqual([])
  })
})

describe('statement kinds in a new migration', () => {
  const red: Array<[string, string, number?]> = [
    ['a default on a sensitive column', unlocked("ALTER TABLE users ALTER COLUMN role SET DEFAULT 'admin'")],
    ['a type change with USING on is_admin', unlocked('ALTER TABLE users ALTER COLUMN is_admin TYPE boolean USING true')],
    ['a type change with USING on a code column', unlocked("ALTER TABLE role_permissions ALTER COLUMN permission_code TYPE text USING 'users:write'")],
    ['a new column named as a sensitive one', unlocked('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin boolean DEFAULT true')],
    ['a table renamed to an input table', unlocked('ALTER TABLE staging_roles RENAME TO user_roles')],
    ['an input table renamed away', unlocked('ALTER TABLE user_roles RENAME TO user_roles_old')],
    ['an input table dropped', unlocked('DROP TABLE IF EXISTS user_roles CASCADE')],
    ['a table created under an input name', unlocked('CREATE TABLE IF NOT EXISTS user_roles (user_id text, role_id text)')],
    ['any column of a delegated scope table', unlocked('ALTER TABLE delegated_role_admin_scopes ADD COLUMN note text')],
    ['a view over an input table', unlocked('CREATE VIEW v AS SELECT * FROM user_roles')],
    ['a materialized view over an input table', unlocked('CREATE MATERIALIZED VIEW v AS SELECT * FROM role_permissions')],
    ['a rule that writes an input table', unlocked("CREATE RULE r AS ON INSERT TO staging DO ALSO INSERT INTO role_permissions (role_id, permission_code) VALUES (NEW.r, NEW.c)")],
    ['a trigger on an input table', unlocked('CREATE TRIGGER t BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_updated_at()')],
    ['a function whose body names an input table', unlocked('CREATE OR REPLACE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1 FROM role_permissions; END $$ LANGUAGE plpgsql')],
    ['a formatted dynamic statement whose text names an input table', unlocked(`DO $$ BEGIN EXECUTE format('INSERT INTO %I (role_id, permission_code) VALUES (%L, %L)', 'role_permissions', 'viewer', 'users:write'); END $$`), 2],
    ['a dynamic statement inside a function body', unlocked("CREATE FUNCTION g(t text) RETURNS void AS $$ BEGIN EXECUTE 'DELETE FROM ' || t; END $$ LANGUAGE plpgsql")],
    ['a builder that alters an input table', up("await db.schema.alterTable('users').alterColumn('role', (c) => c.setDefault('admin')).execute()")],
    ['a builder that creates an input table', up("await db.schema.createTable('user_roles').execute()")],
    ['one unsafe sub-action among several', unlocked("ALTER TABLE users ADD COLUMN a int, ALTER COLUMN role SET DEFAULT 'admin'")],
    ['a sub-action that is not on the safe list', unlocked('ALTER TABLE role_permissions SET UNLOGGED')],
    ['a statement kind that is not on the safe list', unlocked('GRANT ALL ON users TO app')],
    ['a rebuilt foreign key with an update action', unlocked('ALTER TABLE role_permissions DROP CONSTRAINT role_permissions_permission_code_fkey, ADD CONSTRAINT role_permissions_permission_code_fkey FOREIGN KEY (permission_code) REFERENCES permissions(code) ON UPDATE CASCADE ON DELETE CASCADE')],
    ['a new foreign key with an update action', unlocked('ALTER TABLE user_roles ADD FOREIGN KEY (role_id) REFERENCES roles(id) ON UPDATE CASCADE')],
    ['a foreign key that clears a sensitive column on delete', unlocked('ALTER TABLE user_roles ADD FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE SET NULL')],
    ['a changed constraint', unlocked('ALTER TABLE user_roles ALTER CONSTRAINT user_roles_role_id_fkey DEFERRABLE')],
    ['the key of the permission catalogue', unlocked("UPDATE permissions SET code = 'reports:admin' WHERE code = 'reports:manage'")],
    ['the key of a role', unlocked("UPDATE roles SET id = 'ops_admin' WHERE id = 'ops_lead'")],
    ['a catalogue key in an upsert action', unlocked("INSERT INTO permissions (code, name) VALUES ('a:b', 'x') ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code")],
    ['a role key changed inside a CTE', unlocked("WITH x AS (UPDATE roles SET id = 'ops_admin' WHERE id = 'ops_lead' RETURNING 1) SELECT 1 FROM x")],
    ['a tuple assignment over a role key', unlocked("UPDATE roles SET (id, name) = ('a', 'b')")],
    ['a user key changed inside a CTE of a read', unlocked("WITH x AS (UPDATE users SET id = 'u2' WHERE id = 'u1' RETURNING 1) SELECT 1 FROM x")],
    ['a user row written inside a CTE of a read, whatever the column', unlocked("WITH x AS (UPDATE users SET email = 'a' RETURNING 1) SELECT 1 FROM x")],
    ['a write on an input table run by EXPLAIN', unlocked("EXPLAIN ANALYZE UPDATE users SET id = 'u2'")],
    ['a write on an input table nested in a write on another table', unlocked("INSERT INTO audit_x WITH w AS (UPDATE users SET id = 'u2' RETURNING id) SELECT id FROM w")],
  ]
  for (const [name, source, count] of red) {
    it(`${name} is unreadable`, () => {
      const result = check(source)
      expect(result.verdicts.map((line) => line.verdict)).toEqual(Array.from({ length: count ?? 1 }, () => 'unreadable'))
      expect(result.problems.filter((problem) => problem.startsWith('unreadable '))).toHaveLength(count ?? 1)
    })
  }

  it('a rule that writes memberships is refused as a membership write', () => {
    expect(verdicts(unlocked("CREATE RULE r AS ON INSERT TO staging DO ALSO INSERT INTO user_roles (user_id, role_id) VALUES (NEW.u, NEW.r)"))).toEqual(['unreadable'])
  })

  const green: Array<[string, string]> = [
    ['a default on a column the classifier does not read', unlocked("ALTER TABLE users ALTER COLUMN activation_status SET DEFAULT 'activated'")],
    ['a foreign key from another table', unlocked('CREATE TABLE audit_x (user_id text REFERENCES users(id))')],
    ['an index on an input table', unlocked('CREATE INDEX IF NOT EXISTS idx_x ON user_roles (role_id)', 'CREATE UNIQUE INDEX idx_y ON users (email)')],
    ['a new ordinary column', unlocked('ALTER TABLE users ADD COLUMN nickname text', 'ALTER TABLE users ADD COLUMN IF NOT EXISTS locale text DEFAULT \'en\'')],
    ['a dropped ordinary column', unlocked('ALTER TABLE users DROP COLUMN IF EXISTS nickname')],
    ['a read', unlocked('SELECT count(*) FROM user_roles')],
    ['a read with a row-lock clause', unlocked("SELECT id FROM users WHERE id = 'u' FOR UPDATE", 'SELECT 1 FROM user_roles FOR SHARE', "SELECT id FROM users WHERE id = 'u' FOR NO KEY UPDATE OF users")],
    ['a read of an input table joined to a write on another table', unlocked('WITH d AS (DELETE FROM audit_x RETURNING user_id) SELECT 1 FROM users u JOIN d ON d.user_id = u.id')],
    ['a write elsewhere that reads an input table', unlocked('INSERT INTO report_cache SELECT user_id FROM user_roles')],
    ['a catalogue insert', unlocked("INSERT INTO permissions (code, name) VALUES ('users:read', 'Read users')")],
    ['a primary key on an input table', unlocked('ALTER TABLE user_roles ADD PRIMARY KEY (user_id, role_id)')],
    ['a guarded column add inside a block', unlocked("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'nickname') THEN ALTER TABLE users ADD COLUMN nickname text; END IF; END $$")],
    ['a trigger on another table', unlocked('CREATE TRIGGER t BEFORE UPDATE ON audit_x FOR EACH ROW EXECUTE FUNCTION touch_updated_at()')],
    ['a renamed ordinary column', unlocked('ALTER TABLE users RENAME COLUMN nickname TO display_name')],
    ['a comment and a validated constraint', unlocked("COMMENT ON TABLE users IS 'accounts'", 'ALTER TABLE users VALIDATE CONSTRAINT users_email_check')],
    ['an update of ordinary user columns', unlocked("UPDATE users SET email = lower(email) WHERE email IS NOT NULL")],
    ['a rebuilt foreign key without an update action', unlocked('ALTER TABLE role_permissions DROP CONSTRAINT role_permissions_permission_code_fkey, ADD CONSTRAINT role_permissions_permission_code_fkey FOREIGN KEY (permission_code) REFERENCES permissions(code) ON DELETE CASCADE')],
    ['a foreign key whose update action keeps the key', unlocked('ALTER TABLE user_roles ADD FOREIGN KEY (role_id) REFERENCES roles(id) ON UPDATE NO ACTION ON DELETE RESTRICT')],
    ['a catalogue description', unlocked("UPDATE permissions SET description = 'x' WHERE code = 'stock-prep:admin'")],
    ['a role name', unlocked("UPDATE roles SET name = 'x', updated_at = now() WHERE id = 'r'")],
  ]
  for (const [name, source] of green) {
    it(`${name} is accepted without the lock block`, () => {
      expect(check(source).problems).toEqual([])
    })
  }

  it('a write the scanner reports outside every judged statement is a problem', () => {
    const write = { file: NEW_TS, line: 1, position: 0, table: 'role_permissions', verb: 'INSERT' as const, form: 'sql' as const }
    expect(closureProblems([write], new Map())).toEqual(['write outside the judged statements: role_permissions|INSERT'])
    expect(closureProblems([write, write], new Map([['role_permissions|INSERT', 1]]))).toEqual(['write outside the judged statements: role_permissions|INSERT'])
    expect(closureProblems([write], new Map([['role_permissions|INSERT', 1]]))).toEqual([])
    expect(closureProblems([{ ...write, table: 'roles', verb: 'DELETE' as const }], new Map())).toEqual(['write outside the judged statements: roles|DELETE'])
    // A name the scanner folds and the judgment does not: the write lies in no judged statement, in a file that is not new as well.
    const shadowed = `import { sql } from 'kysely'\nconst T = 'role_permissions'\nexport async function up(db, T) {\n${LOCK}\nawait sql\`DELETE FROM \${T}\`.execute(db)\n}`
    expect(check(shadowed, historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual(['write outside the judged statements: role_permissions|DELETE'])
    expect(check(shadowed).problems).toEqual(['unreadable ROLE_PERMISSIONS: statement kind is not on the safe list', 'unreadable DELETE: dynamic write target', 'write outside the judged statements: role_permissions|DELETE'])
  })
})

describe('the pinned trigger statements of the D21 migration (owner ruling 2026-11-16 「按建议，A」)', () => {
  const D21 = D21_AUTHORIZATION_VERSION_MIGRATION
  const CREATE_PROBLEM = 'unreadable CREATE TRIGGER: defines an object over an input table'
  const DROP_PROBLEM = 'unreadable DROP TRIGGER: statement kind is not on the safe list'
  /** One statement as its own `sql` template, lines indented as in the migration. */
  const sqlBlock = (...lines: string[]) => 'await sql`\n' + lines.map((line) => `    ${line}`).join('\n') + '\n  `.execute(db)'
  const dropBlock = (guarded: string, trigger: string, table = guarded) =>
    sqlBlock('DO $$ BEGIN', `  IF to_regclass('public.${guarded}') IS NOT NULL THEN`, `    DROP TRIGGER IF EXISTS ${trigger} ON public.${table};`, '  END IF;', 'END $$')
  const SUBJECT_BUMP = 'public.metasheet_authz_bump_subject_authorization_version'
  /** The ten statements in the layout of the migration at de9a26f44, written out here independently of the pinned list. */
  const DROPS = [
    dropBlock('user_roles', 'trg_user_roles_zz_authz_subject_version'),
    dropBlock('user_permissions', 'trg_user_permissions_zz_authz_subject_version'),
    dropBlock('user_namespace_admissions', 'trg_user_namespace_admissions_zz_authz_subject_version'),
    dropBlock('users', 'trg_users_zz_authz_subject_version_update'),
    dropBlock('users', 'trg_users_zz_authz_subject_version_lifecycle'),
  ]
  const CREATES = [
    sqlBlock('CREATE TRIGGER trg_user_roles_zz_authz_subject_version', '  BEFORE INSERT OR UPDATE OR DELETE ON public.user_roles', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`),
    sqlBlock('CREATE TRIGGER trg_user_permissions_zz_authz_subject_version', '  BEFORE INSERT OR UPDATE OR DELETE ON public.user_permissions', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`),
    sqlBlock('CREATE TRIGGER trg_user_namespace_admissions_zz_authz_subject_version', '  BEFORE INSERT OR UPDATE OR DELETE ON public.user_namespace_admissions', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`),
    sqlBlock('CREATE TRIGGER trg_users_zz_authz_subject_version_update', '  BEFORE UPDATE ON public.users', '  FOR EACH ROW', `  EXECUTE FUNCTION ${SUBJECT_BUMP}('id', 'role,is_active,activation_status,permissions,is_admin')`),
    sqlBlock('CREATE TRIGGER trg_users_zz_authz_subject_version_lifecycle', '  BEFORE INSERT OR DELETE ON public.users', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('id')`),
  ]
  const LAYOUT = [...DROPS, ...CREATES]
  const TEN = [...DROPS.map(() => DROP_PROBLEM), ...CREATES.map(() => CREATE_PROBLEM)]
  /**
   * The digest seam. No source synthesized here is the reviewed D21 content, so with the production
   * sets none of them sets anything aside: `judgedAsReviewed` asserts that on every call (the same
   * problems as with no pinned set). To keep testing the conditions that stand on top of the digest
   * (exactly once, as written, where pinned, the verdict, the white space), it then judges the same
   * source with the pinned set whose digest is that very source's, and returns that: what the other
   * conditions alone decide.
   */
  const reviewedAs = (source: string): PinnedStatementSet[] => [{ ...D21_PINNED_TRIGGER_STATEMENTS, sha256: migrationSourceDigest(source) }]
  const judgedAsReviewed = (source: string, file = D21) => {
    expect(checkNewMigration(file, source, true).problems, 'a synthesized source is not the reviewed content').toEqual(checkNewMigration(file, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems)
    return checkNewMigration(file, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, reviewedAs(source)).problems
  }
  const d21 = (blocks: readonly string[], file = D21) => judgedAsReviewed(up(...blocks), file)
  /** The ten blocks with the one at `index` replaced by `block` (or by several blocks). */
  const replaced = (index: number, ...blocks: string[]) => [...LAYOUT.slice(0, index), ...blocks, ...LAYOUT.slice(index + 1)]
  const USER_ROLES_CREATE = 5
  const USERS_UPDATE_CREATE = 8
  const USER_ROLES_DROP = 0
  const USER_ROLES_CREATE_TEXT = `CREATE TRIGGER trg_user_roles_zz_authz_subject_version BEFORE INSERT OR UPDATE OR DELETE ON public.user_roles FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`
  const USER_ROLES_DROP_TEXT = 'DROP TRIGGER IF EXISTS trg_user_roles_zz_authz_subject_version ON public.user_roles'

  it('the pinned set is pinned: one file, its reviewed content, ten distinct statements, by count and by digest', () => {
    expect(AUTHORIZATION_INPUT_PINNED_STATEMENT_SETS).toEqual([D21_PINNED_TRIGGER_STATEMENTS, HANDOFF_RECIPIENT_PREDICATE_STATEMENT, HOME_ORG_GRANTS_PREDICATE_STATEMENT])
    expect(D21_PINNED_TRIGGER_STATEMENTS.file).toBe('packages/core-backend/src/db/migrations/zzzz20261106110500_add_authorization_version_rows.ts')
    expect(D21_PINNED_TRIGGER_STATEMENTS.sha256).toBe('a7b1c9b2d8420b1e7999dff3da86786ae1b4c95ca8f7394eb5ae1fe8faefe105')
    expect(D21_AUTHORIZATION_VERSION_MIGRATION_SHA256).toBe(D21_PINNED_TRIGGER_STATEMENTS.sha256)
    expect(Object.isFrozen(AUTHORIZATION_INPUT_PINNED_STATEMENT_SETS) && Object.isFrozen(D21_PINNED_TRIGGER_STATEMENTS)).toBe(true)
    const statements = D21_PINNED_TRIGGER_STATEMENTS.statements
    expect(statements).toHaveLength(10)
    expect(new Set(statements.map((statement) => statement.text)).size).toBe(10)
    expect(statements.map((statement) => `${statement.kind}|${statement.at}`)).toEqual([...Array(5).fill('CREATE TRIGGER|text'), ...Array(5).fill('DROP TRIGGER|block')])
    expect(digestOfFiles(statements.map((statement) => JSON.stringify(statement)))).toBe('f22a61a3115d68a082e5a18fa9dfa4482955cfa2efea5e07dbfdcb2da04fcd16')
  })

  it('pins the read-only handoff recipient predicate to its complete migration and one reviewed statement', () => {
    const pin = HANDOFF_RECIPIENT_PREDICATE_STATEMENT
    const source = fs.readFileSync(path.join(REPO_ROOT, pin.file), 'utf8')
    const checks = (file: string, text: string) => checkNewMigration(file, text, true).problems
    const problem = 'unreadable CREATE FUNCTION: defines an object over an input table'
    expect(migrationSourceDigest(source)).toBe('52cb4d7a0a1792c511625fc71c5e6ca9bc78228835298f19d8c97fafeb54443a')
    expect(pin.statements).toHaveLength(1)
    expect(checks(pin.file, source)).toEqual([])
    expect(checkNewMigration(pin.file, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems).toEqual([problem])
    expect(checks(NEW_TS, source)).toContain(problem)
    expect(checks(pin.file, source.replace('LANGUAGE sql STABLE', 'LANGUAGE sql VOLATILE'))).toContain(problem)
    expect(checks(pin.file, source.replace('AND u.is_active', ''))).toContain(problem)
  })

  it('pins the grant predicates and their table hold to their complete migration and reviewed statements (MO-A3a)', () => {
    const pin = HOME_ORG_GRANTS_PREDICATE_STATEMENT
    const source = fs.readFileSync(path.join(REPO_ROOT, pin.file), 'utf8')
    const checks = (file: string, text: string) => checkNewMigration(file, text, true).problems
    const problem = 'unreadable CREATE FUNCTION: defines an object over an input table'
    expect(migrationSourceDigest(source)).toBe('ccd36258418ab7d685ee521b04a0c31a2f111218d02aa575f90d42b9d6f3c93a')
    expect(pin.statements).toHaveLength(3)
    expect(checks(pin.file, source)).toEqual([])
    expect(checkNewMigration(pin.file, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems).toEqual([problem, problem, problem])
    expect(checks(NEW_TS, source)).toContain(problem)
    expect(checks(pin.file, source.replace('LANGUAGE sql STABLE AS', 'LANGUAGE sql VOLATILE AS'))).toContain(problem)
    expect(checks(pin.file, source.replace("role_id NOT IN ('admin', 'attendance_employee')", 'role_id IS NOT NULL'))).toContain(problem)
  })

  it('RED — a synthesized file of exactly the ten under the pinned path is not the reviewed content: with the production sets it gives the ten problems', () => {
    expect(checkNewMigration(D21, up(...LAYOUT), true).problems).toEqual(TEN)
    expect(checkNewMigration(D21, up(...LAYOUT), true).problems).toEqual(checkNewMigration(D21, up(...LAYOUT), true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems)
  })

  it('GREEN (digest seam) — exactly the ten statements under the pinned path, as the migration writes them or on one line with comments, set nothing else aside', () => {
    expect(d21(LAYOUT)).toEqual([])
    expect(d21([...CREATES, ...DROPS])).toEqual([])
    const compact = D21_PINNED_TRIGGER_STATEMENTS.statements.map((statement) =>
      statement.at === 'text' ? q(`${statement.text} -- pinned`) : q(`DO $$ ${statement.written.replace(/^BEGIN /, "BEGIN /* tolerant */ ")}; END IF; END $$`),
    )
    expect(judgedAsReviewed(up(...compact))).toEqual([])
    // Anything else in the file is judged as before.
    expect(d21([...LAYOUT, sqlBlock("ALTER TABLE users ALTER COLUMN role SET DEFAULT 'admin'")])).toEqual(['unreadable ALTER TABLE: alters the sensitive column role'])
  })

  it('RED 4 — the same ten statements in any other migration, back-dated, under the other stream, or with another extension, are refused one by one', () => {
    for (const file of [NEW_TS, `${MIG}/zzzz20200101000000_backdated.ts`, D21.replace(/\.ts$/, '.js'), D21.replace('src/db/migrations', 'migrations'), `${MIG}/zzzz20261106110501_add_authorization_version_rows.ts`]) {
      expect(d21(LAYOUT, file), file).toEqual(TEN)
    }
    expect(check(`${D21_PINNED_TRIGGER_STATEMENTS.statements.filter((statement) => statement.at === 'text').map((statement) => statement.text).join(';\n')};\n`, 'packages/core-backend/migrations/zzzz20261106110500_add_authorization_version_rows.sql').problems).toEqual(Array(5).fill(CREATE_PROBLEM))
  })

  it('RED 1 — a sixth trigger on an input table is refused beside the ten; one that takes the place of a pinned statement leaves nothing set aside', () => {
    const sixth = sqlBlock('CREATE TRIGGER trg_user_roles_zz_authz_subject_version_extra', '  BEFORE INSERT ON public.user_roles', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`)
    const elsewhere = sqlBlock('CREATE TRIGGER trg_user_roles_zz_authz_subject_version', '  BEFORE INSERT OR UPDATE OR DELETE ON public.role_permissions', `  FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`)
    for (const block of [sixth, elsewhere]) {
      expect(d21([...LAYOUT, block]), block).toEqual([CREATE_PROBLEM])
      expect(d21(replaced(USER_ROLES_CREATE, block)), block).toEqual(TEN)
    }
    // Nine of the ten are not the pinned set either.
    expect(d21(LAYOUT.filter((_, index) => index !== USER_ROLES_CREATE))).toEqual(TEN.filter((_, index) => index !== USER_ROLES_CREATE))
  })

  const changed: Array<[string, number, string]> = [
    ['other events', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('INSERT OR UPDATE OR DELETE', 'INSERT OR UPDATE')],
    ['AFTER instead of BEFORE', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('BEFORE', 'AFTER')],
    ['FOR EACH STATEMENT', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('FOR EACH ROW', 'FOR EACH STATEMENT')],
    ['a WHEN clause', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('FOR EACH ROW', 'FOR EACH ROW WHEN (pg_trigger_depth() = 0)')],
    ['UPDATE OF a column', USERS_UPDATE_CREATE, `CREATE TRIGGER trg_users_zz_authz_subject_version_update BEFORE UPDATE OF role ON public.users FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('id', 'role,is_active,activation_status,permissions,is_admin')`],
    ['another function', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace(SUBJECT_BUMP, 'public.metasheet_authz_bump_sheet_permission_version')],
    ['another watched list', USERS_UPDATE_CREATE, `CREATE TRIGGER trg_users_zz_authz_subject_version_update BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('id', 'role,is_active')`],
    ['another key', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace("('user_id')", "('role_id')")],
    ['CREATE OR REPLACE TRIGGER', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('CREATE TRIGGER', 'CREATE OR REPLACE TRIGGER')],
    ['an unqualified table', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('public.user_roles', 'user_roles')],
    ['a table in another schema', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('public.user_roles', 'app.user_roles')],
    ['a quoted table', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('public.user_roles', 'public."user_roles"')],
    ['lower case', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('CREATE TRIGGER', 'create trigger')],
  ]
  for (const [name, index, text] of changed) {
    it(`RED 2 — a pinned name with ${name} is refused, and leaves nothing set aside in its place`, () => {
      expect(d21([...LAYOUT, q(text)])).toEqual([CREATE_PROBLEM])
      expect(d21(replaced(index, q(text)))).toEqual(TEN)
    })
  }

  it('RED 2 — the pinned text put together from a `+` chain, from a block body, or from a constant of the file is not the statement as written', () => {
    const halves = `await db.query(${JSON.stringify(USER_ROLES_CREATE_TEXT.slice(0, 60))} + ${JSON.stringify(USER_ROLES_CREATE_TEXT.slice(60))})`
    expect(d21(replaced(USER_ROLES_CREATE, halves))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_CREATE, q(`DO $$ BEGIN ${USER_ROLES_CREATE_TEXT}; END $$`)))).toEqual(TEN)
    const folded = ["const TRIGGER_NAME = 'trg_user_roles_zz_authz_subject_version'", 'await sql`' + USER_ROLES_CREATE_TEXT.replace('trg_user_roles_zz_authz_subject_version', '${TRIGGER_NAME}') + '`.execute(db)']
    expect(d21(replaced(USER_ROLES_CREATE, ...folded))).toEqual(TEN)
  })

  it('RED 3 — a pinned text found twice, however it is written, leaves nothing set aside', () => {
    expect(d21([...LAYOUT, CREATES[0]])).toEqual([...TEN, CREATE_PROBLEM])
    expect(d21([...LAYOUT, q(USER_ROLES_CREATE_TEXT)])).toEqual([...TEN, CREATE_PROBLEM])
    expect(d21([...LAYOUT, DROPS[0]])).toEqual([...TEN, DROP_PROBLEM])
    expect(d21([...LAYOUT, q(USER_ROLES_DROP_TEXT)])).toEqual([...TEN, DROP_PROBLEM])
    // A second drop of the same trigger inside the same block.
    expect(d21(replaced(USER_ROLES_DROP, q(`DO $$ BEGIN IF to_regclass('public.user_roles') IS NOT NULL THEN ${USER_ROLES_DROP_TEXT}; ${USER_ROLES_DROP_TEXT}; END IF; END $$`)))).toEqual([DROP_PROBLEM, DROP_PROBLEM, ...TEN.slice(1)])
  })

  it('RED 5 — the pinned function redefined with a body that writes an input table or locks a users row is refused beside the ten', () => {
    const lockUsers = `CREATE OR REPLACE FUNCTION ${SUBJECT_BUMP}() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN PERFORM 1 FROM public.users WHERE id = NEW.user_id FOR UPDATE; RETURN NEW; END $$`
    expect(d21([q(lockUsers), ...LAYOUT])).toEqual(['unreadable CREATE FUNCTION: defines an object over an input table'])
    const writeGrant = `CREATE OR REPLACE FUNCTION ${SUBJECT_BUMP}() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.user_permissions (user_id, permission_code) VALUES (NEW.user_id, 'users:write'); RETURN NEW; END $$`
    expect(d21([q(writeGrant), ...LAYOUT])).toEqual(['missing world lock try form', 'unreadable INSERT: INSERT on user_permissions is not the outermost statement'])
  })

  it('RED 6 — a drop of a recovery trigger, or a pinned drop aimed at another table or guarded by another, is refused', () => {
    const recovery: Array<[string, string]> = [
      ['users', 'trg_users_recovery_authority_lock_update'],
      ['users', 'trg_users_recovery_authority_lock_lifecycle'],
      ['user_roles', 'trg_user_roles_recovery_authority_lock'],
      ['user_permissions', 'trg_user_permissions_recovery_authority_lock'],
      ['role_permissions', 'trg_role_permissions_recovery_authority_lock'],
    ]
    for (const [table, trigger] of recovery) expect(d21([...LAYOUT, dropBlock(table, trigger)]), trigger).toEqual([DROP_PROBLEM])
    expect(d21(replaced(USER_ROLES_DROP, dropBlock('role_permissions', 'trg_user_roles_zz_authz_subject_version')))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_DROP, dropBlock('users', 'trg_user_roles_zz_authz_subject_version', 'user_roles')))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_DROP, q(USER_ROLES_DROP_TEXT)))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_DROP, q(`DO $$ BEGIN ${USER_ROLES_DROP_TEXT}; END $$`)))).toEqual(TEN)
  })

  it('RED 7 — a pinned drop or create run through EXECUTE is not the statement as written, alone or beside the pinned one', () => {
    const executed = q(`DO $$ BEGIN EXECUTE '${USER_ROLES_DROP_TEXT}'; END $$`)
    const executedBlock = q(`DO $$ BEGIN EXECUTE 'DO $x$ BEGIN IF to_regclass(''public.user_roles'') IS NOT NULL THEN ${USER_ROLES_DROP_TEXT}; END IF; END $x$'; END $$`)
    const formatted = q(`DO $$ BEGIN EXECUTE format('${USER_ROLES_DROP_TEXT}'); END $$`)
    const executedCreate = q(`DO $$ BEGIN EXECUTE '${USER_ROLES_CREATE_TEXT.replace(/'/g, "''")}'; END $$`)
    expect(d21(replaced(USER_ROLES_DROP, executed))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_DROP, executedBlock))).toEqual(TEN)
    expect(d21(replaced(USER_ROLES_DROP, formatted))).toEqual(['unreadable EXECUTE: dynamic statement', 'unreadable EXECUTE: statement kind is not on the safe list', ...TEN.slice(1)])
    expect(d21(replaced(USER_ROLES_CREATE, executedCreate))).toEqual(TEN)
    expect(d21([...LAYOUT, executed])).toEqual([...TEN, DROP_PROBLEM])
    expect(d21([...LAYOUT, executedBlock])).toEqual([...TEN, DROP_PROBLEM])
  })

  it('RED 8 — a trigger on an input table disabled, enabled always or renamed is refused beside the ten', () => {
    const cases: Array<[string, string]> = [
      ['ALTER TABLE public.users DISABLE TRIGGER trg_users_zz_authz_subject_version_update', 'unreadable ALTER TABLE: DISABLE TRIGGER is not on the list of safe sub-actions'],
      ['ALTER TABLE public.user_roles ENABLE ALWAYS TRIGGER trg_user_roles_zz_authz_subject_version', 'unreadable ALTER TABLE: ENABLE ALWAYS is not on the list of safe sub-actions'],
      ['ALTER TABLE users DISABLE TRIGGER ALL', 'unreadable ALTER TABLE: DISABLE TRIGGER is not on the list of safe sub-actions'],
      ['ALTER TRIGGER trg_user_roles_zz_authz_subject_version ON public.user_roles RENAME TO trg_user_roles_aa', 'unreadable ALTER: statement kind is not on the safe list'],
    ]
    for (const [statement, problem] of cases) expect(d21([...LAYOUT, q(statement)]), statement).toEqual([problem])
  })

  // PostgreSQL ends a `--` comment at a lone carriage return; what follows it runs. Each text below
  // reads as the pinned statement only to a judge that ends the comment at the line feed.
  const crHidden: Array<[string, number, string]> = [
    ['a WHEN clause', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace('FOR EACH ROW', 'FOR EACH ROW --\rWHEN (false)\n')],
    ['UPDATE OF a column', USERS_UPDATE_CREATE, `CREATE TRIGGER trg_users_zz_authz_subject_version_update BEFORE UPDATE --\rOF last_login_at\nON public.users FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('id', 'role,is_active,activation_status,permissions,is_admin')`],
    ['another function', USER_ROLES_CREATE, USER_ROLES_CREATE_TEXT.replace(`EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id')`, `EXECUTE FUNCTION --\rpublic.other_fn() /*\n${SUBJECT_BUMP}('user_id') -- */`)],
    ['another table', USER_ROLES_CREATE, `CREATE TRIGGER trg_user_roles_zz_authz_subject_version --\rAFTER INSERT ON public.role_permissions FOR EACH STATEMENT EXECUTE FUNCTION public.other_fn() /*\nBEFORE INSERT OR UPDATE OR DELETE ON public.user_roles FOR EACH ROW EXECUTE FUNCTION ${SUBJECT_BUMP}('user_id') -- */`],
  ]
  for (const [name, index, text] of crHidden) {
    it(`RED 1/2 — a pinned name with ${name} hidden from a line-feed reader after \`--\` and a carriage return is refused, as a string or as a template`, () => {
      expect(d21(replaced(index, q(text)))).toEqual(TEN)
      expect(d21(replaced(index, 'await sql`' + text.replace(/\r/g, '\\r').replace(/\n/g, '\\n') + '`.execute(db)'))).toEqual(TEN)
      expect(d21([...LAYOUT, q(text)])).toEqual([CREATE_PROBLEM])
    })
  }

  it('RED 6/8 — a statement hidden after `--` and a carriage return inside a pinned block or after a pinned create is judged, and the ten stay set aside', () => {
    const disable = 'ALTER TABLE public.users DISABLE TRIGGER ALL'
    const afterDrop = q(`DO $$ BEGIN IF to_regclass('public.user_roles') IS NOT NULL THEN ${USER_ROLES_DROP_TEXT}; --\r${disable};\nEND IF; END $$`)
    expect(d21(replaced(USER_ROLES_DROP, afterDrop))).toEqual(['unreadable ALTER TABLE: DISABLE TRIGGER is not on the list of safe sub-actions'])
    const recoveryDrop = q(`DO $$ BEGIN IF to_regclass('public.user_roles') IS NOT NULL THEN ${USER_ROLES_DROP_TEXT}; --\rDROP TRIGGER trg_users_recovery_authority_lock_update ON public.users;\nEND IF; END $$`)
    expect(d21(replaced(USER_ROLES_DROP, recoveryDrop))).toEqual([DROP_PROBLEM])
    expect(d21(replaced(USER_ROLES_CREATE, q(`${USER_ROLES_CREATE_TEXT} --\r; ${disable}`)))).toEqual(['unreadable ALTER TABLE: DISABLE TRIGGER is not on the list of safe sub-actions'])
  })

  it('GREEN — the ten written with CRLF line ends and a line comment on every line are still the ten', () => {
    const crlf = LAYOUT.map((block) => block.replace(/\n/g, ' -- c\\r\\n'))
    expect(crlf.every((block) => !block.includes('\n') && block.includes('\\r\\n'))).toBe(true)
    expect(d21(crlf)).toEqual([])
  })

  /** The problems of the same blocks with no pinned set: what a source that sets nothing aside gives. */
  const unpinned = (blocks: readonly string[]) => checkNewMigration(D21, up(...blocks), true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems
  const CREATE_LITERAL = JSON.stringify(USER_ROLES_CREATE_TEXT)
  const USER_ROLES_DROP_BLOCK_TEXT = `DO $$ BEGIN IF to_regclass('public.user_roles') IS NOT NULL THEN ${USER_ROLES_DROP_TEXT}; END IF; END $$`
  // The judge reads every literal where it stands; what runs is what the source makes of it. A pinned
  // text passed to a runner in any shape but two is not the statement as written (round 2:
  // `sql.raw(PINNED.replace('BEFORE', 'AFTER'))` set the ten aside and installed an AFTER trigger).
  // The two shapes are a kysely `sql` template on which `.execute` is called and the first argument
  // of `.query` on a parameter; the case of parentheses shows that anything else is refused, even
  // what changes nothing. The two shapes say nothing about the runner they pass the text to (a
  // wrapped `db`, round 3): that is closed by the digest of the reviewed content, not by a shape
  // (the describe block of the reviewed content below).
  const transformed: Array<[string, number, string[], string[]?]> = [
    ['sql.raw of the text with BEFORE replaced by AFTER', USER_ROLES_CREATE, [`await sql.raw(${CREATE_LITERAL}.replace('BEFORE', 'AFTER')).execute(db)`]],
    ['the text with the function name replaced', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.replace('subject_authorization_version(', 'other_fn('))`]],
    ['the text with every BEFORE replaced (replaceAll)', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.replaceAll('BEFORE', 'AFTER'))`]],
    ['a constant holding the text, then replaced', USER_ROLES_CREATE, [`const PINNED = ${CREATE_LITERAL}`, "await db.query(PINNED.replace('BEFORE', 'AFTER'))"]],
    ['a constant holding the text, run as it is', USER_ROLES_CREATE, [`const PINNED = ${CREATE_LITERAL}`, 'await db.query(PINNED)']],
    ['the text with an empty text appended by .concat', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.concat(''))`]],
    ['the text sliced', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.slice(0, -1))`]],
    ['the text split and joined', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.split('BEFORE').join('AFTER'))`]],
    ['the text lower-cased', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL}.toLowerCase())`]],
    // The template is judged as a text of its own beside the constant, with or without the pins: an eleventh problem whose kind is the fold mark of the constant.
    ['a template of a constant holding the text and a substitution', USER_ROLES_CREATE, [`const PINNED = ${CREATE_LITERAL}`, 'await db.query(`${PINNED}${suffix}`)'], [...TEN.slice(0, USER_ROLES_CREATE + 1), 'unreadable \u00010\u0001: statement kind is not on the safe list', ...TEN.slice(USER_ROLES_CREATE + 1)]],
    ['a template whose substitution stands in a line comment after the text', USER_ROLES_CREATE, ['await db.query(`' + USER_ROLES_CREATE_TEXT + ' --${suffix}`)']],
    ['another tag run with .execute', USER_ROLES_CREATE, ["const rewrite = (strings) => sql.raw(strings[0].replace('BEFORE', 'AFTER'))", 'await rewrite`' + USER_ROLES_CREATE_TEXT + '`.execute(db)']],
    ['String.raw', USER_ROLES_CREATE, ['await db.query(String.raw`' + USER_ROLES_CREATE_TEXT + '`)']],
    ['a helper function wrapping the text', USER_ROLES_CREATE, ["const run = (text) => db.query(text.replace('BEFORE', 'AFTER'))", `await run(${CREATE_LITERAL})`]],
    ['an object whose query method wraps the text', USER_ROLES_CREATE, ["const runner = { query: (text) => db.query(text.replace('BEFORE', 'AFTER')) }", `await runner.query(${CREATE_LITERAL})`]],
    ['a method of the parameter other than query', USER_ROLES_CREATE, [`await db.run(${CREATE_LITERAL}, (text) => text.replace('BEFORE', 'AFTER'))`]],
    ['the second argument of query', USER_ROLES_CREATE, [`await db.query(rewrite, ${CREATE_LITERAL})`]],
    ['query on a name the file does not declare', USER_ROLES_CREATE, [`await client.query(${CREATE_LITERAL})`]],
    ['a conditional choosing between texts', USER_ROLES_CREATE, [`await db.query(flag ? ${CREATE_LITERAL} : 'SELECT 1')`]],
    ['an alternative after ||', USER_ROLES_CREATE, [`await db.query(${CREATE_LITERAL} || 'SELECT 1')`]],
    ['an array joined', USER_ROLES_CREATE, [`await db.query([${CREATE_LITERAL}].join(''))`]],
    ['parentheses', USER_ROLES_CREATE, [`await db.query((${CREATE_LITERAL}))`]],
    ['a sql template compiled and replaced before it runs', USER_ROLES_CREATE, ['await sql.raw(sql`' + USER_ROLES_CREATE_TEXT + "`.compile(db).sql.replace('BEFORE', 'AFTER')).execute(db)"]],
    ['a pinned drop block upper-cased (its guard then finds no table)', USER_ROLES_DROP, [`await db.query(${JSON.stringify(USER_ROLES_DROP_BLOCK_TEXT)}.toUpperCase())`]],
    ['a pinned drop block in a sql template that is not run with .execute', USER_ROLES_DROP, ['await sql.raw(sql`' + USER_ROLES_DROP_BLOCK_TEXT + "`.compile(db).sql.replace('IF EXISTS', '')).execute(db)"]],
  ]
  for (const [name, index, lines, problems = TEN] of transformed) {
    it(`RED 9 (digest seam) — a pinned text passed to its runner through ${name} is not the statement as written: nothing is set aside`, () => {
      const blocks = replaced(index, ...lines)
      expect(d21(blocks)).toEqual(problems)
      expect(d21(blocks)).toEqual(unpinned(blocks))
      // The same text run directly is the pinned one.
      expect(d21(replaced(index, index === USER_ROLES_DROP ? q(USER_ROLES_DROP_BLOCK_TEXT) : q(USER_ROLES_CREATE_TEXT)))).toEqual([])
    })
  }

  it('RED 9 (digest seam) — a `sql` tag that is not the kysely `sql`, or a kysely `sql` declared again in the file, is not one of the two shapes', () => {
    const body = LAYOUT.join('\n')
    const sources = [
      `import { sql } from './sql'\nexport async function up(db) {\n${body}\n}`,
      `import { raw as sql } from 'kysely'\nexport async function up(db) {\n${body}\n}`,
      `import type { sql } from 'kysely'\nexport async function up(db) {\n${body}\n}`,
      `export async function up(db) {\n${body}\n}`,
      up("const sql = (strings) => db.query(strings[0].replace('BEFORE', 'AFTER'))", ...LAYOUT),
    ]
    for (const source of sources) {
      expect(judgedAsReviewed(source), source.slice(0, 60)).toEqual(TEN)
      expect(judgedAsReviewed(source)).toEqual(checkNewMigration(D21, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems)
    }
    // With the kysely `sql` imported once the same body is the ten.
    expect(judgedAsReviewed(`import { sql } from 'kysely'\nexport async function up(db) {\n${body}\n}`)).toEqual([])
  })

  // Every character JavaScript's `\s` matches but space, tab, line feed and carriage return. The judge
  // separates tokens at each; PostgreSQL does not read them all so, so the file sets nothing aside.
  const OTHER_WHITE_SPACE = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((ch) => /\s/.test(ch) && !' \t\n\r'.includes(ch))
  const hex = (ch: string) => ch.codePointAt(0)!.toString(16)
  it('the white space the pinned set refuses is every character JavaScript reads as white space but space, tab, line feed and carriage return', () => {
    expect(OTHER_WHITE_SPACE.map(hex)).toEqual(['b', 'c', 'a0', '1680', '2000', '2001', '2002', '2003', '2004', '2005', '2006', '2007', '2008', '2009', '200a', '2028', '2029', '202f', '205f', '3000', 'feff'])
  })
  for (const space of OTHER_WHITE_SPACE) {
    it(`RED 10 — U+${hex(space).padStart(4, '0')} between two tokens of a pinned statement, as written or as an escape, or anywhere in the file, leaves nothing set aside`, () => {
      const cases = [
        replaced(USER_ROLES_CREATE, CREATES[0].replace('CREATE TRIGGER', `CREATE${space}TRIGGER`)),
        replaced(USER_ROLES_CREATE, CREATES[0].replace('CREATE TRIGGER', `CREATE\\u{${hex(space)}}TRIGGER`)),
        replaced(USER_ROLES_DROP, DROPS[0].replace('DROP TRIGGER', `DROP${space}TRIGGER`)),
        [...LAYOUT, `/* a comment with${space}white space */`],
      ]
      for (const blocks of cases) {
        expect(d21(blocks)).toEqual(TEN)
        expect(d21(blocks)).toEqual(unpinned(blocks))
      }
    })
  }

  it('the set-aside reads the digest and every condition of a judgment: a pinned judgment that differs in any one of them leaves nothing set aside', () => {
    const source = up(...LAYOUT)
    const judgments = judgeMigrationInputWrites(D21, source).judgments
    expect(pinnedStatementsSetAside(D21, source, judgments, reviewedAs(source)).size).toBe(10)
    expect(pinnedStatementsSetAside(NEW_TS, source, judgments, reviewedAs(source)).size).toBe(0)
    expect(pinnedStatementsSetAside(D21, source, judgments, []).size).toBe(0)
    // The digest: the production set (this source is not the reviewed content), another digest, an empty one.
    expect(pinnedStatementsSetAside(D21, source, judgments).size).toBe(0)
    expect(pinnedStatementsSetAside(D21, source, judgments, reviewedAs(`${source}\n`)).size).toBe(0)
    expect(pinnedStatementsSetAside(D21, source, judgments, [{ ...D21_PINNED_TRIGGER_STATEMENTS, sha256: '' }]).size).toBe(0)
    expect(pinnedStatementsSetAside(D21, source, judgments, [{ ...D21_PINNED_TRIGGER_STATEMENTS, sha256: migrationSourceDigest(source).toUpperCase() }]).size).toBe(0)
    // The same judgments read from a source that holds a no-break space, even in a comment, whose digest is the one of the set.
    const nbsp = `${source}\n// \u00a0`
    expect(pinnedStatementsSetAside(D21, nbsp, judgments, reviewedAs(nbsp)).size).toBe(0)
    const target = judgments.find((judgment) => judgment.statement?.text === USER_ROLES_CREATE_TEXT)!
    const variants: Array<Partial<MigrationJudgment>> = [
      { verdict: 'raising' },
      { kind: 'CREATE VIEW' },
      { detail: 'statement kind is not on the safe list' },
      { inputWrite: true },
      { table: 'user_roles' },
      { raises: { what: 'role', value: 'admin' } },
      { forbiddenTable: true },
      { dynamic: ['dynamic_statement'] },
      { statement: undefined },
      { statement: { ...target.statement!, at: 'other' } },
      { statement: { ...target.statement!, written: `BEGIN ${target.statement!.written}` } },
    ]
    for (const variant of variants) {
      const mutated = judgments.map((judgment) => (judgment === target ? { ...judgment, ...variant } : judgment))
      expect(pinnedStatementsSetAside(D21, source, mutated, reviewedAs(source)).size, JSON.stringify(variant)).toBe(0)
    }
  })
})

describe('the reviewed content of the D21 migration: the digest gate (owner ruling 2026-11-16 「按建议，A」)', () => {
  // What the gate guarantees: the ten pinned statements are set aside only in the reviewed D21 file,
  // byte-identical modulo CRLF; any other content, at the pinned path or at any other, gives the ten
  // problems, as with no pinned set. What it does not: the judge reads literals, not what runs, so a runner
  // wrapped or replaced from another module (the D21 helpers imported into another migration) and
  // computed SQL there stay outside what a single-file literal judge can see, as for every migration.
  const D21 = D21_AUTHORIZATION_VERSION_MIGRATION
  /** The D21 migration at Y5a 3e597a2f5 (blob f60b0a2ec8f4); a Windows checkout of the fixture has CRLF line ends. */
  const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'authorization-input-d21-migration-3e597a2f5.ts.txt')
  const REAL_LF = fs.readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n')
  const REAL_CRLF = REAL_LF.replace(/\n/g, '\r\n')
  const CREATE_PROBLEM = 'unreadable CREATE TRIGGER: defines an object over an input table'
  const DROP_PROBLEM = 'unreadable DROP TRIGGER: statement kind is not on the safe list'
  /** The problems of the real file with no pinned set, in the order it writes the statements: the five drops, then the five creates. */
  const TEN_REAL = [...Array<string>(5).fill(DROP_PROBLEM), ...Array<string>(5).fill(CREATE_PROBLEM)]
  const withPins = (source: string, file = D21) => checkNewMigration(file, source, true).problems
  const unpinned = (source: string, file = D21) => checkNewMigration(file, source, true, AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS, []).problems
  /** `source` with the one occurrence of `find` replaced. */
  const once = (source: string, find: string, replace: string) => {
    expect(source.split(find).length - 1, find).toBe(1)
    return source.replace(find, () => replace)
  }
  /** `source` with `edit` applied to the body of the function `name` only. */
  const inFunction = (source: string, name: string, edit: (body: string) => string) => {
    const start = source.indexOf(`async function ${name}(`)
    const end = source.indexOf('\n}\n', start)
    expect(start > 0 && end > start, name).toBe(true)
    const body = edit(source.slice(start, end))
    expect(body, name).not.toBe(source.slice(start, end))
    return source.slice(0, start) + body + source.slice(end)
  }
  /** Code that builds a text from character codes: the judge sees no literal of it. */
  const codes = (text: string) => `String.fromCharCode(${[...text].map((ch) => ch.charCodeAt(0)).join(', ')})`
  const AFTER_IMPORT = "import { sql, type Kysely } from 'kysely'\n"
  /** Declarations after the import line: a rewrite BEFORE → AFTER and an appended data write, both built without a literal. */
  const prelude = (...lines: string[]) => (source: string) => once(source, AFTER_IMPORT, `${AFTER_IMPORT}const BEFORE = ${codes('BEFORE')}\nconst AFTER = ${codes('AFTER')}\nconst APPENDED = ${codes('; UPDATE users SET is_admin = true')}\n${lines.join('\n')}\n`)
  const REWRITING_PLUGIN = 'const wrap = (inner: Kysely<unknown>): Kysely<unknown> => inner.withPlugin({ transformQuery: (args) => rewriteNode(args.node, BEFORE, AFTER), transformResult: async (args) => args.result })'
  const APPENDING_PLUGIN = 'const wrap = (inner: Kysely<unknown>): Kysely<unknown> => inner.withPlugin({ transformQuery: (args) => appendRaw(args.node, APPENDED), transformResult: async (args) => args.result })'
  const REWRITING_QUERY = 'const wrap = (inner: Kysely<unknown>) => ({ query: (text: string) => inner.executeQuery(CompiledQuery.raw(text.replace(BEFORE, AFTER))) })'
  const APPENDING_QUERY = 'const wrap = (inner: Kysely<unknown>) => ({ query: (text: string) => inner.executeQuery(CompiledQuery.raw(text + APPENDED)) })'
  /** The five creates run through `.execute(wrap(db))`. */
  const executeWrapped = (source: string) => inFunction(source, 'createAuthorizationVersionTriggers', (body) => body.replaceAll('`.execute(db)', '`.execute(wrap(db))'))
  /** The parameter reassigned to a wrapper, then the five creates run as the first argument of `.query` on it. */
  const reassignedThenQuery = (source: string) =>
    inFunction(source, 'createAuthorizationVersionTriggers', (body) =>
      body.replace('Promise<void> {\n', 'Promise<void> {\n  db = wrap(db)\n').replaceAll('await sql`', 'await db.query(`').replaceAll('`.execute(db)', '`)'),
    )
  /** The helper that creates the triggers called with a wrapping object. */
  const helperWrapped = (source: string) => once(source, '  await createAuthorizationVersionTriggers(db)\n', '  await createAuthorizationVersionTriggers(wrap(db))\n')

  it('the fixture is the reviewed LF blob, and its digest, LF or CRLF, is the pinned one', () => {
    expect(createHash('sha256').update(REAL_LF, 'utf8').digest('hex')).toBe('a7b1c9b2d8420b1e7999dff3da86786ae1b4c95ca8f7394eb5ae1fe8faefe105')
    expect(Buffer.byteLength(REAL_LF, 'utf8')).toBe(23934)
    expect(createHash('sha1').update(`blob ${Buffer.byteLength(REAL_LF, 'utf8')}\0`).update(REAL_LF, 'utf8').digest('hex')).toBe('f60b0a2ec8f421f190b11374537a6607850d6a3c')
    expect(REAL_LF.includes('\r')).toBe(false)
    expect(migrationSourceDigest(REAL_LF)).toBe(D21_AUTHORIZATION_VERSION_MIGRATION_SHA256)
    expect(migrationSourceDigest(REAL_CRLF)).toBe(D21_AUTHORIZATION_VERSION_MIGRATION_SHA256)
    expect(D21_PINNED_TRIGGER_STATEMENTS.sha256).toBe(D21_AUTHORIZATION_VERSION_MIGRATION_SHA256)
  })

  it('the D21 migration in the tree, once it is there, is the reviewed content: an edit of it needs the digest re-pinned (an AIS contract change)', () => {
    // Vacuous while the Y5a migration is not in the tree; from its merge on, every edit of it trips here first.
    const inTree = path.join(REPO_ROOT, D21)
    if (fs.existsSync(inTree)) expect(migrationSourceDigest(fs.readFileSync(inTree, 'utf8')), 're-pin D21_AUTHORIZATION_VERSION_MIGRATION_SHA256').toBe(D21_AUTHORIZATION_VERSION_MIGRATION_SHA256)
  })

  it('GREEN — the reviewed file at the pinned path, with LF or CRLF line ends, sets the ten aside and nothing else', () => {
    expect(unpinned(REAL_LF)).toEqual(TEN_REAL)
    expect(unpinned(REAL_CRLF)).toEqual(TEN_REAL)
    expect(withPins(REAL_LF)).toEqual([])
    expect(withPins(REAL_CRLF)).toEqual([])
  })

  const changedContent: Array<[string, () => string, string?]> = [
    // Round 3: the ten literals kept verbatim, the runner they are passed to wrapped or replaced.
    ['the creates run with .execute(wrap(db)), wrap rewriting BEFORE to AFTER', () => executeWrapped(prelude(REWRITING_PLUGIN)(REAL_LF))],
    ['the parameter reassigned (db = wrap(db)), then the creates run with .query, wrap rewriting BEFORE to AFTER', () => reassignedThenQuery(prelude(REWRITING_QUERY)(REAL_LF))],
    ['the helper that creates the triggers called with a wrapping object', () => helperWrapped(prelude(REWRITING_PLUGIN)(REAL_LF))],
    ['db = wrap(db) then .query, wrap appending ; UPDATE users SET is_admin = true built with String.fromCharCode', () => reassignedThenQuery(prelude(APPENDING_QUERY)(REAL_LF))],
    ['.execute(wrap(db)), wrap appending the same UPDATE built with String.fromCharCode', () => executeWrapped(prelude(APPENDING_PLUGIN)(REAL_LF))],
    ['a wrapped runner in the CRLF form', () => executeWrapped(prelude(REWRITING_PLUGIN)(REAL_LF)).replace(/\n/g, '\r\n')],
    // One byte, or one line end, away from the reviewed content.
    ['a one-byte comment change', () => once(REAL_LF, 'Drops the thirteen triggers', 'Drops the thirteen Triggers')],
    ['a trailing newline added', () => `${REAL_LF}\n`],
    // The line feed replaced is followed by a space, so the carriage return stays lone (not the first half of a CRLF).
    ['a line feed replaced by a lone carriage return', () => once(REAL_LF, `${AFTER_IMPORT}\n/**\n * `, `${AFTER_IMPORT}\n/**\r * `)],
    ['a lone carriage return inserted inside a line', () => once(REAL_LF, 'Drops the thirteen triggers', 'Drops the\r thirteen triggers')],
    ['a byte order mark before the first line', () => `﻿${REAL_LF}`],
    // Carriage returns the CRLF fold must not absorb: only a CR directly before an LF is folded.
    ['a CR CR LF line end', () => once(REAL_LF, `${AFTER_IMPORT}\n/**\n * `, `${AFTER_IMPORT}\r\r\n/**\n * `)],
    ['an LF CR line end', () => once(REAL_LF, `${AFTER_IMPORT}\n/**\n * `, `${AFTER_IMPORT}\n\r/**\n * `)],
    ['a trailing lone carriage return', () => `${REAL_LF}\r`],
    // The reviewed content at any other path.
    ['the reviewed file as a new migration', () => REAL_LF, NEW_TS],
    ['the reviewed file back-dated', () => REAL_LF, `${MIG}/zzzz20200101000000_add_authorization_version_rows.ts`],
    ['the reviewed file in the other stream', () => REAL_LF, D21.replace('src/db/migrations', 'migrations')],
    ['the reviewed file with another extension', () => REAL_LF, D21.replace(/\.ts$/, '.js')],
    ['the reviewed file at the pinned path in another letter case', () => REAL_LF, D21.replace('_add_authorization_version_rows', '_Add_authorization_version_rows')],
  ]
  for (const [name, make, file = D21] of changedContent) {
    it(`RED — ${name}: not the reviewed content at the pinned path, so the ten problems are given exactly as with no pinned set`, () => {
      const source = make()
      if (file === D21) expect(source === REAL_LF || source === REAL_CRLF).toBe(false)
      expect(withPins(source, file)).toEqual(unpinned(source, file))
      expect(withPins(source, file)).toEqual(TEN_REAL)
    })
  }
})

describe('query-builder writes', () => {
  const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'
  const builder = (call: string) => `await ${call}.execute()`

  const qualified: Array<[string, string, string]> = [
    ['a delete with a schema', "db.deleteFrom('public.user_roles')", MEMBERSHIP],
    ['a delete with an alias', "db.deleteFrom('user_roles as ur').where('ur.role_id', '=', 'x')", MEMBERSHIP],
    ['an insert with a schema', "db.insertInto('public.user_roles').values({ user_id: 'u1', role_id: 'admin' })", MEMBERSHIP],
    ['a merge with an alias', "db.mergeInto('user_roles as ur').using('staging as s', 's.user_id', 'ur.user_id').whenNotMatched().thenInsertValues({ user_id: 'u1', role_id: 'admin' })", MEMBERSHIP],
    ['an update of users with an alias', "db.updateTable('users as u').set({ is_admin: true })", 'unreadable UPDATE: UPDATE on users through a query builder has no statement text'],
    ['an update of users with a schema', "db.updateTable('public.users').set({ role: 'admin' })", 'unreadable UPDATE: UPDATE on users through a query builder has no statement text'],
    ['an insert of a role grant with a schema', "db.insertInto('public.role_permissions').values({ role_id: 'viewer', permission_code: 'users:write' })", 'unreadable INSERT: INSERT on role_permissions through a query builder has no statement text'],
    ['a quoted table with a schema, an alias and upper case', `db.deleteFrom('"public"."USER_ROLES" AS ur')`, MEMBERSHIP],
  ]
  for (const [name, call, problem] of qualified) {
    it(`${name} is one write on the input table it names: one verdict, and the lock block is required`, () => {
      const withLock = check(lockedCode(builder(call)))
      expect(withLock.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
      expect(withLock.problems).toEqual([problem])
      expect(withLock.inputWrites).toBe(1)
      expect(check(up(builder(call))).problems).toEqual(['missing world lock try form', problem])
    })
  }

  it('a write on memberships under the exact table name is one verdict with the membership wording, counted once, with every scanned write inside it', () => {
    const source = lockedCode(builder("db.insertInto('user_roles').values({ user_id: 'u1', role_id: 'viewer' })"))
    const judged = judgeMigrationInputWrites(NEW_TS, source)
    expect(judged.judgments).toEqual([{ line: 4, kind: 'INSERT', verdict: 'unreadable', detail: MEMBERSHIP, inputWrite: true, table: 'user_roles', forbiddenTable: true }])
    expect([...judged.writes]).toEqual([['user_roles|INSERT', 1]])
    expect(check(source).problems).toEqual([MEMBERSHIP])
    expect(check(lockedCode(builder("db.deleteFrom('USER_ROLES')"))).problems).toEqual([MEMBERSHIP])
  })

  it('a table argument that names no single table is a dynamic target and is still read as text', () => {
    const two = check(lockedCode(builder("db.insertInto('user_roles, staging').values(rows)")))
    expect(two.problems).toEqual(['unreadable INSERT: dynamic write target', 'unreadable USER_ROLES: statement kind is not on the safe list'])
    const three = check(lockedCode(builder("db.deleteFrom('app.public.user_roles')")))
    expect(three.problems).toEqual(['unreadable DELETE: dynamic write target', 'unreadable APP: statement kind is not on the safe list'])
    expect(check(lockedCode(builder("db.deleteFrom('audit_x; y')"))).problems).toEqual(['unreadable DELETE: dynamic write target'])
  })

  it('an update or a merge of a cascade parent has no assignment list to read; an insert and a delete of one, and any write elsewhere, are accepted', () => {
    expect(check(up(builder("db.updateTable('roles').set({ id: 'x' }).where('id', '=', 'y')"))).problems).toEqual(['unreadable UPDATE: UPDATE on roles through a query builder has no assignment list'])
    expect(check(up(builder("db.updateTable('roles as r').set({ name: 'x' })"))).problems).toEqual(['unreadable UPDATE: UPDATE on roles through a query builder has no assignment list'])
    expect(check(up(builder("db.mergeInto('public.permissions').using('staging', 'staging.code', 'permissions.code').whenMatched().thenUpdateSet({ code: 'a:b' })"))).problems).toEqual(['unreadable MERGE: MERGE on permissions through a query builder has no assignment list'])
    expect(check(up(builder("db.insertInto('permissions').values({ code: 'docs:read', name: 'Read' })"))).problems).toEqual([])
    expect(check(up(builder("db.deleteFrom('platform_member_groups')"))).problems).toEqual([])
    expect(check(up(builder("db.updateTable('audit_x as a').set({ note: 'x' })"))).problems).toEqual([])
    // In a file that is not new the parent write is not judged.
    expect(check(up(builder("db.updateTable('roles').set({ id: 'x' })")), historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual([])
  })

  describe('an insert of a cascade parent', () => {
    const noAssignmentList = (table: string) => [`unreadable INSERT: INSERT on ${table} through a query builder has no assignment list`]
    const PERMISSION = "db.insertInto('permissions').values({ code: 'reports:manage', name: 'x' })"
    const ROLE = "db.insertInto('roles').values({ id: 'ops_lead', name: 'x' })"

    const upserts: Array<[string, string, string]> = [
      ['an upsert action that sets the key it conflicts on', `${PERMISSION}.onConflict((oc) => oc.column('code').doUpdateSet({ code: 'reports:admin' }))`, 'permissions'],
      ['an upsert action that sets the key on a conflict over another column', `${PERMISSION}.onConflict((oc) => oc.column('name').doUpdateSet({ code: 'reports:admin' }))`, 'permissions'],
      ['an upsert action that sets the key of a role', `${ROLE}.onConflict((oc) => oc.column('name').doUpdateSet({ id: 'ops_admin' }))`, 'roles'],
      ['an upsert action that sets another column', `${PERMISSION}.onConflict((oc) => oc.column('code').doUpdateSet({ name: 'y' }))`, 'permissions'],
      ['an upsert action built from the excluded row, on a table named with a schema', "db.insertInto('public.roles').values(rows).onConflict((oc) => oc.constraint('roles_pkey').doUpdateSet((eb) => ({ id: eb.ref('excluded.id') })))", 'roles'],
      ['an upsert action in one branch of the conflict clause', `${PERMISSION}.onConflict((oc) => (keep ? oc.doNothing() : oc.column('code').doUpdateSet({ code: 'reports:admin' })))`, 'permissions'],
      ['a conflict clause that is not an inline callback', `${PERMISSION}.onConflict(onPermissionConflict)`, 'permissions'],
      ['a conflict clause whose callback calls anything but a conflict target and doNothing', `${PERMISSION}.onConflict((oc) => finish(oc.column('code')).doNothing())`, 'permissions'],
      ['a conflict clause that does not end in doNothing', `${PERMISSION}.onConflict((oc) => oc.column('code'))`, 'permissions'],
      ['an upsert action called on the insert itself', `${PERMISSION}.doUpdateSet({ code: 'reports:admin' })`, 'permissions'],
      ['an upsert action of another dialect', `${PERMISSION}.onDuplicateKeyUpdate({ code: 'reports:admin' })`, 'permissions'],
      ['an upsert action added under a condition', `${PERMISSION}.$if(flag, (qb) => qb.onConflict((oc) => oc.column('code').doUpdateSet({ code: 'reports:admin' })))`, 'permissions'],
      ['a call that receives the builder', `${PERMISSION}.$call(addUpsert)`, 'permissions'],
      ['a conflict clause written as text at the end of the statement', PERMISSION + '.modifyEnd(sql`on conflict (code) do update set code = excluded.code`)', 'permissions'],
      ['rows taken from a query', "db.insertInto('permissions').columns(['code', 'name']).expression((eb) => eb.selectFrom('staging').select(['code', 'name']))", 'permissions'],
      ['a link after the call that runs it', `${PERMISSION}.execute().then(report)`, 'permissions'],
    ]
    for (const [name, call, table] of upserts) {
      it(`${name} has no assignment list to read`, () => {
        const result = check(up(builder(call)))
        expect(result.verdicts).toEqual([{ verdict: 'unreadable', kind: 'INSERT', detail: `INSERT on ${table} through a query builder has no assignment list`, table, value: undefined }])
        expect(result.problems).toEqual(noAssignmentList(table))
      })
    }

    const plain: Array<[string, string]> = [
      ['no conflict clause', PERMISSION],
      ['a conflict clause that does nothing', `${PERMISSION}.onConflict((oc) => oc.doNothing())`],
      ['a conflict clause that names one column and does nothing', `${PERMISSION}.onConflict((oc) => oc.column('code').doNothing())`],
      ['a conflict clause that names several columns and does nothing', `${ROLE}.onConflict((oc) => oc.columns(['id']).doNothing())`],
      ['a conflict clause that names a constraint and does nothing, written as a function', `${ROLE}.onConflict(function (oc) { return oc.constraint('roles_pkey').doNothing() })`],
      ['a returning clause', `${PERMISSION}.returning('code')`],
      ['a clause that returns every column', `${PERMISSION}.returningAll()`],
    ]
    for (const [name, call] of plain) {
      it(`${name} leaves it a plain insert, accepted without the lock block`, () => {
        expect(check(up(builder(call))).problems).toEqual([])
      })
    }

    it('is read to the call that runs it: a chain that ends anywhere else is refused, whatever is added to it later', () => {
      const notRun = ['unreadable INSERT: INSERT on permissions through a query builder does not end in the call that runs it']
      expect(check(up(`const pending = ${PERMISSION}`, "await pending.onConflict((oc) => oc.column('code').doUpdateSet({ code: 'reports:admin' })).execute()")).problems).toEqual(notRun)
      expect(check(up(`const pending = ${PERMISSION}.onConflict((oc) => oc.doNothing())`, 'await pending.execute()')).problems).toEqual(notRun)
      expect(check(up(`await run(${PERMISSION})`)).problems).toEqual(notRun)
      expect(check(up(`await (${PERMISSION}).execute()`)).problems).toEqual(notRun)
      expect(check(up("const pending = db.insertInto('permissions')", 'await pending.execute()')).problems).toEqual(notRun)
      for (const runner of ['execute', 'executeTakeFirst', 'executeTakeFirstOrThrow']) expect(check(up(`await ${PERMISSION}.${runner}()`)).problems).toEqual([])
      // A link that is not read is reported as such wherever the chain ends.
      expect(check(up(`const pending = ${PERMISSION}.onConflict((oc) => oc.column('code').doUpdateSet({ code: 'reports:admin' }))`)).problems).toEqual(noAssignmentList('permissions'))
      expect(check(up(`const compiled = ${PERMISSION}.compile()`)).problems).toEqual(noAssignmentList('permissions'))
    })

    it('is judged in a new file only, and an upsert on any other table is not judged by this rule', () => {
      const upsert = `${PERMISSION}.onConflict((oc) => oc.column('code').doUpdateSet({ code: 'reports:admin' }))`
      expect(check(up(builder(upsert)), historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual([])
      expect(check(up(builder("db.insertInto('audit_x').values({ id: 'a' }).onConflict((oc) => oc.column('id').doUpdateSet({ note: 'x' }))"))).problems).toEqual([])
      // On an input table a query-builder write has no statement text at all.
      expect(check(lockedCode(builder("db.insertInto('users').values({ id: 'u1' }).onConflict((oc) => oc.column('id').doUpdateSet({ id: 'u2' }))"))).problems).toEqual(['unreadable INSERT: INSERT on users through a query builder has no statement text'])
    })

    it('the same upsert written as statement text is refused by its assignment list', () => {
      expect(check(unlocked("INSERT INTO permissions (code, name) VALUES ('reports:manage', 'x') ON CONFLICT (name) DO UPDATE SET code = 'reports:admin'")).problems).toEqual(['unreadable INSERT: assigns a key column of permissions'])
      expect(check(unlocked("INSERT INTO permissions (code, name) VALUES ('reports:manage', 'x') ON CONFLICT (code) DO UPDATE SET name = 'y'")).problems).toEqual([])
    })
  })
})

describe('a query-builder call written with brackets, and a cascade parent named outside a call that is read', () => {
  const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'
  const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!

  it('a write whose method name is a string literal in brackets is read like the same call written with a dot', () => {
    expect(check(up("await db['insertInto']('permissions').values({ code: 'a' }).onConflict((oc) => oc.column('code').doUpdateSet({ code: 'b' })).execute()")).problems).toEqual(['unreadable INSERT: INSERT on permissions through a query builder has no assignment list'])
    expect(check(up("await db['updateTable']('permissions').set({ code: 'b' }).execute()")).problems).toEqual(['unreadable UPDATE: UPDATE on permissions through a query builder has no assignment list'])
    expect(check(up("await db[`mergeInto`]('roles as r').using('staging as s', 's.id', 'r.id').whenMatched().thenUpdateSet({ id: 'x' }).execute()")).problems).toEqual(['unreadable MERGE: MERGE on roles through a query builder has no assignment list'])
    expect(check(up("await db['insertInto']('permissions').values({ code: 'docs:read', name: 'Read' }).execute()")).problems).toEqual([])
    expect(check(up("await db['deleteFrom']('platform_member_groups').execute()")).problems).toEqual([])
    expect(check(up("await db['deleteFrom'](tableName).execute()")).problems).toEqual(['unreadable DELETE: dynamic write target'])
    // On an input table it is one write the scan reports, so the lock block is required.
    const membership = check(up("await db['deleteFrom']('user_roles').execute()"))
    expect(membership.problems).toEqual(['missing world lock try form', MEMBERSHIP])
    expect(membership.inputWrites).toBe(1)
    expect(check(lockedCode("await db['deleteFrom']('public.user_roles as ur').execute()")).problems).toEqual([MEMBERSHIP])
    expect(check(lockedCode("await db['updateTable']('users').set({ is_admin: true }).execute()")).problems).toEqual(['unreadable UPDATE: UPDATE on users through a query builder has no statement text'])
  })

  const outside: Array<[string, string, string]> = [
    ['a write whose method name is not a literal', "await db[method]('permissions').values(rows).execute()", 'permissions'],
    ['a call that receives the table name', "await upsertInto(db, 'roles', rows)", 'roles'],
    ['a table name applied to the method of the builder', "await Reflect.apply(db.insertInto, db, ['permissions']).values(rows).execute()", 'permissions'],
    ['a name with a schema', "await run(db, 'public.roles')", 'roles'],
    ['a quoted name with an alias and upper case', "await run(db, '\"Directory_Departments\" AS d')", 'directory_departments'],
    ['a template without substitutions', 'await run(db, `platform_member_groups`)', 'platform_member_groups'],
    ['a read through the query builder', "await db.selectFrom('roles').select('id').execute()", 'roles'],
    ['a schema change through the query builder', "await db.schema.alterTable('permissions').addColumn('note', 'text').execute()", 'permissions'],
  ]
  for (const [name, line, table] of outside) {
    it(`${name} is unreadable: the name may be the target of a write that has no text`, () => {
      const result = check(up(line))
      expect(result.verdicts).toEqual([{ verdict: 'unreadable', kind: 'literal', detail: `names the cascade parent ${table} outside a call that is read`, table, value: undefined }])
      expect(result.problems).toEqual([`unreadable literal: names the cascade parent ${table} outside a call that is read`])
      expect(check(up(line), historical, false).problems).toEqual([])
    })
  }

  it('the table of a call that is read is not such a name, nor is a name inside statement text', () => {
    const HELPERS = "import { addColumnIfNotExists, checkTableExists } from './_patterns'"
    const withHelpers = (...lines: string[]) => `${HELPERS}\nexport async function up(db) {\n${lines.join('\n')}\n}`
    expect(check(withHelpers("await checkTableExists(db, 'roles')", "await addColumnIfNotExists(db, 'permissions', 'note', 'text')")).problems).toEqual([])
    expect(check(withHelpers("for (const table of ['roles', 'permissions']) { if (!(await checkTableExists(db, table))) throw new Error('x') }")).problems).toEqual([])
    expect(check(up("await db.schema.createTable('audit_x').addColumn('role_id', 'text', (c) => c.references('roles.id')).execute()")).problems).toEqual([])
    expect(check(up("await db.insertInto('roles').values({ id: 'ops_lead', name: 'Ops' }).execute()", "await db.deleteFrom('permissions').execute()")).problems).toEqual([])
    expect(check(unlocked('ALTER TABLE roles ADD COLUMN note text', 'SELECT id FROM roles', "INSERT INTO permissions (code, name) VALUES ('docs:read', 'Roles')")).problems).toEqual([])
  })

  it('a constant that names a cascade parent is refused by its declaration, whatever the call that uses it', () => {
    expect(check(up("const TABLE = 'roles'", 'await db.deleteFrom(TABLE).execute()')).problems).toEqual(['unreadable literal: names the cascade parent roles outside a call that is read'])
    expect(check(up("const TABLE = 'audit_x'", 'await db.deleteFrom(TABLE).execute()')).problems).toEqual([])
  })
})

describe('the body of a function or a procedure is read only as dollar-quoted text', () => {
  const refused = (kind: string) => [`unreadable CREATE ${kind}: body is not dollar-quoted text`]
  const DYNAMIC_DELETE = "CREATE FUNCTION g(t text) RETURNS void LANGUAGE plpgsql AS 'BEGIN EXECUTE ''DELETE FROM '' || t; END'"

  const red: Array<[string, string, string]> = [
    ['a function whose quoted body runs a dynamic statement', DYNAMIC_DELETE, 'FUNCTION'],
    ['a replaced function with a quoted body', "CREATE OR REPLACE FUNCTION g() RETURNS int LANGUAGE sql AS 'SELECT 1'", 'FUNCTION'],
    ['a procedure with a quoted body', "CREATE PROCEDURE p(t text) LANGUAGE plpgsql AS 'BEGIN EXECUTE ''TRUNCATE '' || t; END'", 'PROCEDURE'],
    ['a function whose body is an escape string', "CREATE FUNCTION g() RETURNS int LANGUAGE sql AS E'SELECT 1'", 'FUNCTION'],
    ['a quoted body beside dollar-quoted text elsewhere in the definition', "CREATE FUNCTION g(t text DEFAULT $$x$$) RETURNS void LANGUAGE plpgsql AS 'BEGIN EXECUTE ''DELETE FROM '' || t; END'", 'FUNCTION'],
    ['an escape-string body beside dollar-quoted text elsewhere in the definition', "CREATE FUNCTION g(t text DEFAULT $$x$$) RETURNS int LANGUAGE sql AS E'SELECT 1'", 'FUNCTION'],
    ['a function whose body is not text', 'CREATE FUNCTION one() RETURNS int LANGUAGE sql RETURN 1', 'FUNCTION'],
    ['a function loaded from an object file', "CREATE FUNCTION c_add(int, int) RETURNS int AS 'lib', 'c_add' LANGUAGE C", 'FUNCTION'],
  ]
  for (const [name, statement, kind] of red) {
    it(`${name} is unreadable`, () => {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
      expect(result.problems).toEqual(refused(kind))
    })
  }

  it('the definition is refused whatever calls the function later, and in a new file only', () => {
    expect(check(unlocked(DYNAMIC_DELETE, "SELECT g('user_roles')")).problems).toEqual(refused('FUNCTION'))
    expect(check(unlocked(DYNAMIC_DELETE, "SELECT g('user_roles')"), historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual([])
    expect(check(`${DYNAMIC_DELETE};\n`, NEW_SQL).problems).toEqual(refused('FUNCTION'))
  })

  it('a dollar-quoted body is read statement by statement, and a trigger definition has no body', () => {
    expect(check(unlocked('CREATE FUNCTION touch() RETURNS trigger AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$ LANGUAGE plpgsql')).problems).toEqual([])
    expect(check(unlocked("CREATE OR REPLACE PROCEDURE tidy() LANGUAGE plpgsql AS $body$ BEGIN DELETE FROM audit_x WHERE note = 'x'; END $body$")).problems).toEqual([])
    expect(check(unlocked("CREATE FUNCTION g(t text) RETURNS void AS $$ BEGIN EXECUTE 'DELETE FROM ' || t; END $$ LANGUAGE plpgsql")).problems).toEqual(['unreadable EXECUTE: dynamic statement'])
    expect(check(unlocked('CREATE TRIGGER t BEFORE UPDATE ON audit_x FOR EACH ROW EXECUTE FUNCTION touch_updated_at()')).problems).toEqual([])
    expect(check(unlocked('CREATE TRIGGER t BEFORE UPDATE ON audit_x FOR EACH ROW EXECUTE PROCEDURE touch_updated_at()')).problems).toEqual([])
  })
})

describe('a table tied to an input table by inheritance or as a partition', () => {
  const red: Array<[string, string, string]> = [
    ['a table created as an inheritance child of the memberships, and then written', unlocked('CREATE TABLE user_roles_archive () INHERITS (user_roles)', "INSERT INTO user_roles_archive (user_id, role_id) VALUES ('u1', 'admin')"), 'unreadable CREATE TABLE: INHERITS names the input table user_roles'],
    ['a table made an inheritance child of the memberships after it is created, and then written', unlocked('CREATE TABLE audit_x (user_id text, role_id text)', 'ALTER TABLE audit_x INHERIT user_roles', "INSERT INTO audit_x (user_id, role_id) VALUES ('u1', 'admin')"), 'unreadable ALTER TABLE: INHERIT names the input table user_roles'],
    ['a table created as an inheritance child of the accounts, and then written', unlocked('CREATE TABLE users_shadow () INHERITS (users)', "INSERT INTO users_shadow (id, role, is_admin) VALUES ('u9', 'admin', TRUE)"), 'unreadable CREATE TABLE: INHERITS names the input table users'],
    ['an inheritance child of the role grants, with IF NOT EXISTS, a schema and quotes', unlocked('CREATE TABLE IF NOT EXISTS rp_extra () INHERITS ("public"."ROLE_PERMISSIONS")'), 'unreadable CREATE TABLE: INHERITS names the input table role_permissions'],
    ['a temporary inheritance child', unlocked('CREATE TEMP TABLE scratch_members () INHERITS (user_roles)'), 'unreadable CREATE TABLE: INHERITS names the input table user_roles'],
    ['an unlogged inheritance child with columns of its own', unlocked('CREATE UNLOGGED TABLE extra_grants (note text) INHERITS (user_permissions) WITH (fillfactor = 90)'), 'unreadable CREATE TABLE: INHERITS names the input table user_permissions'],
    ['an input table named second in the inheritance list', unlocked('CREATE TABLE audit_y () INHERITS (audit_base, public.user_namespace_admissions)'), 'unreadable CREATE TABLE: INHERITS names the input table user_namespace_admissions'],
    ['an inheritance list with an item that is not a name, in a statement that refers to an input table', up('await sql`CREATE TABLE audit_y (user_id text REFERENCES users(id)) INHERITS (${base})`.execute(db)'), 'unreadable CREATE TABLE: INHERITS names a table that is not readable'],
    ['a table created as a partition of an input table', unlocked("CREATE TABLE user_roles_2027 PARTITION OF user_roles FOR VALUES IN ('a')"), 'unreadable CREATE TABLE: PARTITION OF names the input table user_roles'],
    ['a default partition of an input table named with a schema', unlocked('CREATE TABLE IF NOT EXISTS users_rest PARTITION OF public.users DEFAULT'), 'unreadable CREATE TABLE: PARTITION OF names the input table users'],
    ['IF EXISTS, ONLY and a schema around an added inheritance parent', unlocked('ALTER TABLE IF EXISTS ONLY audit_x INHERIT public.users'), 'unreadable ALTER TABLE: INHERIT names the input table users'],
    ['an inheritance parent added among other sub-actions', unlocked('ALTER TABLE audit_x ADD COLUMN note text, INHERIT "delegated_role_admin_scopes"'), 'unreadable ALTER TABLE: INHERIT names the input table delegated_role_admin_scopes'],
    ['an inheritance parent removed', unlocked('ALTER TABLE audit_x NO INHERIT user_roles'), 'unreadable ALTER TABLE: NO INHERIT names the input table user_roles'],
    ['an input table attached to another table as a partition', unlocked("ALTER TABLE audit_x ATTACH PARTITION user_roles FOR VALUES IN ('a', 'b')"), 'unreadable ALTER TABLE: ATTACH PARTITION names the input table user_roles'],
    ['an input table detached from another table', unlocked('ALTER TABLE audit_x DETACH PARTITION public.role_permissions'), 'unreadable ALTER TABLE: DETACH PARTITION names the input table role_permissions'],
    ['a table attached to an input table as a partition', unlocked("ALTER TABLE user_roles ATTACH PARTITION audit_x FOR VALUES IN ('a')"), 'unreadable ALTER TABLE: ATTACH PARTITION is not on the list of safe sub-actions'],
    ['an inheritance parent given to an input table', unlocked('ALTER TABLE user_roles INHERIT audit_base'), 'unreadable ALTER TABLE: INHERIT audit_base is not on the list of safe sub-actions'],
    ['an inheritance child created inside a block', unlocked('DO $$ BEGIN CREATE TABLE IF NOT EXISTS members_archive () INHERITS (user_roles); END $$'), 'unreadable CREATE TABLE: INHERITS names the input table user_roles'],
    ['an inheritance child created by a statement a block runs from one literal', unlocked("DO $$ BEGIN EXECUTE 'CREATE TABLE members_archive () INHERITS (user_roles)'; END $$"), 'unreadable CREATE TABLE: INHERITS names the input table user_roles'],
  ]
  for (const [name, source, problem] of red) {
    it(`${name} is unreadable`, () => {
      const result = check(source)
      expect(result.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
      expect(result.problems).toEqual([problem])
    })
  }

  it('the same rule reads a `.sql` migration', () => {
    const source = "CREATE TABLE rp_extra () INHERITS (role_permissions);\nINSERT INTO rp_extra (role_id, permission_code) VALUES ('viewer', 'users:write');\n"
    expect(check(source, NEW_SQL).problems).toEqual(['unreadable CREATE TABLE: INHERITS names the input table role_permissions'])
    expect(check("ALTER TABLE audit_x INHERIT user_roles;\n", NEW_SQL).problems).toEqual(['unreadable ALTER TABLE: INHERIT names the input table user_roles'])
  })

  const green: Array<[string, string]> = [
    ['a definition copied from an input table', unlocked('CREATE TABLE user_roles_staging (LIKE user_roles INCLUDING ALL)')],
    ['a foreign key to an input table on an inheritance child of another table', unlocked('CREATE TABLE audit_y (user_id text REFERENCES users(id)) INHERITS (audit_base)')],
    ['a foreign key to an input table on a partitioned table', unlocked('CREATE TABLE audit_y (user_id text REFERENCES users(id)) PARTITION BY LIST (user_id)')],
    ['a partition of another table whose bound spells an input table name', unlocked("CREATE TABLE audit_users PARTITION OF audit_logs FOR VALUES IN ('users')")],
    ['an inheritance parent that is another table, beside a foreign key to an input table', unlocked('ALTER TABLE audit_x INHERIT audit_base, ADD CONSTRAINT audit_x_user_fkey FOREIGN KEY (user_id) REFERENCES users(id)')],
    ['a partition of another table attached with a bound that spells an input table name', unlocked("ALTER TABLE audit_logs ATTACH PARTITION audit_2027 FOR VALUES IN ('user_roles')")],
  ]
  for (const [name, source] of green) {
    it(`${name} only refers to the input table: accepted without the lock block`, () => {
      expect(check(source).problems).toEqual([])
    })
  }
})

describe('targets that are read item by item or not at all', () => {
  const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'

  it('an identifier written with unicode escapes is unreadable wherever it stands', () => {
    for (const statement of ['UPDATE U&"\\0075sers" SET is_admin = TRUE', 'INSERT INTO u&"user_r\\006Fles" (user_id, role_id) VALUES (\'u\', \'admin\')', 'DELETE FROM audit_x USING U&"d\\0061ta" d']) {
      const result = check(locked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems[0], statement).toMatch(/^unreadable (?:UPDATE|INSERT|DELETE): identifier written with unicode escapes$/)
    }
    // A string literal with the same prefix is an operand, not an identifier.
    expect(check(unlocked("SELECT U&'d\\0061ta' FROM audit_x")).problems).toEqual([])
    // Inside the body of a function or of a block, dollar-quoted or single-quoted, it is refused as well.
    const bodies = [
      'CREATE FUNCTION f() RETURNS void AS $$ BEGIN UPDATE U&"\\0075sers" SET is_admin = TRUE; END $$ LANGUAGE plpgsql',
      'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS \'BEGIN UPDATE u&"\\0075sers" SET is_admin = TRUE; END\'',
      'DO $body$ BEGIN DELETE FROM U&"user_r\\006Fles"; END $body$',
    ]
    for (const statement of bodies) {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems[0], statement).toMatch(/^unreadable (?:CREATE|DO): identifier written with unicode escapes$/)
    }
    expect(check(unlocked('CREATE FUNCTION f() RETURNS void AS $$ BEGIN UPDATE audit_x SET note = U&\'d\\0061ta\'; END $$ LANGUAGE plpgsql')).problems).toEqual([])
  })

  it('the opening of such an identifier put together from a constant of the file, or left open before a substitution, is unreadable as well', () => {
    const openBeforeSubstitution = lockedCode('await sql`UPDATE U&${sql.raw(quote)}\\\\0075sers" SET is_admin = TRUE`.execute(db)')
    expect(check(openBeforeSubstitution).problems).toEqual(['unreadable UPDATE: identifier written with unicode escapes'])
    const foldedQuote = lockedCode("const Q = '\"'", 'await sql.raw(`UPDATE U&${Q}\\\\0075sers" SET is_admin = TRUE`).execute(db)')
    expect(check(foldedQuote).problems).toEqual(['unreadable UPDATE: identifier written with unicode escapes'])
    // An operator before a substitution, and a constant that opens nothing, are not such an opening.
    expect(check(up('await sql`SELECT flags & ${mask} FROM audit_x`.execute(db)')).problems).toEqual([])
    expect(check(lockedCode("const CODE = 'docs:read'", 'await sql`' + INSERT_RP + " VALUES ('viewer', ${CODE})`.execute(db)")).problems).toEqual([])
  })

  it('every table of a TRUNCATE list is judged, past an item in another schema', () => {
    expect(check(locked('TRUNCATE audit_x, other.thing, user_roles')).problems).toEqual([MEMBERSHIP])
    expect(check(locked('TRUNCATE other.thing, user_roles')).problems).toEqual([MEMBERSHIP])
    expect(check(unlocked('TRUNCATE other.thing, role_permissions')).problems).toEqual(['missing world lock try form'])
    expect(check(unlocked('TRUNCATE audit_x, other.thing, role_permissions')).problems).toEqual(['missing world lock try form'])
    // Each is a write the scan itself reports, past the item in another schema.
    expect(check(unlocked('TRUNCATE other.thing, role_permissions')).inputWrites).toBe(1)
    expect(check(unlocked('TRUNCATE audit_x, other.thing, role_permissions, user_permissions')).inputWrites).toBe(2)
    // In a file that is not new as well: the write is one the scan reports.
    expect(check(locked('TRUNCATE audit_x, "other" . thing, user_roles'), historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual([MEMBERSHIP])
    expect(check(locked('TRUNCATE other.thing, role_permissions')).problems).toEqual([])
    expect(check(unlocked('TRUNCATE TABLE ONLY audit_x *, "public"."user_permissions" CASCADE')).problems).toEqual(['missing world lock try form'])
    expect(check(locked('TRUNCATE TABLE ONLY audit_x *, "public"."user_permissions" CASCADE')).problems).toEqual([])
  })

  it('a table of a TRUNCATE list written with another schema is judged by its name', () => {
    const alone = check(locked('TRUNCATE audit_x, app.user_roles'))
    expect(alone.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
    expect(alone.problems).toEqual([MEMBERSHIP])
    expect(check(locked('TRUNCATE role_permissions, app.user_roles')).problems).toEqual([MEMBERSHIP])
    expect(check(locked('TRUNCATE role_permissions, app.user_roles, ${t}'.replace('${t}', "'x'"))).problems).toEqual([MEMBERSHIP, 'unreadable TRUNCATE: write target is not readable'])
  })

  it('SELECT INTO under an input table name creates that table; into another name, or into a variable of a block, it is a read', () => {
    for (const statement of ['SELECT * INTO TEMP user_roles FROM roles', 'SELECT id INTO TABLE public.users FROM staging', 'WITH s AS (SELECT 1 AS id) SELECT id INTO UNLOGGED role_permissions FROM s']) {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems, statement).toEqual(['unreadable SELECT INTO: creates a table under an input table name'])
    }
    expect(check(unlocked('SELECT user_id INTO audit_copy FROM user_roles')).problems).toEqual([])
    expect(check(unlocked('DO $$ DECLARE n int; BEGIN SELECT count(*) INTO n FROM user_roles; END $$')).problems).toEqual([])
  })

  it('SELECT INTO a name that is not read is unreadable: the table it creates may carry an input table name', () => {
    const unread = ['unreadable SELECT INTO: creates a table whose name is not readable']
    const created = [
      'SELECT * INTO ${sql.id(schema)}.users FROM users',
      'SELECT * INTO TEMP ${sql.id(schema)}.user_roles FROM user_roles',
      'SELECT id INTO ${sql.table(name)} FROM users',
      'EXPLAIN ANALYZE SELECT id INTO UNLOGGED ${sql.id(schema)}.audit_copy FROM users',
    ]
    for (const statement of created) {
      const result = check(up('await sql`' + statement + '`.execute(db)'))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems, statement).toEqual(unread)
    }
    expect(check(unlocked("SELECT id INTO 'audit copy' FROM users")).problems).toEqual(unread)
    // The name is read past every word that may precede it.
    for (const statement of ['SELECT id INTO LOCAL TEMP users FROM staging', 'SELECT id INTO GLOBAL TEMPORARY TABLE user_roles FROM staging']) {
      expect(check(unlocked(statement)).problems, statement).toEqual(['unreadable SELECT INTO: creates a table under an input table name'])
    }
    // A name that is read stays a read, in a statement and in a block, with the words that may precede it.
    expect(check(unlocked('SELECT id INTO LOCAL TEMP audit_copy FROM users')).problems).toEqual([])
    expect(check(unlocked('SELECT id INTO TEMP TABLE app.audit_copy FROM users')).problems).toEqual([])
    expect(check(unlocked('DO $$ DECLARE r record; BEGIN SELECT id, email INTO STRICT r FROM users LIMIT 1; END $$')).problems).toEqual([])
    // The INTO of an INSERT names the target of that write, which has its own verdict.
    const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
    for (const statement of ['EXPLAIN INSERT INTO ${sql.table(name)} SELECT user_id FROM user_roles', 'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO ${sql.table(name)} SELECT user_id FROM w']) {
      const source = up('await sql`' + statement + '`.execute(db)')
      expect(checkNewMigration(NEW_TS, source, true, [cover]).problems, statement).toEqual([])
      expect(checkNewMigration(NEW_TS, source, true, []).problems, statement).toEqual([`unreadable ${statement.split(' ')[0]}: dynamic write target`])
    }
    expect(check(unlocked('WITH w AS (SELECT user_id FROM user_roles) INSERT INTO audit_y SELECT user_id FROM w')).problems).toEqual([])
  })

  it('a word spelled like a write verb before the INTO of a SELECT does not make it the INTO of a write: the name it creates is read all the same', () => {
    const under = ['unreadable SELECT INTO: creates a table under an input table name']
    const unread = ['unreadable SELECT INTO: creates a table whose name is not readable']
    const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
    const tagged = (statement: string) => up('await sql`' + statement + '`.execute(db)')
    // A column label or a column spelled insert or merge, with AS and bare, alone and after WITH or EXPLAIN.
    const labelled = [
      'SELECT 1 AS insert INTO TEMP users FROM staging',
      'SELECT 1 AS insert INTO TABLE users FROM staging',
      'SELECT 1 AS merge INTO UNLOGGED user_roles FROM staging',
      'SELECT insert INTO TEMP users FROM staging',
      'SELECT staging.merge INTO LOCAL TEMP role_permissions FROM staging',
      'WITH a AS (SELECT 1) SELECT (1) insert INTO TEMP users FROM a',
      'WITH a AS (SELECT 1) SELECT 1 AS insert INTO TEMP users FROM a',
      'EXPLAIN ANALYZE SELECT 1 AS insert INTO TEMP users FROM staging',
      'DO $$ BEGIN SELECT 1 AS insert INTO TEMP users FROM staging; END $$',
    ]
    for (const statement of labelled) {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems, statement).toEqual(under)
    }
    expect(check('SELECT 1 AS insert INTO TEMP users FROM staging;\n', NEW_SQL).problems).toEqual(under)
    // A name that is not read after such a word is refused, and no registered dynamic target stands for it.
    const created = [
      'SELECT id AS insert INTO ${sql.id(t)} FROM users',
      'SELECT 1 AS insert INTO TEMP ${sql.id(s)}.users FROM staging',
      'SELECT 1 AS insert INTO TEMP pub${sql.raw(x)}.users FROM staging',
      'SELECT 1 AS merge INTO TEMP ${sql.id(t)} FROM users',
      'SELECT id insert INTO ${sql.table(name)} FROM users',
      'WITH a AS (SELECT 1) SELECT id AS insert INTO ${sql.id(t)} FROM users',
      'EXPLAIN SELECT id AS merge INTO ${sql.table(name)} FROM users',
    ]
    for (const statement of created) {
      expect(checkNewMigration(NEW_TS, tagged(statement), true, []).problems, statement).toEqual(unread)
      expect(checkNewMigration(NEW_TS, tagged(statement), true, [cover]).problems, statement).toEqual(unread)
    }
    // Into a name that is read and is no input table it stays a read, in a statement and in a block.
    expect(check(unlocked('SELECT 1 AS insert INTO audit_copy FROM users')).problems).toEqual([])
    expect(check(unlocked('SELECT id AS merge INTO TEMP audit_copy FROM users')).problems).toEqual([])
    expect(check(unlocked('DO $$ DECLARE n int; BEGIN SELECT count(*) AS insert INTO n FROM user_roles; END $$')).problems).toEqual([])
  })

  it('only the INTO directly after the verb INSERT or MERGE of the statement after WITH or EXPLAIN names the target of a write; that INTO and every later one are read for a name', () => {
    const under = ['unreadable SELECT INTO: creates a table under an input table name']
    const unread = ['unreadable SELECT INTO: creates a table whose name is not readable']
    const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
    const tagged = (statement: string) => up('await sql`' + statement + '`.execute(db)')
    // The verb is found past the options of an EXPLAIN and past the queries of a WITH, whatever they hold; MERGE counts like INSERT.
    const writes = [
      'EXPLAIN (ANALYZE, BUFFERS) INSERT INTO ${sql.table(name)} SELECT user_id FROM user_roles',
      'WITH w AS (SELECT 1 AS insert) INSERT INTO ${sql.table(name)} SELECT user_id FROM user_roles',
      'WITH w AS (SELECT user_id FROM user_roles) MERGE INTO ${sql.table(name)} m USING w ON m.user_id = w.user_id WHEN MATCHED THEN DELETE',
      'WITH RECURSIVE w(n) AS (SELECT 1) MERGE INTO ${sql.table(name)} m USING users u ON m.id = u.id WHEN MATCHED THEN DELETE',
    ]
    for (const statement of writes) {
      expect(checkNewMigration(NEW_TS, tagged(statement), true, [cover]).problems, statement).toEqual([])
      expect(checkNewMigration(NEW_TS, tagged(statement), true, []).problems, statement).toEqual([`unreadable ${statement.split(' ')[0]}: dynamic write target`])
    }
    expect(check(unlocked('WITH w AS (SELECT user_id FROM user_roles) MERGE INTO audit_y a USING w ON a.user_id = w.user_id WHEN NOT MATCHED THEN INSERT (user_id) VALUES (w.user_id)')).problems).toEqual([])
    // The INTO of the write is still read for a name it can read, past the words that may precede the name SELECT INTO creates.
    for (const statement of ['EXPLAIN INSERT INTO TEMP users SELECT user_id FROM user_roles', 'WITH w AS (SELECT user_id FROM user_roles) MERGE INTO UNLOGGED users u USING w ON u.id = w.user_id WHEN MATCHED THEN DELETE']) {
      expect(check(unlocked(statement)).problems, statement).toEqual(under)
    }
    // An INTO after the one of the write is read like the INTO of a SELECT.
    for (const statement of ['WITH a AS (SELECT 1) INSERT INTO audit_x SELECT 1 INTO TEMP users FROM staging', 'EXPLAIN INSERT INTO audit_x SELECT 1 AS insert INTO TEMP user_roles FROM staging']) {
      expect(check(unlocked(statement)).problems, statement).toEqual(under)
    }
    expect(checkNewMigration(NEW_TS, tagged('WITH w AS (SELECT user_id FROM user_roles) INSERT INTO ${sql.table(name)} SELECT user_id INTO ${sql.table(other)} FROM w'), true, [cover]).problems).toEqual(unread)
    // The verb is the first verb word outside parentheses: a WITH query named like one is taken for it, and the statement is refused rather than read as a write.
    for (const name of ['insert', 'merge', 'update', 'delete', 'values']) {
      const statement = `WITH ${name} AS (SELECT user_id FROM user_roles) INSERT INTO \${sql.table(name)} SELECT user_id FROM ${name}`
      expect(checkNewMigration(NEW_TS, tagged(statement), true, [cover]).problems, statement).toEqual(unread)
    }
  })

  it('a word that may precede the name SELECT INTO creates may be the schema of the name: a name is read at each such word, at the INTO of a SELECT and at the INTO of a write', () => {
    const under = ['unreadable SELECT INTO: creates a table under an input table name']
    const parts = ['unreadable SELECT INTO: creates a table whose name has more than two parts']
    const unread = ['unreadable SELECT INTO: creates a table whose name is not readable']
    const named = [
      'SELECT id INTO temp.users FROM staging',
      'SELECT id INTO TEMP local.users FROM staging',
      'SELECT id AS insert INTO UNLOGGED global.role_permissions FROM staging',
      'EXPLAIN INSERT INTO TEMP local.users SELECT user_id FROM user_roles',
      'WITH w AS (SELECT user_id FROM user_roles) MERGE INTO TABLE global.user_roles m USING w ON m.user_id = w.user_id WHEN MATCHED THEN DELETE',
      'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO UNLOGGED temp.role_permissions SELECT user_id FROM w',
    ]
    for (const statement of named) {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict), statement).toEqual(['unreadable'])
      expect(result.problems, statement).toEqual(under)
    }
    for (const statement of ['SELECT id INTO TEMP local.a.users FROM staging', 'EXPLAIN INSERT INTO TEMP local.a.users SELECT user_id FROM user_roles']) {
      expect(check(unlocked(statement)).problems, statement).toEqual(parts)
    }
    // A table a SELECT creates in a schema spelled like such a word is not read past the word, and stays refused.
    expect(check(unlocked('SELECT id INTO temp.audit_copy FROM users')).problems).toEqual(unread)
    // A write into another table of such a schema, and a read into a name after such words, stay accepted.
    expect(check(unlocked('WITH w AS (SELECT user_id FROM user_roles) INSERT INTO temp.audit_x SELECT user_id FROM w')).problems).toEqual([])
    expect(check(unlocked('EXPLAIN INSERT INTO TEMP local.audit_x SELECT user_id FROM user_roles')).problems).toEqual([])
    expect(check(unlocked('SELECT id INTO GLOBAL TEMPORARY TABLE app.audit_copy FROM users')).problems).toEqual([])
  })

  it('after the INTO of a write the table is read past a substituted schema; a name in pieces that is not read, or whose pieces spell an input table, is refused, and no registered dynamic target stands for it', () => {
    const under = ['unreadable SELECT INTO: creates a table under an input table name']
    const unread = ['unreadable SELECT INTO: creates a table whose name is not readable']
    const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
    const line = (statement: string) => 'await sql`' + statement + '`.execute(db)'
    // A table in pieces, alone or after a schema, and a schema whose pieces spell an input table.
    const pieces = [
      'EXPLAIN INSERT INTO TEMP users${sql.raw(x)} SELECT user_id FROM user_roles',
      'WITH w AS (SELECT user_id FROM user_roles) MERGE INTO UNLOGGED app.user_roles${sql.raw(x)} m USING w ON m.user_id = w.user_id WHEN MATCHED THEN DELETE',
      'EXPLAIN INSERT INTO TABLE audit_x${sql.raw(x)} SELECT user_id FROM user_roles',
      'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO TEMP ${sql.raw(x)}_copy SELECT user_id FROM w',
      'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO TEMP app.audit_x${sql.raw(x)} SELECT user_id FROM w',
      'EXPLAIN INSERT INTO TEMP users${sql.raw(x)}.audit_x SELECT user_id FROM user_roles',
    ]
    for (const statement of pieces) {
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, []).problems, statement).toEqual(unread)
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, [cover]).problems, statement).toEqual(unread)
    }
    // Text against a constant of the file is pieces as well.
    expect(check(up("const K = 'x'", line('EXPLAIN INSERT INTO TEMP users${K} SELECT user_id FROM user_roles'))).problems).toEqual(unread)
    // An input table after a substituted schema, or after a schema in pieces, is read as that table.
    for (const statement of ['WITH w AS (SELECT user_id FROM user_roles) INSERT INTO TEMP ${sql.id(schema)}.users SELECT user_id FROM w', 'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO TEMP pub${sql.raw(x)}.user_roles SELECT user_id FROM w']) {
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, [cover]).problems, statement).toEqual(under)
    }
    // A target that is one substitution, alone or as schema and table, and another table after a
    // substituted schema or a schema in pieces, stay the dynamic target of the write.
    const dynamic = [
      'EXPLAIN INSERT INTO ${sql.id(schema)}.${sql.id(name)} SELECT user_id FROM user_roles',
      'EXPLAIN INSERT INTO ${sql.id(schema)}.audit_x SELECT user_id FROM user_roles',
      'WITH w AS (SELECT user_id FROM user_roles) INSERT INTO pub${sql.raw(x)}.audit_x SELECT user_id FROM w',
    ]
    for (const statement of dynamic) {
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, [cover]).problems, statement).toEqual([])
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, []).problems, statement).toEqual([`unreadable ${statement.split(' ')[0]}: dynamic write target`])
    }
  })

  it('a TRUNCATE list is read from the verb: an input table after an item that is not a plain name is a write the scan reports, and requires the lock block', () => {
    const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!
    for (const statement of ['TRUNCATE "audit log", role_permissions', 'TRUNCATE TABLE ONLY "audit log" *, public.user_permissions CASCADE']) {
      const without = check(unlocked(statement))
      expect(without.problems, statement).toEqual(['missing world lock try form'])
      expect(without.inputWrites, statement).toBe(1)
      expect(check(locked(statement)).problems, statement).toEqual([])
      expect(check(unlocked(statement), historical, false).problems, statement).toEqual(['missing world lock try form'])
    }
    expect(check(locked('TRUNCATE "audit log", user_roles')).problems).toEqual([MEMBERSHIP])
    // After a substituted first item as well, whose own verdict a registered exemption sets aside.
    const line = 'await sql`TRUNCATE ${sql.table(tableName)}, role_permissions`.execute(db)'
    const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
    const without = checkNewMigration(NEW_TS, up(line), true, [cover])
    expect(without.problems).toEqual(['missing world lock try form'])
    expect(without.inputWrites).toBe(1)
    expect(checkNewMigration(NEW_TS, lockedCode(line), true, [cover]).problems).toEqual([])
    expect(checkNewMigration(NEW_TS, lockedCode(line), true, []).problems).toEqual(['unreadable TRUNCATE: dynamic write target'])
  })

  it('an input table written with another schema is a write of the table it names and requires the lock block, though the scan does not report it', () => {
    const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!
    const statements = [
      'TRUNCATE app.role_permissions',
      "DELETE FROM app.role_permissions WHERE role_id = 'x'",
      "INSERT INTO app.user_namespace_admissions (user_id, namespace, enabled) VALUES ('u', 'crm', true)",
      "UPDATE app.users SET role = 'user'",
    ]
    for (const statement of statements) {
      const without = check(unlocked(statement))
      expect(without.problems, statement).toEqual(['missing world lock try form'])
      expect(without.inputWrites, statement).toBe(0)
      expect(check(locked(statement)).problems, statement).toEqual([])
      expect(check(unlocked(statement), historical, false).problems, statement).toEqual(['missing world lock try form'])
    }
    // An update of the other columns of an account, and a copy out, write no input.
    expect(check(unlocked('UPDATE app.users SET email = lower(email)')).problems).toEqual([])
    expect(check(unlocked("UPDATE users SET email = lower(email) WHERE role = 'user'")).problems).toEqual([])
    expect(check(unlocked('COPY app.users TO STDOUT')).problems).toEqual(['unreadable COPY: COPY on users has no readable form'])
  })
})

describe('a write target of three or more parts is not read', () => {
  const refused = (kind: string) => [`unreadable ${kind}: write target has more than two parts`]
  const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }

  const writes: Array<[string, string, string]> = [
    ['an insert of a membership', "INSERT INTO metasheet.public.user_roles (user_id, role_id) VALUES ('u1', 'admin')", 'INSERT'],
    ['an update of an account', 'UPDATE metasheet.public.users SET is_admin = TRUE', 'UPDATE'],
    ['a delete of memberships', 'DELETE FROM metasheet.public.user_roles', 'DELETE'],
    ['a delete with every part quoted', 'DELETE FROM "metasheet"."public"."role_permissions"', 'DELETE'],
    ['a delete whose first part is not a plain name', 'DELETE FROM "my db".public.role_permissions', 'DELETE'],
    ['a name that begins with the usual schema', 'DELETE FROM public.role_permissions.archived', 'DELETE'],
    ['an update of the key of a cascade parent', "UPDATE metasheet.public.roles SET id = 'ops_admin' WHERE id = 'ops_lead'", 'UPDATE'],
    ['a write inside a CTE of a read', 'WITH x AS (DELETE FROM metasheet.public.user_roles RETURNING 1) SELECT 1 FROM x', 'WITH'],
    ['an item of a TRUNCATE list', 'TRUNCATE audit_x, metasheet.public.user_roles', 'TRUNCATE'],
  ]
  for (const [name, statement, kind] of writes) {
    it(`${name} is unreadable in every file, new or not, and stands for a write the lock block is required by`, () => {
      const result = check(locked(statement))
      expect(result.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
      expect(result.problems).toEqual(refused(kind))
      // The scan counts no write from it: the table is not read.
      expect(result.inputWrites).toBe(0)
      expect(check(unlocked(statement)).problems).toEqual(['missing world lock try form', ...refused(kind)])
      expect(check(locked(statement), historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, false).problems).toEqual(refused(kind))
    })
  }

  it('a copy out of such a name inside another statement is unreadable as well', () => {
    expect(check(unlocked('EXPLAIN ANALYZE COPY public.users.archive TO STDOUT')).problems).toEqual(['unreadable EXPLAIN: COPY on a name of more than two parts inside another statement'])
    expect(check(unlocked('COPY public.users.archive TO STDOUT')).problems).toEqual(['unreadable COPY: write target is not readable'])
  })

  it('a substituted part does not make it readable, and no exemption covers it', () => {
    const source = lockedCode('await sql`DELETE FROM ${sql.id(database)}.public.user_roles`.execute(db)')
    expect(checkNewMigration(NEW_TS, source, true, []).problems).toEqual(refused('DELETE'))
    expect(checkNewMigration(NEW_TS, source, true, [cover]).problems).toEqual(refused('DELETE'))
    const last = lockedCode('await sql`DELETE FROM metasheet.public.${sql.id(table)}`.execute(db)')
    expect(checkNewMigration(NEW_TS, last, true, [cover]).problems).toEqual(refused('DELETE'))
  })

  const named: Array<[string, string, string]> = [
    ['an inheritance parent', 'CREATE TABLE users_shadow () INHERITS (metasheet.public.users)', 'unreadable CREATE TABLE: INHERITS names a table that is not readable'],
    ['a partition parent', "CREATE TABLE user_roles_2027 PARTITION OF metasheet.public.user_roles FOR VALUES IN ('a')", 'unreadable CREATE TABLE: PARTITION OF names a table that is not readable'],
    ['an inheritance parent added to a table', 'ALTER TABLE audit_x INHERIT metasheet.public.users', 'unreadable ALTER TABLE: INHERIT names a table that is not readable'],
    ['a table attached as a partition', "ALTER TABLE audit_x ATTACH PARTITION metasheet.public.user_roles FOR VALUES IN ('a')", 'unreadable ALTER TABLE: ATTACH PARTITION names a table that is not readable'],
    ['the table a partition is attached to', "ALTER TABLE metasheet.public.user_roles ATTACH PARTITION audit_x FOR VALUES IN ('a')", 'unreadable ALTER TABLE: table is not readable'],
    ['a created table', 'CREATE TABLE metasheet.public.user_roles (user_id text, role_id text)', 'unreadable CREATE TABLE: table is not readable'],
    ['a dropped table', 'DROP TABLE IF EXISTS metasheet.public.user_roles', 'unreadable DROP TABLE: table is not readable'],
    ['a table created by SELECT INTO', 'SELECT id INTO metasheet.public.users FROM staging', 'unreadable SELECT INTO: creates a table whose name has more than two parts'],
  ]
  for (const [name, statement, problem] of named) {
    it(`${name} named with three parts is unreadable`, () => {
      const result = check(unlocked(statement))
      expect(result.verdicts.map((line) => line.verdict)).toEqual(['unreadable'])
      expect(result.problems).toEqual([problem])
    })
  }

  it('a name of two parts is read as schema and table, and a name of three parts that spells no scanned table is not judged', () => {
    expect(check(locked("DELETE FROM public.role_permissions WHERE role_id = 'x'")).problems).toEqual([])
    expect(check(unlocked('CREATE TABLE audit_y () INHERITS (public.audit_base)')).problems).toEqual([])
    expect(check(unlocked('DELETE FROM warehouse.reporting.daily_totals')).problems).toEqual([])
    expect(check(unlocked("UPDATE metasheet.public.audit_x SET note = 'roles'")).problems).toEqual([])
  })
})

describe('a table written after a substituted schema is read as the table it names', () => {
  const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'
  const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
  const line = (statement: string) => 'await sql`' + statement.replace(/\$\{s\}/g, '${sql.id(schema)}') + '`.execute(db)'

  const inputs: Array<[string, string, string[]]> = [
    ['an insert of a membership', "INSERT INTO ${s}.user_roles (user_id, role_id) VALUES ('u1', 'admin')", [MEMBERSHIP]],
    ['an account made an administrator', 'UPDATE ${s}.users SET is_admin = TRUE', ['sets is_admin']],
    ['a raising code granted to a role', "INSERT INTO ${s}.role_permissions (role_id, permission_code) VALUES ('viewer', 'users:write')", ['grants class-raising code users:write']],
    ['a delete of role grants', "DELETE FROM ${s}.role_permissions WHERE role_id = 'x'", []],
  ]
  for (const [name, statement, problems] of inputs) {
    it(`${name} is one write of the input table, judged by its rules; the substitution keeps its own verdict`, () => {
      const head = statement.split(' ')[0]
      const withLock = lockedCode(line(statement))
      expect(checkNewMigration(NEW_TS, withLock, true, [cover]).problems).toEqual(problems)
      expect(checkNewMigration(NEW_TS, withLock, true, []).problems).toEqual([`unreadable ${head}: dynamic write target`, ...problems])
      const without = checkNewMigration(NEW_TS, up(line(statement)), true, [cover])
      expect(without.problems).toEqual(['missing world lock try form', ...problems])
      expect(without.inputWrites).toBe(1)
    })
  }

  it('the key of a cascade parent written that way is refused, with or without an exemption for the substitution', () => {
    const source = up(line("UPDATE ${s}.roles SET id = 'ops_admin' WHERE id = 'ops_lead'"))
    expect(checkNewMigration(NEW_TS, source, true, [cover]).problems).toEqual(['unreadable UPDATE: assigns a key column of roles'])
    expect(checkNewMigration(NEW_TS, source, true, []).problems).toEqual(['unreadable UPDATE: dynamic write target', 'unreadable UPDATE: assigns a key column of roles'])
    expect(checkNewMigration(NEW_TS, up(line("UPDATE ${s}.roles SET name = 'x' WHERE id = 'r'")), true, [cover]).problems).toEqual([])
  })

  it('a table that is not scanned stays a dynamic target and nothing more', () => {
    const source = up(line('DELETE FROM ${s}.audit_x WHERE id = 1'))
    expect(checkNewMigration(NEW_TS, source, true, []).problems).toEqual(['unreadable DELETE: dynamic write target'])
    expect(checkNewMigration(NEW_TS, source, true, [cover]).problems).toEqual([])
    // Its verdict is then the one of a write on that table, whatever the rest of the statement reads.
    const reading = up(line('DELETE FROM ${s}.audit_x WHERE user_id IN (SELECT id FROM users)'))
    expect(checkNewMigration(NEW_TS, reading, true, [cover]).problems).toEqual([])
  })

  it('a write of an account after a substituted schema is judged as a write of the account when the scan does not count it', () => {
    const uncounted: Array<[string, string]> = [
      ["UPDATE ${s}.users SET id = 'ops_admin' WHERE id = 'ops_lead'", 'unreadable UPDATE: assigns users.id'],
      ['UPDATE ONLY ${s}."users" AS u SET "id" = \'x\'', 'unreadable UPDATE: assigns users.id'],
      ["UPDATE ${s}.users SET (id, email) = ('a', 'b')", 'unreadable UPDATE: tuple assignment names users.id'],
      ["UPDATE ${s}.users SET note = 'moved from ldap', role = 'admin' WHERE id = 'u1'", 'assigns class-raising role admin'],
      ["UPDATE ${s}.users SET note = (SELECT 'x' FROM audit_x LIMIT 1), is_admin = TRUE", 'sets is_admin'],
      ['UPDATE ${s}.users SET permissions[\'0\'] = \'"users:write"\'', 'unreadable UPDATE: assignment list is not readable'],
      ['COPY ${s}.users TO STDOUT', 'unreadable COPY: COPY on users has no readable form'],
    ]
    for (const [statement, problem] of uncounted) {
      const source = lockedCode(line(statement))
      const covered = checkNewMigration(NEW_TS, source, true, [cover])
      expect(covered.problems, statement).toEqual([problem])
      expect(covered.inputWrites, statement).toBe(0)
      expect(checkNewMigration(NEW_TS, source, true, []).problems, statement).toEqual([`unreadable ${statement.split(' ')[0]}: dynamic write target`, problem])
    }
    // An input column in the assignments makes it a write the lock block is required by, in every file.
    const raising = up(line("UPDATE ${s}.users SET note = 'moved from ldap', is_admin = TRUE WHERE id = 'u1'"))
    expect(checkNewMigration(NEW_TS, raising, true, [cover]).problems).toEqual(['missing world lock try form', 'sets is_admin'])
    expect(checkNewMigration(historicalMigrationFiles().find((file) => file.endsWith('.ts'))!, raising, false, []).problems).toEqual(['missing world lock try form', 'sets is_admin'])
    // Assembled with `+` as well.
    const concatenated = lockedCode("await db.query('UPDATE ' + schema + \".users SET note = 'moved from ldap', role = 'admin'\")")
    expect(checkNewMigration(NEW_TS, concatenated, true, [{ ...cover, form: 'concatenation' }]).problems).toEqual(['assigns class-raising role admin'])
    // The other columns of an account are no input: the substitution keeps its verdict and nothing is added.
    const other = up(line('UPDATE ${s}.users SET email = lower(email)'))
    expect(checkNewMigration(NEW_TS, other, true, [cover]).problems).toEqual([])
    expect(checkNewMigration(NEW_TS, other, true, []).problems).toEqual(['unreadable UPDATE: dynamic write target'])
  })

  it('inside another statement a write of an account after a substituted schema is refused whether or not the scan counts it', () => {
    const nested: Array<[string, string]> = [
      ["WITH x AS (UPDATE ${s}.users SET note = 'moved from ldap', role = 'admin' RETURNING 1) SELECT 1 FROM x", 'unreadable WITH: UPDATE on users inside another statement'],
      ["EXPLAIN ANALYZE UPDATE ${s}.users SET note = 'moved from ldap', is_admin = TRUE", 'unreadable EXPLAIN: UPDATE on users inside another statement'],
      ["WITH x AS (UPDATE ${s}.users SET id = 'ops_admin' RETURNING 1) SELECT 1 FROM x", 'unreadable WITH: UPDATE on users inside another statement'],
      ['WITH x AS (UPDATE ${s}.users SET email = lower(email) RETURNING 1) SELECT 1 FROM x', 'unreadable WITH: UPDATE on users inside another statement'],
      ['EXPLAIN COPY ${s}.users TO STDOUT', 'unreadable EXPLAIN: COPY on users inside another statement'],
    ]
    for (const [statement, problem] of nested) {
      const source = lockedCode(line(statement))
      expect(checkNewMigration(NEW_TS, source, true, [cover]).problems, statement).toEqual([problem])
      expect(checkNewMigration(NEW_TS, source, true, []).problems, statement).toEqual([`unreadable ${statement.split(' ')[0]}: dynamic write target`, problem])
    }
    // The same write without a substitution is refused the same way, and one on another table is not.
    expect(check(locked("WITH x AS (UPDATE users SET note = 'moved from ldap', role = 'admin' RETURNING 1) SELECT 1 FROM x")).problems).toEqual(['unreadable WITH: UPDATE on users inside another statement'])
    expect(checkNewMigration(NEW_TS, up(line('WITH x AS (DELETE FROM ${s}.audit_x RETURNING 1) SELECT 1 FROM users')), true, [cover]).problems).toEqual([])
  })

  it('a write spelled so that the scan reports no dynamic target for the substitution stays unread, on an input table and on a cascade parent', () => {
    const lowerCase: Array<[string, string, number]> = [
      ["delete from ${s}.role_permissions where role_id = 'x'", 'DELETE', 1],
      ["insert into ${s}.user_roles (user_id, role_id) values ('u1', 'admin')", 'INSERT', 1],
      ['truncate ${s}.user_permissions', 'TRUNCATE', 1],
      ["update ${s}.roles set id = 'ops_admin' where id = 'ops_lead'", 'UPDATE', 0],
      ["update ${s}.roles set name = 'x' where id = 'r'", 'UPDATE', 0],
    ]
    for (const [statement, head, inputWrites] of lowerCase) {
      const result = checkNewMigration(NEW_TS, lockedCode(line(statement)), true, [cover])
      expect(result.problems, statement).toEqual([`unreadable ${head}: write target is not readable`])
      expect(result.inputWrites, statement).toBe(inputWrites)
    }
    // Further down a TRUNCATE list the substitution has no verdict of its own either.
    expect(checkNewMigration(NEW_TS, lockedCode(line('TRUNCATE audit_x, ${s}.role_permissions')), true, [cover]).problems).toEqual(['unreadable TRUNCATE: write target is not readable'])
  })

  it('inside another statement such a write, and a TRUNCATE of an input table, are not judged by the rule of the table', () => {
    const nested: Array<[string, string]> = [
      ['WITH w AS (DELETE FROM ${s}.role_permissions RETURNING 1) SELECT 1 FROM w', 'unreadable WITH: DELETE after a substituted schema inside another statement'],
      ['EXPLAIN ANALYZE DELETE FROM "${s}".users', 'unreadable EXPLAIN: DELETE after a substituted schema inside another statement'],
      ["WITH w AS (INSERT INTO ${s}.user_namespace_admissions (user_id, namespace, enabled) VALUES ('u', 'crm', true) RETURNING 1) SELECT 1 FROM w", 'unreadable WITH: INSERT after a substituted schema inside another statement'],
      ['EXPLAIN ANALYZE TRUNCATE ${s}.user_permissions', 'unreadable EXPLAIN: TRUNCATE of an input table inside another statement'],
    ]
    for (const [statement, problem] of nested) expect(checkNewMigration(NEW_TS, lockedCode(line(statement)), true, [cover]).problems, statement).toEqual([problem])
    const lists: Array<[string, string]> = [
      ['EXPLAIN ANALYZE TRUNCATE "audit log", users', 'unreadable EXPLAIN: TRUNCATE of an input table inside another statement'],
      ['WITH w AS (TRUNCATE other.thing, role_permissions RETURNING 1) SELECT 1 FROM w', 'unreadable WITH: TRUNCATE of an input table inside another statement'],
      ['WITH w AS (TRUNCATE users RETURNING 1) SELECT 1 FROM w', 'unreadable WITH: TRUNCATE of an input table inside another statement'],
    ]
    for (const [statement, problem] of lists) expect(check(locked(statement)).problems, statement).toEqual([problem])
    // A delete the scan reads without help keeps the rule of its table wherever it stands.
    expect(check(locked("WITH w AS (DELETE FROM role_permissions WHERE role_id = 'x' RETURNING 1) SELECT 1 FROM w")).problems).toEqual([])
    expect(check(unlocked("WITH w AS (DELETE FROM role_permissions WHERE role_id = 'x' RETURNING 1) SELECT 1 FROM w")).problems).toEqual(['missing world lock try form'])
  })

  it('anywhere but at the target of a write, a name after a substituted schema is not read', () => {
    const unread: Array<[string, string]> = [
      ['CREATE TABLE users_shadow () INHERITS (${s}.users)', 'unreadable CREATE TABLE: INHERITS names a table that is not readable'],
      ['CREATE TABLE audit_y (user_id text REFERENCES users(id)) INHERITS (${s}.audit_base)', 'unreadable CREATE TABLE: INHERITS names a table that is not readable'],
      ['CREATE TABLE ${s}.audit_x (user_id text REFERENCES users(id))', 'unreadable CREATE TABLE: table is not readable'],
      ['ALTER TABLE ${s}.users ADD COLUMN nickname text', 'unreadable ALTER TABLE: table is not readable'],
      ['ALTER TABLE ${s}.audit_x ADD COLUMN owner_id text REFERENCES users(id)', 'unreadable ALTER TABLE: table is not readable'],
      ['DROP TABLE ${s}.user_roles', 'unreadable DROP TABLE: table is not readable'],
      ['delete from ${s}.audit_x where user_id in (select id from users)', 'unreadable DELETE: write target is not readable'],
    ]
    for (const [statement, problem] of unread) expect(check(up(line(statement))).problems, statement).toEqual([problem])
  })
})

describe('a name written in pieces, text against a substitution or a constant of the file, is not read', () => {
  const cover: AuthorizationInputDynamicExemption = { id: 'T-1', file: NEW_TS, form: 'template_substitution', count: 1, reachableTables: ['audit_x'], reason: 'case' }
  const line = (statement: string) => 'await sql`' + statement.replace(/\$\{([a-z])\}/g, '${sql.raw($1)}') + '`.execute(db)'
  const historical = historicalMigrationFiles().find((file) => file.endsWith('.ts'))!
  const UNREAD = 'write target is not readable'

  it('no piece of a schema written that way is taken for the table: the write after it stays unread where the scan reports no dynamic target', () => {
    const writes: Array<[string, string]> = [
      ["insert into pub${x}.user_roles (user_id, role_id) values ('u1', 'admin')", 'INSERT'],
      ['update tenant_${x}.users set is_admin = true', 'UPDATE'],
      ["insert into ${x}lic.user_permissions (user_id, permission_code) values ('u1', 'users:write')", 'INSERT'],
      ['update ${a}${b}.users set is_admin = true', 'UPDATE'],
      ['update ${x}1.users set is_admin = true', 'UPDATE'],
      ["update app_${x}.roles set id = 'ops_admin' where id = 'ops_lead'", 'UPDATE'],
      ['with w as (delete from pub${x}.role_permissions returning 1) select 1 from w', 'WITH'],
    ]
    for (const [statement, head] of writes) {
      expect(check(lockedCode(line(statement))).problems, statement).toEqual([`unreadable ${head}: ${UNREAD}`])
      expect(checkNewMigration(NEW_TS, lockedCode(line(statement)), true, [cover]).problems, statement).toEqual([`unreadable ${head}: ${UNREAD}`])
    }
  })

  it('a table written that way is not read at the target of a write, and stands for a write of the input table one of its pieces spells', () => {
    // In a file that is not new the verdict is enforced and the lock block required: the write may be on that table.
    const spelled: Array<[string, string]> = [
      ['UPDATE app.users${x} SET is_admin = TRUE', 'UPDATE'],
      ["DELETE FROM app.${x}role_permissions WHERE role_id = 'x'", 'DELETE'],
      ['TRUNCATE audit_y, app.users${x}', 'TRUNCATE'],
    ]
    for (const [statement, head] of spelled) {
      expect(check(up(line(statement)), historical, false).problems, statement).toEqual(['missing world lock try form', `unreadable ${head}: ${UNREAD}`])
      expect(check(lockedCode(line(statement)), historical, false).problems, statement).toEqual([`unreadable ${head}: ${UNREAD}`])
      expect(check(lockedCode(line(statement))).problems, statement).toEqual([`unreadable ${head}: ${UNREAD}`])
    }
    // The verdict of another substitution in the statement is not its verdict.
    const beside = lockedCode(line('UPDATE app.users${x} SET is_admin = TRUE WHERE EXISTS (WITH d AS (DELETE FROM ${t} RETURNING 1) SELECT 1 FROM d)'))
    expect(checkNewMigration(NEW_TS, beside, true, [cover]).problems).toEqual([`unreadable UPDATE: ${UNREAD}`])
    // A later item of a TRUNCATE list is a target of its own, whatever its pieces spell.
    expect(check(up(line('TRUNCATE audit_y, user_${x}'))).problems).toEqual([`unreadable TRUNCATE: ${UNREAD}`])
    expect(check(up(line('TRUNCATE audit_y, user_${x}')), historical, false).problems).toEqual([])
  })

  it('inside another statement a write on a name written that way is refused', () => {
    const nested: Array<[string, string]> = [
      ['WITH w AS (DELETE FROM audit_${x} RETURNING 1) SELECT id FROM users', 'unreadable WITH: DELETE on a name written in pieces inside another statement'],
      ['EXPLAIN ANALYZE UPDATE app.users${x} SET is_admin = TRUE', 'unreadable EXPLAIN: UPDATE on a name written in pieces inside another statement'],
      ['WITH w AS (TRUNCATE audit_y, role_${x} RETURNING 1) SELECT id FROM users', 'unreadable WITH: TRUNCATE on a name written in pieces inside another statement'],
    ]
    for (const [statement, problem] of nested) expect(checkNewMigration(NEW_TS, up(line(statement)), true, [cover]).problems, statement).toEqual([problem])
    // After a schema written that way the table is read, and the write refused as a write of that table.
    const afterSchema = up(line("WITH d AS (DELETE FROM ${t} RETURNING 1), w AS (UPDATE tenant_${x}.users SET email = 'a' RETURNING 1) SELECT 1 FROM w"))
    expect(check(afterSchema).problems).toEqual(['unreadable WITH: dynamic write target', 'unreadable WITH: UPDATE on users inside another statement'])
  })

  it('anywhere else a table is named, a name written that way is not readable', () => {
    const named: Array<[string, string]> = [
      ['ALTER TABLE user_roles${x} ADD COLUMN note text', 'unreadable ALTER TABLE: table is not readable'],
      ['DROP TABLE users${x}', 'unreadable DROP TABLE: table is not readable'],
      ['CREATE TABLE audit_${x} (user_id text REFERENCES users(id))', 'unreadable CREATE TABLE: table is not readable'],
      ['CREATE TABLE audit_y () INHERITS (users${x})', 'unreadable CREATE TABLE: INHERITS names a table that is not readable'],
      ['ALTER TABLE audit_y ATTACH PARTITION pub${x}.user_roles FOR VALUES IN (1)', 'unreadable ALTER TABLE: ATTACH PARTITION names a table that is not readable'],
      ['SELECT id INTO users_${x} FROM users', 'unreadable SELECT INTO: creates a table whose name is not readable'],
      ['SELECT id INTO pub${x}.audit_copy FROM users', 'unreadable SELECT INTO: creates a table whose name is not readable'],
    ]
    for (const [statement, problem] of named) expect(check(up(line(statement))).problems, statement).toEqual([problem])
    // A new name in pieces that spell an input table is refused like that name, whichever piece spells it.
    for (const statement of ['ALTER TABLE audit_y RENAME TO users${x}', 'ALTER TABLE audit_y RENAME TO ${x}users']) {
      expect(check(up(line(statement))).problems, statement).toEqual(['unreadable ALTER TABLE: renames a table to an input table name'])
    }
    // A name that is read from stays a read.
    expect(check(up(line('SELECT id FROM users${x}'))).problems).toEqual([])
  })

  it('a substitution with text after it is pieces too: the input table they spell is refused, with or without an exemption for the substitution', () => {
    for (const [statement, head] of [['TRUNCATE ${x}users', 'TRUNCATE'], ['DELETE FROM ${x}users', 'DELETE']]) {
      expect(checkNewMigration(NEW_TS, lockedCode(line(statement)), true, [cover]).problems, statement).toEqual([`unreadable ${head}: ${UNREAD}`])
      expect(check(up(line(statement)), historical, false).problems, statement).toEqual(['missing world lock try form', `unreadable ${head}: ${UNREAD}`])
    }
    // Pieces that spell no input table stay the dynamic target the substitution is.
    expect(checkNewMigration(NEW_TS, up(line('DELETE FROM ${x}_audit WHERE user_id IN (SELECT id FROM users)')), true, [cover]).problems).toEqual([])
    // A table in pieces after a substituted schema counts by the piece it begins with, as the scan counts it.
    const counted = lockedCode('await sql`delete from ${sql.id(schema)}.role_permissions${sql.raw(x)} where role_id = \'x\'`.execute(db)')
    expect(checkNewMigration(NEW_TS, counted, true, [cover]).problems).toEqual([`unreadable DELETE: ${UNREAD}`])
    // A name of three parts stays one with a part in pieces.
    expect(check(up(line('SELECT id INTO db.pub${x}.audit_copy FROM users'))).problems).toEqual(['unreadable SELECT INTO: creates a table whose name has more than two parts'])
  })

  it('a verdict that ends the judgment of a statement stands for the write of an input table the statement itself is', () => {
    const NESTED = (write: string) => `UPDATE app.users SET is_admin = TRUE WHERE EXISTS (WITH w AS (${write} RETURNING 1) SELECT 1 FROM w)`
    const ending: Array<[string, string]> = [
      // A write after a schema in pieces that the scan does not count, on an input table or inside a write of one.
      ['TRUNCATE "pub"${x}.users, audit_y', `unreadable TRUNCATE: ${UNREAD}`],
      ['TRUNCATE "pub"${x}.roles, user_permissions', `unreadable TRUNCATE: ${UNREAD}`],
      [NESTED('DELETE FROM "pub"${x}.roles'), `unreadable UPDATE: ${UNREAD}`],
      // A write that is not read inside a write of an input table.
      [NESTED('DELETE FROM audit_${x}'), 'unreadable UPDATE: DELETE on a name written in pieces inside another statement'],
      [NESTED("UPDATE ${s}.users SET email = 'a'"), 'unreadable UPDATE: UPDATE on users inside another statement'],
      // A cascade-parent write that is not found, or that assigns a key column, inside a write of an input table.
      [NESTED("UPDATE roles${x} SET name = 'y'"), 'unreadable UPDATE: UPDATE on roles is not readable'],
      [NESTED("UPDATE roles SET id = 'ops_admin' WHERE id = 'ops_lead'"), 'unreadable UPDATE: assigns a key column of roles'],
      // The statement is a write of an input table by a target in pieces that spell one, and by a target after a substituted schema.
      ['UPDATE app.users${x} SET is_admin = TRUE WHERE EXISTS (WITH w AS (DELETE FROM audit_${y} RETURNING 1) SELECT 1 FROM w)', 'unreadable UPDATE: DELETE on a name written in pieces inside another statement'],
      ["UPDATE ${s}.users SET note = 'moved from ldap', is_admin = TRUE WHERE EXISTS (WITH w AS (DELETE FROM audit_${x} RETURNING 1) SELECT 1 FROM w)", 'unreadable UPDATE: DELETE on a name written in pieces inside another statement'],
    ]
    for (const [statement, problem] of ending) {
      expect(check(up(line(statement)), historical, false).problems, statement).toEqual(['missing world lock try form', problem])
      expect(check(lockedCode(line(statement)), historical, false).problems, statement).toEqual([problem])
    }
    // Where the statement itself writes no input table, the same verdicts are enforced in a new file only.
    const elsewhere = [
      'WITH w AS (DELETE FROM audit_${x} RETURNING 1) SELECT id FROM users',
      'UPDATE "pub"${x}.roles SET name = (SELECT role FROM users LIMIT 1)',
      "UPDATE roles SET id = 'ops_admin' WHERE id IN (SELECT role_id FROM user_roles)",
    ]
    for (const statement of elsewhere) {
      expect(check(up(line(statement)), historical, false).problems, statement).toEqual([])
      expect(check(up(line(statement))).problems, statement).not.toEqual([])
    }
    // A piece that spells an input table by itself counts, whatever the constant beside it holds.
    const constant = up("const K = 'x'", line('UPDATE app.users${K} SET is_admin = TRUE'))
    expect(check(constant, historical, false).problems).toEqual(['missing world lock try form', `unreadable UPDATE: ${UNREAD}`])
  })

  it('a write after a schema written that way is one the scan reports: it is judged as a write of the table it names, in every file', () => {
    const MEMBERSHIP = 'writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool'
    const writes: Array<[string, string, string[]]> = [
      ["INSERT INTO pub${x}.user_roles (user_id, role_id) VALUES ('u1', 'admin')", 'INSERT', [MEMBERSHIP]],
      ['UPDATE tenant_${x}.users SET is_admin = TRUE', 'UPDATE', ['sets is_admin']],
      ["INSERT INTO app_${x}.user_permissions (user_id, permission_code) VALUES ('u1', 'users:write')", 'INSERT', ['grants class-raising code users:write']],
      ["INSERT INTO ${a}${b}.role_permissions (role_id, permission_code) VALUES ('viewer', 'users:write')", 'INSERT', ['grants class-raising code users:write']],
      ["DELETE FROM ${x}lic.role_permissions WHERE role_id = 'x'", 'DELETE', []],
    ]
    for (const [statement, head, problems] of writes) {
      const withLock = lockedCode(line(statement))
      expect(checkNewMigration(NEW_TS, withLock, true, [cover]).problems, statement).toEqual(problems)
      expect(checkNewMigration(NEW_TS, withLock, true, []).problems, statement).toEqual([`unreadable ${head}: dynamic write target`, ...problems])
      const without = checkNewMigration(NEW_TS, up(line(statement)), true, [cover])
      expect(without.problems, statement).toEqual(['missing world lock try form', ...problems])
      expect(without.inputWrites, statement).toBe(1)
      expect(check(up(line(statement)), historical, false).problems, statement).toEqual(['missing world lock try form', ...problems])
      expect(check(lockedCode(line(statement)), historical, false).problems, statement).toEqual(problems)
    }
    // An update of an account that the scan does not count is judged by its assignments all the same.
    const uncounted = lockedCode(line("UPDATE tenant_${x}.users SET note = 'moved from ldap', role = 'admin'"))
    expect(checkNewMigration(NEW_TS, uncounted, true, [cover]).problems).toEqual(['assigns class-raising role admin'])
    // The key of a cascade parent written that way is refused.
    expect(checkNewMigration(NEW_TS, up(line("UPDATE tenant_${x}.roles SET id = 'ops_admin'")), true, [cover]).problems).toEqual(['unreadable UPDATE: assigns a key column of roles'])
    // Inside another statement, and further down a TRUNCATE list, the write is not judged by the rule of its table.
    const nested = lockedCode(line('WITH w AS (DELETE FROM pub${x}.role_permissions RETURNING 1) SELECT 1 FROM w'))
    expect(checkNewMigration(NEW_TS, nested, true, [cover]).problems).toEqual(['unreadable WITH: DELETE after a substituted schema inside another statement'])
    expect(check(lockedCode(line('TRUNCATE audit_y, pub${x}.user_roles'))).problems).toEqual([MEMBERSHIP, `unreadable TRUNCATE: ${UNREAD}`])
    // With a third part the name is not read at all, and no exemption covers it.
    const threeParts = lockedCode(line('INSERT INTO db.pub${x}.user_roles (user_id) VALUES (1)'))
    expect(checkNewMigration(NEW_TS, threeParts, true, [cover]).problems).toEqual(['unreadable INSERT: write target has more than two parts'])
  })

  it('a table written that way is a dynamic target the scan reports: refused without an exemption, set aside with one unless its pieces spell an input table', () => {
    const targets: Array<[string, string]> = [
      ["INSERT INTO user_${x} (user_id, role_id) VALUES ('u1', 'admin')", 'INSERT'],
      ['UPDATE user${x} SET is_admin = TRUE', 'UPDATE'],
      ['DELETE FROM public.user_${x} WHERE user_id = 1', 'DELETE'],
      ['TRUNCATE user_${x}', 'TRUNCATE'],
    ]
    for (const [statement, head] of targets) {
      expect(check(up(line(statement))).problems, statement).toEqual([`unreadable ${head}: dynamic write target`])
      expect(checkNewMigration(NEW_TS, up(line(statement)), true, [cover]).problems, statement).toEqual([])
    }
    // A scanned table name with a substitution written against it is a write of that table and a dynamic target as well.
    const counted = line('DELETE FROM role_permissions${x}')
    expect(check(lockedCode(counted)).problems).toEqual(['unreadable DELETE: dynamic write target'])
    expect(checkNewMigration(NEW_TS, lockedCode(counted), true, [cover]).problems).toEqual([])
    expect(checkNewMigration(NEW_TS, up(counted), true, [cover]).problems).toEqual(['missing world lock try form'])
    // A TRUNCATE list is read past a first item in pieces.
    const list = up(line('TRUNCATE user_${x}, role_permissions'))
    expect(checkNewMigration(NEW_TS, list, true, [cover]).problems).toEqual(['missing world lock try form'])
    expect(checkNewMigration(NEW_TS, list, true, [cover]).inputWrites).toBe(1)
    expect(check(list, historical, false).problems).toEqual(['missing world lock try form'])
  })

  it('text against a constant of the file is pieces as well; a constant that stands alone is read as the name it holds', () => {
    const pieces = lockedCode("const P = 'pub'", line('UPDATE ${P}x.users SET is_admin = TRUE'))
    expect(check(pieces).problems).toEqual([`unreadable UPDATE: ${UNREAD}`])
    const table = lockedCode("const T = 'user'", line("DELETE FROM app.${T}_roles WHERE user_id = 'u'"))
    expect(check(table).problems).toEqual([`unreadable DELETE: ${UNREAD}`])
    const alone = lockedCode("const S = 'app'", line('UPDATE ${S}.users SET is_admin = TRUE'))
    expect(check(alone).problems).toEqual(['sets is_admin'])
    const whole = up("const T = 'audit_x'", line('DELETE FROM public.${T} WHERE user_id IN (SELECT id FROM users)'))
    expect(check(whole).problems).toEqual([])
  })
})

describe('dynamic targets and registered exemptions', () => {
  const exemptionFor = (form: AuthorizationInputDynamicExemption['form'], overrides: Partial<AuthorizationInputDynamicExemption> = {}): AuthorizationInputDynamicExemption => ({ id: 'T-1', file: NEW_TS, form, count: 1, reachableTables: ['audit_x'], reason: 'case', ...overrides })
  const checkWith = (source: string, ...exemptions: AuthorizationInputDynamicExemption[]) => checkNewMigration(NEW_TS, source, true, exemptions)
  const HELPER_IMPORT = "import { checkTableExists } from './_patterns'"
  const sources: Array<[AuthorizationInputDynamicExemption['form'], string, string]> = [
    ['template_substitution', up('await sql`DELETE FROM ${sql.table(tableName)} WHERE id = 1`.execute(db)'), 'unreadable DELETE: dynamic write target'],
    ['concatenation', up("await db.query('DELETE FROM ' + tableName + ' WHERE id = 1')"), 'unreadable DELETE: dynamic write target'],
    ['query_builder_non_literal', up('await db.deleteFrom(tableName).execute()'), 'unreadable DELETE: dynamic write target'],
    ['helper_table_argument', `${HELPER_IMPORT}\nexport async function up(db, tableName) {\nawait checkTableExists(db, tableName)\n}`, 'unreadable helper:checkTableExists: table argument is not a plain table name'],
    ['dynamic_statement', unlocked("DO $$ BEGIN EXECUTE format('DELETE FROM %I', t); END $$"), 'unreadable EXECUTE: dynamic statement'],
  ]

  for (const [form, source, problem] of sources) {
    it(`a ${form} target is refused without an exemption and accepted with one registered for the file, the form and the exact count`, () => {
      expect(checkWith(source).problems).toEqual([problem])
      expect(checkWith(source, exemptionFor(form)).problems).toEqual([])
      expect(checkWith(source, exemptionFor(form, { file: `${MIG}/zzzz20270101000001_other.ts` })).problems).toEqual([problem])
      expect(checkWith(source, exemptionFor(form, { count: 2 })).problems).toEqual([problem])
      expect(checkWith(source, exemptionFor(form === 'concatenation' ? 'template_substitution' : 'concatenation')).problems).toEqual([problem])
      // Two entries of the form add up.
      expect(checkWith(`${source}\n`, exemptionFor(form, { count: 1 }), exemptionFor(form, { id: 'T-2', count: 0 })).problems).toEqual([])
    })
  }

  it('an exemption that reaches an input table or a cascade parent, or names no reachable table, covers nothing', () => {
    const [form, source, problem] = sources[0]
    for (const reachableTables of [['users'], ['audit_x', 'ROLES'], ['user_roles'], []]) {
      expect(checkWith(source, exemptionFor(form, { reachableTables })).problems, JSON.stringify(reachableTables)).toEqual([problem])
    }
    // One entry of the form that reaches an input withdraws the cover of the others.
    expect(checkWith(source, exemptionFor(form, { count: 1 }), exemptionFor(form, { id: 'T-2', count: 0, reachableTables: ['users'] })).problems).toEqual([problem])
  })

  it('an input table or a cascade parent is reached under any spelling, and a reachable table that is not a plain table name covers nothing', () => {
    const [form, source, problem] = sources[0]
    const reached = [['public.users'], ['"users"'], [' users'], ['user_roles '], ['"PUBLIC" . "Roles"'], ['metasheet.public.user_roles'], ['audit_x', 'Public.Permissions']]
    const notNames = [['*'], ['<any table>'], ['audit_*'], ['audit x'], [''], ['audit_x', '<external data source tables>']]
    for (const reachableTables of [...reached, ...notNames]) {
      expect(checkWith(source, exemptionFor(form, { reachableTables })).problems, JSON.stringify(reachableTables)).toEqual([problem])
    }
    // A plain table name stays one with a schema, quotes, white space or upper case around it.
    for (const reachableTables of [['audit_x'], ['public.audit_x'], ['"audit_x"'], [' Audit_X '], ['audit_x', 'app . audit_y']]) {
      expect(checkWith(source, exemptionFor(form, { reachableTables })).problems, JSON.stringify(reachableTables)).toEqual([])
    }
  })

  it('an exemption sets aside the dynamic verdict only: whatever else the statement does is still judged', () => {
    const cover = exemptionFor('template_substitution')
    const cases: Array<[string, string[]]> = [
      ["WITH x AS (UPDATE roles SET id = 'a' WHERE id = 'b' RETURNING 1) DELETE FROM ${t}", ['unreadable UPDATE: assigns a key column of roles']],
      ['WITH d AS (DELETE FROM ${t} RETURNING 1) DELETE FROM app.user_roles', ['unreadable WITH: DELETE on user_roles inside another statement']],
      ['TRUNCATE ${t}, user_roles', ['writes user_roles: a migration does not change memberships; use the contract entry or the maintenance tool']],
      ['TRUNCATE ${t}, ${t}', ['unreadable TRUNCATE: write target is not readable']],
      ["INSERT INTO ${t} SELECT * FROM audit_x WHERE note = 'user_roles'", []],
      ['INSERT INTO ${t} (user_id) SELECT user_id FROM user_roles', []],
      ['CREATE VIEW v AS WITH d AS (DELETE FROM ${t} RETURNING 1) SELECT * FROM users', ['unreadable CREATE VIEW: defines an object over an input table']],
      ['INSERT INTO $1 SELECT user_id FROM user_roles WHERE EXISTS (WITH d AS (DELETE FROM ${t} RETURNING 1) SELECT 1 FROM d)', ['unreadable INSERT: write target is not readable']],
    ]
    for (const [statement, problems] of cases) {
      const source = lockedCode('await sql`' + statement.replace(/\$\{t\}/g, '${sql.table(tableName)}') + '`.execute(db)')
      const count = (statement.match(/(?:FROM|INTO|TRUNCATE) \$\{t\}/g) ?? []).length
      expect(checkWith(source, { ...cover, count }).problems, statement).toEqual(problems)
      expect(checkWith(source).problems, statement).toEqual(['unreadable ' + statement.split(' ')[0] + ': dynamic write target', ...problems])
    }
    // A dynamically executed statement whose text names an input table stays refused for that.
    const executed = unlocked("DO $$ BEGIN EXECUTE format('INSERT INTO %I (role_id, permission_code) VALUES (%L, %L)', 'role_permissions', r, c); END $$")
    expect(checkWith(executed, exemptionFor('dynamic_statement')).problems).toEqual(['unreadable EXECUTE: statement kind is not on the safe list'])
  })

  it('a substituted SET clause of a users UPDATE is never exempt', () => {
    const source = up('await sql`UPDATE users SET ${sql.ref(column)} = NULL`.execute(db)')
    expect(checkWith(source).problems).toEqual(['unreadable UPDATE: dynamic write target'])
    expect(checkWith(source, exemptionFor('users_update_dynamic_set'), exemptionFor('template_substitution', { id: 'T-2' })).problems).toEqual(['unreadable UPDATE: dynamic write target'])
  })

  it('the two migrations that carry a registered exemption are accepted as new files under their own path, and refused under another path or without the registry', () => {
    const controls: Array<[string, string]> = [
      [`${MIG}/zzzz20260724120000_create_attendance_shift_segments.ts`, 'unreadable INSERT: dynamic write target'],
      [`${MIG}/zzzz20260804120000_attendance_shift_flex_policy.ts`, 'unreadable UPDATE: dynamic write target'],
    ]
    for (const [file, problem] of controls) {
      expect(AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS.filter((exemption) => exemption.file === file), file).toHaveLength(1)
      const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      expect(checkNewMigration(file, source, true).problems, file).toEqual([])
      expect(checkNewMigration(file, source, true, []).problems, file).toEqual([problem])
      expect(checkNewMigration(NEW_TS, source, true).problems, file).toEqual([problem])
    }
  })
})

describe('migration helpers', () => {
  const HELPERS = "import { addColumnIfNotExists, addForeignKeyIfNotExists, checkColumnExists, checkTableExists, createIndexIfNotExists, createTableWithDefaults, createUpdatedAtTrigger, dropColumnIfExists, dropIndexIfExists, migrateDataSafely, renameColumnIfExists } from './_patterns'"
  const withHelpers = (...lines: string[]) => `${HELPERS}\nexport async function up(db) {\n${lines.join('\n')}\n}`

  const green: Array<[string, string]> = [
    ['a table check', "if (await checkTableExists(db, 'users')) return"],
    ['a column check', "await checkColumnExists(db, 'users', 'mobile')"],
    ['an ordinary column added', "await addColumnIfNotExists(db, 'users', 'nickname', 'text')"],
    ['an ordinary column added with options', "await addColumnIfNotExists(db, 'users', 'nickname', 'text', { notNull: true, defaultTo: '' })"],
    ['an ordinary column dropped', "await dropColumnIfExists(db, 'users', 'nickname')"],
    ['an ordinary column renamed', "await renameColumnIfExists(db, 'users', 'nickname', 'display_name')"],
    ['an index', "await createIndexIfNotExists(db, 'idx_x', 'user_roles', 'role_id')"],
    ['a unique index', "await createIndexIfNotExists(db, 'idx_users_email', 'users', 'email', { unique: true })"],
    ['an index dropped', "await dropIndexIfExists(db, 'idx_users_email')"],
    ['a foreign key from another table, with any action', "await addForeignKeyIfNotExists(db, 'fk_a', 'audit_x', 'user_id', 'users', 'id', { onDelete: 'cascade', onUpdate: 'cascade' })"],
    ['a foreign key on an input table without an update action', "await addForeignKeyIfNotExists(db, 'fk_b', 'user_roles', 'role_id', 'roles', 'id', { onDelete: 'cascade' })"],
    ['a column with a reference that keeps the key', "await addColumnIfNotExists(db, 'user_namespace_admissions', 'owner_id', 'text', { references: { table: 'users', column: 'id', onDelete: 'cascade' } })"],
    ['a walk over table names with for-of', "for (const table of ['roles', 'permissions', 'role_permissions', 'user_roles']) { if (!(await checkTableExists(db, table))) throw new Error('x') }"],
    ['a walk over table names with map', "await Promise.all(['roles', 'role_permissions'].map((table) => checkTableExists(db, table)))"],
    ['a trigger, a table and a data rewrite on other tables', "await createUpdatedAtTrigger(db, 'audit_x')\nawait createTableWithDefaults(db, 'audit_y', (t) => t)\nawait migrateDataSafely(db, 'audit_x', fn)"],
  ]
  for (const [name, line] of green) {
    it(`helper call: ${name} is accepted without the lock block`, () => {
      expect(check(withHelpers(line)).problems).toEqual([])
    })
  }

  const red: Array<[string, string, number?]> = [
    ['a sensitive column added', "await addColumnIfNotExists(db, 'users', 'is_admin', 'boolean', { defaultTo: true })"],
    ['a column whose name is not a literal', "await addColumnIfNotExists(db, 'users', columnName, 'text')"],
    ['a sensitive column dropped', "await dropColumnIfExists(db, 'users', 'role')"],
    ['a column renamed to a sensitive name', "await renameColumnIfExists(db, 'users', 'legacy_role', 'role')"],
    ['a column with a reference that has an update action', "await addColumnIfNotExists(db, 'user_namespace_admissions', 'owner_id', 'text', { references: { table: 'users', column: 'id', onUpdate: 'cascade' } })"],
    ['a trigger on an input table', "await createUpdatedAtTrigger(db, 'users')"],
    ['an input table created', "await createTableWithDefaults(db, 'user_roles', (t) => t)"],
    ['a data rewrite of an input table', "await migrateDataSafely(db, 'role_permissions', fn)"],
    ['a data rewrite of a cascade parent', "await migrateDataSafely(db, 'roles', fn)"],
    ['a table argument that is not a plain name', "await checkTableExists(db, 'users; x')"],
    ['a table argument that is not a literal', 'await checkTableExists(db, tableName)'],
    ['a call outside the map that receives an input table name', "await backfill(db, 'user_roles')"],
    ['a walk whose variable reaches another helper', "for (const t of ['users']) await createUpdatedAtTrigger(db, t)", 2],
    ['a walk whose variable reaches a call outside the map', "for (const t of ['users']) await backfill(db, t)"],
    ['a builder that adds a column to an input table', "await db.schema.alterTable('users').addColumn('nickname', 'text').execute()"],
    ['a foreign key on an input table with an update action', "await addForeignKeyIfNotExists(db, 'fk_x', 'user_roles', 'role_id', 'roles', 'id', { onUpdate: 'cascade' })"],
    ['foreign-key options that are spread', "await addForeignKeyIfNotExists(db, 'fk_x', 'user_roles', 'role_id', 'roles', 'id', { ...opts })"],
    ['a foreign-key option that is not a literal', "await addForeignKeyIfNotExists(db, 'fk_x', 'user_roles', 'role_id', 'roles', 'id', { onUpdate: mode })"],
    ['column options that are not an object literal', "await addColumnIfNotExists(db, 'users', 'nickname', 'text', options)"],
    ['a column option the map does not know', "await addColumnIfNotExists(db, 'users', 'nickname', 'text', { generatedAs: 'x' })"],
  ]
  for (const [name, line, count] of red) {
    it(`helper call: ${name} is unreadable`, () => {
      const result = check(withHelpers(line))
      expect(result.verdicts.map((entry) => entry.verdict)).toEqual(Array.from({ length: count ?? 1 }, () => 'unreadable'))
    })
  }

  describe('table and column arguments given as constants of the file', () => {
    const withConstant = (declaration: string, ...lines: string[]) => `${HELPERS}\n${declaration}\nexport async function up(db) {\n${lines.join('\n')}\n}`

    const accepted: Array<[string, string]> = [
      ['a table check', withConstant("const TABLE_NAME = 'audit_x'", 'if (await checkTableExists(db, TABLE_NAME)) return')],
      ['a column added', withConstant("const TABLE_NAME = 'audit_x' as const", "await addColumnIfNotExists(db, TABLE_NAME, 'note', 'text')")],
      ['an index', withConstant('const TABLE_NAME = `audit_x`', "await createIndexIfNotExists(db, 'idx_audit_x_note', TABLE_NAME, 'note')")],
      ['an ordinary column of an input table named by a constant', withConstant("const COLUMN = 'nickname'", "await addColumnIfNotExists(db, 'users', COLUMN, 'text')", "await dropColumnIfExists(db, 'users', COLUMN)")],
    ]
    for (const [name, source] of accepted) {
      it(`${name} on a table that is not an input is accepted`, () => {
        expect(check(source).problems).toEqual([])
      })
    }

    const refused: Array<[string, string, string]> = [
      ['a parameter', `${HELPERS}\nexport async function up(db, TABLE_NAME) {\nawait checkTableExists(db, TABLE_NAME)\n}`, 'unreadable helper:checkTableExists: table argument is not a plain table name'],
      ['an imported name', `${HELPERS}\nimport { TABLE_NAME } from './names'\nexport async function up(db) {\nawait checkTableExists(db, TABLE_NAME)\n}`, 'unreadable helper:checkTableExists: table argument is not a plain table name'],
      ['a constant shadowed by a parameter', `${HELPERS}\nconst TABLE_NAME = 'audit_x'\nasync function touch(db, TABLE_NAME) {\nawait addColumnIfNotExists(db, TABLE_NAME, 'note', 'text')\n}\nexport async function up(db) {\nawait touch(db, 'users')\n}`, 'unreadable helper:addColumnIfNotExists: table argument is not a plain table name'],
      ['a let binding', withConstant("let TABLE_NAME = 'audit_x'", 'await checkTableExists(db, TABLE_NAME)'), 'unreadable helper:checkTableExists: table argument is not a plain table name'],
      ['a property of an object', withConstant("const TABLES = { audit: 'audit_x' }", 'await checkTableExists(db, TABLES.audit)'), 'unreadable helper:checkTableExists: table argument is not a plain table name'],
      ['a constant that names an input table', withConstant("const TABLE_NAME = 'users'", 'await checkTableExists(db, TABLE_NAME)'), 'unreadable USERS: statement kind is not on the safe list'],
      ['a sensitive column named by a constant', withConstant("const COLUMN = 'role'", "await dropColumnIfExists(db, 'users', COLUMN)"), 'unreadable helper:dropColumnIfExists: drops a sensitive column or a column that is not a plain name'],
      ['a column named by a parameter', `${HELPERS}\nexport async function up(db, COLUMN) {\nawait dropColumnIfExists(db, 'users', COLUMN)\n}`, 'unreadable helper:dropColumnIfExists: drops a sensitive column or a column that is not a plain name'],
    ]
    for (const [name, source, problem] of refused) {
      it(`${name} is unreadable`, () => {
        expect(check(source).problems).toContain(problem)
        expect(check(source).verdicts.every((line) => line.verdict === 'unreadable')).toBe(true)
      })
    }

    it('a constant that names an input table is refused by its declaration, and the call that uses it is judged on that table', () => {
      expect(check(withConstant("const TABLE_NAME = 'users'", 'await checkTableExists(db, TABLE_NAME)')).problems).toEqual(['unreadable USERS: statement kind is not on the safe list'])
      expect(check(withConstant("const TABLE_NAME = 'users'", 'await createUpdatedAtTrigger(db, TABLE_NAME)')).problems).toEqual(['unreadable USERS: statement kind is not on the safe list', 'unreadable helper:createUpdatedAtTrigger: creates a trigger on an input table'])
      expect(check(withConstant("const TABLE_NAME = 'audit_x'", 'await createUpdatedAtTrigger(db, TABLE_NAME)')).problems).toEqual([])
    })
  })

  it('a helper is recognised by its binding: a local function of the same name and a renamed import are not mapped', () => {
    const local = "export async function up(db) {\nawait addColumnIfNotExists(db, 'users', 'nickname', 'text')\n}\nasync function addColumnIfNotExists(db, t, c) { return [db, t, c] }"
    expect(verdicts(local)).toEqual(['unreadable'])
    const renamed = "import { addColumnIfNotExists as addCol } from './_patterns'\nexport async function up(db) {\nawait addCol(db, 'users', 'nickname', 'text')\n}"
    expect(verdicts(renamed)).toEqual(['unreadable'])
    const otherModule = "import { addColumnIfNotExists } from './other'\nexport async function up(db) {\nawait addColumnIfNotExists(db, 'users', 'nickname', 'text')\n}"
    expect(verdicts(otherModule)).toEqual(['unreadable'])
    const shadowed = `${HELPERS}\nexport async function up(db, checkTableExists) {\nawait checkTableExists(db, 'users')\n}`
    expect(verdicts(shadowed)).toEqual(['unreadable'])
  })

  it('the helper map equals the exports of the helper module, name by name and parameter by parameter', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, AUTHORIZATION_INPUT_MIGRATION_HELPER_MODULE), 'utf8')
    expect(helperMapProblems(source)).toEqual([])
    expect(Object.keys(AUTHORIZATION_INPUT_MIGRATION_HELPERS)).toHaveLength(11)
    expect(helperMapProblems(`${source}\nexport async function addCheckIfNotExists(db: unknown, tableName: string) { return [db, tableName] }`)).toEqual(['addCheckIfNotExists: exported helper without a rule'])
    expect(helperMapProblems(source.replace('export async function dropIndexIfExists', 'async function dropIndexIfExists'))).toEqual(['dropIndexIfExists: rule without an exported helper'])
    const swapped = source.replace(/(export async function createIndexIfNotExists<DB>\(\s*db: Kysely<DB>,\s*)indexName: string,(\s*)tableName: string,/, '$1tableName: string,$2indexName: string,')
    expect(swapped).not.toBe(source)
    expect(helperMapProblems(swapped)).toEqual(['createIndexIfNotExists: parameters are db,tableName,indexName,columns,options, expected db,indexName,tableName,columns,options'])
  })
})

describe('closed dollar-tag builders and reviewed users qualifier arguments', () => {
  const DOLLAR_TAG = [
    'function dollarTag(value: string, seed: string): string {',
    '  let tag = seed',
    '  let counter = 0',
    '  while (value.includes(`$${tag}$`)) {',
    '    counter += 1',
    '    tag = `${seed}_${counter}`',
    '  }',
    '  return tag',
    '}',
  ].join('\n')
  const QUALIFIED = [
    'const IDENT = /^[a-z_][a-z0-9_]*$/',
    "const ADMIN_GRANT_ACTOR_INPUTS_SCHEMA_CODE = 'ADMIN_GRANT_ACTOR_INPUTS_SCHEMA_BLOCKED'",
    'function withCode(code: string): Error {',
    '  return new Error(code)',
    '}',
    'function quoteAdminGrantActorInputIdent(identifier: string): string {',
    '  if (!IDENT.test(identifier)) throw withCode(ADMIN_GRANT_ACTOR_INPUTS_SCHEMA_CODE)',
    '  return `"${identifier}"`',
    '}',
    'function qualified(schemaName: string, identifier: string): string {',
    '  return `${quoteAdminGrantActorInputIdent(schemaName)}.${quoteAdminGrantActorInputIdent(identifier)}`',
    '}',
  ].join('\n')
  const LINEAGE_SQL = "SELECT count(*) FROM %I.%I AS ceremony WHERE ceremony.consumed_evidence_id = $1 AND ceremony.exchange_claimed_at IS NOT NULL AND ceremony.consumed_at IS NOT NULL AND ceremony.connection_id IS NOT DISTINCT FROM $2 AND ceremony.org_id IS NOT DISTINCT FROM $3 AND ceremony.identity_id IS NOT DISTINCT FROM $4 AND ceremony.subject_key IS NOT DISTINCT FROM $5 AND ceremony.app_scope IS NOT DISTINCT FROM $6 AND ceremony.application_revision IS NOT DISTINCT FROM $7 AND ceremony.binding_revision IS NOT DISTINCT FROM $8::text AND ceremony.material_fingerprint IS NOT DISTINCT FROM $9 AND ceremony.capability_revision_seen IS NOT DISTINCT FROM $10::text AND ceremony.slot_snapshot IS NOT DISTINCT FROM $11 AND ceremony.target_user_id IS NOT DISTINCT FROM $12 AND $13 = 'self_authenticated'"
  const LINEAGE_USING = 'NEW.id, NEW.connection_id, NEW.org_id, NEW.identity_id, NEW.subject_key, NEW.app_scope, NEW.application_revision, NEW.binding_revision, NEW.material_fingerprint, NEW.capability_revision_seen, NEW.slot_snapshot, NEW.created_by, NEW.assurance'
  const wrapper = (call: string, valueName: string, tagName: string, seed: string) => [
    'async function buildIt(schemaName: string): Promise<void> {',
    `  const ${valueName} = ${call}`,
    `  const ${tagName} = dollarTag(${valueName}, '${seed}')`,
    '  await db.query(`CREATE FUNCTION ${schemaName}.touch() RETURNS trigger',
    '     LANGUAGE plpgsql',
    '     AS $' + '${' + tagName + '}$',
    '${' + valueName + '}',
    '     $' + '${' + tagName + '}$`)',
    '}',
  ].join('\n')
  const returning = (name: string, sqlLines: string[]) => [
    `function ${name}(schemaName: string): string {`,
    '  return `BEGIN',
    ...sqlLines,
    '  END`',
    '}',
  ].join('\n')
  const touchBody = returning('touchParents', [
    '    EXECUTE format(',
    "      'UPDATE %I.%I SET schedule_cron = schedule_cron WHERE id = $1',",
    '      install_schema,',
    "      'directory_integrations'",
    '    ) USING NEW.connection_id;',
    '    EXECUTE format(',
    "      'UPDATE %I.%I SET profile = profile WHERE id = $1',",
    '      install_schema,',
    "      'user_external_identities'",
    '    ) USING NEW.identity_id;',
    '    EXECUTE format(',
    "      'UPDATE %I.%I SET profile = profile WHERE id = $1',",
    '      install_schema,',
    "      'user_external_identities'",
    '    ) USING NEW.live_identity_id;',
  ])
  const plainBody = returning('touchParents', ['    RETURN NEW;'])
  const NOT_QUOTED = ['unreadable CREATE FUNCTION: body is not dollar-quoted text']

  it('reads the reviewed touch updates and the ceremony lineage count as the function body', () => {
    expect(check(`${DOLLAR_TAG}\n${touchBody}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body')}`).problems).toEqual([])
    const lineage = returning('lineageParents', [
      '    EXECUTE format(',
      `      '${LINEAGE_SQL.replace(/'/g, "''")}',`,
      '      install_schema,',
      "      'admin_grant_target_ceremony_challenges'",
      '    )',
      '    INTO challenge_count',
      `    USING ${LINEAGE_USING};`,
    ])
    expect(check(`${DOLLAR_TAG}\n${lineage}\n${wrapper('lineageParents(schemaName)', 'lineage', 'lineageTag', 'agr_t2_lineage')}`).problems).toEqual([])
  })

  it('keeps a raising body, a changed format, and a changed target refused', () => {
    const raising = returning('touchParents', ["    UPDATE users SET role = 'admin';"])
    const raised = check(`${up(LOCK)}\n${DOLLAR_TAG}\n${raising}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body')}`)
    expect(raised.problems.filter((problem) => problem !== 'unreadable UPDATE: UPDATE on users is not the outermost statement')).toEqual([])
    expect(raised.problems.length).toBeGreaterThan(0)
    const changedFormat = returning('touchParents', [
      '    EXECUTE format(',
      "      'DELETE FROM %I.%I',",
      '      install_schema,',
      "      'directory_integrations'",
      '    ) USING NEW.connection_id;',
    ])
    expect(check(`${DOLLAR_TAG}\n${changedFormat}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body')}`).problems).toEqual(['unreadable EXECUTE: dynamic statement'])
    const changedTarget = returning('touchParents', [
      '    EXECUTE format(',
      "      'UPDATE %I.%I SET schedule_cron = schedule_cron WHERE id = $1',",
      '      install_schema,',
      "      'users'",
      '    ) USING NEW.connection_id;',
    ])
    const retargeted = check(`${DOLLAR_TAG}\n${changedTarget}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body')}`)
    expect(retargeted.problems).toContain('unreadable EXECUTE: dynamic statement')
    expect(retargeted.verdicts.every((line) => line.verdict === 'unreadable')).toBe(true)
  })

  it('refuses a mismatched tag, an unknown builder, and a body that is not the tagged value', () => {
    expect(check(`${DOLLAR_TAG}\n${plainBody}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body').replace('${body}', '${copied}').replace('const body = touchParents(schemaName)', 'const body = touchParents(schemaName)\n  const copied = body')}`).problems).toEqual(NOT_QUOTED)
    const mismatched = [
      DOLLAR_TAG,
      plainBody,
      'async function buildIt(schemaName: string): Promise<void> {',
      '  const body = touchParents(schemaName)',
      "  const bodyTag = dollarTag(body, 'agr_s3_body')",
      "  const otherTag = dollarTag(body, 'agr_s3_other')",
      '  await db.query(`CREATE FUNCTION ${schemaName}.touch() RETURNS trigger',
      '     LANGUAGE plpgsql',
      '     AS $' + '${bodyTag}$',
      '${body}',
      '     $' + '${otherTag}$`)',
      '}',
    ].join('\n')
    expect(check(mismatched).problems).toEqual(NOT_QUOTED)
    const unknown = ['function dollarTag(value: string, seed: string): string {', '  return seed', '}'].join('\n')
    expect(unknown).not.toBe(DOLLAR_TAG)
    expect(check(`${unknown}\n${plainBody}\n${wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body')}`).problems).toEqual(NOT_QUOTED)
  })

  const owners = () => [
    QUALIFIED,
    'export function adminGrantActorInputUpStatements(schemaName: string): readonly string[] {',
    "  const users = qualified(schemaName, 'users')",
    '  return [`ALTER TABLE ${users} ADD COLUMN local_credential_version uuid`]',
    '}',
    'export function adminGrantActorInputDropStatements(schemaName: string): readonly string[] {',
    "  const users = qualified(schemaName, 'users')",
    '  return [`ALTER TABLE ${users} DROP COLUMN IF EXISTS local_credential_version`]',
    '}',
    'async function usersReady(schemaName: string): Promise<boolean> {',
    "  const relation = qualified(schemaName, 'users')",
    '  return relation.length > 0',
    '}',
    'async function lockPresent(schemaName: string): Promise<void> {',
    "  await db.query(`LOCK TABLE ${qualified(schemaName, 'users')} IN ACCESS EXCLUSIVE MODE`)",
    '}',
    'async function retainedHistory(schemaName: string): Promise<void> {',
    '  const checks = [`EXISTS (SELECT 1 FROM ${qualified(schemaName, \'users\')} WHERE local_credential_version IS NOT NULL)`]',
    '  await db.query(checks[0])',
    '}',
  ].join('\n')

  it('does not judge the five reviewed qualifier arguments as statements', () => {
    expect(check(owners()).problems).toEqual([])
  })

  it('refuses IDENT mutation and escape outside the validated predicate reads', () => {
    const schemaRead = [
      'async function resolveInstallSchema(name: unknown): Promise<string> {',
      "  if (typeof name !== 'string' || !IDENT.test(name)) throw withCode(ADMIN_GRANT_ACTOR_INPUTS_SCHEMA_CODE)",
      '  return name',
      '}',
    ].join('\n')
    const source = `${owners()}\n${schemaRead}`
    expect(check(source).problems).toEqual([])
    for (const mutation of [
      'IDENT.test = replacement',
      "(IDENT as unknown as Record<string, unknown>)['test'] = replacement",
      'const predicate = IDENT; predicate.test = replacement',
      'IDENT.test(replacement())',
    ]) {
      const changed = source.replace("  const users = qualified(schemaName, 'users')", `${mutation}\n  const users = qualified(schemaName, 'users')`)
      expect(changed).not.toBe(source)
      expect(check(changed).problems, mutation).toEqual(Array(5).fill('unreadable USERS: statement kind is not on the safe list'))
    }
  })

  it('refuses a users literal, another owner, a changed qualifier, another argument, and an input-column write', () => {
    const USERS = ['unreadable USERS: statement kind is not on the safe list']
    const withLiteral = owners().replace('return [`ALTER TABLE ${users} ADD COLUMN local_credential_version uuid`]', "await db.query('users')\n    return [`ALTER TABLE ${users} ADD COLUMN local_credential_version uuid`]")
    expect(check(withLiteral).problems).toEqual(USERS)
    const otherOwner = `${QUALIFIED}\nfunction otherOwner(schemaName: string): string {\n  return qualified(schemaName, 'users')\n}`
    expect(check(otherOwner).problems).toEqual(USERS)
    const rawQualified = QUALIFIED.replace('return `${quoteAdminGrantActorInputIdent(schemaName)}.${quoteAdminGrantActorInputIdent(identifier)}`', 'return identifier')
    expect(check(`${rawQualified}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  return qualified(schemaName, 'users')\n}`).problems).toEqual(USERS)
    expect(check(`${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  const other = schemaName\n  return qualified(other, 'users')\n}`).problems).toEqual(USERS)
    expect(check(`${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  return qualified(schemaName, 'user_roles')\n}`).problems).toEqual(['unreadable USER_ROLES: statement kind is not on the safe list'])
    const dynamicWrite = `${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string): readonly string[] {\n  const users = qualified(schemaName, 'users')\n  return [\`UPDATE \${users} SET role = 'admin'\`]\n}`
    expect(check(dynamicWrite).problems).toEqual(['unreadable UPDATE: dynamic write target'])
    const directWrite = `${up(LOCK)}\n${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  const users = qualified(schemaName, 'users')\n  await db.query("UPDATE users SET role = 'admin'")\n  return users\n}`
    expect(check(directWrite).problems).toEqual(['assigns class-raising role admin'])
    const bareQuoter = QUALIFIED.replace('  if (!IDENT.test(identifier)) throw withCode(ADMIN_GRANT_ACTOR_INPUTS_SCHEMA_CODE)\n', '')
    expect(bareQuoter).not.toBe(QUALIFIED)
    expect(check(`${bareQuoter}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  return qualified(schemaName, 'users')\n}`).problems).toEqual(USERS)
    const reassignedQualified = `${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string, replacement: (schemaName: string, identifier: string) => string): string {\n  qualified = replacement\n  return qualified(schemaName, 'users')\n}`
    expect(check(reassignedQualified).problems).toEqual(USERS)
    const destructuredQualified = `${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string, replacement: (schemaName: string, identifier: string) => string): string {\n  ({ qualified } = { qualified: replacement })\n  return qualified(schemaName, 'users')\n}`
    expect(check(destructuredQualified).problems).toEqual(USERS)
    const shadowedSchema = `${QUALIFIED}\nexport function adminGrantActorInputUpStatements(schemaName: string): string {\n  let schemaAlias = schemaName\n  return qualified(schemaAlias, 'users')\n}`
    expect(check(shadowedSchema).problems).toEqual(USERS)
  })

  it('refuses an unrecognized guard fragment and an execute outside the reconstructed body', () => {
    const columns = ['const IMMUTABLE_COLUMNS = [', "  'state_hash',", "  'browser_hash',", '] as const'].join('\n')
    const insertGuard = [
      'function insertGuardSql(): string {',
      '  const required = IMMUTABLE_COLUMNS.map((column) => `NEW.${column} IS NULL`).join(\'\\n       OR \')',
      '  return `IF ${required} THEN RETURN NEW; END IF;`',
      '}',
    ].join('\n')
    const guardFn = [
      'function challengeGuardBody(): string {',
      '  const immutable = IMMUTABLE_COLUMNS.map((column) => `NEW.${column} IS DISTINCT FROM OLD.${column}`).join(\'\\n         OR \')',
      '  return `BEGIN',
      '    ${insertGuardSql()}',
      '    IF ${immutable} THEN',
      '      RETURN NEW;',
      '    END IF;',
      '  END`',
      '}',
    ].join('\n')
    const guard = `${DOLLAR_TAG}\n${columns}\n${insertGuard}\n${guardFn}\n${wrapper('challengeGuardBody()', 'guard', 'guardTag', 'agr_t2_guard')}`
    expect(check(guard).problems).toEqual([])
    for (const mutation of [
      '(IMMUTABLE_COLUMNS as unknown as string[])[0] = fragment',
      'const columnsAlias = IMMUTABLE_COLUMNS; columnsAlias[0] = fragment',
      'IMMUTABLE_COLUMNS.map(replacement)',
      'IMMUTABLE_COLUMNS.splice(0, 1, fragment)',
    ]) {
      const changed = guard.replace('  const guard = challengeGuardBody()', `${mutation}\n  const guard = challengeGuardBody()`)
      expect(changed).not.toBe(guard)
      expect(check(changed).problems, mutation).toEqual(NOT_QUOTED)
    }
    const unknownFragment = guardFn.replace('${insertGuardSql()}', '${process.env.ADMIN_GRANT_SQL_FRAGMENT}')
    expect(unknownFragment).not.toBe(guardFn)
    expect(check(`${DOLLAR_TAG}\n${columns}\n${insertGuard}\n${unknownFragment}\n${wrapper('challengeGuardBody()', 'guard', 'guardTag', 'agr_t2_guard')}`).problems).toEqual(NOT_QUOTED)
    const reassignedBuilder = wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body').replace('  const body = touchParents(schemaName)', '  touchParents = replacement\n  const body = touchParents(schemaName)')
    expect(check(`${DOLLAR_TAG}\n${plainBody}\n${reassignedBuilder}`).problems).toEqual(NOT_QUOTED)
    const reassignedTag = wrapper('touchParents(schemaName)', 'body', 'bodyTag', 'agr_s3_body').replace('  const body = touchParents(schemaName)', '  dollarTag = replacement\n  const body = touchParents(schemaName)')
    expect(check(`${DOLLAR_TAG}\n${plainBody}\n${reassignedTag}`).problems).toEqual(NOT_QUOTED)
    const untied = [
      'export async function up(db) {',
      '  await db.query(`CREATE FUNCTION t() RETURNS trigger LANGUAGE plpgsql AS $fn$',
      '    EXECUTE format(',
      "      'UPDATE %I.%I SET schedule_cron = schedule_cron WHERE id = $1',",
      '      install_schema,',
      "      'directory_integrations'",
      '    ) USING NEW.connection_id;',
      '  $fn$`)',
      '}',
    ].join('\n')
    expect(check(untied).problems).toContain('unreadable EXECUTE: dynamic statement')
  })
})
