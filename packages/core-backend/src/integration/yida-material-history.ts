import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { YidaInitializationError } from './yida-initialization-bootstrap'
import { yidaOperator, type YidaIdentity } from './yida-owner-identity'
import type { YidaSourceBindingReauthorizer, YidaSourceRowBinding } from './yida-send-approval-service'
import {
  selectedSourceDigest, type readYidaSelectedRow, type YidaSheetSourceDependencies, type YidaSheetSourceInput,
} from './yida-sheet-source'

type Scope = { sheetId: string; targetRef: string; version: number }
export type HistoryAction = Scope & (
  | { kind: 'history'; recordIds: string[]; locateRetry?: boolean }
  | { kind: 'review'; recordId: string; ledgerId: string; reviewToken: string }
)
export type HistoryDependencies = {
  security: { decrypt(value: string): Promise<string> }
  reauthorizeSourceBinding: YidaSourceBindingReauthorizer
}
type Setting = Scope & YidaSheetSourceInput & {
  config: { fieldMap: readonly { source: string; target: string; type: string }[] }
}
type Read = Awaited<ReturnType<typeof readYidaSelectedRow>>
type Row = Record<string, unknown>
type Value = string | boolean | number | null
type Change = { fieldId: string; before: Value; after: Value }
type SourceKind = 'plm' | 'sheet'
const statuses = ['prepared', 'dispatching', 'acknowledged', 'not_sent', 'outcome_unknown', 'reconciled_existing'] as const
type Status = typeof statuses[number]
type Item = {
  recordId: string; sourceKind: SourceKind; ledgerId: string | null; status: Status | 'unsubmitted' | 'filtered'
  updatedAt: string | null; settingVersion: number
  comparison: 'none' | 'unchanged' | 'changed' | 'reviewed' | 'unavailable'
  changes: Change[]; reviewToken: string | null; reviewedAt: string | null
  // Only on a prepared delivery, for a page that asked: which authorization to inspect after a reload,
  // and whether the row or the target's filter has changed since, which rules its retry out.
  grantId?: string
  sourceChanged?: true
}

function refuse(code: 'DENIED' | 'CONFLICT' | 'UNAVAILABLE' = 'CONFLICT'): never {
  throw new YidaInitializationError(code)
}

// Recognize only the structural key of makeIdempotencyKey in stock-preparation-bom-expansion.
// Neither a manual row nor the last editor of any cell can be inferred from the project alone.
function sourceKind({ keyValue, projectNo }: YidaSourceRowBinding): SourceKind {
  try {
    const key = JSON.parse(keyValue)
    if (key?.projectNo === projectNo && typeof key.componentSourceId === 'string' && key.componentSourceId
      && (key.parentSourceId === null || typeof key.parentSourceId === 'string') && Array.isArray(key.path)
      && key.path.at(-1) === key.componentSourceId) return 'plm'
  } catch { /* Opaque or manual key. */ }
  return 'sheet'
}

function value(row: Row, key: string): Value {
  if (!Object.hasOwn(row, key)) return null
  const raw = row[key]
  if (raw === null) return null
  if (typeof raw === 'string' || typeof raw === 'boolean'
    || (typeof raw === 'number' && Number.isFinite(raw))) return raw
  throw new TypeError()
}

// Only the original server-selected, single-row projection may be compared. Do not return
// the snapshot, credentials, business keys, other columns, raw remote responses or payloads.
async function changesFor(deps: HistoryDependencies, identity: YidaIdentity, setting: Setting, delivery: Row,
  binding: YidaSourceRowBinding, rowsText: string): Promise<Change[] | null> {
  try {
    const sealed = delivery.snapshot_encrypted
    if (typeof sealed !== 'string' || !sealed.startsWith('enc:')) return null
    const envelope = JSON.parse(await deps.security.decrypt(sealed))
    const selection = envelope.selection
    const source = selection.source
    const prior = selection.sourceBinding
    if (envelope.purpose !== 'yida-send-approval' || envelope.schemaVersion !== 1
      || envelope.tenantId !== identity.tenantId || envelope.workspaceId !== null || envelope.ownerId !== identity.fixedOwnerId
      || envelope.actorId !== identity.fixedOwnerId || envelope.grantId !== delivery.grant_id
      || envelope.executionPayloadDigest !== delivery.payload_digest || selection.tenantId !== identity.tenantId
      || selection.workspaceId !== null || selection.ownerId !== identity.fixedOwnerId || selection.targetRef !== setting.targetRef
      || selection.operationId !== delivery.operation_id || selection.rowKey !== delivery.row_key
      || selection.planDigest !== delivery.plan_revision || selection.sourceRecordDigest !== delivery.source_record_digest
      || source.allocation.mode !== 'original' || source.sourceBinding.profileDigest !== delivery.source_digest
      || source.sourceBinding.profileVersion !== delivery.version || prior.sheetId !== setting.sheetId
      || prior.recordId !== binding.recordId || prior.keyFieldId !== binding.keyFieldId || prior.keyValue !== binding.keyValue
      || prior.projectNo !== binding.projectNo || !isDeepStrictEqual(prior.fieldBindings, binding.fieldBindings)
      || !isDeepStrictEqual(source.config.fieldMap, setting.config.fieldMap)) return null
    const previous = JSON.parse(source.rowsText)
    const [current] = JSON.parse(rowsText)
    if (!Array.isArray(previous) || previous.length !== 1 || previous[0].idempotencyKey !== binding.keyValue) return null
    const changes: Change[] = []
    for (const { fieldId, source: alias } of setting.columns) {
      // Older snapshots held the original date in rowsText.
      const before = value(source.sourceBinding.rawDates ?? {}, alias) ?? value(previous[0], alias)
      const after = value(current, alias)
      if (before !== after) changes.push({ fieldId, before, after })
    }
    return changes
  } catch {
    // Missing, rotated or incompatible snapshots never authorize a review.
    return null
  }
}

async function reviewReceipt(trx: Queryable, action: HistoryAction, identity: YidaIdentity, item: Item, recordVersion: number) {
  // The record revision also fences an ABA change (10 -> 12 -> 13 -> 12).
  const token = createHash('sha256').update(JSON.stringify(['material-review-v1', identity.tenantId, identity.fixedOwnerId,
    action.sheetId, action.targetRef, action.version, item.recordId, recordVersion, item.ledgerId, item.changes])).digest('hex')
  const args = [item.ledgerId, token, identity.fixedOwnerId]
  if (action.kind === 'review') {
    if (action.reviewToken !== token || action.ledgerId !== item.ledgerId) refuse()
    await trx.query(`INSERT INTO public.integration_yida_material_reviews
      (ledger_id, review_digest, actor_id, setting_version, record_version) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (ledger_id, review_digest) DO NOTHING`, [...args, action.version, recordVersion])
  }
  const receipt = await trx.query(`SELECT created_at FROM public.integration_yida_material_reviews
    WHERE ledger_id=$1 AND review_digest=$2 AND actor_id=$3`, args)
  if (receipt.rows.length === 1) {
    item.comparison = 'reviewed'
    item.reviewedAt = iso(receipt.rows[0].created_at)
  } else {
    if (action.kind === 'review') refuse()
    item.comparison = 'changed'
    item.reviewToken = token
  }
}

function iso(timestamp: unknown): string {
  if (!(timestamp instanceof Date) && typeof timestamp !== 'string') refuse('UNAVAILABLE')
  return new Date(timestamp).toISOString()
}

async function lockSetting(trx: Queryable, scope: string[], setting: Setting) {
  const current = await trx.query(`SELECT version FROM public.integration_yida_target_settings
    WHERE tenant_id=$1 AND owner_id=$2 AND sheet_id=$3 AND target_ref=$4 FOR SHARE`, scope)
  if (current.rows.length !== 1 || current.rows[0].version !== setting.version) refuse()
  if (!setting.viewId) return null
  const view = await trx.query('SELECT filter_info FROM public.meta_views WHERE sheet_id=$1 AND id=$2 FOR SHARE',
    [setting.sheetId, setting.viewId])
  if (view.rows.length !== 1) refuse()
  return view.rows[0].filter_info ?? {}
}

// Only the existing ledger counts as a delivery. A preview, draft or unused authorization
// must not appear as a sent row. Join the immutable grant through its unique admission.
const deliveries = `SELECT o.record_id, o.version, o.operation_id, o.source_digest,
    l.id, l.status, l.updated_at, l.row_key, l.plan_revision, l.source_record_digest, l.payload_digest,
    a.grant_id, CASE WHEN l.status='acknowledged' AND octet_length(a.snapshot_encrypted) <= 1048576
      THEN a.snapshot_encrypted END AS snapshot_encrypted
  FROM public.integration_yida_setting_operations o
  JOIN public.integration_yida_delivery_ledger l
    ON l.tenant_id=o.tenant_id AND l.owner_id=o.owner_id AND l.workspace_id IS NULL
    AND l.operation_id=o.operation_id AND l.target_ref=o.target_ref AND l.intent='create'
  LEFT JOIN public.integration_yida_send_admissions s ON s.ledger_id=l.id AND s.actor_id=o.owner_id
  LEFT JOIN public.integration_yida_send_approvals a
    ON a.grant_id=s.grant_id AND a.tenant_id=l.tenant_id AND a.owner_id=l.owner_id AND a.workspace_id IS NULL
    AND a.target_ref=l.target_ref AND a.operation_id=l.operation_id AND a.row_key=l.row_key
    AND a.execution_payload_digest=l.payload_digest AND a.source_record_digest=l.source_record_digest
    AND (l.status<>'prepared' OR NOT EXISTS (
      SELECT 1 FROM public.integration_yida_target_reanchors r
      WHERE r.target_ref=a.target_ref AND r.tenant_id=a.tenant_id AND r.owner_id=a.owner_id
        AND r.workspace_id IS NULL AND r.new_generation>a.credential_generation))
  WHERE o.tenant_id=$1 AND o.owner_id=$2 AND o.sheet_id=$3 AND o.target_ref=$4
    AND o.record_id=ANY($5::text[]) AND ($6::text IS NULL OR l.id=$6)
  ORDER BY l.updated_at DESC, l.id DESC LIMIT 101`

export async function projectYidaHistory(trx: Queryable, deps: HistoryDependencies, identity: YidaIdentity, setting: Setting,
  filter: YidaSheetSourceDependencies['filter'], action: HistoryAction, reads: { recordId: string; read: Read }[]) {
  const { sheetId, targetRef, version } = setting
  const scope = [identity.tenantId, identity.fixedOwnerId, sheetId, targetRef]
  const filterInfo = await lockSetting(trx, scope, setting)
  const parsed = filterInfo && filter.parse(filterInfo)
  const filterFields = parsed ? filter.leaves(parsed).map(leaf => leaf.fieldId) : []
  const matched = reads.filter(row => row.read).map(row => row.recordId)
  const result = await trx.query(deliveries, [...scope, matched, action.kind === 'review' ? action.ledgerId : null])
  if (result.rows.length > 100) refuse('UNAVAILABLE')
  const items: Item[] = []
  for (const { recordId, read } of reads) {
    const base: Item = { recordId, sourceKind: 'sheet', ledgerId: null, status: read ? 'unsubmitted' : 'filtered',
      updatedAt: null, settingVersion: version, comparison: 'none', changes: [], reviewToken: null, reviewedAt: null }
    if (!read) {
      items.push(base)
      continue
    }
    const source = read.binding
    if (!source || source.records.length !== 1 || source.records[0].recordId !== recordId) refuse()
    const binding = { ...source.records[0], sheetId, keyFieldId: source.keyFieldId, fieldBindings: source.fieldBindings,
      fieldDependencies: { mapped: Object.values(source.fieldBindings), filter: filterFields } }
    const rows = result.rows.filter(row => row.record_id === recordId)
    base.sourceKind = sourceKind(binding)
    if (!rows.length) {
      items.push(base)
      continue
    }
    // Use the CURRENT readable binding, not the original authorization as a standing grant.
    const verdict = await deps.reauthorizeSourceBinding(trx, yidaOperator(identity), binding)
    if (!isDeepStrictEqual(verdict, { authorized: true })) refuse('DENIED')
    const locked = await trx.query('SELECT version, data FROM public.meta_records WHERE sheet_id=$1 AND id=$2 FOR SHARE',
      [sheetId, recordId])
    const row = locked.rows[0]
    if (locked.rows.length !== 1 || typeof row.version !== 'number' || !Number.isSafeInteger(row.version)
      || row.version < 0 || selectedSourceDigest(row.data, filterInfo) !== read.sourceDigest) refuse()
    for (const delivery of rows) {
      if (typeof delivery.id !== 'string' || !statuses.includes(delivery.status as Status)
        || typeof delivery.version !== 'number' || !Number.isSafeInteger(delivery.version)) refuse('UNAVAILABLE')
      const item: Item = { ...base, ledgerId: delivery.id, status: delivery.status as Status,
        updatedAt: iso(delivery.updated_at), settingVersion: delivery.version }
      // A locator, not a permission. Whether one retry is still allowed is decided by the
      // approval service when the owner inspects this grant, and again when it is submitted.
      if (action.kind === 'history' && action.locateRetry && item.status === 'prepared' && typeof delivery.grant_id === 'string') {
        item.grantId = delivery.grant_id
        // Same digest the submission checks. Saying so here avoids offering a retry that is always refused.
        if (delivery.source_digest !== read.sourceDigest) item.sourceChanged = true
      }
      if (item.status === 'acknowledged') {
        const changes = await changesFor(deps, identity, setting, delivery, binding, read.rowsText)
        item.comparison = changes === null ? 'unavailable' : 'unchanged'
        if (changes?.length) {
          item.changes = changes
          await reviewReceipt(trx, action, identity, item, row.version)
        }
      }
      items.push(item)
    }
  }
  if (action.kind === 'history') return { sheetId, targetRef, version, items }
  if (items.length !== 1 || items[0].comparison !== 'reviewed') refuse()
  return { sheetId, targetRef, version, item: items[0] }
}
