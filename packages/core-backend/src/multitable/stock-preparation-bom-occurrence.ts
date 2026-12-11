/** Operator-attested cross-system mapping, pinned to one target row and pull. */
export interface BomOccurrenceTarget {
  key: string
  tenantId: string
  projectNo: string
  sheetId: string
  viewId: string
  recordId: string
  componentSourceId: string
  parentSourceId: string
  path: string
  sourceVersion: string
  lastPlmRefreshRunId: string
}

const identityFields = ['componentSourceId', 'parentSourceId', 'path', 'sourceVersion', 'lastPlmRefreshRunId'] as const

export function findBomOccurrenceTarget(key: unknown): BomOccurrenceTarget | null {
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return null
  try {
    const entries: unknown = JSON.parse(process.env.QIAN_STOCK_REVIEW_TARGETS || '[]')
    if (!Array.isArray(entries)) return null
    const matches = entries.filter(e => e && e.key === key)
    if (matches.length !== 1) return null
    const target = matches[0]
    for (const field of ['tenantId', 'projectNo', 'sheetId', 'viewId', 'recordId', ...identityFields]) {
      if (typeof target[field] !== 'string' || !target[field].trim()) return null
    }
    return target
  } catch { return null }
}

export function matchesBomOccurrence(target: BomOccurrenceTarget, row: {id: string; data: Record<string, unknown>},
  bindings: Partial<Record<typeof identityFields[number] | 'active' | 'projectNo', string>>): boolean {
  if (row.id !== target.recordId || !bindings.active || row.data[bindings.active] !== true) return false
  return (['projectNo', ...identityFields] as const).every(key => {
    const id = bindings[key]
    return !!id && row.data[id] === target[key]
  })
}
