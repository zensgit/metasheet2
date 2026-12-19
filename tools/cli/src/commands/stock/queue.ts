import { queueLimitSchema } from '../../api/schemas.js'
import {
  assertValidProjectNo,
  assertValidQueueStatus,
  getConfirmationQueue,
  getLedgerReadiness,
  invalidStockArgument,
  performStockCommand,
  StockCommandError,
  type StockCommandDeps,
} from '../../api/stock.js'

export interface StockQueueListOptions {
  projectNo: string
  status?: string
  limit?: number
}

export async function executeStockQueueList(
  options: StockQueueListOptions,
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock queue list', deps, async () => {
    assertValidProjectNo(options.projectNo)
    assertValidQueueStatus(options.status)
    const limitResult = queueLimitSchema.safeParse(options.limit ?? 20)
    if (!limitResult.success) throw invalidStockArgument('--limit 必须是 1～200 的整数。')
    const limit = limitResult.data

    const ledger = await getLedgerReadiness(deps.request)
    if (!ledger.ready) throw new StockCommandError('LEDGER_NOT_READY', 'ledger', false)
    const queue = await getConfirmationQueue(deps.request, options.projectNo, options.status)
    const rows = queue.rows.slice(0, limit).map((row) => ({
      decisionId: row.decisionId,
      conflictType: row.conflictType,
      status: row.status,
      resolutionAction: row.resolutionAction,
    }))
    return {
      projectNo: options.projectNo,
      status: options.status ?? null,
      matched: queue.rowCount,
      shown: rows.length,
      truncated: queue.rowCount > rows.length,
      byStatus: {
        pending: queue.byStatus.pending ?? 0,
        confirmed: queue.byStatus.confirmed ?? 0,
        superseded: queue.byStatus.superseded ?? 0,
      },
      parked: queue.parkedCount,
      rows,
    }
  }, (data) => {
    const lines = [
      `确认队列    ${data.projectNo}`,
      `筛选状态    ${data.status ?? '全部'}`,
      `匹配 ${data.matched} 项，展示 ${data.shown} 项${data.truncated ? '，已截断' : ''}`,
      `待确认 ${data.byStatus.pending} 项，已确认 ${data.byStatus.confirmed} 项，已取代 ${data.byStatus.superseded} 项，人工暂挂 ${data.parked} 项`,
    ]
    if (data.rows.length > 0) lines.push('决策 ID  冲突类别  状态  处理动作')
    for (const row of data.rows) {
      lines.push(`${row.decisionId}  ${row.conflictType}  ${row.status}  ${row.resolutionAction || '—'}`)
    }
    return lines
  })
}
