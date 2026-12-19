import { matchesDirectoryPinyin, directoryPinyinKey } from './directory-pinyin'
import {
  ElearningAdminAccessError,
  elearningManagedUsersCtes,
  type ElearningAdminAccessQueryable,
} from './elearning-admin-access'
import { ELEARNING_ASSIGNEE_PLACEHOLDER_EMAIL_DOMAINS } from './elearning-assignee-directory'

export type ElearningScopeOptionType = 'user' | 'department' | 'position'
export interface ElearningScopeOption {
  id: string
  label: string
  detail?: string
}
interface DirectoryInput {
  orgId: string
  actorId: string
  isGlobalAdmin: boolean
  type: ElearningScopeOptionType
}

// Search and saved-label hydration must see exactly the same directory.
function candidateDirectory(input: DirectoryInput) {
  const params: unknown[] = [input.orgId]
  let prefix = 'WITH'
  if (!input.isGlobalAdmin) {
    if (input.type === 'position') throw new ElearningAdminAccessError('target_out_of_scope')
    prefix = elearningManagedUsersCtes('$2') + ','
    params.push(input.actorId)
  }

  let candidates: string
  if (input.type === 'user') {
    params.push(ELEARNING_ASSIGNEE_PLACEHOLDER_EMAIL_DOMAINS.map(domain => '%@' + domain))
    candidates = `SELECT person.id, COALESCE(person.name, person.email, person.id) AS label,
        CASE WHEN person.name IS NOT NULL THEN person.email END AS detail
      FROM (
        SELECT u.id, NULLIF(btrim(u.name), '') AS name,
          CASE WHEN lower(btrim(u.email)) LIKE ANY($${params.length}::text[]) THEN NULL
               ELSE NULLIF(btrim(u.email), '') END AS email
        FROM users u JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $1 AND m.is_active
        WHERE u.is_active
          ${input.isGlobalAdmin ? '' : 'AND u.id IN (SELECT user_id FROM managed_users)'}
      ) person`
  } else if (input.type === 'department') {
    candidates = `SELECT d.id::text AS id, COALESCE(NULLIF(btrim(d.name), ''), d.id::text) AS label,
        NULLIF(NULLIF(btrim(d.full_path), ''), btrim(d.name)) AS detail
      FROM directory_departments d
      JOIN directory_integrations i ON i.id = d.integration_id AND i.org_id = $1 AND i.status = 'active'
      WHERE d.is_active
        ${input.isGlobalAdmin ? '' : 'AND d.id IN (SELECT department_id FROM allowed_departments)'}`
  } else {
    candidates = `SELECT DISTINCT btrim(a.title) AS id, btrim(a.title) AS label, NULL::text AS detail
      FROM directory_accounts a
      JOIN directory_integrations i ON i.id = a.integration_id AND i.org_id = $1 AND i.status = 'active'
      JOIN directory_account_links l ON l.directory_account_id = a.id AND l.link_status = 'linked'
      JOIN users u ON u.id = l.local_user_id AND u.is_active
      JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $1 AND m.is_active
      WHERE a.is_active AND NULLIF(btrim(a.title), '') IS NOT NULL`
  }
  return { sql: `${prefix} candidates AS (${candidates}) SELECT id, label, detail FROM candidates`, params }
}

function readOption(row: Record<string, unknown>): ElearningScopeOption {
  if (typeof row.id !== 'string' || typeof row.label !== 'string') {
    throw new ElearningAdminAccessError('unavailable')
  }
  return { id: row.id, label: row.label, ...(typeof row.detail === 'string' && row.detail ? { detail: row.detail } : {}) }
}

export async function queryElearningScopeOptionsById(
  tx: ElearningAdminAccessQueryable, input: DirectoryInput, ids: readonly string[],
): Promise<ElearningScopeOption[]> {
  if (!ids.length) return []
  const { sql, params } = candidateDirectory(input)
  params.push(ids)
  const { rows } = await tx.query(`${sql} WHERE id = ANY($${params.length}::text[])`, params)
  return rows.map(readOption)
}

export async function queryElearningScopeOptions(
  tx: ElearningAdminAccessQueryable, input: DirectoryInput & { query: string; limit: number; offset?: number },
): Promise<{ items: ElearningScopeOption[]; hasMore?: boolean }> {
  const { sql, params } = candidateDirectory(input)
  const term = input.query.trim().toLowerCase()
  params.push(term)
  const q = '$' + params.length
  const literal = `lower(id) = ${q} OR strpos(lower(label), ${q}) > 0 OR strpos(lower(detail), ${q}) > 0`
  const key = directoryPinyinKey(term)
  const ordered = ' ORDER BY label, id'
  const pageSize = input.offset === undefined ? input.limit : input.limit + 1
  const page = (items: ElearningScopeOption[]) => input.offset === undefined
    ? { items }
    : { items: items.slice(0, input.limit), hasMore: items.length > input.limit }
  if (!key) {
    params.push(pageSize, input.offset ?? 0)
    const { rows } = await tx.query(`${sql} WHERE ${literal}${ordered} LIMIT $${params.length - 1} OFFSET $${params.length}`, params)
    return page(rows.map(readOption))
  }

  // PostgreSQL has no built-in pinyin transliterator. Stream authorized candidates once
  // and apply the display limit *after* matching, including names beyond the first page.
  // The cursor lives on the course authorization transaction's connection.
  await tx.query(`DECLARE elearning_scope_options NO SCROLL CURSOR FOR
    ${sql} WHERE ${literal} OR octet_length(label) > char_length(label)${ordered}`, params)
  const items: ElearningScopeOption[] = []
  let skip = input.offset ?? 0
  while (items.length < pageSize) {
    const { rows } = await tx.query('FETCH FORWARD 256 FROM elearning_scope_options')
    for (const row of rows) {
      const item = readOption(row)
      if (item.id.toLowerCase() === term || item.label.toLowerCase().includes(term)
        || item.detail?.toLowerCase().includes(term) || matchesDirectoryPinyin(item.label, key, input.type === 'user')) {
        if (skip > 0) {
          skip--
          continue
        }
        items.push(item)
        if (items.length === pageSize) break
      }
    }
    if (rows.length < 256) break
  }
  await tx.query('CLOSE elearning_scope_options')
  return page(items)
}
