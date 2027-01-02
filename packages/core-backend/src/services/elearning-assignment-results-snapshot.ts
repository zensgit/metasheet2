import { acquireCanonicalSheetFence, assertNoActiveWriterBlock, SheetWriterBlockedError } from '../multitable/canonical-sheet-fence'
import {
  ASSIGNMENT_RESULT_FIELDS,
  ASSIGNMENT_RESULTS_SYSTEM_KIND,
  ASSIGNMENT_RESULTS_SYSTEM_OWNER,
  deriveAssignmentResultFieldId,
  deriveAssignmentResultRecordId,
  deriveAssignmentResultsTarget,
  deriveAssignmentResultViewId,
  isAssignmentResultLearnerId,
  loadAssignmentResultsBinding,
  type AssignmentResultsScope,
} from '../multitable/elearning-assignment-results-identity'
import { assertInTransaction } from '../multitable/pg-transaction-guard'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { assertIncomingFieldReferences } from '../multitable/field-reference-wall'
import { CrossOrgReferenceError } from '../org/reference-wall'
import type { ElearningAssignmentResultRow } from './elearning-assignment-results-source'

export const ASSIGNMENT_RESULTS_MAX_LEARNERS = 10_000

export interface AssignmentResultTransaction {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>
}

export class AssignmentResultSnapshotError extends Error {
  constructor(readonly code: 'invalid_input' | 'conflict' | 'unavailable') {
    super(code)
    this.name = 'AssignmentResultSnapshotError'
  }
}

type Target = ReturnType<typeof deriveAssignmentResultsTarget>
type NativeRow = { id: string; data: Record<string, string | number | null> }

const assignmentLabels = { assigned: '已指派', revoked: '已撤销' } as const
const progressLabels = { not_started: '未开始', in_progress: '学习中', completed: '已完成' } as const
const examLabels = {
  not_started: '未开始', started: '考试中', pending_grading: '待评分', unpublished: '未公布',
  expired: '已过期', passed: '已通过', failed: '未通过',
} as const

function fail(code: AssignmentResultSnapshotError['code']): never {
  throw new AssignmentResultSnapshotError(code)
}

function handleDatabaseError(error: unknown): never {
  if (error instanceof AssignmentResultSnapshotError || error instanceof CrossOrgReferenceError) throw error
  const sqlState = (error as { code?: string } | null)?.code
  if (error instanceof SheetWriterBlockedError || ['23505', '23503', '40P01', '40001', '55P03'].includes(sqlState ?? '')) {
    fail('conflict')
  }
  fail('unavailable')
}

function validateScope(scope: AssignmentResultsScope): void {
  if (!isAssignmentResultLearnerId(scope.orgId) || !isAssignmentResultLearnerId(scope.actorId)
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(scope.assignmentId)) fail('invalid_input')
}

/** Call before reading mutable results in READ COMMITTED; concurrent refreshes then read source in commit order. */
export async function lockResultSnapshotTarget(tx: AssignmentResultTransaction, scope: AssignmentResultsScope): Promise<Target> {
  validateScope(scope)
  const target = deriveAssignmentResultsTarget(scope)
  try {
    await assertInTransaction(tx, 'assignment_result_snapshot')
    const query = tx.query.bind(tx)
    await acquireCanonicalSheetFence(query, target.sheetId)
    await assertNoActiveWriterBlock(query, target.sheetId)
    return target
  } catch (error) {
    handleDatabaseError(error)
  }
}

function dateValue(value: string): string {
  const instant = new Date(value)
  if (typeof value !== 'string' || !Number.isFinite(instant.getTime())) fail('unavailable')
  return instant.toISOString()
}

function gradeValue(value: number | null): number | null {
  if (value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) fail('unavailable')
  return value
}

function nativeRow(sheetId: string, row: ElearningAssignmentResultRow): NativeRow {
  if (typeof row.learnerName !== 'string' || typeof row.courseVersionTitle !== 'string'
    || (row.departmentName !== null && typeof row.departmentName !== 'string')
    || !Object.hasOwn(assignmentLabels, row.assignmentStatus) || !Object.hasOwn(progressLabels, row.courseProgress)
    || (row.examStatus !== null && !Object.hasOwn(examLabels, row.examStatus))) fail('unavailable')
  const publishable = row.examStatus === 'passed' || row.examStatus === 'failed'
  if (publishable ? row.score === null || row.maxScore === null : row.score !== null || row.maxScore !== null) fail('unavailable')
  const values = {
    learnerName: row.learnerName, departmentName: row.departmentName, courseVersionTitle: row.courseVersionTitle,
    assignedAt: dateValue(row.assignedAt), assignmentStatus: assignmentLabels[row.assignmentStatus],
    courseProgress: progressLabels[row.courseProgress], examStatus: row.examStatus === null ? null : examLabels[row.examStatus],
    score: gradeValue(row.score), maxScore: gradeValue(row.maxScore),
    completedAt: row.completedAt === null ? null : dateValue(row.completedAt),
  }
  const data = Object.fromEntries(ASSIGNMENT_RESULT_FIELDS.map(field => [
    deriveAssignmentResultFieldId(sheetId, field.key), values[field.key],
  ]))
  return { id: deriveAssignmentResultRecordId(sheetId, row.userId), data }
}

function schemaFields(sheetId: string) {
  return ASSIGNMENT_RESULT_FIELDS.map(({ key, name, type }, order) => ({
    id: deriveAssignmentResultFieldId(sheetId, key), name, type, order,
  }))
}

async function provision(
  tx: AssignmentResultTransaction,
  scope: AssignmentResultsScope,
  { baseId, sheetId }: Target,
  learnerIds: string[],
): Promise<void> {
  // Plain inserts deliberately refuse pre-existing ids; a marker or matching name cannot adopt an
  // unregistered base, sheet, field or view that another writer created.
  const strict = isMultiOrgStrict()
  await tx.query(
    strict
      ? `INSERT INTO meta_bases (id, name, owner_id, org_id) VALUES ($1, '学习结果分析', $2, $3)`
      : `INSERT INTO meta_bases (id, name, owner_id) VALUES ($1, '学习结果分析', $2)`,
    strict ? [baseId, ASSIGNMENT_RESULTS_SYSTEM_OWNER, scope.orgId] : [baseId, ASSIGNMENT_RESULTS_SYSTEM_OWNER],
  )
  await assertIncomingFieldReferences(tx.query.bind(tx), sheetId, baseId)
  await tx.query(
    `INSERT INTO meta_sheets (id, base_id, name, system_kind) VALUES ($1, $2, '本次指派名单的课程版本结果', $3)`,
    [sheetId, baseId, ASSIGNMENT_RESULTS_SYSTEM_KIND],
  )
  await tx.query(
    `INSERT INTO meta_fields (id, sheet_id, name, type, property, "order")
     SELECT f.id, $1, f.name, f.type, '{}'::jsonb, f."order"
       FROM jsonb_to_recordset($2::jsonb) AS f(id text, name text, type text, "order" integer)`,
    [sheetId, JSON.stringify(schemaFields(sheetId))],
  )
  await tx.query(
    `INSERT INTO meta_views (id, sheet_id, name, type) VALUES ($1, $2, '学习结果', 'grid')`,
    [deriveAssignmentResultViewId(sheetId), sheetId],
  )
  await tx.query(
    `INSERT INTO elearning_assignment_result_sheets (org_id, actor_id, assignment_id, base_id, sheet_id, learner_ids)
     VALUES ($1, $2, $3, $4, $5, $6::text[])`,
    [scope.orgId, scope.actorId, scope.assignmentId, baseId, sheetId, learnerIds],
  )
}

async function verifyObjects(tx: AssignmentResultTransaction, { sheetId, baseId }: Target, orgId: string): Promise<void> {
  const strict = isMultiOrgStrict()
  const base = await tx.query(
    `SELECT id FROM meta_bases WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL AND workspace_id IS NULL${strict ? ' AND org_id = $3' : ''} FOR UPDATE`,
    strict ? [baseId, ASSIGNMENT_RESULTS_SYSTEM_OWNER, orgId] : [baseId, ASSIGNMENT_RESULTS_SYSTEM_OWNER],
  )
  if (strict && base.rows.length !== 1) fail('conflict')
  const sheets = await tx.query(
    'SELECT id, system_kind, deleted_at FROM meta_sheets WHERE base_id = $1 ORDER BY id FOR UPDATE', [baseId],
  )
  if (base.rows.length !== 1 || sheets.rows.length !== 1 || sheets.rows[0].id !== sheetId
    || sheets.rows[0].system_kind !== ASSIGNMENT_RESULTS_SYSTEM_KIND || sheets.rows[0].deleted_at !== null) fail('conflict')
  const fields = await tx.query(
    `SELECT id, name, type, "order", property = '{}'::jsonb AS plain FROM meta_fields
      WHERE sheet_id = $1 ORDER BY "order", id FOR UPDATE`, [sheetId],
  )
  const expected = schemaFields(sheetId)
  if (fields.rows.length !== expected.length || expected.some((field, i) => {
    const actual = fields.rows[i]
    return field.id !== actual.id || field.name !== actual.name || field.type !== actual.type
      || field.order !== actual.order || actual.plain !== true
  })) fail('conflict')
  const views = await tx.query('SELECT id, type FROM meta_views WHERE sheet_id = $1 FOR UPDATE', [sheetId])
  if (views.rows.length !== 1 || views.rows[0].id !== deriveAssignmentResultViewId(sheetId)
    || views.rows[0].type !== 'grid') fail('conflict')
}

async function writeRows(tx: AssignmentResultTransaction, sheetId: string, rows: NativeRow[]) {
  const ids = new Set(rows.map(row => row.id))
  if (ids.size !== rows.length) fail('conflict')
  const stored = await tx.query(
    `SELECT id, sheet_id, created_by, modified_by FROM meta_records
      WHERE sheet_id = $1 OR id = ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [sheetId, [...ids]],
  )
  const existing = new Set<string>()
  for (const row of stored.rows) {
    if (typeof row.id !== 'string' || !ids.has(row.id) || row.sheet_id !== sheetId
      || row.created_by !== ASSIGNMENT_RESULTS_SYSTEM_OWNER || row.modified_by !== ASSIGNMENT_RESULTS_SYSTEM_OWNER) fail('conflict')
    existing.add(row.id)
  }
  const added = rows.filter(row => !existing.has(row.id))
  if (added.length) {
    // revision-exempt: system-owned learning snapshot, no user revisions, event payloads or external deliveries
    const insert = await tx.query(
      `INSERT INTO meta_records (id, sheet_id, data, version, created_by, modified_by)
       SELECT r.id, $1, r.data, 1, $3, $3 FROM jsonb_to_recordset($2::jsonb) AS r(id text, data jsonb)`,
      [sheetId, JSON.stringify(added), ASSIGNMENT_RESULTS_SYSTEM_OWNER],
    )
    if (insert.rowCount !== added.length) fail('conflict')
  }
  let updated = 0
  if (existing.size) {
    // revision-exempt: the source remains authoritative; only changed native snapshots advance their version
    const result = await tx.query(
      // lock-exempt: system-owned assignment projection refreshed from course results, with no editable fields
      `UPDATE meta_records AS stored SET data = r.data, version = stored.version + 1, updated_at = now()
       FROM jsonb_to_recordset($2::jsonb) AS r(id text, data jsonb)
       WHERE stored.id = r.id AND stored.sheet_id = $1 AND stored.created_by = $3 AND stored.modified_by = $3
         AND stored.data IS DISTINCT FROM r.data`,
      [sheetId, JSON.stringify(rows.filter(row => existing.has(row.id))), ASSIGNMENT_RESULTS_SYSTEM_OWNER],
    )
    if (result.rowCount === null || result.rowCount > existing.size) fail('unavailable')
    updated = result.rowCount
  }
  return { total: rows.length, created: added.length, updated, unchanged: existing.size - updated }
}

export async function saveResultSnapshot(
  tx: AssignmentResultTransaction,
  input: AssignmentResultsScope & {
    rows: readonly ElearningAssignmentResultRow[]
    authorizeExistingRoster: (learnerIds: readonly string[]) => Promise<void>
  },
): Promise<Target & { total: number; created: number; updated: number; unchanged: number }> {
  const target = await lockResultSnapshotTarget(tx, input)
  const learnerIds = input.rows.map(row => row.userId).sort()
  if (!learnerIds.length || learnerIds.length > ASSIGNMENT_RESULTS_MAX_LEARNERS || !learnerIds.every(isAssignmentResultLearnerId)
    || new Set(learnerIds).size !== learnerIds.length) fail('invalid_input')
  const rows = input.rows.map(row => nativeRow(target.sheetId, row))
  const binding = await loadAssignmentResultsBinding(tx.query.bind(tx), { sheetId: target.sheetId }).catch(handleDatabaseError)
  if (binding) {
    // Propagate the source authorization error before reading or changing the stored native rows.
    await input.authorizeExistingRoster(binding.learnerIds)
    if (binding.orgId !== input.orgId || binding.actorId !== input.actorId
      || binding.assignmentId !== input.assignmentId.toLowerCase()
      || binding.learnerIds.length !== learnerIds.length || binding.learnerIds.some((id, i) => id !== learnerIds[i])) fail('conflict')
  }
  try {
    if (!binding) await provision(tx, input, target, learnerIds)
    await verifyObjects(tx, target, input.orgId)
    return { ...target, ...await writeRows(tx, target.sheetId, rows) }
  } catch (error) {
    handleDatabaseError(error)
  }
}
