/** MO-S2a: the manifest's rows with their family's attributes filled in. */
import { ENTRIES, FAMILIES, type EntryAuth, type EntryOrg, type EntryStatus, type EntryTarget } from '../manifests/entry-points'

/** `route` is a registration of the running server; the next three are other ways into one. */
export type EntryKind = 'route' | 'override' | 'token' | 'form' | 'non-http'

export interface EntryRow {
  readonly key: string
  readonly family: string
  readonly kind: EntryKind
  /** For HTTP kinds: the method the handler is registered with, and the mounted path. */
  readonly method?: string
  readonly path?: string
  readonly status: EntryStatus
  readonly target: EntryTarget
  readonly owner: string
  readonly auth: EntryAuth
  readonly org: EntryOrg
  readonly aliasOf?: string
  /** The name the row's case runs under. */
  readonly caseId: string
}

/**
 * Slices whose work is in this branch's base: their rows are born sealed (ADR C.0, Codex v4 item 24).
 * MO-A3a is merged too and is left out on purpose: its one-home rule refuses only once `single_home` is enforcing, and it
 * ships in shadow. Until then its rows (binding or creating a member of another organization) still cross, so they stay
 * gaps and the matrix keeps showing it.
 * 'MO-H10-P' is not one of them: rows of MO-H10 that no object-level case proves yet stay gaps under it, listed in
 * manifests/pending-object-cases.ts, until a case seals them.
 */
export const MERGED_SLICES: readonly string[] = ['MO-A1a', 'MO-A1b', 'MO-A2a', 'MO-A2b', 'MO-S1', 'MO-H1', 'MO-H2', 'MO-H3t', 'MO-H3r', 'MO-H11', 'MO-H12', 'MO-H13', 'MO-H14-G', 'MO-H14', 'MO-H4', 'MO-A3b', 'MO-H8b', 'MO-H16', 'MO-H7a-M', 'MO-H7a', 'MO-H7b', 'MO-H6a', 'MO-H6b', 'MO-H5', 'MO-H15', 'MO-H10', 'MO-H8c']

const HTTP_KEY = /^(?:(OVERRIDE|TOKEN|FORM) )?(GET|POST|PUT|PATCH|DELETE|_ALL) (\/\S*)(?: #\d+)?$/

export function parseKey(key: string): { kind: EntryKind; method?: string; path?: string } {
  const match = key.match(HTTP_KEY)
  if (!match) return { kind: 'non-http' }
  const kind: EntryKind = match[1] === 'OVERRIDE' ? 'override' : match[1] === 'TOKEN' ? 'token' : match[1] === 'FORM' ? 'form' : 'route'
  return { kind, method: match[2], path: match[3] }
}

let cached: EntryRow[] | undefined

export function entryRows(): EntryRow[] {
  if (cached) return cached
  cached = Object.entries(ENTRIES).flatMap(([family, rows]) => rows.map((data): EntryRow => {
    const [key, override] = typeof data === 'string' ? [data, {}] : data
    const base = FAMILIES[family]
    if (!base) throw new Error(`entry family not declared: ${family}`)
    const { title: _title, ...defaults } = base
    return { key, family, caseId: `${family} ${key}`, ...parseKey(key), ...defaults, ...override }
  }))
  return cached
}

export const httpRows = (): EntryRow[] => entryRows().filter(row => row.kind !== 'non-http')
