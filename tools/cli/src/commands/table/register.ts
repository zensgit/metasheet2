import { InvalidArgumentError, type Command } from 'commander'
import {
  getRecord,
  listFields,
  listRecords,
  listSheets,
  performTableCommand,
  type TableCommandDeps,
} from '../../api/table.js'

export interface TableRegistrationDeps {
  request: TableCommandDeps['request']
  stdout: TableCommandDeps['stdout']
  stderr: TableCommandDeps['stderr']
  setExitCode: (code: number) => void
}

function oneId(value: string, previous?: string): string {
  if (previous !== undefined || value.startsWith('-')) {
    throw new InvalidArgumentError('请为每个选项指定一个标识。')
  }
  return value
}

function filters(value: string, previous: string[] = []): string[] {
  if (value.startsWith('-') || !value.includes('=')) {
    throw new InvalidArgumentError('筛选必须写成字段ID=值。')
  }
  return [...previous, value]
}

function outputDeps(command: Command, deps: TableRegistrationDeps): TableCommandDeps {
  const options = command.optsWithGlobals() as { json?: unknown, quiet?: unknown }
  return {
    request: deps.request,
    stdout: deps.stdout,
    stderr: deps.stderr,
    json: options.json === true,
    quiet: options.quiet === true,
  }
}

export function registerTableCommands(parent: Command, deps: TableRegistrationDeps): Command {
  parent.command('sheet').description('只读查看数据表。')
    .command('list')
    .description('列出当前身份可以读取的数据表。--base 只在本地筛选，不会改查询。')
    .option('--base <id>', '只显示这个空间下的表', oneId)
    .addHelpText('after', '\n示例\n  metasheet sheet list --base demo-base --json\n')
    .action(async (options: { base?: string }, command: Command) => {
      const exitCode = await performTableCommand('sheet list', outputDeps(command, deps), async () => (
        listSheets(deps.request, options.base)
      ), (data) => [
        `数据表    ${data.shown}`,
        ...(data.sheets.length === 0 ? ['没有可列出的数据表。'] : data.sheets.map((sheet) => (
          `${sheet.id}  ${sheet.baseId ?? '（无空间）'}  ${sheet.name}`
        ))),
      ])
      deps.setExitCode(exitCode)
    })

  parent.command('field').description('只读查看字段。')
    .command('list')
    .description('列出一张表的字段。只显示标识、名称、类型和顺序。')
    .requiredOption('--sheet <id>', '数据表 ID', oneId)
    .addHelpText('after', '\n示例\n  metasheet field list --sheet demo-sheet --json\n')
    .action(async (options: { sheet: string }, command: Command) => {
      const exitCode = await performTableCommand('field list', outputDeps(command, deps), async () => (
        listFields(deps.request, options.sheet)
      ), (data) => [
        `字段    ${data.fields.length}`,
        ...data.fields.map((field) => `${field.id}  ${field.type}  ${field.order}  ${field.name}`),
      ])
      deps.setExitCode(exitCode)
    })

  const record = parent.command('record').description('只读查看记录。')
  record.command('list')
    .description('按字段 ID 筛选并分页读取记录。筛选不能使用字段名称。')
    .requiredOption('--sheet <id>', '数据表 ID', oneId)
    .option('--limit <count>', '每页行数，1 到 100，默认 20', (value) => Number(value), 20)
    .option('--cursor <cursor>', '下一页游标', oneId)
    .option('--filter <pair>', '字段ID=值，可重复', filters, [])
    .addHelpText('after', '\n示例\n  metasheet record list --sheet demo-sheet --limit 20 --filter fld_status=pending --json\n')
    .action(async (options: { sheet: string, limit: number, cursor?: string, filter: string[] }, command: Command) => {
      const exitCode = await performTableCommand('record list', outputDeps(command, deps), async () => (
        listRecords(deps.request, {
          sheetId: options.sheet,
          limit: options.limit,
          cursor: options.cursor,
          filters: options.filter,
        })
      ), (data) => [
        `记录    ${data.shown}`,
        ...data.records.map((item) => `${item.id}  v${item.version}  ${item.locked ? '已锁定' : '未锁定'}`),
        ...(data.hasMore ? [`还有更多    ${data.nextCursor ?? ''}`] : []),
      ])
      deps.setExitCode(exitCode)
    })
  record.command('get')
    .description('读取一条记录。必须指定所属数据表。')
    .argument('<recordId>', '记录 ID', oneId)
    .requiredOption('--sheet <id>', '数据表 ID', oneId)
    .addHelpText('after', '\n示例\n  metasheet record get rec_001 --sheet demo-sheet --json\n')
    .action(async (recordId: string, options: { sheet: string }, command: Command) => {
      const exitCode = await performTableCommand('record get', outputDeps(command, deps), async () => (
        getRecord(deps.request, recordId, options.sheet)
      ), (data) => [
        `${data.record.id}  v${data.record.version}  ${data.record.locked ? '已锁定' : '未锁定'}`,
        ...Object.entries(data.record.data).map(([fieldId, value]) => `${fieldId}  ${JSON.stringify(value)}`),
      ])
      deps.setExitCode(exitCode)
    })
  return parent
}
