type DirectoryScope = { scope: 'global' } | { orgId: string }

export type AudienceNameSearchResult = string[] | { matchMode: 'pinyin'; names: string[] }
export type AudienceNameSearch = (query: string) => Promise<AudienceNameSearchResult>

export function createAttendanceAudienceNameSearch(
  fetchDirectory: (url: string) => Promise<Response>,
  scope: DirectoryScope | null,
): AudienceNameSearch {
  return async query => {
    const q = query.trim()
    if (!scope || !q) return []
    const params = new URLSearchParams({ q, page: '1', pageSize: '8', ...scope })
    const response = await fetchDirectory(`/api/attendance-admin/users/search?${params}`)
    if (!response.ok) return []
    const body = await response.json()
    if (body?.ok !== true || !Array.isArray(body.data?.items)) return []
    const names = body.data.items.flatMap((item: { name?: unknown } | null) =>
      typeof item?.name === 'string' && item.name.trim() ? [item.name.trim()] : [],
    )
    return body.data.matchMode === 'pinyin' ? { matchMode: 'pinyin', names } : names
  }
}
