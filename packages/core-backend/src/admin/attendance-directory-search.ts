import type { query } from '../db/pg'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'
import type { AttendanceAdminUserScope } from './attendance-role-target-read'
import { escapeLikePattern, visibleUserPredicate } from './user-visibility'

export function isAttendanceDirectoryPinyinEnabled() {
  return process.env.ATTENDANCE_USER_DIRECTORY_PINYIN_ENABLED === 'true'
}

export async function searchAttendanceDirectoryUsers(
  runQuery: typeof query,
  scope: AttendanceAdminUserScope,
  q: string,
  pageSize: number,
  offset: number,
) {
  const term = q ? `%${escapeLikePattern(q)}%` : '%'
  const from = scope.kind === 'org'
    ? `FROM users u
       JOIN user_orgs uo
         ON uo.user_id = u.id
        AND uo.org_id = $1
        AND uo.is_active = true`
    : 'FROM users u'
  const whereParams: unknown[] = scope.kind === 'org' ? [scope.orgId] : []
  const clauses: string[] = [visibleUserPredicate('u')]
  if (scope.kind === 'org') clauses.push('u.is_active = true')
  const projection = scope.kind === 'org'
    ? `u.id, u.email, u.name, u.employee_no AS "employeeNo", u.department,
       u.is_active, u.created_at`
    : `u.id, u.email, u.name, u.employee_no AS "employeeNo", u.department,
       u.role, u.is_active, u.is_admin, u.last_login_at, u.created_at`
  if (q) {
    whereParams.push(term)
    const termIndex = whereParams.length
    const literalMatch = `(
      COALESCE(u.email, '') ILIKE $${termIndex} ESCAPE E'\\\\'
      OR COALESCE(u.username, '') ILIKE $${termIndex} ESCAPE E'\\\\'
      OR u.name ILIKE $${termIndex} ESCAPE E'\\\\'
      OR COALESCE(u.mobile, '') ILIKE $${termIndex} ESCAPE E'\\\\'
      OR COALESCE(u.employee_no, '') ILIKE $${termIndex} ESCAPE E'\\\\'
      OR COALESCE(u.department, '') ILIKE $${termIndex} ESCAPE E'\\\\'
      OR u.id ILIKE $${termIndex} ESCAPE E'\\\\'
    )`
    const key = isAttendanceDirectoryPinyinEnabled() ? directoryPinyinKey(q) : null
    if (key && Number.isFinite(offset) && Number.isFinite(pageSize)) {
      // A transaction-local cursor keeps a single snapshot for both the total and the
      // page. Only authorized rows are fetched and just one batch is retained at a time.
      await runQuery(`DECLARE attendance_user_search NO SCROLL CURSOR FOR
        SELECT ${projection}, ${literalMatch} AS literal_match
        ${from} WHERE ${clauses.join(' AND ')}
        ORDER BY u.created_at DESC, u.id`, whereParams)
      // Profiles commonly share a department. Keep this cache request-local and
      // bounded so a high-cardinality directory still fits the cursor memory budget.
      const departments = new Map<string, boolean>()
      const departmentMatches = (department: string | null): boolean => {
        if (!department) return false
        const cached = departments.get(department)
        if (cached !== undefined) return cached
        const matches = matchesDirectoryPinyin(department, key, false)
        if (departments.size < 256) departments.set(department, matches)
        return matches
      }
      const items: Record<string, unknown>[] = []
      let total = 0
      for (;;) {
        const { rows } = await runQuery<{ name: string | null; department: string | null; literal_match: boolean }>('FETCH FORWARD 256 FROM attendance_user_search')
        for (const row of rows) {
          if (!row.literal_match
            && !(row.name && matchesDirectoryPinyin(row.name, key, true))
            && !departmentMatches(row.department)) continue
          if (total >= offset && items.length < pageSize) {
            const { literal_match: _match, ...item } = row
            items.push(item)
          }
          total += 1
        }
        if (rows.length < 256) break
      }
      // COMMIT or ROLLBACK releases this cursor with the scope check's lock.
      return { items, total, matchMode: 'pinyin' as const }
    }
    clauses.push(literalMatch)
  }
  const where = `WHERE ${clauses.join(' AND ')}`
  const countSql = `SELECT COUNT(*)::int AS c ${from} ${where}`
  const listSql = `
    SELECT ${projection}
    ${from}
    ${where}
    ORDER BY u.created_at DESC
    LIMIT $${whereParams.length + 1} OFFSET $${whereParams.length + 2}
  `

  const count = await runQuery<{ c: number }>(countSql, whereParams)
  const list = await runQuery(listSql, [...whereParams, pageSize, offset])
  return { items: list.rows, total: count.rows[0]?.c ?? 0 }
}
