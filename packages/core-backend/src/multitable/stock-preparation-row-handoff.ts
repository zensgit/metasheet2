import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { QueryFn } from './record-write-service'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { isOrgActive } from '../org/org-membership'
import { resolvePluginRuntimeConfig } from '../plugin-runtime-config'
import { createTenantPrincipalDirectoryBoundaryV1 } from '../services/tenant-principal-directory-boundary'
import { DingTalkTaskDeliveryChannel } from '../services/task-notification-dingtalk'
import type { HandoffEntryFlow, HandoffCompletionCc } from './stock-preparation-handoff-flow'

export type HandoffStep = { key: string; handlerUserIds: string[]; editableFieldKeys?: string[] }
export type HandoffConfig = {
  configured: boolean
  tenantId: string | null
  steps: HandoffStep[]
  entryFlow?: HandoffEntryFlow
  completionCc?: HandoffCompletionCc
}
export type HandoffBatch = {
  id: string
  sheet_id: string
  tenant_id: string
  project_no: string
  creator: string
  view_id: string
  steps: HandoffStep[]
  step_index: number
  version: number
  status: 'open' | 'completed'
  completion_cc?: HandoffCompletionCc | null
}
type Outcome = { status: 'saved' | 'skipped'; result: string | null; recordVersion?: number }
export type HandoffItem = {
  batch_id: string
  record_id: string
  is_manual: boolean
  position: number
  version: number
  status: 'active' | 'withdrawn' | 'voided'
  outcomes: Record<string, Outcome>
}

export class HandoffRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}
export function conflict(message: string): never {
  throw new HandoffRefusal(409, 'STOCK_PREP_HANDOFF_CONFLICT', message)
}
export function denied(): never {
  throw new HandoffRefusal(403, 'FORBIDDEN', '没有办理此交接的权限')
}
export function missing(): never {
  throw new HandoffRefusal(404, 'NOT_FOUND', '未找到备料交接')
}
export class HandoffReplay extends Error {
  constructor(readonly batchId: string) {
    super('Operation already committed')
  }
}

export function deploymentHandoffConfig(): HandoffConfig {
  const config = resolvePluginRuntimeConfig('plugin-integration-core')
  if (!config.stockPreparationHandoff) return { configured: false, tenantId: null, steps: [] }
  // The build adds dist/ before src/. Both source and Docker use the deployed plugin's own validator.
  const lib = 'plugins/plugin-integration-core/lib/stock-preparation-handoff.cjs'
  const source = resolve(__dirname, '../../../..', lib)
  const compiled = resolve(__dirname, '../../../../..', lib)
  return require(existsSync(source) ? source : compiled).parseStockPreparationHandoffConfig(config)
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, ordered(v)]),
    )
  }
  return value
}

export type HandoffOperation = { id: string; actor: string; fingerprint: string }
export function operation(id: string, actor: string, ...inputs: unknown[]): HandoffOperation {
  return {
    id,
    actor,
    fingerprint: createHash('sha256')
      .update(JSON.stringify(ordered(inputs)))
      .digest('hex'),
  }
}

export async function checkOperation(q: QueryFn, op: HandoffOperation): Promise<void> {
  await q('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [op.id])
  const prior = (
    await q('SELECT batch_id,actor_id,fingerprint FROM stock_prep_row_handoff_events WHERE operation_id=$1', [
      op.id,
    ])
  ).rows[0] as { actor_id: string; fingerprint: string; batch_id: string } | undefined
  if (!prior) return
  if (prior.actor_id !== op.actor || prior.fingerprint !== op.fingerprint) conflict('该操作编号已经被使用')
  throw new HandoffReplay(prior.batch_id)
}

async function recordEvent(
  q: QueryFn,
  op: HandoffOperation,
  batch: HandoffBatch,
  action: string,
  step: string,
  recordId: string | null,
  result?: string,
  reason?: string,
  changes?: unknown,
) {
  await q(
    `INSERT INTO stock_prep_row_handoff_events(operation_id,batch_id,actor_id,fingerprint,action,step_key,record_id,result,reason,changes)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
    [
      op.id,
      batch.id,
      op.actor,
      op.fingerprint,
      action,
      step,
      recordId,
      result ?? null,
      reason ?? null,
      changes == null ? null : JSON.stringify(changes),
    ],
  )
}
async function queueNotices(q: QueryFn, op: HandoffOperation, stepKey: string, recipients: string[]) {
  await q(
    `INSERT INTO stock_prep_row_handoff_notices(operation_id,recipient,step_key) SELECT $1,id,$3 FROM unnest($2::text[]) id ON CONFLICT DO NOTHING`,
    [op.id, [...new Set(recipients)], stepKey],
  )
}
export async function loadBatch(
  q: QueryFn,
  sheet: string,
  tenant: string,
  id: string,
  lock = false,
): Promise<HandoffBatch> {
  const row = (
    await q(
      `SELECT * FROM stock_prep_row_handoffs WHERE id=$1 AND sheet_id=$2 AND tenant_id=$3 AND project_sealed_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
      [id, sheet, tenant],
    )
  ).rows[0] as HandoffBatch | undefined
  return row ?? missing()
}
export async function loadItems(q: QueryFn, id: string): Promise<HandoffItem[]> {
  return (await q('SELECT * FROM stock_prep_row_handoff_items WHERE batch_id=$1 ORDER BY position', [id]))
    .rows as HandoffItem[]
}

export async function createBatch(
  q: QueryFn,
  op: HandoffOperation,
  target: {
    tenant: string
    project: string
    sheet: string
    view: string
    steps: HandoffStep[]
    records: { id: string; manual: boolean }[]
    deferNotices?: boolean
    completionCc?: HandoffCompletionCc
  },
): Promise<string> {
  const id = randomUUID()
  const batch = (
    await q(
      `INSERT INTO stock_prep_row_handoffs(id,tenant_id,project_no,sheet_id,view_id,creator,steps,step_index,completion_cc)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,1,$8::jsonb) RETURNING *`,
      [id, target.tenant, target.project, target.sheet, target.view, op.actor, JSON.stringify(target.steps),
        target.completionCc ? JSON.stringify(target.completionCc) : null],
    )
  ).rows[0] as HandoffBatch
  const inserted = await q(
    `INSERT INTO stock_prep_row_handoff_items(batch_id,sheet_id,record_id,position,is_manual)
    SELECT $1,$2,id,position,manual FROM unnest($3::text[],$4::boolean[]) WITH ORDINALITY t(id,manual,position)
    ON CONFLICT (sheet_id,record_id) WHERE status <> 'withdrawn' AND project_sealed_at IS NULL DO NOTHING RETURNING record_id`,
    [id, target.sheet, target.records.map((row) => row.id), target.records.map((row) => row.manual)],
  )
  if (inserted.rows.length !== target.records.length) conflict('所选物料中有已交接或作废的记录')
  await recordEvent(q, op, batch, 'create', target.steps[0].key, null)
  if (!target.deferNotices) await queueNotices(q, op, target.steps[1].key, target.steps[1].handlerUserIds)
  return id
}

/** Called inside the flow's locked release transaction; the flow id is the stable event key. */
export async function releaseHandoffEntry(q: QueryFn, batch: HandoffBatch, flowId: string, actorId: string) {
  const op = operation(flowId, actorId, 'entry_release', batch.id)
  await checkOperation(q, op)
  await q('UPDATE stock_prep_row_handoffs SET version=version+1 WHERE id=$1', [batch.id])
  await q("UPDATE stock_prep_row_handoff_items SET version=version+1 WHERE batch_id=$1 AND status='active'", [batch.id])
  await recordEvent(q, op, batch, 'entry_release', batch.steps[0].key, null)
  await queueNotices(q, op, batch.steps[1].key, batch.steps[1].handlerUserIds)
}

export type RowAction = 'save' | 'skip' | 'withdraw' | 'void' | 'correct'
export type RowInput = {
  action: RowAction
  targetStepKey?: string
  expectedVersion: number
  result?: string
  reason?: string
  data?: Record<string, unknown>
  recordVersion?: number
}
export function correctionSteps(
  batch: HandoffBatch,
  row: HandoffItem,
  actor: string,
  admin: boolean,
): HandoffStep[] {
  return batch.steps.filter(
    (step) =>
      row.outcomes[step.key] && (batch.creator === actor || admin || step.handlerUserIds.includes(actor)),
  )
}
export function rights(
  batch: HandoffBatch,
  row: HandoffItem,
  actor: string,
  admin: boolean,
  writable: boolean,
  canOperate: boolean,
  available: boolean,
) {
  const step = batch.steps[batch.step_index]
  const active = row.status === 'active' && writable && canOperate
  const currentHandler = step.handlerUserIds.includes(actor)
  const handled = Object.keys(row.outcomes).length > 0
  const owner = batch.creator === actor || admin
  return {
    canHandle: active && available && batch.status === 'open' && currentHandler && !row.outcomes[step.key],
    canWithdraw: active && !handled && owner && batch.status === 'open',
    canVoid: active && handled && owner,
    canCorrect: active && available && correctionSteps(batch, row, actor, admin).length > 0,
  }
}

export async function changeItem(
  q: QueryFn,
  op: HandoffOperation,
  batch: HandoffBatch,
  item: HandoffItem,
  input: RowInput,
  permission: ReturnType<typeof rights>,
  targetStep: HandoffStep,
  priorCells: Record<string, unknown> | null,
  recordVersion: number,
  notifyAffected = true,
) {
  if (item.version !== input.expectedVersion) conflict('本行办理状态已改变，请刷新后再操作')
  const key = targetStep.key
  const allowed = {
    save: permission.canHandle,
    skip: permission.canHandle,
    withdraw: permission.canWithdraw,
    void: permission.canVoid,
    correct: permission.canCorrect,
  }
  if (!allowed[input.action]) conflict('本行在当前状态无法执行该操作')
  let status = item.status
  const outcomes = { ...item.outcomes }
  if (input.action === 'save' || input.action === 'skip')
    outcomes[key] = { status: input.action === 'save' ? 'saved' : 'skipped', result: input.result ?? null, recordVersion }
  if (input.action === 'withdraw') status = 'withdrawn'
  if (input.action === 'void') status = 'voided'
  if (input.action === 'correct') {
    if (!outcomes[key]) conflict('所选步骤尚未办理，不能更正')
    outcomes[key] = { status: 'saved', result: input.result ?? outcomes[key].result, recordVersion }
  }
  await q(
    'UPDATE stock_prep_row_handoff_items SET status=$3,outcomes=$4::jsonb,version=version+1 WHERE batch_id=$1 AND record_id=$2',
    [batch.id, item.record_id, status, JSON.stringify(outcomes)],
  )
  await q('UPDATE stock_prep_row_handoffs SET version=version+1 WHERE id=$1', [batch.id])
  await recordEvent(
    q,
    op,
    batch,
    input.action,
    key,
    item.record_id,
    input.result,
    input.reason,
    input.data ? { before: priorCells, after: input.data } : undefined,
  )
  if (notifyAffected && (input.action === 'void' || input.action === 'withdraw' || input.action === 'correct')) {
    const affected = batch.steps.slice(0, batch.step_index + 1).flatMap((step) => step.handlerUserIds)
    await queueNotices(
      q,
      op,
      key,
      affected.filter((id) => id !== op.actor),
    )
  }
}
export function readyToComplete(batch: HandoffBatch, items: HandoffItem[]): boolean {
  return (
    batch.status === 'open' &&
    items.every((item) => item.status !== 'active' || !!item.outcomes[batch.steps[batch.step_index].key])
  )
}
export async function completeBatch(
  q: QueryFn,
  op: HandoffOperation,
  batch: HandoffBatch,
  items: HandoffItem[],
  expected: number,
) {
  if (batch.version !== expected) conflict('清单已改变，请刷新后再操作')
  if (!readyToComplete(batch, items)) conflict('清单还有待办理的物料')
  const next = batch.steps[batch.step_index + 1]
  const advance = !!next && items.some((row) => row.status === 'active')
  await q('UPDATE stock_prep_row_handoffs SET version=version+1,step_index=$2,status=$3 WHERE id=$1', [
    batch.id,
    advance ? batch.step_index + 1 : batch.step_index,
    advance ? 'open' : 'completed',
  ])
  // A pending edit from the old step must never be accepted into the next step.
  await q("UPDATE stock_prep_row_handoff_items SET version=version+1 WHERE batch_id=$1 AND status='active'", [
    batch.id,
  ])
  await recordEvent(q, op, batch, 'complete', batch.steps[batch.step_index].key, null)
  if (advance) await queueNotices(q, op, next.key, next.handlerUserIds)
}

export async function deliverHandoffNotices(
  q: QueryFn,
  opId: string,
  batch: HandoffBatch,
  channel = new DingTalkTaskDeliveryChannel(),
) {
  const publicBase = process.env.PUBLIC_APP_URL?.trim() || process.env.APP_BASE_URL?.trim()
  let link: string | undefined
  if (publicBase && URL.canParse(publicBase)) {
    const base = new URL(publicBase)
    if (/^https?:$/.test(base.protocol) && !base.username && !base.password)
      link = new URL(
        `/multitable/${encodeURIComponent(batch.sheet_id)}/${encodeURIComponent(batch.view_id)}?stockPrepHandoff=${batch.id}`,
        base,
      ).href
  }
  if (isMultiOrgStrict()) {
    const { tenant_id: tenantId, sheet_id: sheetId } = batch
    if (!(await isOrgActive(q, tenantId)) || !(await isSheetInsideFence(q, sheetId, { actingOrgId: tenantId }))) return
  }
  const claimed = await q(
    `UPDATE stock_prep_row_handoff_notices SET status='sending',changed_at=now()
    WHERE operation_id=$1 AND status='pending' RETURNING recipient`,
    [opId],
  )
  const membership = createTenantPrincipalDirectoryBoundaryV1({ query: q })
  await Promise.all(
    (claimed.rows as { recipient: string }[]).map(async ({ recipient }) => {
      let status = 'failed'
      try {
        if (!link) status = 'not_configured'
        else if (
          (await membership.verifyTenantMembership({ userId: recipient, tenantId: batch.tenant_id })).member
        ) {
          const prepared = await channel.prepare({
            deliveryId: opId,
            orgId: batch.tenant_id,
            recipientUserId: recipient,
          })
          if (prepared.ok === false)
            status = prepared.result.ok === false && prepared.result.skip ? 'not_configured' : 'failed'
          else {
            const response = await prepared.send({ title: '备料交接', content: `[打开本次物料](${link})` })
            status = response.ok ? 'sent' : 'failed'
          }
        }
      } catch {
        status = 'failed'
      }
      await q(
        'UPDATE stock_prep_row_handoff_notices SET status=$3,changed_at=now() WHERE operation_id=$1 AND recipient=$2',
        [opId, recipient, status],
      )
    }),
  )
}

/**
 * Work without a session takes only the batches of an active organization that owns their sheet; the others stay as they
 * are. Part of the statement, so that they cannot fill its LIMIT. Compatibility mode adds nothing.
 */
export function ofActiveOrganizationSql(batch: string): string {
  if (!isMultiOrgStrict()) return ''
  return ` AND EXISTS (SELECT 1 FROM meta_sheets sheet JOIN meta_bases base ON base.id=sheet.base_id
    JOIN orgs org ON org.org_id=base.org_id AND org.status='active'
    WHERE sheet.id=${batch}.sheet_id AND org.org_id=${batch}.tenant_id)`
}

// An API process can stop after the business commit but before claiming the delivery.
// A pending row has never reached transport. A stale sending row may already have reached
// DingTalk, so expose its uncertain outcome as failed and avoid a duplicate external send.
export async function recoverHandoffNotices(q: QueryFn, deliver = deliverHandoffNotices): Promise<void> {
  await q(`UPDATE stock_prep_row_handoff_notices SET status='failed',changed_at=now()
    WHERE status='sending' AND changed_at < now()-interval '2 minutes'`)
  const pending = (
    await q(`SELECT DISTINCT ON (n.operation_id) n.operation_id,h.* FROM stock_prep_row_handoff_notices n
    JOIN stock_prep_row_handoff_events e ON e.operation_id=n.operation_id
    JOIN stock_prep_row_handoffs h ON h.id=e.batch_id
    WHERE h.project_sealed_at IS NULL AND n.status='pending' AND n.changed_at < now()-interval '15 seconds'${ofActiveOrganizationSql('h')}
    ORDER BY n.operation_id LIMIT 20`)
  ).rows as (HandoffBatch & { operation_id: string })[]
  for (const batch of pending) await deliver(q, batch.operation_id, batch)
}
export function startHandoffNoticeRecovery(q: QueryFn, report: (err: unknown) => void) {
  let active: Promise<void> | undefined
  const timer = setInterval(() => {
    if (!active)
      active = recoverHandoffNotices(q)
        .catch(report)
        .finally(() => {
          active = undefined
        })
  }, 30_000)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await active
  }
}
