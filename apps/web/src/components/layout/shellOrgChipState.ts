export interface OrgChipItem {
  orgId: string
  name: string | null
  shortName: string | null
  /** Prevalidated PNG or JPEG data URL. Omitted, null, or any other value stays blank. */
  logo?: string | null
}

export type ShellOrgChipState =
  | { kind: 'empty'; currentOrg: null }
  | { kind: 'select'; currentOrg: null }
  | { kind: 'single-named'; currentOrg: OrgChipItem }
  | { kind: 'single-unnamed'; currentOrg: OrgChipItem }
  | { kind: 'multiple'; currentOrg: OrgChipItem }

export function orgChipDisplayName(item: OrgChipItem): string {
  return item.shortName || item.name || item.orgId
}

export function orgChipFullName(item: OrgChipItem): string {
  return item.name || item.orgId
}

export function hasOrgChipName(item: OrgChipItem): boolean {
  return Boolean(item.shortName || item.name)
}

export function resolveShellOrgChipState(
  items: OrgChipItem[],
  currentOrgId: string | null,
): ShellOrgChipState {
  if (items.length === 0) return { kind: 'empty', currentOrg: null }

  const currentOrg = items.find((item) => item.orgId === currentOrgId) ?? null
  if (!currentOrg) return { kind: 'select', currentOrg: null }
  if (items.length > 1) return { kind: 'multiple', currentOrg }
  if (!hasOrgChipName(currentOrg)) return { kind: 'single-unnamed', currentOrg }
  return { kind: 'single-named', currentOrg }
}
