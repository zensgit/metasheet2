/**
 * MO-A2a: the registry backfill reads every organization-id column of the reference manifest (ADR v5 B.1, "回填读全部
 * 组织列"). The manifest lives with the tests; the migration reads the shipped copy in src/org/organization-id-columns.ts.
 * This guard keeps the copy equal to the manifest's `target: "organization"` rows — closed world both ways — and pins
 * that the migration takes the whole list rather than a count or a hand-picked subset.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ORGANIZATION_ID_COLUMNS } from '../../src/org/organization-id-columns'
import { REFERENCE_COLUMNS } from '../org-isolation/manifests/reference-columns'

const MIGRATION = path.resolve(__dirname, '../../src/db/migrations/zzzz20261217100000_org_registry.ts')

describe('MO-A2a organization-id columns', () => {
  it('equal the reference manifest rows that target the organization, no more and no less', () => {
    const manifest = Object.entries(REFERENCE_COLUMNS).filter(([, entry]) => entry.target === 'organization').map(([key]) => key).sort()
    const shipped = [...ORGANIZATION_ID_COLUMNS].sort()
    const missing = manifest.filter(key => !shipped.includes(key))
    const extra = shipped.filter(key => !manifest.includes(key))
    expect({ missing, extra }, 'add the manifest\'s organization columns to src/org/organization-id-columns.ts (and only those)').toEqual({ missing: [], extra: [] })
    expect(new Set(ORGANIZATION_ID_COLUMNS).size).toBe(ORGANIZATION_ID_COLUMNS.length)
  })

  it('are plain table.column identifiers the migration can quote', () => {
    for (const column of ORGANIZATION_ID_COLUMNS) expect(column).toMatch(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/)
  })

  it('are read by the registry backfill as a whole list', () => {
    const source = readFileSync(MIGRATION, 'utf8')
    expect(source).toContain("import { ORGANIZATION_ID_COLUMNS } from '../../org/organization-id-columns'")
    expect(source).toMatch(/unnest\(\$\{organizationColumnsArray\(\)\}\)/)
    expect(source).not.toMatch(/ORGANIZATION_ID_COLUMNS\s*\.\s*(slice|filter)\(/)
  })
})
