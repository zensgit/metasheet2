import { createHash } from 'node:crypto'
import type { ResolvedRequestAccess } from './access'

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
  idempotencyKey?: string
}

const identityFields = ['componentSourceId', 'parentSourceId', 'path', 'sourceVersion', 'lastPlmRefreshRunId'] as const

type BomSourceRule = Omit<BomOccurrenceTarget, 'recordId' | 'lastPlmRefreshRunId' | 'lastPlmRefreshAt' | 'executionId' | 'idempotencyKey'> & { sourceContentDigest: string; externalSystemId: string; sourceLineId?: string; sourceLineConfig?: string }
export function findBomOccurrenceTarget(key: unknown): BomOccurrenceTarget | BomSourceRule | null {
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) return null
  try {
    const entries: unknown = JSON.parse(process.env.QIAN_STOCK_REVIEW_TARGETS || '[]')
    if (!Array.isArray(entries)) return null
    const matches = entries.filter(entry => {
      if (!entry || typeof entry.key !== 'string' || !/^[0-9a-f]{32}$/.test(entry.key)) return false
      if (!('sourceLineId' in entry || 'sourceLineConfig' in entry)) return entry.key === key
      if (typeof entry.sourceLineId !== 'string' || typeof entry.sourceLineConfig !== 'string') return false
      const payload = ['qian/bom-position/v1', entry.key, entry.sourceLineId, entry.sourceLineConfig]
      return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32) === key
    })
    if (matches.length !== 1) return null
    const target = matches[0]
    if (entries.filter(entry => entry?.key === target.key).length !== 1) return null
    const auto = 'sourceContentDigest' in target
    if ('executionId' in target || 'lastPlmRefreshAt' in target || 'idempotencyKey' in target) return null
    if ('sourceLineId' in target || 'sourceLineConfig' in target) {
      if (!auto || ![target.sourceLineId, target.sourceLineConfig].every(value => typeof value === 'string' && value.trim())) return null
    }
    if (auto && (typeof target.sourceContentDigest !== 'string' || !/^[0-9a-f]{32}$/.test(target.sourceContentDigest)
      || typeof target.externalSystemId !== 'string' || !target.externalSystemId.trim() || 'recordId' in target || 'lastPlmRefreshRunId' in target)) return null
    const fields = ['tenantId', 'projectNo', 'sheetId', 'viewId', 'componentSourceId', 'parentSourceId', 'path', 'sourceVersion']
    if (!auto) fields.push('recordId', 'lastPlmRefreshRunId')
    for (const field of fields) {
      if (typeof target[field] !== 'string' || !target[field].trim()) return null
    }
    if (auto) {
      const sourceFields = fields.filter(field => field !== 'viewId').concat('externalSystemId', 'sourceContentDigest', 'sourceLineId', 'sourceLineConfig')
      if (entries.some(entry => entry && entry !== target && sourceFields.every(field => entry[field] === target[field]))) return null
    }
    return target
  } catch { return null }
}

type ReceiptQuery = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>
export async function resolveRegisteredOccurrence(query: ReceiptQuery, session: ResolvedRequestAccess,
  declaration: NonNullable<ReturnType<typeof findBomOccurrenceTarget>>): Promise<BomOccurrenceTarget | null> {
  if (process.env.STOCK_PREP_BOARD_ASSISTANT_ENABLED !== 'true' || session.authenticatedTenantId !== declaration.tenantId) return null
  const canReadBoard = session.isAdminRole || session.permissions.some(code => ['role:admin', 'integration:admin', 'stock-prep:admin'].includes(code))
    || (session.permissions.includes('stock-prep:operate') && session.permissions.includes('stock-prep:read'))
  if (!canReadBoard) return null
  const registered = await query(
    `SELECT 1 FROM integration_stock_prep_project_target t JOIN plugin_multitable_object_registry r
       ON r.sheet_id=t.sheet_id AND r.object_id=t.object_id AND r.plugin_name='plugin-integration-core'
     JOIN user_orgs o ON o.org_id=t.tenant_id AND o.user_id=$4 AND o.is_active
     WHERE t.sheet_id=$1 AND t.project_no=$2 AND t.tenant_id=$3 AND t.status='active'`,
    [declaration.sheetId, declaration.projectNo, declaration.tenantId, session.userId])
  if (!registered.rows.length) return null
  return 'sourceContentDigest' in declaration ? readLatestBomOccurrenceReceipt(query, declaration) : declaration
}

export async function readLatestBomOccurrenceReceipt(query: ReceiptQuery, rule: BomSourceRule): Promise<BomOccurrenceTarget | null> {
  const result = await query(
    `SELECT id, status, lane, fencing_epoch, bom_review_receipts -> $4::text AS receipt
     FROM integration_stock_prep_refresh_execution WHERE tenant_id=$1 AND sheet_id=$2 AND project_no=$3
       AND EXISTS (SELECT 1 FROM integration_stock_prep_project_target WHERE tenant_id=$1 AND sheet_id=$2 AND project_no=$3
                   AND status='active' AND pilot_enabled_at IS NOT NULL)
     ORDER BY fencing_epoch DESC LIMIT 2`, [rule.tenantId, rule.sheetId, rule.projectNo, rule.key])
  const [latest, previous] = result.rows as Array<{id: string; status: string; lane: string; fencing_epoch: number;
    receipt?: {sourceLineId?: string; sourceLineConfig?: string; idempotencyKey?: string; externalSystemId?: string; sourceContentDigest?: string; recordId?: string; runId?: string; writtenAt?: string} }>
  if (!latest || latest.fencing_epoch === previous?.fencing_epoch || latest.status !== 'succeeded' || latest.lane !== 'small_apply') return null
  const receipt = latest.receipt
  if (!receipt || receipt.sourceContentDigest !== rule.sourceContentDigest || receipt.externalSystemId !== rule.externalSystemId
    || typeof receipt.recordId !== 'string' || !receipt.recordId.trim()
    || typeof receipt.runId !== 'string' || !receipt.runId.trim()
    || typeof receipt.writtenAt !== 'string' || !receipt.writtenAt.trim()) return null
  if (rule.sourceLineId !== receipt.sourceLineId || rule.sourceLineConfig !== receipt.sourceLineConfig) return null
  if (rule.sourceLineId && (typeof receipt.idempotencyKey !== 'string' || !receipt.idempotencyKey)) return null
  return { ...rule, ...(rule.sourceLineId ? { idempotencyKey: receipt.idempotencyKey } : {}), executionId: latest.id, recordId: receipt.recordId, lastPlmRefreshRunId: receipt.runId, lastPlmRefreshAt: receipt.writtenAt }
}

export function matchesBomOccurrence(target: BomOccurrenceTarget, row: {id: string; data: Record<string, unknown>},
  bindings: Partial<Record<typeof identityFields[number] | 'active' | 'projectNo' | 'lastPlmRefreshAt' | 'idempotencyKey', string>>): boolean {
  if (row.id !== target.recordId || !bindings.active || row.data[bindings.active] !== true) return false
  if (target.idempotencyKey && (!bindings.idempotencyKey || row.data[bindings.idempotencyKey] !== target.idempotencyKey)) return false
  if (target.lastPlmRefreshAt && (!bindings.lastPlmRefreshAt || row.data[bindings.lastPlmRefreshAt] !== target.lastPlmRefreshAt)) return false
  return (['projectNo', ...identityFields] as const).every(key => {
    const id = bindings[key]
    return !!id && row.data[id] === target[key]
  })
}
