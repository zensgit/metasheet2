import { query, transaction } from '../db/pg'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'

type DelegatedDepartmentCatalogRow = {
  directory_department_id: string
  integration_id: string
  integration_name: string
  provider: string
  corp_id: string | null
  external_department_id: string
  department_name: string
  department_full_path: string | null
  department_is_active: boolean
}

const CATALOG_SELECT = `SELECT
  d.id AS directory_department_id,
  d.integration_id,
  i.name AS integration_name,
  i.provider,
  i.corp_id,
  d.external_department_id,
  d.name AS department_name,
  d.full_path AS department_full_path,
  d.is_active AS department_is_active`
const CATALOG_FROM = `FROM directory_departments d
  JOIN directory_integrations i ON i.id = d.integration_id
  WHERE d.is_active = true`
const LITERAL_MATCH = `($1 = '%' OR d.name ILIKE $1 OR COALESCE(d.full_path, '') ILIKE $1
  OR i.name ILIKE $1 OR d.external_department_id ILIKE $1)`
const CATALOG_ORDER = 'ORDER BY i.name ASC, COALESCE(d.full_path, d.name) ASC'
const CATALOG_BATCH_SIZE = 256

export async function fetchDelegatedDepartmentCatalog(search: string, limit = 50) {
  const trimmed = search.trim()
  const term = trimmed ? `%${trimmed}%` : '%'
  const key = process.env.DELEGATION_DEPARTMENT_PINYIN_ENABLED === 'true'
    ? directoryPinyinKey(trimmed) : null
  const rows = key
    ? await queryPhoneticCatalog(term, key, limit)
    : (await query<DelegatedDepartmentCatalogRow>(
      `${CATALOG_SELECT} ${CATALOG_FROM} AND ${LITERAL_MATCH} ${CATALOG_ORDER} LIMIT $2`,
      [term, limit],
    )).rows

  return rows.map((row) => ({
    directoryDepartmentId: row.directory_department_id,
    integrationId: row.integration_id,
    integrationName: row.integration_name,
    provider: row.provider,
    corpId: row.corp_id,
    externalDepartmentId: row.external_department_id,
    departmentName: row.department_name,
    departmentFullPath: row.department_full_path,
    departmentActive: row.department_is_active,
  }))
}

async function queryPhoneticCatalog(term: string, key: string, limit: number): Promise<DelegatedDepartmentCatalogRow[]> {
  return transaction(async (client) => {
    await client.query('SET TRANSACTION READ ONLY')
    await client.query(
      `DECLARE delegation_departments NO SCROLL CURSOR FOR
       ${CATALOG_SELECT}, ${LITERAL_MATCH} AS literal_match
       ${CATALOG_FROM} ${CATALOG_ORDER}, d.id ASC`,
      [term],
    )
    const matches: DelegatedDepartmentCatalogRow[] = []
    while (matches.length < limit) {
      const batch = await client.query(`FETCH FORWARD ${CATALOG_BATCH_SIZE} FROM delegation_departments`)
      const rows = batch.rows as Array<DelegatedDepartmentCatalogRow & { literal_match: boolean }>
      for (const row of rows) {
        if (!row.literal_match && !matchesDirectoryPinyin(row.department_name, key, false)) continue
        matches.push(row)
        if (matches.length === limit) break
      }
      if (rows.length < CATALOG_BATCH_SIZE) break
    }
    return matches
  })
}
