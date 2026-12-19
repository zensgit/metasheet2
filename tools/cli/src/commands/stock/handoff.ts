import {
  assertValidProjectNo,
  getHandoffBatchList,
  getProjectHandoff,
  performStockCommand,
  type StockCommandDeps,
} from '../../api/stock.js'
import type { HandoffStepKey, ProjectHandoff } from '../../api/schemas.js'

export const handoffStepLabels: Record<HandoffStepKey, string> = {
  prep_entry: '备料填写',
  process: '工艺',
  planning: '计划',
  technical: '技术',
  production: '生产',
  final_review: '终审',
}

export interface ProjectHandoffView {
  state: 'not_configured' | 'in_progress' | 'completed'
  configured: boolean
  currentStep: HandoffStepKey | null
  stepIndex: number | null
  stepCount: number
  isCurrentHandler: boolean | null
}

export function projectHandoffView(handoff: ProjectHandoff): ProjectHandoffView {
  if (!handoff.configured) {
    return {
      state: 'not_configured',
      configured: false,
      currentStep: null,
      stepIndex: null,
      stepCount: handoff.stepCount,
      isCurrentHandler: null,
    }
  }
  return {
    state: handoff.completed ? 'completed' : 'in_progress',
    configured: true,
    currentStep: handoff.completed ? null : handoff.currentStepKey,
    stepIndex: handoff.stepIndex,
    stepCount: handoff.stepCount,
    isCurrentHandler: handoff.isCurrentHandler,
  }
}

export function handoffProgressLines(handoff: ProjectHandoffView): string[] {
  if (handoff.state === 'not_configured') return ['交接进度    未配置', '当前办理    —']
  if (handoff.state === 'completed') return ['交接进度    已完成', '当前办理    —']
  const step = handoff.currentStep ? handoffStepLabels[handoff.currentStep] : '未知步骤'
  return [
    `交接进度    第 ${(handoff.stepIndex ?? 0) + 1} / ${handoff.stepCount} 步 · ${step}`,
    `当前办理    ${handoff.isCurrentHandler ? '轮到我' : '未轮到我'}`,
  ]
}

export interface StockHandoffStatusOptions {
  projectNo: string
}

export async function executeStockHandoffStatus(
  options: StockHandoffStatusOptions,
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock handoff status', deps, async () => {
    assertValidProjectNo(options.projectNo)
    return projectHandoffView(await getProjectHandoff(deps.request, options.projectNo))
  }, (handoff) => [
    `项目交接    ${options.projectNo}`,
    ...handoffProgressLines(handoff),
  ])
}

export interface StockHandoffListOptions {
  sheetId: string
}

export async function executeStockHandoffList(
  options: StockHandoffListOptions,
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock handoff list', deps, async () => {
    const result = await getHandoffBatchList(deps.request, options.sheetId)
    return {
      available: result.available,
      batches: result.batches.map((batch) => ({
        id: batch.id,
        stepKey: batch.stepKey,
        status: batch.status,
      })),
    }
  }, (result) => {
    const lines = [result.available ? '交接批次    可读取' : '交接批次    不可用']
    if (result.batches.length === 0) {
      lines.push(result.available ? '当前没有可见的交接批次。' : '未读取到交接批次。')
      return lines
    }
    lines.push('批次 ID  步骤  状态')
    for (const batch of result.batches) {
      lines.push(`${batch.id}  ${batch.stepKey}（${handoffStepLabels[batch.stepKey]}）  ${batch.status}`)
    }
    return lines
  })
}
