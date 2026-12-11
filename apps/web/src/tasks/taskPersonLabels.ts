export function peopleByName(people: Iterable<readonly [string, string]>): ReadonlyMap<string, ReadonlySet<string>> {
  const byName = new Map<string, Set<string>>()
  for (const [id, name] of people) {
    if (!name) continue
    const ids = byName.get(name)
    if (ids) ids.add(id)
    else byName.set(name, new Set([id]))
  }
  return byName
}

export function personLabel(id: string, name: string, byName: ReadonlyMap<string, ReadonlySet<string>>): string {
  if (!name) return id
  return (byName.get(name)?.size ?? 0) > 1 ? `${name} · ${id}` : name
}
