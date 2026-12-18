import {
  ElearningAdminAccessError,
  requireElearningActiveMembership,
} from './elearning-admin-access'
import type { ElearningAdminOperationQueryable } from './elearning-admin-operations'
import { ElearningAssignmentLifecycleError } from './elearning-assignment-lifecycle'
import {
  authorizeElearningAssignmentResultsInTransaction,
  type ElearningAssignmentResultContext,
} from './elearning-assignment-results-source'

export interface ElearningExportableAssignmentCohort {
  assignmentId: string
  courseVersionId: string
  courseVersionTitle: string
  assignedAt: string
  memberCount: number
}

export interface ListElearningExportableCohortsInput extends Omit<ElearningAssignmentResultContext, 'assignmentId'> {
  courseVersionId?: string
  cursor?: string | null
  limit?: number
}

export interface ElearningExportableAssignmentCohortPage {
  cohorts: ElearningExportableAssignmentCohort[]
  nextCursor: string | null
}

// Keyset-page the candidate set before the full per-assignment track and scope checks.
// A continuation for a filtered page must not publish an inaccessible assignment ID.
const COHORTS_SQL = `/* elearning-assignment-results:cohorts */
  SELECT a.id, a.course_version_id, v.title, a.created_at,
         encode(sha256(uuid_send(a.id)), 'hex') AS cursor
    FROM elearning_assignments a
    JOIN elearning_course_versions v ON v.org_id = a.org_id AND v.id = a.course_version_id
   WHERE a.org_id = $1 AND ($2::uuid IS NULL OR a.course_version_id = $2)
     AND ($3::text IS NULL OR (a.created_at, a.id) < (
       SELECT previous.created_at, previous.id FROM elearning_assignments previous
        WHERE previous.org_id = $1 AND encode(sha256(uuid_send(previous.id)), 'hex') = $3
          AND ($2::uuid IS NULL OR previous.course_version_id = $2)
     ))
   ORDER BY a.created_at DESC, a.id DESC LIMIT $4`

export async function listExportableAssignmentCohortsInTransaction(
  tx: ElearningAdminOperationQueryable,
  input: ListElearningExportableCohortsInput,
): Promise<ElearningExportableAssignmentCohortPage> {
  const limit = input.limit ?? 25
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || (input.cursor != null && !/^[0-9a-f]{64}$/.test(input.cursor))
      || (input.courseVersionId !== undefined
        && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.courseVersionId))) {
    throw new ElearningAssignmentLifecycleError('invalid_input')
  }
  await requireElearningActiveMembership(tx, input.orgId, input.actorId)
  const { rows } = await tx.query(COHORTS_SQL, [
    input.orgId, input.courseVersionId ?? null, input.cursor ?? null, limit + 1,
  ])
  const page = rows.slice(0, limit)
  const cohorts: ElearningExportableAssignmentCohort[] = []
  for (const row of page) {
    if (typeof row.id !== 'string' || typeof row.course_version_id !== 'string'
        || typeof row.title !== 'string' || !row.title.trim()) {
      throw new ElearningAssignmentLifecycleError('unavailable')
    }
    let people: readonly string[]
    try {
      people = await authorizeElearningAssignmentResultsInTransaction(tx, { ...input, assignmentId: row.id })
    } catch (error) {
      if (error instanceof ElearningAdminAccessError
          && ['forbidden', 'scope_required', 'target_out_of_scope'].includes(error.code)) continue
      // An empty roster is not an exportable assignment.
      if (error instanceof ElearningAssignmentLifecycleError && error.code === 'not_found') continue
      throw error
    }
    const createdAt = row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at))
    if (!Number.isFinite(createdAt.getTime())) throw new ElearningAssignmentLifecycleError('unavailable')
    cohorts.push({
      assignmentId: row.id, courseVersionId: row.course_version_id, courseVersionTitle: row.title,
      assignedAt: createdAt.toISOString(), memberCount: people.length,
    })
  }
  return { cohorts, nextCursor: rows.length > limit ? String(page[limit - 1]!.cursor) : null }
}
