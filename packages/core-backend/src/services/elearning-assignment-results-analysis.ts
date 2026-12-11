import {
  ASSIGNMENT_RESULT_FIELDS,
  ASSIGNMENT_RESULTS_SYSTEM_OWNER,
  deriveAssignmentResultFieldId,
  deriveAssignmentResultRecordId,
  loadAssignmentResultsBinding,
} from '../multitable/elearning-assignment-results-identity'
import {
  authorizeElearningAssignmentResultsInTransaction,
  type ElearningAssignmentResultContext,
} from './elearning-assignment-results-source'
import {
  AssignmentResultSnapshotError,
  lockResultSnapshotTarget,
  type AssignmentResultTransaction,
} from './elearning-assignment-results-snapshot'

function isoTimestamp(value: unknown): string {
  const time = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  if (!time || !Number.isFinite(time.getTime())) throw new AssignmentResultSnapshotError('unavailable')
  return time.toISOString()
}

function safeCell(value: unknown): string | number | null {
  if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) return value
  return null
}

/** Analyze only the canonical native rows in this export, under the same lock and source authority as a refresh. */
export async function readAssignmentResultsAnalysis(
  tx: AssignmentResultTransaction,
  actor: Omit<ElearningAssignmentResultContext, 'assignmentId'>,
  sheetId: string,
) {
  const query = tx.query.bind(tx)
  const discovered = await loadAssignmentResultsBinding(query, { sheetId })
  if (!discovered || discovered.orgId !== actor.orgId || discovered.actorId !== actor.actorId) return null
  await lockResultSnapshotTarget(tx, discovered)

  const binding = await loadAssignmentResultsBinding(query, { sheetId })
  if (!binding || binding.orgId !== actor.orgId || binding.actorId !== actor.actorId
      || binding.assignmentId !== discovered.assignmentId) return null

  const context = { ...actor, assignmentId: binding.assignmentId }
  await authorizeElearningAssignmentResultsInTransaction(tx, context, binding.learnerIds)
  const metadata = await query(
    `SELECT version.title, assignment.created_at
       FROM elearning_assignments assignment
       JOIN elearning_course_versions version
         ON version.org_id = assignment.org_id AND version.id = assignment.course_version_id
      WHERE assignment.org_id = $1 AND assignment.id = $2`,
    [binding.orgId, binding.assignmentId],
  )
  const course = metadata.rows[0]
  if (metadata.rows.length !== 1 || typeof course?.title !== 'string') {
    throw new AssignmentResultSnapshotError('unavailable')
  }

  const ids = binding.learnerIds.map(id => deriveAssignmentResultRecordId(sheetId, id))
  const result = await query(
    `SELECT id, data, version, created_at, updated_at
       FROM meta_records
      WHERE sheet_id = $1 AND id = ANY($2::text[]) AND created_by = $3 AND modified_by = $3
      ORDER BY id`,
    [sheetId, ids, ASSIGNMENT_RESULTS_SYSTEM_OWNER],
  )
  if (result.rows.length !== ids.length) throw new AssignmentResultSnapshotError('unavailable')
  const fields = ASSIGNMENT_RESULT_FIELDS.map(field => ({
    id: deriveAssignmentResultFieldId(sheetId, field.key), name: field.name, type: field.type,
  }))
  const records = result.rows.map(row => {
    if (typeof row.id !== 'string' || !Number.isSafeInteger(row.version) || Number(row.version) < 1
        || !row.data || typeof row.data !== 'object' || Array.isArray(row.data)) {
      throw new AssignmentResultSnapshotError('unavailable')
    }
    const data = row.data as Record<string, unknown>
    return {
      id: row.id,
      version: Number(row.version),
      createdAt: isoTimestamp(row.created_at),
      updatedAt: isoTimestamp(row.updated_at),
      data: Object.fromEntries(fields.map(({ id }) => [id, safeCell(data[id])])),
    }
  })
  return {
    courseVersionTitle: course.title,
    assignedAt: isoTimestamp(course.created_at),
    total: records.length,
    fields,
    records,
  }
}
