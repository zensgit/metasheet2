import { Router } from 'express'
import { auditLog } from '../audit/audit'
import { transaction } from '../auth/user-access-transaction'
import { declareUserAccess, isUserAccessBusyError, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_HTTP_STATUS } from '../auth/user-access-lock'
import { authenticate } from '../middleware/auth'
import { rbacGuard } from '../rbac/rbac'
import { listUserPermissions, type RbacPermissionQueryFn } from '../rbac/service'
import { jsonError, jsonOk } from '../util/response'

const pageSize = 30
const active = `JOIN user_orgs m ON m.user_id=u.id
  WHERE m.org_id=$1 AND m.is_active AND u.is_active AND u.activation_status='activated'
  AND u.role IS DISTINCT FROM 'disabled' AND u.deleted_at IS NULL AND u.purged_at IS NULL`
const shared = `EXISTS (SELECT FROM user_orgs other WHERE other.user_id=u.id AND other.org_id<>$1 AND other.is_active)`

async function editAccess(id: string, org: string, run: RbacPermissionQueryFn, lock: boolean) {
  const actor = await run(`SELECT (u.role='admin' OR EXISTS (SELECT FROM user_roles WHERE user_id=u.id AND role_id='admin')) AS admin
    FROM users u ${active} AND u.id=$2 ${lock ? 'FOR SHARE OF u,m' : ''}`, [org, id])
  if (!actor.rows.length) return null
  const admin = (actor.rows[0] as { admin: boolean }).admin
  if (admin) return { admin, edit: true }
  const permissions = await listUserPermissions(id, run)
  const canAdminister = ['attendance:admin', 'attendance:*', '*:*'].some(code => permissions.includes(code))
  return { admin, edit: canAdminister && permissions.includes('attendance:roster-edit') }
}

export function attendanceRosterRouter() {
  const r = Router()
  r.use(authenticate, rbacGuard('attendance', 'admin'), (req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    if (!req.authenticatedTenantId) return jsonError(res, 409, 'SESSION_ORG_REQUIRED')
    next()
  })
  r.get('/', async (req, res) => {
    const { q = '', department = '', unassigned = 'false', page = '1' } = req.query
    if (Object.keys(req.query).some(k => !['q','department','unassigned','page'].includes(k))
      || typeof q !== 'string' || q.length > 100 || typeof department !== 'string' || department.length > 100
      || (unassigned !== 'true' && unassigned !== 'false') || (unassigned === 'true' && department)
      || typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) return jsonError(res, 400, 'INVALID_ROSTER_QUERY')
    const org = req.authenticatedTenantId!
    try {
      const data = await transaction(async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const access = await editAccess(String(req.user!.id), org, client.query, false)
        if (!access) return null
        const result = await client.query(`WITH roster AS (
          SELECT u.id,u.name,u.employee_no AS "employeeNo",u.position,u.department,
            ($6::boolean AND ($7::boolean OR NOT ${shared})) AS editable FROM users u ${active}),
          matches AS (SELECT * FROM roster WHERE
            ($2='' OR strpos(lower(name),lower($2))>0 OR strpos(lower("employeeNo"),lower($2))>0)
            AND ($3='' OR trim(department)=$3) AND (NOT $4 OR nullif(trim(department),'') IS NULL))
          SELECT (SELECT count(*)::int FROM matches) AS total,
            coalesce((SELECT json_agg(g ORDER BY g.department NULLS FIRST) FROM
              (SELECT nullif(trim(department),'') AS department,count(*)::int AS count FROM roster GROUP BY 1) g),'[]') AS groups,
            coalesce((SELECT json_agg(p ORDER BY name,id) FROM
              (SELECT * FROM matches ORDER BY name,id LIMIT 30 OFFSET $5) p),'[]') AS items`,
        [org, q.trim(), department, unassigned === 'true', (Number(page)-1)*pageSize, access.edit, access.admin])
        return result.rows[0]
      })
      return data ? jsonOk(res, { ...data, pageSize }) : jsonError(res, 403, 'FORBIDDEN')
    } catch { return jsonError(res, 503, 'ROSTER_UNAVAILABLE') }
  })
  r.put('/:id/department', async (req, res) => {
    const b = req.body
    if (!b || Object.keys(req.query).length || Object.keys(b).some(k => !['expected','department'].includes(k))
      || !(b.expected === null || typeof b.expected === 'string')
      || !(b.department === null || (typeof b.department === 'string' && b.department.trim().length > 0
        && b.department.length <= 100
        // eslint-disable-next-line no-control-regex -- Reject embedded ASCII controls in department names.
        && !/[\u0000-\u001f\u007f]/u.test(b.department)))) return jsonError(res, 400, 'INVALID_DEPARTMENT')
    const org = req.authenticatedTenantId!
    const target = req.params.id
    const actor = String(req.user!.id)
    try {
      const status = await transaction(async (client) => {
        // Membership may change while waiting for the user keys. Read it after acquiring them.
        await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        await declareUserAccess(client, { shared: [actor], exclusive: [target] })
        const access = await editAccess(actor, org, client.query, true)
        if (!access?.edit) return 403
        const member = await client.query(`SELECT u.department,${shared} AS shared FROM users u ${active} AND u.id=$2 FOR UPDATE OF u,m`, [org,target])
        if (!member.rows.length) return 404
        if (member.rows[0].shared && !access.admin) return 403
        if (member.rows[0].department !== b.expected) return 409
        await client.query('UPDATE users SET department=$1,updated_at=now() WHERE id=$2', [b.department?.trim() ?? null,target])
        return 200
      })
      if (status === 409) return jsonError(res, 409, 'DEPARTMENT_CHANGED')
      if (status === 404) return jsonError(res, 404, 'MEMBER_NOT_FOUND')
      if (status === 403) return jsonError(res, 403, 'FORBIDDEN')
      await auditLog({
        actorId: actor, actorType: 'user', action: 'update', resourceType: 'attendance-roster-department',
        resourceId: target, meta: { adminUserId: actor, orgId: org },
      })
      return jsonOk(res, { saved: true })
    } catch (err) {
      if (isUserAccessBusyError(err)) return jsonError(res, USER_ACCESS_BUSY_HTTP_STATUS, USER_ACCESS_BUSY_HTTP_CODE)
      if (['40001','40P01'].includes((err as { code?: string }).code ?? '')) return jsonError(res, 409, 'DEPARTMENT_CHANGED')
      return jsonError(res, 503, 'ROSTER_UNAVAILABLE')
    }
  })
  return r
}
