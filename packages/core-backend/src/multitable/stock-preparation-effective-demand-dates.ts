import { formatDateOnlyValue } from './date-time-wall-clock'

export interface DemandDateRow {
  recordId: string
  active?: boolean
  parentRecordId?: string | null
  parentAmbiguous?: boolean
  /** Set by resolveDemandDateParents: more than one active row sits on the parent's PLM path. */
  parentPathShared?: boolean
  demandDate?: unknown
  leadTimeDays?: unknown
  previousEffectiveDemandDate?: unknown
}

export interface DemandDateSourceRow extends DemandDateRow {
  path?: unknown
  manualRow?: boolean
  virtualParent?: boolean
}

export type DemandDateReviewReason =
  | 'record_inactive' | 'record_id_missing' | 'record_id_ambiguous' | 'parent_ambiguous'
  | 'parent_missing' | 'parent_needs_review' | 'cycle' | 'manual_date_invalid'
  | 'lead_days_missing' | 'lead_days_invalid' | 'date_out_of_range'

export interface EffectiveDemandDate {
  recordId: string
  effectiveDemandDate: string | null
  status: 'manual' | 'calculated' | 'needs_review'
  valid: boolean
  reason: DemandDateReviewReason | null
}

function plmPath(raw: unknown): string[] | null {
  let tokens = raw
  if (typeof raw === 'string') {
    try { tokens = JSON.parse(raw) } catch { return null }
  }
  if (!Array.isArray(tokens) || tokens.length === 0) return null
  if (!tokens.every(token => typeof token === 'string' && token.trim())) return null
  return tokens
}

/** Resolve only direct occurrences within one project sheet. Physical PLM
 * paths contain the source IDs from root to leaf. Neither component codes nor
 * names identify a parent; a virtual manual parent has no dated material row. */
export function resolveDemandDateParents(rows: readonly DemandDateSourceRow[], businessTimezone?: string): DemandDateRow[] {
  const paths = rows.map(row => row.active === false || row.manualRow || row.virtualParent ? null : plmPath(row.path))
  const byPath = new Map<string, string | null>()
  paths.forEach((tokens, index) => {
    if (!tokens) return
    const key = JSON.stringify(tokens)
    byPath.set(key, byPath.has(key) ? null : rows[index].recordId)
  })
  return rows.map((source, index) => {
    const row = { ...source }
    if (businessTimezone) {
      // Preserve an invalid nonempty override so the engine marks it for review.
      row.demandDate = formatDateOnlyValue(source.demandDate, businessTimezone) ?? source.demandDate
      row.previousEffectiveDemandDate = formatDateOnlyValue(source.previousEffectiveDemandDate, businessTimezone)
    }
    if (row.virtualParent) return { ...row, parentRecordId: null }
    const tokens = paths[index]
    if (row.parentRecordId != null || !tokens) return row
    const parent = tokens.length > 1 ? byPath.get(JSON.stringify(tokens.slice(0, -1))) : undefined
    const ambiguous = byPath.get(JSON.stringify(tokens)) === null || parent === null
    return { ...row, parentRecordId: parent ?? null, parentAmbiguous: row.parentAmbiguous || ambiguous, ...(parent === null ? { parentPathShared: true } : {}) }
  })
}

const DAY_MS = 86400000

// YYYY-MM-DD is the grid's date-only representation. Round-tripping rejects
// impossible dates which Date.parse would silently roll into the next month.
function dateMillis(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const ms = Date.parse(value + 'T00:00:00Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : null
}

function recordId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function outcome(
  row: DemandDateRow,
  effectiveDemandDate: string | null,
  status: EffectiveDemandDate['status'],
  reason: DemandDateReviewReason | null = null,
): EffectiveDemandDate {
  return { recordId: row.recordId, effectiveDemandDate, status, valid: status !== 'needs_review', reason }
}

function review(row: DemandDateRow, reason: DemandDateReviewReason): EffectiveDemandDate {
  const previous = row.previousEffectiveDemandDate
  return outcome(row, typeof previous === 'string' && dateMillis(previous) !== null ? previous : null, 'needs_review', reason)
}

function evaluate(row: DemandDateRow, parent?: EffectiveDemandDate): EffectiveDemandDate {
  if (row.demandDate != null && row.demandDate !== '') {
    return typeof row.demandDate !== 'string' || dateMillis(row.demandDate) === null
      ? review(row, 'manual_date_invalid')
      : outcome(row, row.demandDate, 'manual')
  }
  if (!parent) return review(row, 'parent_missing')
  const parentMs = parent.valid ? dateMillis(parent.effectiveDemandDate) : null
  if (parentMs === null) return review(row, 'parent_needs_review')
  const lead = row.leadTimeDays
  if (lead == null || lead === '') return review(row, 'lead_days_missing')
  if (typeof lead !== 'number' || !Number.isSafeInteger(lead) || lead < 0) return review(row, 'lead_days_invalid')
  const date = new Date(parentMs - lead * DAY_MS)
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0) return review(row, 'date_out_of_range')
  return outcome(row, date.toISOString().slice(0, 10), 'calculated')
}

/**
 * Compute one sheet's occurrence dates, in input order, without modifying its
 * records. parentRecordId must identify the direct occurrence in this sheet.
 * Callers that found multiple possible parents must supply parentAmbiguous.
 * A retained date on a needs_review row is display-only, including on replay.
 */
export function computeEffectiveDemandDates(rows: readonly DemandDateRow[]): EffectiveDemandDate[] {
  if (!Array.isArray(rows)) throw new TypeError('rows must be an array')
  const byId = new Map<string, number | null>()
  const results = new Array<EffectiveDemandDate>(rows.length)
  rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('row must be an object')
    const id = recordId(row.recordId)
    if (id) byId.set(id, byId.has(id) ? null : index)
  })

  const parents = rows.map((row, index) => {
    const id = recordId(row.recordId)
    const parent = row.parentRecordId ? byId.get(row.parentRecordId) : undefined
    if (row.active === false) results[index] = review(row, 'record_inactive')
    else if (!id) results[index] = review(row, 'record_id_missing')
    else if (byId.get(id) === null) results[index] = review(row, 'record_id_ambiguous')
    else if (row.parentAmbiguous || parent === null) results[index] = review(row, 'parent_ambiguous')
    return parent
  })

  // Walk parents before children even when a row has a manual override: a
  // manual date cannot validate a cycle. Use a stack to support deep BOMs.
  for (let start = 0; start < rows.length; start++) {
    if (results[start]) continue
    const path: number[] = []
    const visiting = new Set<number>()
    let index: number | null | undefined = start
    while (index != null && !results[index]) {
      if (visiting.has(index)) {
        for (const member of path.slice(path.indexOf(index))) {
          results[member] = review(rows[member], 'cycle')
        }
        break
      }
      path.push(index)
      visiting.add(index)
      index = parents[index]
    }
    while (path.length) {
      const member = path.pop()!
      if (!results[member]) {
        const parent = parents[member]
        results[member] = evaluate(rows[member], parent == null ? undefined : results[parent])
      }
    }
  }
  return results
}
