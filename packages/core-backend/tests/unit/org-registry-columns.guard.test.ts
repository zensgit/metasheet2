/**
 * MO-A2a: the registry backfill reads every organization-id column of the reference manifest (ADR v5 B.1, "回填读全部
 * 组织列"). The manifest lives with the tests; the migration reads the list frozen beside it in
 * src/db/migrations/_org-registry-columns.ts. This guard holds the list to the manifest in both directions:
 *   - every listed column is an organization column of the manifest (nothing invented, nothing reclassified);
 *   - every organization column of the manifest is listed, unless its table is named by a migration that sorts after
 *     this slice's (a later table or column the backfill could not have read when it ran);
 * and pins that the migration takes the whole list, and that its dynamic statements, registered as one exemption,
 * reach exactly those tables (none an authorization input or cascade parent).
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL, MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_ORGANIZATION_ID_TABLES } from '../../src/db/migrations/_org-registry-columns'
import { identifierArrayLiteral, MO_A2A_COLUMN_SHAPE, MO_A2A_TABLE_SHAPE } from '../../src/db/migrations/zzzz20261217100000_org_registry'
import { AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS } from '../../src/rbac/authorization-input-writers'
import { CASCADE_PARENT_TABLES, INPUT_TABLES } from '../helpers/authorization-input-scan'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'

const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations')
const SLICE = 'zzzz20261217100000_org_registry.ts'
const MIGRATION = path.join(MIGRATIONS, SLICE)

const manifestColumns = () => Object.entries(REFERENCE_COLUMNS).filter(([, entry]) => entry.target === 'organization').map(([key]) => key).sort()

describe('MO-A2a organization-id columns', () => {
  it('are organization columns of the reference manifest, each once', () => {
    const manifest = new Set(manifestColumns())
    expect(MO_A2A_ORGANIZATION_ID_COLUMNS.filter(column => !manifest.has(column)), 'listed but not an organization column of the manifest').toEqual([])
    expect(new Set(MO_A2A_ORGANIZATION_ID_COLUMNS).size).toBe(MO_A2A_ORGANIZATION_ID_COLUMNS.length)
    for (const column of MO_A2A_ORGANIZATION_ID_COLUMNS) expect(column).toMatch(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/)
  })

  it('cover every organization column of the manifest, unless a later migration creates that very column', () => {
    // Naming the table in a later migration is not an exemption (final review: tasks.org_id and two DingTalk Yida
    // tenant_id columns have later migrations naming their tables, for a key and a new table, while the columns
    // themselves are older than this slice). Only a column declared as created after the backfill is, with the
    // migration that creates it; the real-schema check in tests/integration/org-registry.db.test.ts confirms it.
    const listed = new Set(MO_A2A_ORGANIZATION_ID_COLUMNS)
    const later = MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL
    const missing = manifestColumns().filter(column => !listed.has(column) && !(column in later))
    expect(missing, 'an organization column of the manifest belongs in _org-registry-columns.ts').toEqual([])
    const migrations = new Set(readdirSync(MIGRATIONS))
    for (const [column, file] of Object.entries(later)) {
      const [table, name] = column.split('.')
      expect(listed.has(column), `${column} is listed and declared as created later`).toBe(false)
      expect(manifestColumns(), column).toContain(column)
      expect(migrations.has(file) && file > SLICE, `${column}: ${file} is a migration after this slice`).toBe(true)
      const source = readFileSync(path.join(MIGRATIONS, file), 'utf8')
      expect(source, `${file} names ${table}`).toMatch(new RegExp(`\\b${table}\\b`))
      expect(source, `${file} names ${name}`).toMatch(new RegExp(`\\b${name}\\b`))
    }
  })

  it('takes no exemption from a later migration that merely names a listed column\'s table', () => {
    // The three listed columns the old rule would have let go missing: each is older than this slice.
    for (const column of ['tasks.org_id', 'integration_yida_delivery_ledger.tenant_id', 'integration_yida_setting_operations.tenant_id']) {
      expect(MO_A2A_ORGANIZATION_ID_COLUMNS, column).toContain(column)
      expect(column in MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL, column).toBe(false)
    }
  })

  it('derive their tables', () => {
    expect([...MO_A2A_ORGANIZATION_ID_TABLES]).toEqual([...new Set(MO_A2A_ORGANIZATION_ID_COLUMNS.map(column => column.split('.')[0]))].sort())
    expect(MO_A2A_ORGANIZATION_ID_TABLES).toContain('user_orgs')
    expect(MO_A2A_ORGANIZATION_ID_TABLES).toContain('directory_integrations')
  })

  it('are read by the registry backfill as a whole list, and bound the switch guard\'s reads', () => {
    const source = readFileSync(MIGRATION, 'utf8')
    expect(source).toContain("import { MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_ORGANIZATION_ID_TABLES } from './_org-registry-columns'")
    expect(source).toMatch(/unnest\(\$\{organizationColumnsArray\(\)\}\)/)
    expect(source).toMatch(/checked := t\.table_name = ANY \(\$\{organizationTablesArray\(\)\}\);/)
    // An anchor holds an organization id exactly when it is one of the listed columns (round 5 A2A-3b).
    expect(source).toMatch(/IF \(t\.table_name \|\| '\.' \|\| t\.anchor_column\) = ANY \(\$\{organizationColumnsArray\(\)\}\) THEN/)
    expect(source).not.toMatch(/MO_A2A_ORGANIZATION_ID_(COLUMNS|TABLES)\s*\.\s*(slice|filter)\(/)
  })

  it('reach no authorization input or cascade parent through the registered dynamic statements', () => {
    const scanned = new Set<string>([...INPUT_TABLES, ...CASCADE_PARENT_TABLES])
    expect(MO_A2A_ORGANIZATION_ID_TABLES.filter(table => scanned.has(table))).toEqual([])
    const mine = AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS.filter(exemption => exemption.file.endsWith(`/${SLICE}`))
    expect(mine.map(exemption => [exemption.id, exemption.form, exemption.count])).toEqual([['DX-20', 'dynamic_statement', 3]])
    expect([...mine[0].reachableTables].sort()).toEqual([...MO_A2A_ORGANIZATION_ID_TABLES, 'org_backfill_evidence', 'orgs'].sort())
    // The migration issues exactly three dynamic statements: the backfill union and the guard's two reads per table.
    expect(readFileSync(MIGRATION, 'utf8').match(/\bEXECUTE format\(/g)).toHaveLength(3)
  })

  it('are written into the migration\'s SQL only as plain lower-case identifiers', () => {
    expect(identifierArrayLiteral(['a.b', 'c_d.e1'], MO_A2A_COLUMN_SHAPE)).toBe("ARRAY['a.b', 'c_d.e1']::text[]")
    expect(identifierArrayLiteral(['t_1'], MO_A2A_TABLE_SHAPE)).toBe("ARRAY['t_1']::text[]")
    for (const bad of ["a.b'; DROP TABLE orgs; --", 'A.b', 'a', 'a.b.c', 'a .b', '']) {
      expect(() => identifierArrayLiteral(['ok.col', bad], MO_A2A_COLUMN_SHAPE), JSON.stringify(bad)).toThrow(/unexpected identifier/)
    }
    for (const bad of ["t'", 'T', 'a.b', '']) {
      expect(() => identifierArrayLiteral([bad], MO_A2A_TABLE_SHAPE), JSON.stringify(bad)).toThrow(/unexpected identifier/)
    }
  })
})
