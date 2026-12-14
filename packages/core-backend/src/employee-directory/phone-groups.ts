import { levels, type Group, type Level } from './phone-selectors'

interface Label { id: string; name: string }
interface Person extends Label { department: string | null; manager: string | null }
export interface Relations {
  source: string | null
  departments: Label[]
  people: Person[]
  roles: (Label & { user: string; stamp: string })[]
}

export function groupOptions(data: Relations, saved: Record<string, string>) {
  const people = new Map(data.people.map(p => [p.id, p.name]))
  const roles = new Map<string, Label & { members: Label[] }>()
  for (const { id, name, user, stamp } of data.roles) {
    if (!roles.has(id)) roles.set(id, { id, name, members: [] })
    const previous = saved[key(id, user)]
    roles.get(id)!.members.push({
      id: user, name: people.get(user) || user, ...(previous && previous !== stamp ? { needsReview: true } : {}),
    })
  }
  return { departments: data.departments, roles: [...roles.values()] }
}

const key = (role: string, user: string) => JSON.stringify([role, user])
type Selector = Group['owner'] | Group['viewers'][number]
type Match = (subject: Person, viewer: Person) => boolean | undefined

// The global role alone confers nothing. Bind each explicit local confirmation to
// the exact role, assignment and membership, so deleting and regranting won't revive it.
export function prepareGroups(groups: Group[], data: Relations, saved?: Record<string, string>) {
  const people = new Map(data.people.map(p => [p.id, p]))
  const departments = new Set(data.departments.map(d => d.id))
  const roles = new Map(data.roles.map(r => [key(r.id, r.user), r.stamp]))
  const bindings: Record<string, string> = {}
  let valid = true
  function matcher(s: Selector): Match {
    if (s.kind === 'all') return () => true
    if (s.kind === 'role') {
      const members = new Set(s.members)
      const stale = new Set<string>()
      for (const uid of members) {
        const k = key(s.id, uid)
        const stamp = roles.get(k)
        if (!stamp || (saved && saved[k] !== stamp)) {
          valid = false
          stale.add(uid)
        } else bindings[k] = stamp
      }
      return (_, person) => stale.has(person.id) ? undefined : members.has(person.id)
    }
    if (!data.source || (saved && saved.source !== data.source)
      || (s.kind === 'department' && !departments.has(s.id))) {
      valid = false
      return () => undefined
    }
    bindings.source = data.source
    if (s.kind === 'manager') return (subject, viewer) => subject.manager ? subject.manager === viewer.id : undefined
    return (subject, person) => {
      const department = s.kind === 'department' ? s.id : subject.department
      return department && person.department ? department === person.department : undefined
    }
  }

  const missingDepartment = data.people.some(person => !person.department)
  const rows = groups.map(g => ({
    needsDepartment: g.viewers.some(v => v.kind === 'department' || v.kind === 'sameDepartment'),
    needsManager: g.viewers.some(v => v.kind === 'manager'),
    applies: matcher(g.owner), other: g.other,
    viewers: g.viewers.map(v => ({ matches: matcher(v), level: v.level })),
  }))
  const unknown = { level: 'hidden' as const, unresolved: true, conflict: false, matched: 0 }
  function decide(owner: string, user: string, fallback: Level) {
    const subject = people.get(owner)
    const viewer = people.get(user)
    if (!subject || !viewer) return unknown
    let result: Level | undefined
    let conflict = false
    let matched = 0
    for (const row of rows) {
      const applies = row.applies(subject, subject)
      if (applies === undefined) return unknown
      if (!applies) continue
      matched++
      let value: Level | undefined
      for (const entry of row.viewers) {
        const hit = entry.matches(subject, viewer)
        if (hit === undefined) return unknown
        if (hit) {
          if (value && value !== entry.level) conflict = true
          if (!value || levels.indexOf(entry.level) < levels.indexOf(value)) value = entry.level
        }
      }
      value ??= row.other
      if (result && result !== value) conflict = true
      if (!result || levels.indexOf(value) < levels.indexOf(result)) result = value
    }
    return { level: result ?? fallback, conflict, unresolved: false, matched }
  }
  function unresolved(owner: string) {
    const subject = people.get(owner)
    if (!subject) return true
    return rows.some(row => {
      const applies = row.applies(subject, subject)
      return applies === undefined || (applies && ((row.needsDepartment && missingDepartment)
        || (row.needsManager && !subject.manager)))
    })
  }
  return { decide, valid, bindings, unresolved }
}

export type GroupPolicy = ReturnType<typeof prepareGroups>
