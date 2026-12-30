import { multitableClient } from '../../../multitable/api/client'
import type { MetaViewData } from '../../../multitable/types'
import { apiFetch } from '../../../utils/api'
import { buildQueryString, type IntegrationScope } from '../workbench'
import type { OperationsQuestionId } from './boardAssistant'
import { parseStockPreparationConfirmResponse } from './confirmApi'
import { stockPrepHandoffStepPlain, type StockPrepPlainText } from './plainLanguage'
import { readStockPreparationHandoff, type StockPreparationProjectBoard } from './projectBoard'
import { missingComponentsOf, STOCK_PREPARATION_PULL_BOM_ACTION_ID } from './projectSync'

const PAGE_SIZE = 200
const text = (zh: string, en: string): StockPrepPlainText => ({ zh, en })
const englishCount = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
const unavailable = () => ({ kind: 'unavailable' as const })
const plainObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value))
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const scalarOrAbsent = (value: unknown) => value == null || ['string', 'number', 'boolean'].includes(typeof value)

export type OperationsAnswer = { kind: 'unavailable' } | {
  kind: 'answer'
  source: StockPrepPlainText
  lines: StockPrepPlainText[]
  action?: 'project'
}

const previewNeeded = (): OperationsAnswer => ({
  kind: 'answer', source: text('当前账号的 BOM 试算', 'BOM preview for this session'),
  lines: [
    text('当前没有可核对的完整缺件清单。请联系拉取人员，在当前项目的正式拉取流程中检查来源；该流程可能写入备料表。', 'No complete missing-component list can currently be verified. Ask a pull operator to check the source in the current project’s pull workflow; that workflow may write to the stock table.'),
    text('此处的缺件指 BOM 引用了零件库中找不到的零件。库存缺口还需要库存、占用和需求数据。', 'Missing components here are BOM references that were not found in the component library. Inventory shortages require stock, allocation and demand data.'),
  ],
})

async function missingAnswer(board: StockPreparationProjectBoard, scope: IntegrationScope, isCurrent: () => boolean): Promise<OperationsAnswer> {
  const query = buildQueryString({ ...scope, projectNo: board.projectNo, includeMissingComponents: 'true' })
  // Read only the caller's previously completed, value-bearing job. Never enqueue a job or read PLM here.
  const response = await apiFetch(`/api/integration/table-actions/${encodeURIComponent(STOCK_PREPARATION_PULL_BOM_ACTION_ID)}/dry-run-jobs?${query}`, { cache: 'no-store' })
  if (!isCurrent()) return unavailable()
  if (response.status === 404 || response.status === 501) return previewNeeded()
  const job = await parseStockPreparationConfirmResponse<unknown>(response)
  if (!isCurrent()) return unavailable()
  if (!plainObject(job) || !['running', 'succeeded', 'failed'].includes(String(job.status))) return unavailable()
  if (job.status !== 'succeeded') return previewNeeded()
  if (typeof job.finishedAt !== 'string' || !Number.isFinite(Date.parse(job.finishedAt)) || !plainObject(job.result)) return unavailable()
  const plan = job.result
  const evidence = plainObject(plan.evidence) ? plan.evidence : null
  const expansion = evidence && plainObject(evidence.expansion) ? evidence.expansion : null
  if (evidence?.actionId !== STOCK_PREPARATION_PULL_BOM_ACTION_ID || evidence.projectNoPresent !== true || !expansion) return unavailable()
  const source = text('最近一次已完成的 BOM 试算', 'Latest completed BOM preview')
  const lines = [
    text(`试算完成于 ${job.finishedAt}。来源此后可能已有变化。`, `The preview finished at ${job.finishedAt}. The source may have changed since then.`),
    text('这份清单说明零件库缺失，不代表库存短缺或采购需求。', 'This list reports missing library components. It does not establish an inventory shortage or a purchasing requirement.'),
  ]
  if (plan.missingComponents === undefined) {
    // The opt-in job omits the list for a complete, successful expansion with no missing references.
    if (expansion.valid !== true || expansion.status !== 'expanded' || expansion.largeBom !== false
      || !Array.isArray(expansion.errorTypes) || expansion.errorTypes.length !== 0) return previewNeeded()
    lines.push(text('该次完整试算没有发现缺失的 BOM 零件。', 'That complete preview found no missing BOM components.'))
    return { kind: 'answer', source, lines }
  }
  const raw = plan.missingComponents
  if (!plainObject(raw) || !count(raw.distinctCount) || !count(raw.probeCount) || typeof raw.truncated !== 'boolean'
    || !Array.isArray(raw.items) || raw.items.length > PAGE_SIZE || raw.distinctCount < raw.items.length
    || raw.items.some(item => !plainObject(item) || typeof item.componentSourceId !== 'string' || !item.componentSourceId.trim()
      || !scalarOrAbsent(item.parentSourceId) || !scalarOrAbsent(item.bomId) || typeof item.path !== 'string'
      || !count(item.depth) || !count(item.occurrenceCount) || !count(item.parentCount))) return unavailable()
  const list = missingComponentsOf({ missingComponents: raw })
  if (!list || (!list.truncated && list.items.length !== list.distinctCount)) return unavailable()
  const bounded = list.truncated || expansion.largeBom === true || expansion.valid !== false || expansion.status !== 'failed'
    || !Array.isArray(expansion.errorTypes) || expansion.errorTypes.some(kind => kind !== 'missing_component')
  lines.push(bounded
    ? text(`本次展示 ${list.items.length} 项可核对的缺件。清单或展开范围受限，不能据此判断项目完整缺件数。`, `This read shows ${englishCount(list.items.length, 'verifiable missing component')}. The list or expansion is bounded, so it does not establish the complete project count.`)
    : text(`该次试算发现 ${list.distinctCount} 种缺失零件。`, `That preview found ${englishCount(list.distinctCount, 'distinct missing component')}.`))
  for (const item of list.items) {
    const suffix = item.path ? ` · ${item.path}` : ''
    lines.push(text(`${item.componentSourceId} · 出现 ${item.occurrenceCount} 次${suffix}`, `${item.componentSourceId} · ${englishCount(item.occurrenceCount, 'occurrence')}${suffix}`))
  }
  return { kind: 'answer', source, lines }
}

async function handoffAnswer(board: StockPreparationProjectBoard, scope: IntegrationScope, isCurrent: () => boolean): Promise<OperationsAnswer> {
  const cursor = await readStockPreparationHandoff({ ...scope, projectNo: board.projectNo! })
  if (!isCurrent() || cursor === undefined) return unavailable()
  const source = text('当前项目交接游标', 'Current project handoff cursor')
  const separation = text('交接表示项目流转环节。采购与仓库的行级完成情况需要分别核对。', 'The cursor identifies the project handoff stage. Procurement and warehouse row completion must be checked separately.')
  if (!cursor) return { kind: 'answer', source, lines: [text('当前部署未配置可读取的项目流转顺序。', 'No readable project handoff order is configured on this deployment.'), separation], action: 'project' }
  if (cursor.projectNo !== board.projectNo || cursor.configured !== true || typeof cursor.completed !== 'boolean'
    || typeof cursor.terminal !== 'boolean' || typeof cursor.isCurrentHandler !== 'boolean' || !count(cursor.stepCount) || cursor.stepCount === 0
    || !count(cursor.stepIndex)
    || (cursor.currentStepKey !== null && typeof cursor.currentStepKey !== 'string')) return unavailable()
  if (cursor.completed) {
    if (cursor.stepIndex !== cursor.stepCount || cursor.currentStepKey !== null || cursor.terminal || cursor.isCurrentHandler) return unavailable()
    return { kind: 'answer', source, lines: [text('项目已完成最后一步交接。', 'The project has completed the final handoff step.'), separation], action: 'project' }
  }
  if (cursor.stepIndex >= cursor.stepCount || !cursor.currentStepKey || cursor.terminal !== (cursor.stepIndex === cursor.stepCount - 1)) return unavailable()
  const step = stockPrepHandoffStepPlain(cursor.currentStepKey)
  if (!step) return { kind: 'answer', source, lines: [text('当前环节名称无法确认，请在项目看板核对。', 'The current stage name could not be verified. Check the project board.'), separation], action: 'project' }
  const position = ` (${cursor.stepIndex + 1}/${cursor.stepCount})`
  const lines = [text(`当前轮到${step.zh}${position}。`, `The current stage is ${step.en}${position}.`)]
  if (cursor.isCurrentHandler) lines.push(text('您是当前环节的处理人。', 'You are a handler for the current stage.'))
  if (cursor.terminal) lines.push(text('当前是最后一个环节，尚未完成最后交接。', 'This is the final stage. The final handoff is still outstanding.'))
  return { kind: 'answer', source, lines: [...lines, separation], action: 'project' }
}

type WarehouseField = 'projectNo' | 'active' | 'warehouseDone'
function visibleField(view: MetaViewData, key: WarehouseField) {
  const id = view.meta?.stockPreparationProcurementFields?.[key]
  const expectedType = key === 'projectNo' ? 'string' : 'boolean'
  if (!id || !view.fields.some(field => field.id === id && field.type === expectedType)) return null
  return key === 'active' || view.meta?.permissions?.fieldPermissions?.[id]?.visible === true ? id : null
}

async function warehouseAnswer(board: StockPreparationProjectBoard, isCurrent: () => boolean): Promise<OperationsAnswer> {
  const { sheetId, viewId } = board.fillTarget!
  if (!board.pullTargetReady) return unavailable()
  const valid = (view: MetaViewData) => isCurrent() && view.id === sheetId && view.view?.sheetId === sheetId && view.view.id === viewId
    && view.meta?.permissions?.viewPermissions?.[viewId]?.canAccess === true && !view.meta.warnings?.length
  const schema = await multitableClient.loadAssistantView({ sheetId, viewId, offset: 0, limit: 1 })
  if (!valid(schema)) return unavailable()
  const project = visibleField(schema, 'projectNo'), active = visibleField(schema, 'active'), done = visibleField(schema, 'warehouseDone')
  if (!project || !active || !done) return unavailable()
  const view = await multitableClient.loadAssistantView({ sheetId, viewId, offset: 0, limit: PAGE_SIZE,
    viewerFilter: JSON.stringify({ conditions: [{ fieldId: project, operator: 'is', value: board.projectNo }] }),
  })
  if (!valid(view) || visibleField(view, 'projectNo') !== project || visibleField(view, 'active') !== active
    || visibleField(view, 'warehouseDone') !== done || view.rows.length > PAGE_SIZE) return unavailable()
  let completed = 0, pending = 0, unknown = 0, activeUnknown = 0
  for (const row of view.rows) {
    if (row.data[project] !== board.projectNo || row.data[active] === false) continue
    if (row.data[active] !== true) { activeUnknown++; continue }
    if (row.data[done] === true) completed++
    else if (row.data[done] === false) pending++
    else unknown++
  }
  return { kind: 'answer', source: text('当前用户的备料填写视图', 'Your current stock-preparation view'), lines: [
    text(`本次可见有效行中，仓库完成 ${completed} 行、未完成 ${pending} 行、状态未知 ${unknown} 行。`, `Of the visible active rows, ${englishCount(completed, 'row')} ${completed === 1 ? 'is' : 'are'} marked complete by the warehouse, ${pending} incomplete, and ${unknown} unknown.`),
    ...(activeUnknown ? [text(`当前窗口另有 ${activeUnknown} 行的有效状态无法核实，未计入上述仓库完成统计。`, `We excluded ${englishCount(activeUnknown, 'row')} because we could not verify the active status.`)] : []),
    text(`范围限于当前视图首个读取窗口，最多 ${PAGE_SIZE} 行。此结果不能证明全项目仓库已完成。`, `The scope is the first read window in your current view, up to ${PAGE_SIZE} rows. This result does not establish warehouse completion for the entire project.`),
  ], action: 'project' }
}

export async function readOperationsAnswer(
  intent: OperationsQuestionId, board: StockPreparationProjectBoard, scope: IntegrationScope, isCurrent: () => boolean,
): Promise<OperationsAnswer> {
  const sheetId = board.fillTarget?.sheetId
  if (!isCurrent() || board.assistantEnabled !== true || !board.projectNo || !board.tenantId || !sheetId || !board.fillTarget?.viewId
    || (scope.tenantId && scope.tenantId !== board.tenantId)) return unavailable()
  const checkPolicy = async () => {
    if (!isCurrent()) return false
    const policy = await multitableClient.businessAssistantCapabilities(sheetId)
    return isCurrent() && policy.enabled === true && policy.mode === 'inherit'
  }
  try {
    if (!await checkPolicy()) return unavailable()
    const ownScope = { ...scope, tenantId: board.tenantId }
    const answer = intent === 'handoff_status' ? await handoffAnswer(board, ownScope, isCurrent)
      : intent === 'warehouse_status' ? await warehouseAnswer(board, isCurrent)
        : await missingAnswer(board, ownScope, isCurrent)
    return await checkPolicy() ? answer : unavailable()
  } catch { return unavailable() }
}
