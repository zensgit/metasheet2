import { InvalidArgumentError, type Command } from 'commander'
import type { StockCommandDeps } from '../../api/stock.js'
import { executeStockHandoffList, executeStockHandoffStatus } from './handoff.js'
import { executeStockQueueList } from './queue.js'
import { executeStockSnapshotDiff, executeStockSnapshotList } from './snapshot.js'
import { executeStockStatus } from './status.js'

export interface StockRegistrationDeps extends StockCommandDeps {
  setExitCode: (code: number) => void
}

function snapshotIdOption(value: string, previous?: string): string {
  if (previous !== undefined || value.startsWith('-')) {
    throw new InvalidArgumentError('请为每个快照查询选项指定一个标识。')
  }
  return value
}

function outputDeps(command: Command, deps: StockRegistrationDeps): StockCommandDeps {
  const options = command.optsWithGlobals() as { json?: unknown; quiet?: unknown }
  return {
    request: deps.request,
    stdout: deps.stdout,
    stderr: deps.stderr,
    json: options.json === true,
    quiet: options.quiet === true,
  }
}

export function registerStockCommands(parent: Command, deps: StockRegistrationDeps): Command {
  const stock = parent.command('stock').description('只读查看备料确认队列和交接进度。')

  stock.command('status')
    .description('按台账、未筛选队列、项目交接的顺序查询项目综合状态。')
    .requiredOption('--project-no <no>', '业务项目号，例如 DEMO-01')
    .addHelpText('after', '\n示例\n  metasheet stock status --project-no DEMO-01 --json\n')
    .action(async (options: { projectNo: string }, command: Command) => {
      const exitCode = await executeStockStatus(options, outputDeps(command, deps))
      deps.setExitCode(exitCode)
    })

  const queue = stock.command('queue').description('只读查看确认队列。')
  queue.command('list')
    .description('先核查台账，再读取队列；--limit 仅限制展示行数。')
    .requiredOption('--project-no <no>', '业务项目号，例如 DEMO-01')
    .option('--status <status>', '筛选 pending、confirmed 或 superseded')
    .option('--limit <count>', '展示行数，1～200，默认 20', (value) => Number(value), 20)
    .addHelpText('after', '\n示例\n  metasheet stock queue list --project-no DEMO-01 --status pending --limit 20 --json\n')
    .action(async (options: { projectNo: string; status?: string; limit: number }, command: Command) => {
      const exitCode = await executeStockQueueList(options, outputDeps(command, deps))
      deps.setExitCode(exitCode)
    })

  const handoff = stock.command('handoff').description('只读查看项目交接和行交接批次。')
  handoff.command('status')
    .description('只查询项目交接，不核查确认台账。')
    .requiredOption('--project-no <no>', '业务项目号，例如 DEMO-01')
    .addHelpText('after', '\n示例\n  metasheet stock handoff status --project-no DEMO-01 --json\n')
    .action(async (options: { projectNo: string }, command: Command) => {
      const exitCode = await executeStockHandoffStatus(options, outputDeps(command, deps))
      deps.setExitCode(exitCode)
    })

  const snapshot = stock.command('snapshot').description('只读查看 BOM 快照批次。指定基线后才比较，零计数不是对账结论。')
  snapshot.command('list')
    .description('按业务项目 ID 列出快照批次。空列表只表示没有可列出的批次。')
    .requiredOption('--project-id <id>', '业务项目 ID，不是项目号', snapshotIdOption)
    .addHelpText('after', '\n示例\n  metasheet stock snapshot list --project-id demo-project --json\n')
    .action(async (options: { projectId: string }, command: Command) => {
      const exitCode = await executeStockSnapshotList(options, outputDeps(command, deps))
      deps.setExitCode(exitCode)
    })
  snapshot.command('diff')
    .description('比较当前批次和显式指定的基线。基线必须不同，且不读取逐行差异。')
    .argument('<batchId>', '当前批次 ID', snapshotIdOption)
    .requiredOption('--base <baseId>', '基线批次 ID，必须与当前批次不同', snapshotIdOption)
    .addHelpText('after', '\n示例\n  metasheet stock snapshot diff batch-002 --base batch-001 --json\n')
    .action(async (batchId: string, options: { base: string }, command: Command) => {
      const exitCode = await executeStockSnapshotDiff(
        { batchId, baseId: options.base },
        outputDeps(command, deps),
      )
      deps.setExitCode(exitCode)
    })

  handoff.command('list')
    .description('只列出当前会话可见的交接批次，不读取批次详情。')
    .requiredOption('--sheet <sheetId>', '多维表 ID')
    .addHelpText('after', '\n示例\n  metasheet stock handoff list --sheet demo-sheet --json\n')
    .action(async (options: { sheet: string }, command: Command) => {
      const exitCode = await executeStockHandoffList({ sheetId: options.sheet }, outputDeps(command, deps))
      deps.setExitCode(exitCode)
    })

  return stock
}
