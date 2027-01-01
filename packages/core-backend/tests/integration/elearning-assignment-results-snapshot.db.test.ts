import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import { Pool, type PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { up as createMeta } from '../../src/db/migrations/zzz20251231_create_meta_schema'
import { up as createBases } from '../../src/db/migrations/zzzz20260318110000_add_multitable_bases_and_permissions'
import { up as createRecordAuthor } from '../../src/db/migrations/zzzz20260516113000_repair_onprem_multitable_record_create'
import { up as createTrash } from '../../src/db/migrations/zzzz20260617120000_create_meta_records_trash'
import { up as addDeleteRevision } from '../../src/db/migrations/zzzz20260709100000_add_delete_revision_id_to_meta_records_trash'
import { up as createFence } from '../../src/db/migrations/zzzz20260715170000_add_meta_sheet_recovery_writer_state'
import { up as createSystemKind } from '../../src/db/migrations/zzzz20260715180000_create_meta_history_trust_checkpoints'
import { down, up } from '../../src/db/migrations/zzzz20261210130000_create_elearning_assignment_result_sheets'
import {
  ASSIGNMENT_RESULT_FIELDS,
  deriveAssignmentResultFieldId,
  deriveAssignmentResultRecordId,
  deriveAssignmentResultsTarget,
  loadAssignmentResultsBinding,
} from '../../src/multitable/elearning-assignment-results-identity'
import type { ElearningAssignmentResultRow } from '../../src/services/elearning-assignment-results-source'
import { lockResultSnapshotTarget, saveResultSnapshot } from '../../src/services/elearning-assignment-results-snapshot'
import { dropScratchDatabase } from '../helpers/scratch-database'

const mode = vi.hoisted(() => ({ strict: false }))
vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => mode.strict,
}))

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('assignment result database gate requires DATABASE_URL; refusing skip-shaped green')

const scratch = `ms2_el_results_${randomUUID().replaceAll('-', '')}`
let admin: Pool | undefined
let db: Kysely<unknown> | undefined
let pool: Pool
let created = false

beforeAll(async () => {
  admin = new Pool({ connectionString: DATABASE_URL, max: 1 })
  await admin.query(`CREATE DATABASE "${scratch}"`)
  created = true
  const url = new URL(DATABASE_URL)
  url.pathname = `/${scratch}`
  pool = new Pool({ connectionString: url.toString(), max: 5 })
  db = new Kysely({ dialect: new PostgresDialect({ pool }) })
  for (const migrate of [createMeta, createBases, createRecordAuthor, createTrash, addDeleteRevision, createFence, createSystemKind, up, down, up]) {
    await db.transaction().execute(migrate)
  }
})

afterAll(async () => {
  try {
    await db?.destroy()
    if (created && admin) await dropScratchDatabase(admin, scratch)
  } finally {
    await admin?.end()
  }
})

async function transact<T>(fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect()
  try {
    await tx.query('BEGIN')
    const value = await fn(tx)
    await tx.query('COMMIT')
    return value
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally {
    tx.release()
  }
}

function row(userId: string): ElearningAssignmentResultRow {
  return {
    userId, learnerName: '合成学员', departmentName: null, courseVersionTitle: '合成课程',
    assignedAt: '2026-01-01T00:00:00.000Z', assignmentStatus: 'assigned',
    courseProgress: 'completed', examStatus: 'passed', score: 0, maxScore: 100,
    completedAt: '2026-01-02T00:00:00.000Z',
  }
}

function input(rows = [row('a'), row('b')]) {
  return {
    orgId: 'synthetic-org', actorId: 'synthetic-manager', assignmentId: randomUUID(), rows,
    authorizeExistingRoster: async (ids: readonly string[]) => {
      expect(ids).toEqual(rows.map(r => r.userId).sort())
    },
  }
}

describe('assignment result native snapshot', () => {
  it('serializes two transactions, writes 105 same-name people once, refreshes only the edited learner', async () => {
    const request = input(Array.from({ length: 105 }, (_, i) => row(`learner-${i}`)))
    const target = deriveAssignmentResultsTarget(request)
    const results = await Promise.all([1, 2].map(() => transact(async tx => {
      await lockResultSnapshotTarget(tx, request)
      return saveResultSnapshot(tx, request)
    })))
    expect(results.sort((a, b) => b.created - a.created)).toEqual([
      { ...target, total: 105, created: 105, updated: 0, unchanged: 0 },
      { ...target, total: 105, created: 0, updated: 0, unchanged: 105 },
    ])
    request.rows[0] = { ...request.rows[0], score: 25 }
    expect(await transact(tx => saveResultSnapshot(tx, request))).toEqual({
      ...target, total: 105, created: 0, updated: 1, unchanged: 104,
    })
    const scoreId = deriveAssignmentResultFieldId(target.sheetId, 'score')
    const marks = await pool.query(
      'SELECT version, data -> $2::text AS score, COUNT(*)::int AS count FROM meta_records WHERE sheet_id = $1 GROUP BY 1, 2 ORDER BY 1',
      [target.sheetId, scoreId],
    )
    expect(marks.rows).toEqual([{ version: 1, score: 0, count: 104 }, { version: 2, score: 25, count: 1 }])
    const fields = await pool.query('SELECT name, type FROM meta_fields WHERE sheet_id = $1 ORDER BY "order"', [target.sheetId])
    expect(fields.rows).toEqual(ASSIGNMENT_RESULT_FIELDS.map(({ name, type }) => ({ name, type })))
    const binding = await loadAssignmentResultsBinding(pool.query.bind(pool), { baseId: target.baseId })
    expect(binding).toEqual({
      ...target, orgId: request.orgId, actorId: request.actorId, assignmentId: request.assignmentId,
      learnerIds: request.rows.map(r => r.userId).sort(),
    })
    const history = await pool.query('SELECT count(*)::int AS count FROM meta_record_revisions WHERE sheet_id = $1', [target.sheetId])
    expect(history.rows).toEqual([{ count: 0 }])
    await expect(db!.transaction().execute(down)).rejects.toThrow('ELEARNING_RESULT_SNAPSHOT_RETAINED')
  })

  it('strict mode makes no sheet that a field of another organization names', async () => {
    // This schema is older than the organization of a base.
    await pool.query('ALTER TABLE meta_bases ADD COLUMN IF NOT EXISTS org_id text')
    const request = input()
    const target = deriveAssignmentResultsTarget(request)
    const [base, sheet, field] = [randomUUID(), randomUUID(), randomUUID()]
    await pool.query("INSERT INTO meta_bases (id, name, org_id) VALUES ($1, $1, 'another-org')", [base])
    await pool.query('INSERT INTO meta_sheets (id, base_id, name) VALUES ($1, $2, $1)', [sheet, base])
    await pool.query(`INSERT INTO meta_fields (id, sheet_id, name, type, property) VALUES ($1, $2, $1, 'link', $3)`, [field, sheet, { foreignSheetId: target.sheetId }])
    const made = async () => (await pool.query('SELECT id FROM meta_sheets WHERE id = $1', [target.sheetId])).rows
    mode.strict = true
    try {
      await expect(transact(tx => saveResultSnapshot(tx, request))).rejects.toMatchObject({ code: 'CROSS_ORG_REFERENCE', statusCode: 422 })
      expect(await made()).toEqual([])
    } finally {
      mode.strict = false
    }
    expect(await transact(tx => saveResultSnapshot(tx, request))).toMatchObject({ created: 2 })
    expect(await made()).toHaveLength(1)
  })

  it('rolls back first-use provisioning on a record collision and never adopts another sheet’s record', async () => {
    const request = input()
    const target = deriveAssignmentResultsTarget(request)
    const other = randomUUID()
    const id = deriveAssignmentResultRecordId(target.sheetId, 'a')
    await pool.query("INSERT INTO meta_sheets (id, name) VALUES ($1, '合成')", [other])
    await pool.query("INSERT INTO meta_records (id, sheet_id, data) VALUES ($1, $2, '{\"sentinel\":true}')", [id, other])
    await expect(transact(tx => saveResultSnapshot(tx, request))).rejects.toMatchObject({ code: 'conflict' })
    const count = await pool.query(
      `SELECT (SELECT count(*)::int FROM meta_bases WHERE id = $1) AS bases,
              (SELECT count(*)::int FROM meta_sheets WHERE id = $2) AS sheets,
              (SELECT count(*)::int FROM elearning_assignment_result_sheets WHERE sheet_id = $2) AS bindings`,
      [target.baseId, target.sheetId],
    )
    expect(count.rows).toEqual([{ bases: 0, sheets: 0, bindings: 0 }])
    expect((await pool.query('SELECT sheet_id, data, version FROM meta_records WHERE id = $1', [id])).rows)
      .toEqual([{ sheet_id: other, data: { sentinel: true }, version: 1 }])
  })

  it('separates organizations and managers, rejects duplicate recipients and protects unreleased marks', async () => {
    const request = input()
    const target = await transact(tx => saveResultSnapshot(tx, request))
    const otherOrg = await transact(tx => saveResultSnapshot(tx, { ...request, orgId: 'synthetic-org-2' }))
    const otherManager = await transact(tx => saveResultSnapshot(tx, { ...request, actorId: 'synthetic-manager-2' }))
    expect(new Set([target.sheetId, otherOrg.sheetId, otherManager.sheetId]).size).toBe(3)
    for (const malformed of [
      { ...request, rows: [row('a'), row('a')] },
      { ...request, rows: [{ ...row('a'), examStatus: 'pending_grading' as const }] },
    ]) {
      await expect(transact(tx => saveResultSnapshot(tx, malformed))).rejects.toThrow()
    }
    const noGrade = { ...row('a'), examStatus: 'unpublished' as const, score: null, maxScore: null }
    await transact(tx => saveResultSnapshot(tx, { ...request, rows: [noGrade, row('b')] }))
    const gradeField = deriveAssignmentResultFieldId(target.sheetId, 'score')
    const forLearner = await pool.query('SELECT data -> $2::text AS score, version FROM meta_records WHERE id = $1', [
      deriveAssignmentResultRecordId(target.sheetId, 'a'), gradeField,
    ])
    expect(forLearner.rows).toEqual([{ score: null, version: 2 }])
    const other = await pool.query('SELECT data -> $2::text AS score, version FROM meta_records WHERE sheet_id = $1', [
      otherOrg.sheetId, deriveAssignmentResultFieldId(otherOrg.sheetId, 'score'),
    ])
    expect(other.rows).toEqual([{ score: 0, version: 1 }, { score: 0, version: 1 }])
  })

  it('refuses unexpected or externally modified native records even if the id and sheet look valid', async () => {
    const request = input()
    const target = await transact(tx => saveResultSnapshot(tx, request))
    const changed = { ...request, rows: request.rows.map(r => ({ ...r, score: 19 })) }
    const foreignId = randomUUID()
    await pool.query('INSERT INTO meta_records (id, sheet_id) VALUES ($1,$2)', [foreignId, target.sheetId])
    await expect(transact(tx => saveResultSnapshot(tx, changed))).rejects.toMatchObject({ code: 'conflict' })
    await pool.query('DELETE FROM meta_records WHERE id = $1', [foreignId])
    await pool.query('UPDATE meta_records SET modified_by = $1 WHERE id = $2', [
      'synthetic-other', deriveAssignmentResultRecordId(target.sheetId, 'a'),
    ])
    await expect(transact(tx => saveResultSnapshot(tx, changed))).rejects.toMatchObject({ code: 'conflict' })
    const versions = await pool.query('SELECT version FROM meta_records WHERE sheet_id = $1', [target.sheetId])
    expect(versions.rows).toEqual([{ version: 1 }, { version: 1 }])
  })

  it('rechecks the stored roster, refuses schema drift and active recovery, and rejects an autocommit handle', async () => {
    const request = input()
    const target = deriveAssignmentResultsTarget(request)
    await expect(saveResultSnapshot(pool, request)).rejects.toMatchObject({ code: 'unavailable' })
    await transact(tx => saveResultSnapshot(tx, request))
    await expect(transact(tx => saveResultSnapshot(tx, {
      ...request,
      rows: request.rows.map(r => ({ ...r, score: 44 })),
      authorizeExistingRoster: async ids => { expect(ids).toEqual(['a', 'b']); throw new Error('target_out_of_scope') },
    }))).rejects.toThrow('target_out_of_scope')
    await pool.query("UPDATE meta_sheets SET recovery_writer_state = 'applying' WHERE id = $1", [target.sheetId])
    await expect(transact(tx => saveResultSnapshot(tx, request))).rejects.toMatchObject({ code: 'conflict' })
    await pool.query('UPDATE meta_sheets SET recovery_writer_state = NULL WHERE id = $1', [target.sheetId])
    await pool.query("UPDATE meta_fields SET type = 'number' WHERE id = $1", [deriveAssignmentResultFieldId(target.sheetId, 'learnerName')])
    await expect(transact(tx => saveResultSnapshot(tx, request))).rejects.toMatchObject({ code: 'conflict' })
    expect((await pool.query('SELECT version FROM meta_records WHERE sheet_id = $1', [target.sheetId])).rows)
      .toEqual([{ version: 1 }, { version: 1 }])
  })
})
