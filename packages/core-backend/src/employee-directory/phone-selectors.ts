export const levels = ['hidden', 'masked', 'full'] as const
export type Level = typeof levels[number]
export const validLevel = (value: unknown): value is Level => levels.some(level => value === level)
export const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 255 && value === value.trim() && !value.includes('\0')

export function only(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}

type Owner = { kind: 'all' } | { kind: 'department'; id: string } | { kind: 'role'; id: string; members: string[] }
type Viewer = (Owner | { kind: 'sameDepartment' } | { kind: 'manager' }) & { level: Level }
export interface Group { owner: Owner; viewers: Viewer[]; other: Level }

function parseOwner(value: unknown): Owner | null {
  if (only(value, ['kind']) && value.kind === 'all') return { kind: 'all' }
  if (only(value, ['kind', 'id']) && value.kind === 'department' && typeof value.id === 'string'
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id)) return { kind: 'department', id: value.id }
  if (!only(value, ['kind', 'id', 'members']) || value.kind !== 'role' || !validId(value.id)
    || !Array.isArray(value.members) || !value.members.length || value.members.length > 100
    || !value.members.every(validId) || new Set(value.members).size !== value.members.length) return null
  return { kind: 'role', id: value.id, members: [...value.members].sort() }
}

export function parseGroups(value: unknown): Group[] | null {
  if (!Array.isArray(value) || value.length > 20) return null
  const groups: Group[] = []
  for (const row of value) {
    if (!only(row, ['owner', 'viewers', 'other']) || !validLevel(row.other)
      || !Array.isArray(row.viewers) || !row.viewers.length || row.viewers.length > 10) return null
    const owner = parseOwner(row.owner)
    if (!owner) return null
    const viewers: Viewer[] = []
    for (const v of row.viewers) {
      if (!only(v, ['kind', 'id', 'members', 'level']) || !validLevel(v.level)) return null
      const { level, ...selector } = v
      if (only(selector, ['kind']) && (selector.kind === 'sameDepartment' || selector.kind === 'manager')) {
        viewers.push({ kind: selector.kind, level })
      } else {
        const parsed = parseOwner(selector)
        if (!parsed) return null
        viewers.push({ ...parsed, level })
      }
    }
    groups.push({ owner, viewers, other: row.other })
  }
  return groups
}
