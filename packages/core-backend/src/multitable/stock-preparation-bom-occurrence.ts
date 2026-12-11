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
  lastPlmRefreshAt?: string
  executionId?: string
}

const identityFields = ['componentSourceId', 'parentSourceId', 'path', 'sourceVersion', 'lastPlmRefreshRunId'] as const

type BomSourceRule = Omit<BomOccurrenceTarget, 'recordId' | 'lastPlmRefreshRunId' | 'lastPlmRefreshAt' | 'executionId'> & { sourceContentDigest: string; externalSystemId: string }
export function findBomOccurrenceTarget(key: unknown): BomOccurrenceTarget | BomSourceRule | null {
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return null
  try {
    const entries: unknown = JSON.parse(process.env.QIAN_STOCK_REVIEW_TARGETS || '[]')
    if (!Array.isArray(entries)) return null
    const matches = entries.filter(e => e && e.key === key)
    if (matches.length !== 1) return null
    const target = matches[0]
    const auto = 'sourceContentDigest' in target
    if ('executionId' in target || 'lastPlmRefreshAt' in target) return null
    if (auto && (typeof target.sourceContentDigest !== 'string' || !/^[0-9a-f]{32}$/.test(target.sourceContentDigest)
      || typeof target.externalSystemId !== 'string' || !target.externalSystemId.trim() || 'recordId' in target || 'lastPlmRefreshRunId' in target)) return null
    const fields = ['tenantId', 'projectNo', 'sheetId', 'viewId', 'componentSourceId', 'parentSourceId', 'path', 'sourceVersion']
    if (!auto) fields.push('recordId', 'lastPlmRefreshRunId')
    for (const field of fields) {
      if (typeof target[field] !== 'string' || !target[field].trim()) return null
    }
    if (auto) {
      const sourceFields = fields.filter(field => field !== 'viewId').concat('externalSystemId', 'sourceContentDigest')
      if (entries.some(entry => entry && entry !== target && sourceFields.every(field => entry[field] === target[field]))) return null
    }
    return target
  } catch { return null }
}

type ReceiptQuery = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>
export async function readLatestBomOccurrenceReceipt(query: ReceiptQuery, rule: BomSourceRule): Promise<BomOccurrenceTarget | null> {
  const result = await query(
    `SELECT id, status, lane, fencing_epoch, bom_review_receipts -> $4::text AS receipt
     FROM integration_stock_prep_refresh_execution WHERE tenant_id=$1 AND sheet_id=$2 AND project_no=$3
       AND EXISTS (SELECT 1 FROM integration_stock_prep_project_target WHERE tenant_id=$1 AND sheet_id=$2 AND project_no=$3
                   AND status='active' AND pilot_enabled_at IS NOT NULL)
     ORDER BY fencing_epoch DESC LIMIT 2`, [rule.tenantId, rule.sheetId, rule.projectNo, rule.key])
  const [latest, previous] = result.rows as Array<{id: string; status: string; lane: string; fencing_epoch: number;
    receipt?: {externalSystemId?: string; sourceContentDigest?: string; recordId?: string; runId?: string; writtenAt?: string} }>
  if (!latest || latest.fencing_epoch === previous?.fencing_epoch || latest.status !== 'succeeded' || latest.lane !== 'small_apply') return null
  const receipt = latest.receipt
  if (!receipt || receipt.sourceContentDigest !== rule.sourceContentDigest || receipt.externalSystemId !== rule.externalSystemId
    || typeof receipt.recordId !== 'string' || !receipt.recordId.trim()
    || typeof receipt.runId !== 'string' || !receipt.runId.trim()
    || typeof receipt.writtenAt !== 'string' || !receipt.writtenAt.trim()) return null
  return { ...rule, executionId: latest.id, recordId: receipt.recordId, lastPlmRefreshRunId: receipt.runId, lastPlmRefreshAt: receipt.writtenAt }
}

export function matchesBomOccurrence(target: BomOccurrenceTarget, row: {id: string; data: Record<string, unknown>},
  bindings: Partial<Record<typeof identityFields[number] | 'active' | 'projectNo' | 'lastPlmRefreshAt', string>>): boolean {
  if (row.id !== target.recordId || !bindings.active || row.data[bindings.active] !== true) return false
  if (target.lastPlmRefreshAt && (!bindings.lastPlmRefreshAt || row.data[bindings.lastPlmRefreshAt] !== target.lastPlmRefreshAt)) return false
  return (['projectNo', ...identityFields] as const).every(key => {
    const id = bindings[key]
    return !!id && row.data[id] === target[key]
  })
}
