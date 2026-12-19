import { z } from 'zod'
import { ExitCode, type CliErrorCode, type ExitCode as ExitCodeValue } from '../core/errors.js'
import { writeJson, writeLine, type CliWriter } from '../core/output.js'
import { CliError } from '../core/transport.js'
import type { StockRequest } from './stock.js'

const text = z.string().min(1)
const nullableText = text.nullable()
const jsonObject = z.custom<Record<string, unknown>>((value) => (
  !!value && typeof value === 'object' && !Array.isArray(value)
))

const sheetSchema = z.object({
  id: text,
  baseId: nullableText,
  name: text,
  description: z.string().nullable().optional(),
})
const fieldSchema = z.object({
  id: text,
  name: text,
  type: text,
  order: z.number().int().nonnegative(),
  options: z.array(z.object({ value: z.string() }).passthrough()).optional(),
})
const recordSchema = z.object({
  id: text,
  version: z.number().int().nonnegative(),
  locked: z.boolean().optional(),
  data: jsonObject,
})

const sheetListSchema = z.object({
  ok: z.literal(true),
  data: z.object({ sheets: z.array(sheetSchema) }),
})
const fieldListSchema = z.object({
  ok: z.literal(true),
  data: z.object({ fields: z.array(fieldSchema) }),
})
const recordListSchema = z.object({
  ok: z.literal(true),
  data: z.object({
    records: z.array(recordSchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  }),
})
const recordSchemaResponse = z.object({
  ok: z.literal(true),
  data: z.object({ record: recordSchema }),
})

export interface TableCommandDeps {
  request: StockRequest
  stdout: CliWriter
  stderr: CliWriter
  json: boolean
  quiet: boolean
}

export class TableCommandError extends CliError {
  constructor(code: CliErrorCode, stage: string, retryable = false, message?: string, exitCode?: ExitCodeValue) {
    super(code, stage, message ?? tableMessage(code), { exitCode })
    this.retryable = retryable
  }

  readonly retryable: boolean
}

function tableMessage(code: CliErrorCode): string {
  switch (code) {
    case 'INVALID_ARGUMENT': return '命令参数无效。'
    case 'AUTH_REQUIRED': return '当前会话已失效，请重新登录。'
    case 'FORBIDDEN': return '当前会话无权读取这张表。'
    case 'NOT_FOUND': return '没有找到指定的表或记录。'
    case 'INVALID_RESPONSE': return '返回的数据不符合约定。'
    case 'SERVICE_UNAVAILABLE': return '服务暂不可用，请稍后再试。'
    default: return '命令没有完成。'
  }
}

function invalidArgument(message: string): TableCommandError {
  return new TableCommandError('INVALID_ARGUMENT', 'input', false, message)
}

export function assertTableId(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw invalidArgument(`${label}必须是字段或资源标识，不能是名称、选项或路径。`)
  }
}

function assertCursor(value: string): void {
  if (value.startsWith('-') || value.length < 1 || value.length > 2000 || /[\u0000-\u001F\u007F&]/.test(value)) {
    throw invalidArgument('分页游标无效。')
  }
}

function parseFilter(pair: string): { fieldId: string, value: string } {
  const eq = pair.indexOf('=')
  if (eq <= 0) throw invalidArgument('筛选必须写成字段ID=值，不能使用字段名称。')
  const fieldId = pair.slice(0, eq)
  const value = pair.slice(eq + 1)
  if (!/^fld_[A-Za-z0-9_-]+$/.test(fieldId)) {
    throw invalidArgument('筛选必须使用 fld_ 开头的字段 ID，不能使用字段名称。')
  }
  if (/[\u0000-\u001F\u007F]/.test(value)) throw invalidArgument('筛选值包含控制字符。')
  return { fieldId, value }
}

function fromStatus(status: number, stage: string): TableCommandError {
  if (status === 400 || status === 422) return new TableCommandError('INVALID_ARGUMENT', stage, false, '服务端拒绝了这个查询。')
  if (status === 401) return new TableCommandError('AUTH_REQUIRED', stage)
  if (status === 403) return new TableCommandError('FORBIDDEN', stage)
  if (status === 404) return new TableCommandError('NOT_FOUND', stage)
  if (status === 409 || status === 413) {
    return new TableCommandError('INVALID_ARGUMENT', stage, false, '当前状态不允许完成这次读取。', ExitCode.conflict)
  }
  if (status === 429 || status >= 500) return new TableCommandError('SERVICE_UNAVAILABLE', stage, true)
  return new TableCommandError('INVALID_RESPONSE', stage)
}

async function readJson(request: StockRequest, path: string, stage: string): Promise<unknown> {
  let response: { status: number, json: unknown }
  try {
    response = await request('GET', path)
  } catch (error) {
    if (error instanceof TableCommandError) throw error
    if (error instanceof CliError) {
      throw new TableCommandError(error.code, stage, error.exitCode === ExitCode.unavailable, error.message, error.exitCode)
    }
    throw new TableCommandError('SERVICE_UNAVAILABLE', stage, true)
  }
  if (response.status !== 200) throw fromStatus(response.status, stage)
  return response.json
}

export async function listSheets(request: StockRequest, baseId?: string) {
  if (baseId !== undefined) assertTableId(baseId, '空间 ID')
  const json = await readJson(request, '/api/multitable/sheets', 'sheet-list')
  const parsed = sheetListSchema.safeParse(json)
  if (!parsed.success) throw new TableCommandError('INVALID_RESPONSE', 'sheet-list')
  const sheets = parsed.data.data.sheets
    .filter((sheet) => baseId === undefined || sheet.baseId === baseId)
    .map((sheet) => ({ id: sheet.id, baseId: sheet.baseId, name: sheet.name }))
  return { sheets, shown: sheets.length }
}

export async function listFields(request: StockRequest, sheetId: string) {
  assertTableId(sheetId, '数据表')
  const query = new URLSearchParams({ sheetId })
  const json = await readJson(request, `/api/multitable/fields?${query.toString()}`, 'field-list')
  const parsed = fieldListSchema.safeParse(json)
  if (!parsed.success) throw new TableCommandError('INVALID_RESPONSE', 'field-list')
  return {
    sheetId,
    fields: parsed.data.data.fields.map((field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
      order: field.order,
      ...(field.options ? { options: field.options.map((option) => option.value) } : {}),
    })),
  }
}

export async function listRecords(
  request: StockRequest,
  options: { sheetId: string, limit: number, cursor?: string, filters: string[] },
) {
  assertTableId(options.sheetId, '数据表')
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw invalidArgument('展示行数必须是 1 到 100 的整数。')
  }
  if (options.cursor !== undefined) assertCursor(options.cursor)
  const parsedFilters = options.filters.map(parseFilter)
  const seenFields = new Set<string>()
  for (const filter of parsedFilters) {
    if (seenFields.has(filter.fieldId)) throw invalidArgument('同一字段不能重复筛选。')
    seenFields.add(filter.fieldId)
  }
  const query = new URLSearchParams()
  query.set('sheetId', options.sheetId)
  query.set('limit', String(options.limit))
  if (options.cursor) query.set('cursor', options.cursor)
  for (const filter of parsedFilters) query.append(`filter.${filter.fieldId}`, filter.value)
  const json = await readJson(request, `/api/multitable/records?${query.toString()}`, 'record-list')
  const parsed = recordListSchema.safeParse(json)
  if (!parsed.success) throw new TableCommandError('INVALID_RESPONSE', 'record-list')
  const records = parsed.data.data.records.map(projectRecord)
  return {
    sheetId: options.sheetId,
    records,
    shown: records.length,
    hasMore: parsed.data.data.hasMore,
    nextCursor: parsed.data.data.nextCursor,
  }
}

export async function getRecord(request: StockRequest, recordId: string, sheetId: string) {
  assertTableId(recordId, '记录')
  assertTableId(sheetId, '数据表')
  const query = new URLSearchParams({ sheetId })
  const path = `/api/multitable/records/${encodeURIComponent(recordId)}?${query.toString()}`
  const json = await readJson(request, path, 'record-get')
  const parsed = recordSchemaResponse.safeParse(json)
  if (!parsed.success || parsed.data.data.record.id !== recordId) {
    throw new TableCommandError('INVALID_RESPONSE', 'record-get')
  }
  return { sheetId, record: projectRecord(parsed.data.data.record) }
}

function projectRecord(record: z.infer<typeof recordSchema>) {
  return {
    id: record.id,
    version: record.version,
    locked: record.locked === true,
    data: record.data,
  }
}

export async function performTableCommand<T>(
  command: string,
  deps: TableCommandDeps,
  operation: () => Promise<T>,
  lines: (data: T) => readonly string[],
): Promise<ExitCodeValue> {
  try {
    const data = await operation()
    if (deps.json) writeJson(deps.stdout, { schemaVersion: 1, ok: true, command, data })
    else for (const line of lines(data)) writeLine(deps.stdout, line)
    return ExitCode.ok
  } catch (error) {
    const failure = error instanceof TableCommandError
      ? error
      : new TableCommandError('INVALID_RESPONSE', 'command')
    if (deps.json) {
      writeJson(deps.stdout, {
        schemaVersion: 1,
        ok: false,
        command,
        error: { code: failure.code, stage: failure.stage, message: failure.message, retryable: failure.retryable },
      })
    } else if (!deps.quiet) {
      writeLine(deps.stderr, failure.message)
    }
    return failure.exitCode
  }
}
