import { multitableClient } from '../../../multitable/api/client'
import type { IntegrationScope } from '../workbench'
import type { ChangeQuestionId } from './boardAssistant'
import { getStockPreparationSnapshotDiff, listStockPreparationSnapshotBatches } from './bomSnapshotDiff'
import type { StockPreparationProjectBoard } from './projectBoard'
import { parseStockPrepPullBatchBoardStanza, stockPrepPullBatchBoardLine, stockPrepPullBatchMeaning } from './pullBatch'
import { stockPrepChangePlanPageUsable, type StockPrepChangePlanPage } from './refreshChangePlan'
import { createStockPrepRefreshQueueApi } from './refreshQueue'
import { parseStockPrepRefreshStanza, STOCK_PREP_REFRESH_STATUS_LABELS_EN } from './refreshState'
import type { StockPrepPlainText } from './plainLanguage'
import { PROCUREMENT_PAGE_SIZE } from './procurementAssistant'

const changeKinds = {
  added: ['新增', 'Added'], removed: ['移除', 'Removed'], quantityChanged: ['用量变化', 'Quantity changed'],
  unitChanged: ['单位变化', 'Unit changed'], versionChanged: ['版本变化', 'Version changed'],
  pathChanged: ['路径变化', 'Path changed'], missingChildBom: ['缺少子件 BOM', 'Missing child BOM'],
  fingerprintChanged: ['来源指纹变化', 'Source fingerprint changed'], componentCodeChanged: ['图号变化', 'Drawing number changed'],
  materialChanged: ['材料变化', 'Material changed'], specChanged: ['规格变化', 'Specification changed'],
} as const

export interface ChangeExplanation {
  source: StockPrepPlainText
  lines: StockPrepPlainText[]
  evidence: Array<{ id: string; label: string | null; manual: boolean }>
}

const unavailable = () => { throw new Error('Change summary unavailable') }
const line = (zh: string, en: string): StockPrepPlainText => ({ zh, en })
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const noStore = { cache: 'no-store' } as const

async function archiveChanges(board: StockPreparationProjectBoard, scope: IntegrationScope, isCurrent: () => boolean): Promise<ChangeExplanation> {
  const source = line('项目归档快照', 'Project archive snapshots')
  if (board.directoryReady !== true || typeof board.archivedSnapshotPresent !== 'boolean') return unavailable()
  if (!board.archivedSnapshotPresent) return { source, lines: [line('项目看板尚无归档快照。', 'The project board has no archived snapshot.')], evidence: [] }
  if (!board.projectId?.trim() || board.projectId.trim() !== board.projectId) return unavailable()
  const projectScope = { ...scope, projectId: board.projectId }
  const list = await listStockPreparationSnapshotBatches(projectScope, noStore)
  if (!isCurrent() || list.projectId !== board.projectId || !Array.isArray(list.batches) || list.batchCount !== list.batches.length) return unavailable()
  const { batches } = list
  // The full list is newest-first. Zero is also the legacy projection for a missing version.
  // Gaps are valid. Ties at either end of this comparison make that end ambiguous.
  if (batches.some((batch, index) => !batch?.snapshotBatchId || !count(batch.snapshotVersion) || batch.snapshotVersion === 0
    || (index > 0 && batch.snapshotVersion > batches[index - 1].snapshotVersion))
    || new Set(batches.map(batch => batch.snapshotBatchId)).size !== batches.length) return unavailable()
  const [latest, base, older] = batches
  if (!latest || latest.incomplete !== false || (base && (base.incomplete !== false
    || base.snapshotVersion === latest.snapshotVersion || base.snapshotVersion === older?.snapshotVersion))) return unavailable()

  const diff = await getStockPreparationSnapshotDiff(latest.snapshotBatchId, projectScope, noStore)
  if (!isCurrent() || diff.snapshotBatchId !== latest.snapshotBatchId || diff.baseSnapshotBatchId !== (base?.snapshotBatchId ?? null)) return unavailable()
  if (!base) {
    return { source, lines: [line(
      `第 ${latest.snapshotVersion} 版是首份归档快照。系统以空清单为基准，“新增”表示首次收录。`,
      `Version ${latest.snapshotVersion} is the first archived snapshot. No previous version exists. Added entries are measured against an empty baseline.`,
    )], evidence: [] }
  }
  const lines = [line(`归档快照第 ${base.snapshotVersion} 版 → 第 ${latest.snapshotVersion} 版。`, `Archived snapshot, version ${base.snapshotVersion} → version ${latest.snapshotVersion}.`)]
  for (const key of Object.keys(changeKinds) as Array<keyof typeof changeKinds>) {
    if (key === 'specChanged' && !Object.prototype.hasOwnProperty.call(diff.changeCounts, key)) continue
    const value = diff.changeCounts?.[key]
    if (!count(value)) return unavailable()
    if (value) lines.push(line(`${changeKinds[key][0]} · ${value}`, `${changeKinds[key][1]} · ${value}`))
  }
  if (lines.length === 1) lines.push(line('已统计的变化项均为零。', 'All reported change counts are zero.'))
  if (diff.changeCounts.specChanged !== undefined) {
    lines.push(line('规格变化只统计能对应到同一零件，且两侧都有规格的记录。', 'Specification counts cover only matched parts with a specification in both snapshots.'))
  }
  lines.push(line('一条记录可能涉及多类变化，请分别核对各类计数。', 'One record can appear in several categories. Read each count separately.'))
  return { source, lines, evidence: [] }
}

function planLines(plan: StockPrepChangePlanPage): StockPrepPlainText[] {
  const lines: StockPrepPlainText[] = []
  if (!stockPrepChangePlanPageUsable(plan) || plan.refresh?.readable !== true || !count(plan.proposal.recordCount)
    || plan.current.confirmed === undefined || plan.current.written === undefined) return unavailable()
  if (plan.proposal.blocked) lines.push(line('现场提议当前受阻，请在「物料变更确认」页查看原因。', 'The live proposal is blocked. See Material Changes for the reason.'))
  if (plan.proposal.recordCount > 0) {
    lines.push(line(`提议变更涉及 ${plan.proposal.recordCount} 行。`, `Proposed changes cover ${plan.proposal.recordCount} rows.`))
  }
  for (const status of ['confirmed', 'written'] as const) {
    const current = plan.current[status]
    if (!current) continue
    if (current.status !== status || !count(current.recordCount)) return unavailable()
    if (status === 'confirmed') {
      lines.push(line(`已确认的计划涉及 ${current.recordCount} 行。执行结果请查看执行历史。`, `The confirmed plan covers ${current.recordCount} rows. Check execution history for the result.`))
    } else {
      lines.push(line(`待复核的计划涉及 ${current.recordCount} 行。`, `The plan awaiting review covers ${current.recordCount} rows.`))
      if (count(current.writeRecordCount)) lines.push(line(`其中计划写入 ${current.writeRecordCount} 行。实际结果请核对执行历史和当前表值。`, `Of these, ${current.writeRecordCount} rows were planned for writing. Verify the result against execution history and current sheet values.`))
    }
  }
  return lines.length ? lines : [line('当前计划没有提议、待执行或待复核的记录。', 'The current plan has no proposed changes or records awaiting execution or review.')]
}

async function currentPlanEvidence(plan: StockPrepChangePlanPage, board: StockPreparationProjectBoard, isCurrent: () => boolean): Promise<ChangeExplanation['evidence']> {
  const recordIds = new Set<string>()
  for (const record of [...plan.proposal.records, ...(plan.current.confirmed?.records ?? []), ...(plan.current.written?.records ?? [])]) {
    if (record.present === true && typeof record.recordId === 'string' && record.recordId) recordIds.add(record.recordId)
  }
  const target = board.fillTarget
  if (!target || !recordIds.size || !isCurrent()) return []
  const view = await multitableClient.loadAssistantView({ ...target, offset: 0, limit: PROCUREMENT_PAGE_SIZE })
  const permission = view.meta?.permissions
  const bindings = view.meta?.stockPreparationProcurementFields
  if (!isCurrent() || view.id !== target.sheetId || view.view?.sheetId !== target.sheetId || view.view.id !== target.viewId
    || permission?.viewPermissions?.[target.viewId]?.canAccess !== true || !bindings?.projectNo || permission.fieldPermissions?.[bindings.projectNo]?.visible !== true) return []
  return view.rows.filter(row => recordIds.has(row.id) && row.data[bindings.projectNo!] === board.projectNo).map(row => {
    const name = bindings.componentName && permission.fieldPermissions?.[bindings.componentName]?.visible === true ? row.data[bindings.componentName] : null
    return { id: row.id, label: typeof name === 'string' && name.trim() ? name.trim() : null, manual: permission.rowActionOverrides?.[row.id]?.manualSupplement === true }
  })
}

export async function readChangeExplanation(
  intent: ChangeQuestionId, board: StockPreparationProjectBoard, scope: IntegrationScope,
  canReadPlan: boolean, isCurrent: () => boolean,
): Promise<ChangeExplanation> {
  if (!isCurrent() || !board.projectNo || !board.tenantId || board.assistantEnabled !== true
    || !board.fillTarget?.sheetId || !board.fillTarget.viewId) return unavailable()
  const sheetId = board.fillTarget.sheetId
  const checkPolicy = async () => {
    if (!isCurrent()) return unavailable()
    const policy = await multitableClient.businessAssistantCapabilities(sheetId)
    if (!isCurrent() || policy.enabled !== true || policy.mode !== 'inherit') return unavailable()
  }
  await checkPolicy()
  const ownScope = { ...scope, tenantId: board.tenantId }
  if (intent === 'archive_changes') {
    const summary = await archiveChanges(board, ownScope, isCurrent)
    await checkPolicy()
    return summary
  }
  const state = parseStockPrepRefreshStanza(board.refresh)
  const lines: StockPrepPlainText[] = []
  let source = line('项目看板 · 现场刷新', 'Project board · live refresh')
  let evidence: ChangeExplanation['evidence'] = []
  if (state?.readable !== true) lines.push(line('当前无法读取现场刷新状态。', 'The live refresh status is unavailable.'))
  else {
    lines.push(line(`现场刷新状态 · ${state.statusLabel}`, `Live refresh status · ${STOCK_PREP_REFRESH_STATUS_LABELS_EN[state.status]}`))
    if (state.status !== 'not_governed') {
      if (canReadPlan) {
        const plan = await createStockPrepRefreshQueueApi(ownScope, noStore).readChangePlan(board.projectNo)
        if (!isCurrent() || plan.refresh?.status !== state.status) return unavailable()
        lines.push(...planLines(plan))
        source = line('项目看板 · 当前私有变更计划', 'Project board · current private change plan')
        evidence = await currentPlanEvidence(plan, board, isCurrent)
        await checkPolicy()
      } else lines.push(line('变更计划明细需要拉取权限和可读取的项目目标表。', 'The change plan requires pull access and a readable project target.'))
    }
  }
  const batch = parseStockPrepPullBatchBoardStanza(board.pullBatch)
  if (batch) lines.push(stockPrepPullBatchBoardLine(batch), ...stockPrepPullBatchMeaning(batch.rule, batch.state))
  lines.push(line('一次刷新可以只更新原行或将旧位置标为失效。仅有这两类变化时不会产生新批次。', 'A refresh can update existing rows or retire old positions. These changes alone create no new pull batch.'))
  lines.push(line('人工补充行由操作员建立。核对旧回复时请打开原记录。同料号出现在新位置，仍需分别核对需求和原订单。', 'Operators create manual supplements. Check an earlier reply on its original record. A matching material at a new position requires a separate demand and order check.'))
  return { source, lines, evidence }
}
