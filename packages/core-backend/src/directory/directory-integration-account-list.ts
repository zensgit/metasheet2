import { query, transaction } from '../db/pg'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'
import { buildDirectoryAccountLinkedIdentityOpenIdSql } from './dingtalk-grant-open-id'

export function isDirectoryIntegrationAccountsPinyinSearchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DIRECTORY_INTEGRATION_ACCOUNTS_PINYIN_SEARCH_ENABLED === 'true'
}

export type DirectoryIntegrationAccountRow = {
  integration_id: string
  provider: string
  corp_id: string | null
  directory_account_id: string
  external_user_id: string
  union_id: string | null
  open_id: string | null
  /** buildDirectoryAccountLinkedIdentityOpenIdSql('a') — the same source the grant assertion reads. */
  linked_identity_open_id?: string | null
  external_key: string
  account_name: string
  account_email: string | null
  account_mobile: string | null
  account_is_active: boolean
  account_updated_at: string
  link_status: string | null
  match_strategy: string | null
  reviewed_by: string | null
  review_note: string | null
  link_updated_at: string | null
  local_user_id: string | null
  local_user_email: string | null
  local_user_username: string | null
  local_user_name: string | null
  department_paths: string[] | null
}

export async function readDirectoryIntegrationAccounts(
  integrationId: string,
  pagination: { limit: number; offset: number },
  search: string,
): Promise<{ rows: DirectoryIntegrationAccountRow[]; total: number }> {
  const key = isDirectoryIntegrationAccountsPinyinSearchEnabled() ? directoryPinyinKey(search) : null
  if (!key) return readAccountPage(query, integrationId, pagination, search, [])

  return transaction(async (client) => {
    // Read the scoped names, count and page from the same snapshot while directory sync may be running.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows } = await client.query(
      'SELECT a.id, a.name FROM directory_accounts a WHERE a.integration_id = $1',
      [integrationId],
    )
    const candidates: Array<{ id: string; name: string }> = rows
    const pinyinAccountIds = candidates
      .filter(({ name }) => matchesDirectoryPinyin(name, key, true))
      .map(({ id }) => id)
    return readAccountPage(client.query.bind(client), integrationId, pagination, search, pinyinAccountIds)
  })
}

async function readAccountPage(
  read: typeof query,
  integrationId: string,
  pagination: { limit: number; offset: number },
  search: string,
  pinyinAccountIds: string[],
): Promise<{ rows: DirectoryIntegrationAccountRow[]; total: number }> {
  const values: unknown[] = [integrationId]
  const where: string[] = ['a.integration_id = $1']

  if (search) {
    values.push(`%${search}%`)
    const literalWhere = `(
      a.name ILIKE $${values.length}
      OR COALESCE(a.email, '') ILIKE $${values.length}
      OR COALESCE(a.mobile, '') ILIKE $${values.length}
      OR a.external_user_id ILIKE $${values.length}
      OR COALESCE(a.union_id, '') ILIKE $${values.length}
      OR COALESCE(a.open_id, '') ILIKE $${values.length}
      OR COALESCE(u.email, '') ILIKE $${values.length}
      OR COALESCE(u.name, '') ILIKE $${values.length}
      OR COALESCE(u.id, '') ILIKE $${values.length}
    )`
    if (pinyinAccountIds.length > 0) {
      values.push(pinyinAccountIds)
      where.push(`(${literalWhere} OR a.id = ANY($${values.length}::uuid[]))`)
    } else {
      where.push(literalWhere)
    }
  }

  const whereSql = where.join(' AND ')
  const countValues = [...values]
  const listValues = [...values, pagination.limit, pagination.offset]

  const [countResult, rowsResult] = await Promise.all([
    read<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       LEFT JOIN users u ON u.id = l.local_user_id
       WHERE ${whereSql}`,
      countValues,
    ),
    read<DirectoryIntegrationAccountRow>(
      `SELECT
          a.integration_id,
          a.provider,
          a.corp_id,
          a.id AS directory_account_id,
          a.external_user_id,
          a.union_id,
          a.open_id,
          ${buildDirectoryAccountLinkedIdentityOpenIdSql('a')} AS linked_identity_open_id,
          a.external_key,
          a.name AS account_name,
          a.email AS account_email,
          a.mobile AS account_mobile,
          a.is_active AS account_is_active,
          a.updated_at AS account_updated_at,
          l.link_status,
          l.match_strategy,
          l.reviewed_by,
          l.review_note,
          l.updated_at AS link_updated_at,
          u.id AS local_user_id,
          u.email AS local_user_email,
          u.username AS local_user_username,
          u.name AS local_user_name,
          COALESCE(array_remove(array_agg(DISTINCT d.full_path), NULL), ARRAY[]::text[]) AS department_paths
       FROM directory_accounts a
       LEFT JOIN directory_account_links l ON l.directory_account_id = a.id
       LEFT JOIN users u ON u.id = l.local_user_id
       LEFT JOIN directory_account_departments ad ON ad.directory_account_id = a.id
       LEFT JOIN directory_departments d ON d.id = ad.directory_department_id
       WHERE ${whereSql}
       GROUP BY
         a.integration_id, a.provider, a.corp_id, a.id, a.external_user_id, a.union_id, a.open_id, a.external_key,
         a.name, a.email, a.mobile, a.is_active, a.updated_at,
         l.link_status, l.match_strategy, l.reviewed_by, l.review_note, l.updated_at,
         u.id, u.email, u.username, u.name
       ORDER BY a.is_active DESC, a.name ASC, a.external_user_id ASC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      listValues,
    ),
  ])

  return {
    rows: rowsResult.rows,
    total: Number(countResult.rows[0]?.total ?? 0),
  }
}
