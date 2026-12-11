import type { QueryResultRow } from 'pg'
import { query } from '../db/pg'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'

const SCOPED_PROFILE = `
  u.id, u.email, u.username, u.name, u.mobile, u.employee_no AS "employeeNo",
  u.department, u.position, u.hire_date AS "hireDate", u.role, u.is_active,
  u.is_admin, u.last_login_at, u.created_at, u.updated_at
`

// The same union defines eligible rows for the profile label scan, the count and the profile page.
function scopedUsers(projection: string, filterSql: string): string {
  return `WITH RECURSIVE seed_departments AS (
      SELECT d.id,
             d.integration_id,
             d.external_department_id,
             bool_or(COALESCE(s.include_children, TRUE)) AS include_children
      FROM delegated_role_admin_scopes s
      JOIN directory_departments d ON d.id = s.directory_department_id
      WHERE s.admin_user_id = $1
        AND s.namespace = ANY($2::text[])
        AND d.is_active = true
      GROUP BY d.id, d.integration_id, d.external_department_id
    ),
    allowed_departments AS (
      SELECT id, integration_id, external_department_id, include_children
      FROM seed_departments
      UNION
      SELECT child.id, child.integration_id, child.external_department_id, TRUE AS include_children
      FROM directory_departments child
      JOIN allowed_departments parent
        ON child.integration_id = parent.integration_id
       AND child.external_parent_department_id = parent.external_department_id
      WHERE parent.include_children IS TRUE
        AND child.is_active = true
    ),
    allowed_groups AS (
      SELECT DISTINCT gscope.group_id
      FROM delegated_role_admin_member_groups gscope
      WHERE gscope.admin_user_id = $1
        AND gscope.namespace = ANY($2::text[])
    ),
    scoped_users AS (
      SELECT DISTINCT ${projection}
      FROM users u
      JOIN directory_account_links l
        ON l.local_user_id = u.id
       AND l.link_status = 'linked'
      JOIN directory_accounts a
        ON a.id = l.directory_account_id
       AND a.is_active = true
      JOIN directory_account_departments ad
        ON ad.directory_account_id = a.id
      JOIN allowed_departments scoped
        ON scoped.id = ad.directory_department_id
      WHERE u.deleted_at IS NULL
      ${filterSql}
      UNION
      SELECT DISTINCT ${projection}
      FROM users u
      JOIN platform_member_group_members gm
        ON gm.user_id = u.id
      JOIN allowed_groups scoped_groups
        ON scoped_groups.group_id = gm.group_id
      WHERE u.deleted_at IS NULL
      ${filterSql}
    )`
}

async function matchingProfileLabels(
  search: string, eligibleSql: string, scope: unknown[] = [],
): Promise<[names: string[], departments: string[]] | null> {
  if (process.env.ROLE_DELEGATION_USER_PINYIN_ENABLED !== 'true') return null
  const key = directoryPinyinKey(search)
  if (!key) return null

  const { rows } = await query<{ label: string; surname: boolean }>(
    `SELECT DISTINCT label, surname FROM (${eligibleSql}) eligible
     CROSS JOIN LATERAL (VALUES (eligible.name, TRUE), (eligible.department, FALSE)) AS labels(label, surname)
     WHERE octet_length(label) > char_length(label)`, scope,
  )
  const names: string[] = []
  const departments: string[] = []
  for (const { label, surname } of rows) {
    if (matchesDirectoryPinyin(label, key, surname)) {
      const matches = surname ? names : departments
      matches.push(label)
    }
  }
  return names.length || departments.length ? [names, departments] : null
}

export async function fetchScopedDelegationUsers<T extends QueryResultRow>(
  adminUserId: string, namespaces: string[], search: string, pageSize: number, offset: number,
) {
  if (!namespaces.length) return { total: 0, items: [] as T[] }
  const scope = [adminUserId, namespaces]
  const labels = await matchingProfileLabels(
    search, `${scopedUsers('u.name, u.department', '')} SELECT name, department FROM scoped_users`, scope,
  )
  const params: unknown[] = [...scope]
  if (search) params.push(`%${search}%`)
  if (labels) params.push(...labels)
  const filter = search ? `AND (
    u.email ILIKE $3 OR COALESCE(u.username, '') ILIKE $3 OR COALESCE(u.name, '') ILIKE $3
    OR COALESCE(u.mobile, '') ILIKE $3 OR COALESCE(u.employee_no, '') ILIKE $3
    OR COALESCE(u.department, '') ILIKE $3 OR u.id ILIKE $3
    ${labels ? 'OR u.name = ANY($4::text[]) OR u.department = ANY($5::text[])' : ''}
  )` : ''
  const count = await query<{ c: number }>(
    `${scopedUsers('u.id', filter)} SELECT COUNT(*)::int AS c FROM scoped_users`, params,
  )
  const list = await query<T>(
    `${scopedUsers(SCOPED_PROFILE, filter)} SELECT * FROM scoped_users ORDER BY created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, pageSize, offset],
  )
  return { total: count.rows[0]?.c ?? 0, items: list.rows }
}

export async function fetchPlatformDelegationUsers<T extends QueryResultRow>(
  search: string, pageSize: number, offset: number, profileColumns: string,
) {
  const labels = await matchingProfileLabels(search, 'SELECT name, department FROM users WHERE deleted_at IS NULL')
  const params: unknown[] = search ? [`%${search}%`] : []
  if (labels) params.push(...labels)
  const filter = search ? `AND (
    COALESCE(email, '') ILIKE $1 OR COALESCE(username, '') ILIKE $1 OR name ILIKE $1
    OR COALESCE(mobile, '') ILIKE $1 OR COALESCE(employee_no, '') ILIKE $1
    OR COALESCE(department, '') ILIKE $1 OR id ILIKE $1
    ${labels ? 'OR name = ANY($2::text[]) OR department = ANY($3::text[])' : ''}
  )` : ''
  const where = `WHERE deleted_at IS NULL ${filter}`
  const count = await query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM users ${where}`, search ? params : undefined)
  const list = await query<T>(
    `SELECT ${profileColumns} FROM users ${where} ORDER BY created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, pageSize, offset],
  )
  return { total: count.rows[0]?.c ?? 0, items: list.rows }
}
