import { expect } from 'vitest'
import type { StockCommandDeps, StockRequest, StockResponse } from '../../src/api/stock.js'

export const READY_PATH = '/api/integration/stock-preparation/confirmation-decisions/readiness'
export const QUEUE_PATH = '/api/integration/stock-preparation/confirmation-decisions?projectNo=DEMO-01'
export const HANDOFF_PATH = '/api/integration/stock-preparation/handoff?projectNo=DEMO-01'
export const BATCHES_PATH = '/api/multitable/sheets/demo-sheet/stock-prep-handoffs'

export interface RecordedRequest {
  method: string
  path: string
}

type Route = StockResponse | Error | ((path: string) => StockResponse | Error)

export function response(data: unknown, status = 200): StockResponse {
  return { status, json: status === 200 ? { ok: true, data } : data }
}

export function readiness(ready = true): StockResponse {
  return response({
    ready,
    present: ready,
    mode: ready ? 'confirmation_decision_existing' : 'confirmation_decision_missing',
    missingFields: ready ? [] : ['status', 'resolutionAction'],
    evidence: { objectId: 'confirmation_decision', missingFieldCount: ready ? 0 : 2 },
  })
}

export function pendingQueue(): StockResponse {
  return response({
    ok: true,
    rowCount: 3,
    byStatus: { pending: 2, confirmed: 1 },
    parkedCount: 1,
    rows: [
      { decisionId: 'DEC-001', conflictType: 'missing_value', status: 'pending', resolutionAction: null },
      { decisionId: 'DEC-002', conflictType: 'duplicate_value', status: 'pending', resolutionAction: null },
      { decisionId: 'DEC-003', conflictType: 'missing_value', status: 'confirmed', resolutionAction: 'manual_hold' },
    ],
  })
}

export function filteredPendingQueue(): StockResponse {
  const all = pendingQueue().json as { data: { rows: Array<Record<string, unknown>> } }
  return response({
    ok: true,
    rowCount: 2,
    byStatus: { pending: 2 },
    parkedCount: 0,
    rows: all.data.rows.filter((row) => row.status === 'pending'),
  })
}

export function handoff(overrides: Record<string, unknown> = {}): StockResponse {
  return response({
    configured: true,
    projectNo: 'DEMO-01',
    stepCount: 3,
    stepIndex: 0,
    currentStepKey: 'prep_entry',
    terminal: false,
    completed: false,
    isCurrentHandler: true,
    ...overrides,
  })
}

export function unconfiguredHandoff(): StockResponse {
  return handoff({
    configured: false,
    stepCount: 0,
    stepIndex: null,
    currentStepKey: null,
    terminal: false,
    completed: false,
    isCurrentHandler: false,
  })
}

export interface CapturedResult {
  schemaVersion: number
  ok: boolean
  command: string
  data: {
    [key: string]: unknown
    rows: Array<Record<string, unknown>>
    handoff: Record<string, unknown>
  }
  error: {
    code: string
    stage: string
    message: string
    retryable: boolean
  }
}

export function harness(routes: Record<string, Route>) {
  const calls: RecordedRequest[] = []
  let stdout = ''
  let stderr = ''
  const request: StockRequest = async (method, path) => {
    calls.push({ method, path })
    const route = routes[path]
    if (!route) throw new Error(`unexpected request: ${method} ${path}`)
    const result = typeof route === 'function' ? route(path) : route
    if (result instanceof Error) throw result
    return result
  }
  const deps: StockCommandDeps = {
    request,
    stdout: { write: (chunk) => { stdout += chunk } },
    stderr: { write: (chunk) => { stderr += chunk } },
    json: true,
  }

  function assertReadOnly() {
    const sideEffects = calls.filter(({ method, path }) => (
      method !== 'GET' || /(?:ensure|advance|notif|confirm\/|write)/i.test(path)
    ))
    expect(sideEffects).toEqual([])
    for (const { method, path } of calls) {
      expect(method).toBe('GET')
      const [pathname, query = ''] = path.split('?')
      expect([...new URLSearchParams(query).keys()]).not.toEqual(expect.arrayContaining(['tenantId']))
      expect([...new URLSearchParams(query).keys()]).not.toEqual(expect.arrayContaining(['workspaceId']))
      const allowedPath = pathname === READY_PATH
        || pathname === '/api/integration/stock-preparation/confirmation-decisions'
        || pathname === '/api/integration/stock-preparation/handoff'
        || pathname === '/api/integration/stock-preparation/snapshot-batches'
        || /^\/api\/integration\/stock-preparation\/snapshot-batches\/[^/]+\/diff$/.test(pathname)
        || /^\/api\/multitable\/sheets\/[^/]+\/stock-prep-handoffs$/.test(pathname)
        || pathname === '/api/multitable/sheets'
        || pathname === '/api/multitable/fields'
        || pathname === '/api/multitable/records'
        || /^\/api\/multitable\/records\/[^/]+$/.test(pathname)
      expect(allowedPath).toBe(true)
      const names = [...new URLSearchParams(query).keys()]
      if (pathname === '/api/integration/stock-preparation/confirmation-decisions') {
        expect(names.sort()).toEqual(query.includes('status=') ? ['projectNo', 'status'] : ['projectNo'])
      } else if (pathname === '/api/integration/stock-preparation/handoff') {
        expect(names).toEqual(['projectNo'])
      } else if (pathname === '/api/integration/stock-preparation/snapshot-batches') {
        expect(names).toEqual(['projectId'])
      } else if (pathname.endsWith('/diff')) {
        expect(names).toEqual(['baseSnapshotBatchId'])
        expect(path).not.toContain('/diff/rows')
      } else if (pathname === '/api/multitable/fields') {
        expect(names).toEqual(['sheetId'])
      } else if (pathname === '/api/multitable/records') {
        expect(names[0]).toBe('sheetId')
        expect(names[1]).toBe('limit')
        expect(names.every((name) => name === 'sheetId' || name === 'limit' || name === 'cursor' || name.startsWith('filter.'))).toBe(true)
      } else if (pathname.startsWith('/api/multitable/records/')) {
        expect(names).toEqual(['sheetId'])
      } else {
        expect(query).toBe('')
      }
    }
  }

  return {
    calls,
    deps,
    assertReadOnly,
    stdout: () => stdout,
    stderr: () => stderr,
    json: () => JSON.parse(stdout) as CapturedResult,
  }
}

export async function invoke<Options>(
  h: ReturnType<typeof harness>,
  execute: (options: Options, deps: StockCommandDeps) => Promise<number>,
  options: Options,
): Promise<number> {
  const exitCode = await execute(options, h.deps)
  h.assertReadOnly()
  return exitCode
}

export function expectFailure(h: ReturnType<typeof harness>, command: string, code: string, stage: string) {
  const result = h.json()
  expect(Object.keys(result)).toEqual(['schemaVersion', 'ok', 'command', 'error'])
  expect(result).toMatchObject({ schemaVersion: 1, ok: false, command })
  expect(Object.keys(result.error)).toEqual(['code', 'stage', 'message', 'retryable'])
  expect(result.error).toMatchObject({ code, stage })
  expect(result.data).toBeUndefined()
}
