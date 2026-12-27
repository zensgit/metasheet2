import { Router, type Request, type Response } from 'express'
import { activeMembers, actorQuery } from '../employee-directory/members'
import { directoryPhoneEnabled, directoryCard } from '../employee-directory/phone-policy'
import { prepareGroups } from '../employee-directory/phone-groups'
import { phoneRelations } from '../employee-directory/phone-relations'
import { parseGroups } from '../employee-directory/phone-selectors'
import { phoneSettings, PhoneSettingsError } from '../employee-directory/phone-settings'
import { query } from '../db/pg'
import { authenticate } from '../middleware/auth'
import { jsonError, jsonOk } from '../util/response'
import { auditLog } from '../audit/audit'

const PAGE_SIZE = 30
export function employeeDirectoryRouter() {
  const r = Router()
  r.use('/api/employee-directory', (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    next()
  }, authenticate, (req, res, next) => {
    if (!req.user?.id) return jsonError(res, 401, 'UNAUTHENTICATED')
    if (!req.authenticatedTenantId?.trim()) return jsonError(res, 409, 'SESSION_ORG_REQUIRED')
    next()
  })

  r.get('/api/employee-directory', async (req, res) => {
    const { q = '', department = '', page = '1' } = req.query
    if (Object.keys(req.query).some(key => !['q', 'department', 'page'].includes(key))
      || typeof q !== 'string' || q.length > 100 || typeof department !== 'string' || department.length > 100
      || typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) return jsonError(res, 400, 'INVALID_DIRECTORY_QUERY')
    try {
      const enabled = directoryPhoneEnabled()
      const phoneFields = enabled ? `, contacts.directory_phone, contacts.phone_rule,
        (SELECT COALESCE(group_default,default_level) FROM directory_phone_policies WHERE org_id = $1) AS default_level` : ''
      const rules = enabled ? `, (SELECT group_rules FROM directory_phone_policies WHERE org_id=$1) AS groups,
        (SELECT group_bindings FROM directory_phone_policies WHERE org_id=$1) AS bindings,
        CASE WHEN EXISTS (SELECT 1 FROM directory_phone_policies WHERE org_id=$1 AND group_rules <> '[]'::jsonb)
          THEN (${phoneRelations()}) END AS relations` : ''
      const result = await query(`WITH members AS (${activeMembers}), actor AS (${actorQuery()}),
        visible AS (SELECT members.id, members.name, members.department, members.position, contacts.work_email AS "workEmail"${phoneFields}
          FROM members LEFT JOIN directory_member_contacts contacts ON contacts.user_id = members.id AND contacts.org_id = $1
          WHERE EXISTS (SELECT 1 FROM actor)),
        matches AS (SELECT * FROM visible WHERE ($4 = '' OR department = $4)
          AND ($3 = '' OR strpos(lower(name),lower($3)) > 0 OR strpos(lower(department),lower($3)) > 0
            OR strpos(lower(position),lower($3)) > 0))
        SELECT actor.manager AS "canPublish", (SELECT count(*)::int FROM matches) AS total,
          ARRAY(SELECT DISTINCT department FROM visible WHERE trim(department) <> '' ORDER BY department) AS departments,
          COALESCE((SELECT json_agg(p ORDER BY p.name,p.id) FROM
            (SELECT * FROM matches ORDER BY name,id LIMIT $5 OFFSET $6) p),'[]'::json) AS items${rules}
        FROM actor`, [req.authenticatedTenantId, req.user!.id, q.trim(), department, PAGE_SIZE, (Number(page) - 1) * PAGE_SIZE])
      if (!result.rows.length) return jsonError(res, 403, 'SESSION_ORG_NOT_MEMBER')
      const { groups, bindings, relations, ...data } = result.rows[0]
      if (enabled) {
        const parsed = parseGroups(groups)
        const policy = parsed && relations ? prepareGroups(parsed, relations, bindings) : parsed ? undefined : null
        data.items = data.items.map((row: Record<string, unknown>) => directoryCard(row, String(req.user!.id), policy))
        if (data.canPublish) data.canManagePhone = true
      }
      return jsonOk(res, { ...data, page: Number(page), pageSize: PAGE_SIZE })
    } catch {
      return jsonError(res, 503, 'DIRECTORY_UNAVAILABLE')
    }
  })

  const settings = async (req: Request, res: Response) => {
    if (!directoryPhoneEnabled()) return jsonError(res, 404, 'NOT_FOUND')
    try {
      const data = await phoneSettings(req.authenticatedTenantId!, String(req.user!.id), req.method, req.query, req.body)
      return jsonOk(res, data)
    } catch (err) {
      if (err instanceof PhoneSettingsError) return jsonError(res, err.status, err.message)
      if (['40001', '40P01', '23505'].includes((err as { code?: string }).code ?? '')) {
        return jsonError(res, 409, 'PHONE_SETTINGS_CHANGED')
      }
      return jsonError(res, 503, 'PHONE_SETTINGS_UNAVAILABLE')
    }
  }
  r.get('/api/employee-directory/phone-settings', settings)
  r.post('/api/employee-directory/phone-settings/preview', settings)
  r.put('/api/employee-directory/phone-settings', settings)

  r.put('/api/employee-directory/:id/work-email', async (req, res) => {
    const body = req.body
    const emailValid = (value: unknown) => value === null || (typeof value === 'string' && value.length <= 254
      && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)
      // eslint-disable-next-line no-control-regex -- Reject embedded ASCII controls in published addresses.
      && !/[\x00-\x1f\x7f]/.test(value))
    if (Object.keys(req.query).length || !body || Object.keys(body).some(key => !['workEmail', 'expected'].includes(key))
      || !emailValid(body.workEmail) || !emailValid(body.expected)) return jsonError(res, 400, 'INVALID_WORK_EMAIL')
    try {
      const result = await query(`WITH members AS (
          ${activeMembers} AND u.id IN ($2,$3) ORDER BY u.id FOR SHARE OF u,m
        ), actor AS (${actorQuery(true)}),
        changed AS (INSERT INTO directory_member_contacts AS c (org_id,user_id,work_email)
          SELECT $1,id,$4 FROM members WHERE id = $3 AND (SELECT manager FROM actor)
            AND ($5::varchar IS NULL OR EXISTS (SELECT 1 FROM directory_member_contacts old
              WHERE old.org_id = $1 AND old.user_id = $3 AND old.work_email = $5))
          ON CONFLICT (user_id,org_id) DO UPDATE SET work_email = EXCLUDED.work_email
            WHERE c.work_email IS NOT DISTINCT FROM $5::varchar RETURNING 1)
        SELECT (SELECT manager FROM actor) AS manager, EXISTS (SELECT 1 FROM members WHERE id=$3) AS present,
          EXISTS (SELECT 1 FROM changed) AS saved`,
      [req.authenticatedTenantId, req.user!.id, req.params.id, body.workEmail, body.expected])
      const outcome = result.rows[0]
      if (!outcome.manager) return jsonError(res, 403, 'FORBIDDEN')
      if (!outcome.present) return jsonError(res, 404, 'MEMBER_NOT_FOUND')
      if (!outcome.saved) return jsonError(res, 409, 'WORK_EMAIL_CHANGED')
      const adminUserId = String(req.user!.id)
      await auditLog({
        actorId: adminUserId, actorType: 'user', action: 'update', resourceType: 'directory-work-email',
        resourceId: req.params.id, meta: { adminUserId, orgId: req.authenticatedTenantId, published: body.workEmail !== null },
      })
      return jsonOk(res, { saved: true })
    } catch {
      return jsonError(res, 503, 'DIRECTORY_UNAVAILABLE')
    }
  })
  return r
}
