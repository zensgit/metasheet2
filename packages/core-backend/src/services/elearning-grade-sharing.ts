import { createHash } from 'node:crypto'
import { z } from 'zod'
import { listUserPermissions } from '../rbac/service'
import { lockNamespaceAdmissionReads, userHasEffectiveNamespaceAccess } from '../rbac/namespace-admission'
import { isActiveElearningMember } from './elearning-active-member'
import { ElearningAdminAccessError, elearningAdminScopeLockKey, type ElearningAdminAccessQueryable } from './elearning-admin-access'
import { GradeTableError, lockGradeTable, openGradeTable, parseGradeChange } from './elearning-grade-workspace'
import { hasGradeSubmissions, readGradeRows } from './elearning-gradebook'
import { SCOPE_CTE, withAuthorizedRead, type ElearningManualGradingReadDb } from './elearning-manual-grading-read'

type Actor = { orgId: string; actorId: string }
type Tx = ElearningAdminAccessQueryable
const membership = z.object({
  userId: z.string().min(1).max(256).refine(id => id.trim() === id && !id.includes('\0')),
  role: z.enum(['viewer', 'editor', 'revoke']),
  revision: z.number().int().min(0).max(2147483646),
}).strict()

// Resolve the owner's current authority on this transaction, never the recipient's admin status.
async function ownerActive(tx: Tx, orgId: string, ownerId: string) {
  await lockNamespaceAdmissionReads(tx, ownerId)
  if (!await isActiveElearningMember(tx, orgId, ownerId)) return false
  const admin = await tx.query("SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = 'admin' FOR SHARE", [ownerId])
  if (admin.rows.length) return true
  if (!await userHasEffectiveNamespaceAccess(ownerId, 'elearning', tx.query.bind(tx))) return false
  const permissions = await listUserPermissions(ownerId, tx.query.bind(tx))
  return permissions.some(code => ['elearning:admin', 'elearning:*', '*:*'].includes(code))
}

export async function manageGradeMembers(
  db: ElearningManualGradingReadDb, owner: Actor & { isGlobalAdmin: boolean }, tableId: string, body?: unknown,
) {
  const parsed = membership.optional().safeParse(body)
  if (!parsed.success) throw new GradeTableError('invalid_input')
  const change = parsed.data
  const { orgId, actorId } = owner
  return withAuthorizedRead(db, owner, async (tx, scope) => {
    if (!await ownerActive(tx, orgId, actorId)) throw new ElearningAdminAccessError('forbidden')
    const table = await lockGradeTable(tx, orgId, actorId, tableId, !!change)
    const key = [orgId, tableId]
    let revision = table.revision
    if (change) {
      const { userId, role } = change
      if (revision !== change.revision) throw new GradeTableError('revision_conflict')
      if (userId === actorId) throw new GradeTableError('invalid_member')
      if (role !== 'revoke') {
        if (!await isActiveElearningMember(tx, orgId, userId)) throw new GradeTableError('invalid_member')
        if (!await hasGradeSubmissions(tx, orgId, scope, table.course_version_id)) {
          throw new ElearningAdminAccessError('not_found')
        }
      }
      // A removed or deactivated account must still be revocable.
      const result = role === 'revoke'
        ? await tx.query('DELETE FROM elearning_grade_table_members WHERE org_id=$1 AND table_id=$2 AND user_id=$3',
          [...key, userId])
        : await tx.query(
          `${SCOPE_CTE}
           INSERT INTO elearning_grade_table_members AS m (org_id, table_id, user_id, role, owner_global, department_ids)
           VALUES ($1, $3, $4, $5, $2::text IS NULL, ARRAY(SELECT DISTINCT department_id FROM allowed_departments))
           ON CONFLICT (table_id, user_id) DO UPDATE SET role = EXCLUDED.role
             WHERE m.org_id = EXCLUDED.org_id AND m.role <> EXCLUDED.role`,
          [orgId, scope, tableId, userId, role],
        )
      if (result.rowCount === 1) {
        const updated = await tx.query(
          'UPDATE elearning_private_grade_tables SET revision=revision+1 WHERE org_id=$1 AND id=$2 AND owner_id=$3 AND revision=$4',
          [...key, actorId, revision],
        )
        if (updated.rowCount !== 1) throw new GradeTableError('revision_conflict')
        revision++
        const recipient = createHash('sha256').update(JSON.stringify([orgId, userId])).digest('hex')
        const audit = await tx.query(
          `INSERT INTO audit_logs (event_type, event_category, resource_type, resource_id, action, action_details, user_name, org_id, org_attribution)
           VALUES ('elearning.gradebook.membership', 'elearning', 'private_grade_table', $1, 'update', $2::jsonb, $3, $4, 'org')`,
          [tableId, JSON.stringify({ orgId, recipient, role, revision }), actorId, orgId],
        )
        if (audit.rowCount !== 1) throw new Error('audit_failed')
      }
    }
    const { rows } = await tx.query(
      `SELECT m.user_id AS "userId", coalesce(nullif(btrim(u.name), ''), '—') AS name, m.role,
              CASE WHEN membership.is_active THEN coalesce(
                (SELECT d.name
                   FROM directory_account_links l
                   JOIN directory_accounts a ON a.id = l.directory_account_id AND a.is_active
                   JOIN directory_integrations i ON i.id = a.integration_id AND i.org_id = m.org_id AND i.status = 'active'
                   JOIN directory_account_departments ad ON ad.directory_account_id = a.id
                   JOIN directory_departments d ON d.id = ad.directory_department_id AND d.integration_id = i.id AND d.is_active
                  WHERE l.local_user_id = m.user_id AND l.link_status = 'linked' AND d.name ~ '[^[:space:]]'
                  ORDER BY ad.is_primary DESC, d.name, d.id LIMIT 1),
                CASE WHEN NOT EXISTS (
                  SELECT 1 FROM user_orgs other WHERE other.user_id = m.user_id AND other.org_id <> m.org_id
                ) THEN u.department END
              ) END AS department
       FROM elearning_grade_table_members m JOIN users u ON u.id = m.user_id
       JOIN user_orgs membership ON membership.user_id = m.user_id AND membership.org_id = m.org_id
       WHERE m.org_id = $1 AND m.table_id = $2 ORDER BY name, m.user_id`, key,
    )
    const members = rows.map(({ department, ...member }) =>
      typeof department === 'string' && department.trim() ? { ...member, department: department.trim() } : member)
    return { revision, members }
  })
}

type Invitation = {
  tableId: string; courseVersionId: string; ownerId: string; ownerName: string
  title: string; version: number; role: 'viewer' | 'editor'; global: boolean; departments: string[]
}

export async function accessSharedGrades(db: ElearningManualGradingReadDb, actor: Actor, tableId?: string, body?: unknown) {
  const { actorId, orgId } = actor
  const change = body === undefined ? undefined : parseGradeChange(body)
  if (change && change.op !== 'setCell') throw new GradeTableError('invalid_input')
  return db.transaction(async tx => {
    if (!await isActiveElearningMember(tx, orgId, actorId)) throw new ElearningAdminAccessError('forbidden')
    // Membership changes lock the same table first. Re-read the grant after waiting on that lock.
    const candidates = await tx.query(
      `SELECT t.id FROM elearning_private_grade_tables t
       JOIN elearning_grade_table_members m ON m.org_id=t.org_id AND m.table_id=t.id
       WHERE t.org_id=$1 AND m.user_id=$2 AND ($3::uuid IS NULL OR t.id=$3) AND t.owner_id <> $2
       ORDER BY t.id FOR ${change ? 'UPDATE' : 'SHARE'} OF t`, [orgId, actorId, tableId ?? null],
    )
    if (!candidates.rows.length) {
      if (tableId) throw new ElearningAdminAccessError('not_found')
      return { items: [] }
    }
    const grants = await tx.query(
      `SELECT t.id AS "tableId", t.owner_id AS "ownerId", t.course_version_id AS "courseVersionId",
              coalesce(nullif(btrim(u.name), ''), '—') AS "ownerName", v.title, v.version, m.role, m.owner_global AS global,
              m.department_ids AS departments
       FROM elearning_grade_table_members m
       JOIN elearning_private_grade_tables t ON t.org_id=m.org_id AND t.id=m.table_id
       JOIN elearning_course_versions v ON v.org_id=t.org_id AND v.id=t.course_version_id
       JOIN users u ON u.id=t.owner_id
       WHERE m.org_id=$1 AND m.user_id=$2 AND m.table_id=ANY($3::uuid[])
       ORDER BY v.title, v.version DESC, t.id`, [orgId, actorId, candidates.rows.map(t => t.id)],
    )
    const items = []
    const owners = new Map<string, boolean>()
    for (const grant of grants.rows as Invitation[]) {
      const { ownerId, global, departments, ...entry } = grant
      if (!owners.has(ownerId)) owners.set(ownerId, await ownerActive(tx, orgId, ownerId))
      if (!owners.get(ownerId)) continue
      const scope = global ? null : ownerId
      if (scope) await tx.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))', [elearningAdminScopeLockKey(orgId, scope)])
      if (!tableId) {
        if (await hasGradeSubmissions(tx, orgId, scope, entry.courseVersionId, global ? undefined : departments)) items.push(entry)
        continue
      }
      if (change && entry.role !== 'editor') throw new ElearningAdminAccessError('forbidden')
      const definition = await lockGradeTable(tx, orgId, ownerId, tableId, !!change)
      const { rows, items: results } = await readGradeRows(tx, orgId, scope, definition.course_version_id, global ? undefined : departments)
      const visible = results.map((item, i) => ({ ...item, attemptId: rows[i].attemptId }))
      const table = await openGradeTable(tx, { orgId, actorId, tableId, ownerId }, definition, visible, change)
      return { role: entry.role, table }
    }
    if (tableId) throw new ElearningAdminAccessError('not_found')
    return { items }
  })
}
