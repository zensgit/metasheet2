import {
  getSnapshotBatchList,
  getSnapshotDiff,
  performStockCommand,
  type StockCommandDeps,
} from '../../api/stock.js'
import type { SnapshotDiff } from '../../api/schemas.js'

interface ListedSnapshot {
  projectId: string
  batchCount: number
  batches: Array<{
    snapshotBatchId: string | null
    snapshotVersion: number
    lineCount: number
    incomplete: boolean
  }>
}

const changeCountLabels = [
  ['added', '新增'],
  ['removed', '删除'],
  ['quantityChanged', '数量变化'],
  ['unitChanged', '单位变化'],
  ['versionChanged', '版本变化'],
  ['pathChanged', '路径变化'],
  ['missingChildBom', '缺少子 BOM'],
  ['fingerprintChanged', '指纹变化'],
  ['componentCodeChanged', '组件号变化'],
  ['materialChanged', '物料变化'],
] as const

export function snapshotListLines(list: ListedSnapshot): string[] {
  const lines = [
    `快照批次    ${list.projectId}`,
    `批次数      ${list.batchCount}`,
  ]
  if (list.batches.length === 0) {
    lines.push('没有可列出的快照批次。')
    return lines
  }
  lines.push('批次 ID  版本  行数  不完整')
  for (const batch of list.batches) {
    lines.push(`${batch.snapshotBatchId ?? '（无批次 ID）'}  ${batch.snapshotVersion}  ${batch.lineCount}  ${batch.incomplete ? '是' : '否'}`)
  }
  return lines
}

export function snapshotDiffLines(diff: SnapshotDiff): string[] {
  const counts = changeCountLabels.map(([key, label]) => `${label} ${diff.changeCounts[key]}`)
  return [
    `当前批次    ${diff.snapshotBatchId}`,
    `基线批次    ${diff.baseSnapshotBatchId}`,
    `阻断级别计数    ${diff.blockingExceptionCount}`,
    ...counts,
  ]
}

export async function executeStockSnapshotList(
  options: { projectId: string },
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock snapshot list', deps, async () => {
    const list = await getSnapshotBatchList(deps.request, options.projectId)
    return {
      projectId: list.projectId,
      batchCount: list.batchCount,
      batches: list.batches.map((batch) => ({
        snapshotBatchId: batch.snapshotBatchId,
        snapshotVersion: batch.snapshotVersion,
        lineCount: batch.lineCount,
        incomplete: batch.incomplete,
      })),
    }
  }, snapshotListLines)
}

export async function executeStockSnapshotDiff(
  options: { batchId: string, baseId: string },
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock snapshot diff', deps, async () => {
    const diff = await getSnapshotDiff(deps.request, options.batchId, options.baseId)
    return {
      snapshotBatchId: diff.snapshotBatchId,
      baseSnapshotBatchId: diff.baseSnapshotBatchId,
      changeCounts: diff.changeCounts,
      blockingExceptionCount: diff.blockingExceptionCount,
    }
  }, snapshotDiffLines)
}