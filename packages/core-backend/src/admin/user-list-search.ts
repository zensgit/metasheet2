import { query } from '../db/pg'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'

export interface AdminUserListSearch {
  params: unknown[]
  predicate: (alias?: 'u') => string
}

type SearchLabel = { column_name: 'name' | 'department'; label: string }

/** Called only after the platform administrator gate. Facets cover all visible accounts. */
export async function adminUserListSearch(term: string): Promise<AdminUserListSearch> {
  const params: unknown[] = term ? [`%${term}%`] : []
  const phonetic: Array<{ column: SearchLabel['column_name']; param: number }> = []
  const key = process.env.ADMIN_USER_NAME_PINYIN_ENABLED === 'true' && directoryPinyinKey(term)
  if (key) {
    const { rows } = await query<SearchLabel>(
      `SELECT DISTINCT value.column_name, value.label
         FROM users
         CROSS JOIN LATERAL (VALUES ('name', name), ('department', department)) value(column_name, label)
        WHERE deleted_at IS NULL AND octet_length(value.label) > char_length(value.label)`,
    )
    const matches = { name: [] as string[], department: [] as string[] }
    for (const { column_name, label } of rows) {
      if (matchesDirectoryPinyin(label, key, column_name === 'name')) matches[column_name].push(label)
    }
    for (const column of ['name', 'department'] as const) {
      if (matches[column].length) phonetic.push({ column, param: params.push(matches[column]) })
    }
  }

  function predicate(alias?: 'u'): string {
    const p = alias ? 'u.' : ''
    const raw = `COALESCE(${p}email, '') ILIKE $1 OR COALESCE(${p}username, '') ILIKE $1 OR ${p}name ILIKE $1 OR COALESCE(${p}mobile, '') ILIKE $1 OR COALESCE(${p}employee_no, '') ILIKE $1 OR COALESCE(${p}department, '') ILIKE $1 OR ${p}id ILIKE $1`
    // Match current text, so an edited account cannot retain an earlier match by ID.
    const extra = phonetic.map(({ column, param }) => ` OR ${p}${column} = ANY($${param}::text[])`).join('')
    return `(${raw}${extra})`
  }

  return { params, predicate }
}
