import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { exitCodeForCliError, exitCodeForHttp, type CliErrorCode, type ExitCode } from './errors.js'

interface ErrorOptions {
  retryAfter?: number
  checks?: Record<string, string>
  exitCode?: ExitCode
}

export class CliError extends Error {
  readonly exitCode: ExitCode
  readonly retryAfter?: number
  readonly checks?: Record<string, string>

  constructor(
    readonly code: CliErrorCode,
    readonly stage: string,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(message)
    this.exitCode = options.exitCode ?? exitCodeForCliError(code)
    this.retryAfter = options.retryAfter
    this.checks = options.checks
  }
}

interface HttpResult {
  status: number
  json: unknown
}

interface Sdk {
  createClient(options: { baseUrl: string, getToken: () => string, fetch: typeof fetch }): {
    request(method: string, path: string, body?: unknown): Promise<HttpResult>
  }
}

function sdkEntry(): string {
  const client = '@metasheet/sdk/client'
  try {
    return createRequire(import.meta.url).resolve(client)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error
    // A filtered CLI install has no SDK link. Use the workspace package's own export.
    const manifest = new URL('../../../../packages/openapi/dist-sdk/package.json', import.meta.url)
    return createRequire(manifest).resolve(client)
  }
}

function responseData({ status, json }: HttpResult, stage: string, isSwitch: boolean): unknown {
  if (status >= 200 && status < 300) return json
  const body = json && typeof json === 'object' ? json as Record<string, unknown> : {}
  if (status === 401 || (status === 409 && isSwitch && body.code === 'authentication_changed')) {
    throw new CliError('AUTH_REQUIRED', stage, '请检查登录信息并重新登录。')
  }
  if (status === 403) throw new CliError('FORBIDDEN', stage, '当前会话无权执行此操作。')
  if (status === 429) {
    const retry = body.retryAfter
    const retryAfter = typeof retry === 'number' && Number.isSafeInteger(retry) && retry >= 0 ? retry : undefined
    throw new CliError('RATE_LIMITED', stage, '请求过于频繁，请稍后再试。', { retryAfter })
  }
  if (status >= 500) throw new CliError('SERVICE_UNAVAILABLE', stage, '服务暂时不可用。')
  if (status === 404) throw new CliError('NOT_FOUND', stage, '找不到请求的资源。')
  if (status === 400 || status === 422) throw new CliError('INVALID_ARGUMENT', stage, '请检查请求参数。')
  throw new CliError('INVALID_RESPONSE', stage, '服务返回了意外的状态。', { exitCode: exitCodeForHttp(status) })
}

export class Transport {
  private deadline?: number

  constructor(
    private readonly baseUrl: string,
    private readonly timeout: number,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  login(identifier: string, password: string): Promise<unknown> {
    return this.send('login', false, async (send) => {
      const response = await send(`${this.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: identifier.trim(), password }),
      })
      return { status: response.status, json: await response.json().catch(() => ({})) }
    })
  }

  async request(token: string, method: 'GET' | 'POST', path: string, stage: string, body?: unknown): Promise<unknown> {
    const isSwitch = method === 'POST' && path === '/api/auth/session-org'
    const isRead = method === 'GET' && (path === '/api/auth/me' || path === '/api/auth/session-orgs')
    if (!isRead && !isSwitch) throw new CliError('INVALID_ARGUMENT', stage, '不支持此请求。')
    const { createClient }: Sdk = await import(pathToFileURL(sdkEntry()).href)
    return this.send(stage, isSwitch, (send) => {
      const client = createClient({ baseUrl: this.baseUrl, getToken: () => token, fetch: send })
      return client.request(method, path, body)
    })
  }

  async get(token: string, path: string, stage = 'ledger'): Promise<HttpResult> {
    if (!isStockRead(path)) throw new CliError('INVALID_ARGUMENT', stage, '不支持此请求。')
    const { createClient }: Sdk = await import(pathToFileURL(sdkEntry()).href)
    return await this.send(stage, false, (send) => {
      const client = createClient({ baseUrl: this.baseUrl, getToken: () => token, fetch: send })
      return client.request('GET', path)
    }, true) as HttpResult
  }

  private async send(
    stage: string,
    isSwitch: boolean,
    operation: (send: typeof fetch) => Promise<HttpResult>,
    passStatus = false,
  ) {
    // One budget covers the entire chain, including response bodies parsed by the SDK.
    this.deadline ??= performance.now() + this.timeout
    const remaining = this.deadline - performance.now()
    const timeout = new CliError('TIMEOUT', stage, '请求超时，请稍后再试。')
    if (remaining <= 0) throw timeout
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), remaining)
    try {
      const result = await operation((input, init) => this.fetchImpl(input, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      }))
      if (controller.signal.aborted || performance.now() >= this.deadline) throw timeout
      if (passStatus) return result
      return responseData(result, stage, isSwitch)
    } catch (error) {
      if (controller.signal.aborted) throw timeout
      if (error instanceof CliError) throw error
      throw new CliError('SERVICE_UNAVAILABLE', stage, '无法连接服务，请稍后再试。')
    } finally {
      clearTimeout(timer)
    }
  }
}

const stockReads = [
  /^\/api\/integration\/stock-preparation\/confirmation-decisions\/readiness$/,
  /^\/api\/integration\/stock-preparation\/confirmation-decisions\?projectNo=[^&]+(?:&status=(?:pending|confirmed|superseded))?$/,
  /^\/api\/integration\/stock-preparation\/handoff\?projectNo=[^&]+$/,
  /^\/api\/multitable\/sheets\/[^/?]+\/stock-prep-handoffs$/,
  /^\/api\/integration\/stock-preparation\/snapshot-batches\?projectId=[^&]+$/,
  /^\/api\/integration\/stock-preparation\/snapshot-batches\/[^/?]+\/diff\?baseSnapshotBatchId=[^&]+$/,
  /^\/api\/multitable\/sheets$/,
  /^\/api\/multitable\/fields\?sheetId=[^&]+$/,
  /^\/api\/multitable\/records\?sheetId=[^&]+&limit=\d+(?:&cursor=[^&]+)?(?:&filter\.[^&=]+=[^&]*)*$/,
  /^\/api\/multitable\/records\/[^/?]+\?sheetId=[^&]+$/,
]

function isStockRead(path: string): boolean {
  const names = [...new URLSearchParams(path.split('?')[1] ?? '').keys()]
  if (names.some((name) => name === 'tenantId' || name === 'workspaceId' || name === 'x-tenant-id')) return false
  return stockReads.some((pattern) => pattern.test(path))
}
