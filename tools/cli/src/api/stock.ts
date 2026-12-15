import { ExitCode, exitCodeForCliError, type CliErrorCode } from '../core/errors.js'
import { writeJson, writeLine, type CliWriter } from '../core/output.js'
import {
  handoffBatchListResponseSchema,
  projectHandoffResponseSchema,
  projectNoSchema,
  queueResponseSchema,
  queueStatusSchema,
  readinessResponseSchema,
  sheetIdSchema,
  snapshotDiffResponseSchema,
  snapshotHandleSchema,
  snapshotListResponseSchema,
  type ConfirmationQueue,
  type HandoffBatchList,
  type LedgerReadiness,
  type ProjectHandoff,
  type QueueStatus,
  type SnapshotDiff,
  type SnapshotList,
} from './schemas.js'
import type { z } from 'zod'

export const STOCK_PREPARATION_PATH = '/api/integration/stock-preparation'
export const READINESS_PATH = `${STOCK_PREPARATION_PATH}/confirmation-decisions/readiness`
export const CONFIRMATION_QUEUE_PATH = `${STOCK_PREPARATION_PATH}/confirmation-decisions`
export const PROJECT_HANDOFF_PATH = `${STOCK_PREPARATION_PATH}/handoff`

export interface StockResponse {
  status: number
  json: unknown
}

export type StockRequest = (method: string, path: string) => Promise<StockResponse>
export type StockStage = 'ledger' | 'queue' | 'handoff' | 'handoff-list' | 'snapshot-list' | 'snapshot-diff' | 'input' | 'command'
export type StockCommandName = 'stock status' | 'stock queue list' | 'stock handoff status' | 'stock handoff list' | 'stock snapshot list' | 'stock snapshot diff'

export interface StockCommandDeps {
  request: StockRequest
  stdout: CliWriter
  stderr: CliWriter
  json?: boolean
  quiet?: boolean
}

const stageLabels: Record<StockStage, string> = {
  ledger: '确认台账',
  queue: '确认队列',
  handoff: '项目交接',
  'handoff-list': '交接批次',
  'snapshot-list': '快照批次',
  'snapshot-diff': '快照比较',
  input: '命令参数',
  command: '命令',
}

function fixedMessage(code: CliErrorCode, stage: StockStage): string {
  const label = stageLabels[stage]
  switch (code) {
    case 'INVALID_RESPONSE': return `${label}返回的数据不符合约定。`
    case 'INVALID_ARGUMENT': return '查询参数不符合约定。'
    case 'AUTH_REQUIRED': return '当前会话已失效，请重新登录。'
    case 'FORBIDDEN': return `当前会话无权查询${label}。`
    case 'NOT_FOUND': return `${label}不存在或当前会话不可见。`
    case 'LEDGER_NOT_READY':
      return stage === 'queue' ? '确认台账在读取期间不可用，请重新核查。' : '备料确认台账尚未就绪。'
    case 'LIST_LIMIT_EXCEEDED': return '确认队列超过服务端读取上限，未返回部分结果。'
    case 'BATCH_INCOMPLETE': return '快照批次不完整，或基线不属于同一项目。不能据此下结论。'
    case 'TIMEOUT': return `${label}查询超时。`
    case 'RATE_LIMITED': return '请求过于频繁，请稍后重试。'
    case 'SERVICE_UNAVAILABLE': return `${label}服务暂不可用。`
    default: return '命令没有完成。'
  }
}

export class StockCommandError extends Error {
  readonly exitCode: ExitCode

  constructor(
    readonly code: CliErrorCode,
    readonly stage: StockStage,
    readonly retryable: boolean,
    message?: string,
  ) {
    super(message ?? fixedMessage(code, stage))
    this.name = 'StockCommandError'
    this.exitCode = exitCodeForCliError(code)
  }
}

function invalidResponse(stage: StockStage): StockCommandError {
  return new StockCommandError('INVALID_RESPONSE', stage, false)
}

export function invalidStockArgument(message: string): StockCommandError {
  return new StockCommandError('INVALID_ARGUMENT', 'input', false, message)
}

export function assertValidProjectNo(projectNo: string): void {
  if (!projectNoSchema.safeParse(projectNo).success) {
    throw invalidStockArgument('项目号须为 1～80 位，以字母或数字开头，仅含字母、数字、.、_、-、/。')
  }
}

export function assertValidQueueStatus(status: string | undefined): asserts status is QueueStatus | undefined {
  if (status !== undefined && !queueStatusSchema.safeParse(status).success) {
    throw invalidStockArgument('--status 仅允许 pending、confirmed 或 superseded。')
  }
}

function assertValidSheetId(sheetId: string): void {
  if (!sheetIdSchema.safeParse(sheetId).success) {
    throw invalidStockArgument('表 ID 必须是非空的单个路径段，且不能是 . 或 ..。')
  }
}

function errorForHttpStatus(status: number, stage: StockStage): StockCommandError {
  if (status === 400 || status === 422) {
    return new StockCommandError('INVALID_ARGUMENT', stage, false, '服务拒绝了查询参数，请核查后重试。')
  }
  if (status === 401) return new StockCommandError('AUTH_REQUIRED', stage, false)
  if (status === 403) return new StockCommandError('FORBIDDEN', stage, false)
  if (status === 404) return new StockCommandError('NOT_FOUND', stage, false)
  if (status === 409) {
    return new StockCommandError(
      stage === 'snapshot-list' || stage === 'snapshot-diff' ? 'BATCH_INCOMPLETE' : 'LEDGER_NOT_READY',
      stage,
      false,
    )
  }
  if (status === 413) return new StockCommandError('LIST_LIMIT_EXCEEDED', stage, false)
  if (status === 429) return new StockCommandError('RATE_LIMITED', stage, true)
  if (status >= 500) return new StockCommandError('SERVICE_UNAVAILABLE', stage, true)
  return invalidResponse(stage)
}

function thrownRequestError(error: unknown, stage: StockStage): StockCommandError {
  if (error instanceof StockCommandError) return error
  if (error && typeof error === 'object') {
    const candidate = error as { name?: unknown; code?: unknown; status?: unknown }
    if (candidate.name === 'TimeoutError' || candidate.name === 'AbortError' || candidate.code === 'ETIMEDOUT') {
      return new StockCommandError('TIMEOUT', stage, true)
    }
    if (typeof candidate.status === 'number') return errorForHttpStatus(candidate.status, stage)
  }
  return new StockCommandError('SERVICE_UNAVAILABLE', stage, true)
}

async function requestOnce(request: StockRequest, path: string, stage: StockStage): Promise<unknown> {
  let response: StockResponse
  try {
    response = await request('GET', path)
  } catch (error) {
    throw thrownRequestError(error, stage)
  }
  if (!response || typeof response.status !== 'number') throw invalidResponse(stage)
  if (response.status !== 200) throw errorForHttpStatus(response.status, stage)
  return response.json
}

function parseResponse<T>(schema: z.ZodType<T>, value: unknown, stage: StockStage): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw invalidResponse(stage)
  return parsed.data
}

export async function getLedgerReadiness(request: StockRequest): Promise<LedgerReadiness> {
  const json = await requestOnce(request, READINESS_PATH, 'ledger')
  return parseResponse(readinessResponseSchema, json, 'ledger').data
}

export async function getConfirmationQueue(
  request: StockRequest,
  projectNo: string,
  status?: QueueStatus,
): Promise<ConfirmationQueue> {
  assertValidProjectNo(projectNo)
  assertValidQueueStatus(status)
  const query = new URLSearchParams()
  query.set('projectNo', projectNo)
  if (status !== undefined) query.set('status', status)
  const json = await requestOnce(request, `${CONFIRMATION_QUEUE_PATH}?${query.toString()}`, 'queue')
  return parseResponse(queueResponseSchema, json, 'queue').data
}

export async function getProjectHandoff(request: StockRequest, projectNo: string): Promise<ProjectHandoff> {
  assertValidProjectNo(projectNo)
  const query = new URLSearchParams({ projectNo })
  const json = await requestOnce(request, `${PROJECT_HANDOFF_PATH}?${query.toString()}`, 'handoff')
  return parseResponse(projectHandoffResponseSchema, json, 'handoff').data
}

export function assertSnapshotHandle(value: string, label: string): void {
  if (!snapshotHandleSchema.safeParse(value).success) {
    throw invalidStockArgument(`${label}必须是非空标识，且不能包含路径、问号或控制字符。`)
  }
}

export async function getSnapshotBatchList(request: StockRequest, projectId: string): Promise<SnapshotList> {
  assertSnapshotHandle(projectId, '项目 ID')
  const query = new URLSearchParams()
  query.set('projectId', projectId)
  const json = await requestOnce(request, `${STOCK_PREPARATION_PATH}/snapshot-batches?${query.toString()}`, 'snapshot-list')
  const data = parseResponse(snapshotListResponseSchema, json, 'snapshot-list').data
  if (data.projectId !== projectId) throw invalidResponse('snapshot-list')
  return data
}

export async function getSnapshotDiff(request: StockRequest, batchId: string, baseId: string): Promise<SnapshotDiff> {
  assertSnapshotHandle(batchId, '当前批次')
  assertSnapshotHandle(baseId, '基线批次')
  if (batchId === baseId) throw invalidStockArgument('基线批次必须与当前批次不同。')
  const query = new URLSearchParams()
  query.set('baseSnapshotBatchId', baseId)
  const path = `${STOCK_PREPARATION_PATH}/snapshot-batches/${encodeURIComponent(batchId)}/diff?${query.toString()}`
  const json = await requestOnce(request, path, 'snapshot-diff')
  const data = parseResponse(snapshotDiffResponseSchema, json, 'snapshot-diff').data
  if (data.snapshotBatchId !== batchId || data.baseSnapshotBatchId !== baseId) {
    throw invalidResponse('snapshot-diff')
  }
  return data
}

export async function getHandoffBatchList(request: StockRequest, sheetId: string): Promise<HandoffBatchList> {
  assertValidSheetId(sheetId)
  const path = `/api/multitable/sheets/${encodeURIComponent(sheetId)}/stock-prep-handoffs`
  const json = await requestOnce(request, path, 'handoff-list')
  return parseResponse(handoffBatchListResponseSchema, json, 'handoff-list').data
}

function normalizeCommandError(error: unknown): StockCommandError {
  if (error instanceof StockCommandError) return error
  return invalidResponse('command')
}

export async function performStockCommand<T>(
  command: StockCommandName,
  deps: StockCommandDeps,
  operation: () => Promise<T>,
  textLines: (data: T) => readonly string[],
): Promise<ExitCode> {
  try {
    const data = await operation()
    if (deps.json) {
      writeJson(deps.stdout, { schemaVersion: 1, ok: true, command, data })
    } else {
      for (const line of textLines(data)) writeLine(deps.stdout, line)
    }
    return ExitCode.ok
  } catch (error) {
    const failure = normalizeCommandError(error)
    if (deps.json) {
      writeJson(deps.stdout, {
        schemaVersion: 1,
        ok: false,
        command,
        error: {
          code: failure.code,
          stage: failure.stage,
          message: failure.message,
          retryable: failure.retryable,
        },
      })
    } else {
      writeLine(deps.stderr, failure.message)
    }
    return failure.exitCode
  }
}
