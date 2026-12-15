import {
  assertValidProjectNo,
  getConfirmationQueue,
  getLedgerReadiness,
  getProjectHandoff,
  performStockCommand,
  StockCommandError,
  type StockCommandDeps,
} from '../../api/stock.js'
import { handoffProgressLines, projectHandoffView } from './handoff.js'

export interface StockStatusOptions {
  projectNo: string
}

export async function executeStockStatus(
  options: StockStatusOptions,
  deps: StockCommandDeps,
): Promise<number> {
  return performStockCommand('stock status', deps, async () => {
    assertValidProjectNo(options.projectNo)
    const ledger = await getLedgerReadiness(deps.request)
    if (!ledger.ready) throw new StockCommandError('LEDGER_NOT_READY', 'ledger', false)

    const queue = await getConfirmationQueue(deps.request, options.projectNo)
    const handoff = projectHandoffView(await getProjectHandoff(deps.request, options.projectNo))
    return {
      ledger: { ready: ledger.ready, missingFieldCount: ledger.evidence.missingFieldCount },
      pending: queue.byStatus.pending ?? 0,
      parked: queue.parkedCount,
      handoff,
    }
  }, (data) => {
    const lines = [
      `生产备料    ${options.projectNo}`,
      '',
      '确认台账    已就绪',
      `待确认      ${data.pending} 项`,
      `人工暂挂    ${data.parked} 项（已确认后暂挂）`,
      ...handoffProgressLines(data.handoff),
    ]
    if (data.pending > 0 && !deps.quiet) {
      lines.push(
        '',
        '查看待确认项',
        `metasheet stock queue list --project-no ${options.projectNo} --status pending`,
      )
    }
    return lines
  })
}
