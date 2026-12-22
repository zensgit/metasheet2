import type { IntegrationScope } from '../workbench'
import { readPrivatePage } from './privateRead'

export interface DeferredSummary {
  openCount: number
  deferredCount: number
}

function unavailable(): never {
  throw new Error('Deferred summary unavailable')
}

function pair(value: unknown, first: string, second: string): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 2 && Object.prototype.hasOwnProperty.call(value, first)
    && Object.prototype.hasOwnProperty.call(value, second)
}

async function parseSummary(response: Response): Promise<DeferredSummary> {
  if (!response.ok) return unavailable()
  const body: unknown = await response.json()
  if (!pair(body, 'ok', 'data') || body.ok !== true || !pair(body.data, 'openCount', 'deferredCount')) return unavailable()
  const { openCount, deferredCount } = body.data
  if (typeof openCount !== 'number' || !Number.isSafeInteger(openCount) || openCount < 0 || openCount > 5000
    || typeof deferredCount !== 'number' || !Number.isSafeInteger(deferredCount)
    || deferredCount < 0 || deferredCount > openCount) return unavailable()
  return { openCount, deferredCount }
}

/** Only on explicit request. This read never opens a hold page or earns a review receipt. */
export async function readDeferredSummary(scope: IntegrationScope, projectNo: string): Promise<DeferredSummary> {
  const tenantId = scope.tenantId
  if (typeof tenantId !== 'string' || !tenantId || tenantId !== tenantId.trim()
    || typeof projectNo !== 'string' || !projectNo || projectNo !== projectNo.trim()
    || projectNo === '.' || projectNo === '..') return unavailable()
  const path = `/api/integration/stock-preparation/projects/${encodeURIComponent(projectNo)}/refresh/deferred-summary`
  try {
    return await readPrivatePage(`${path}?${new URLSearchParams({ tenantId })}`, parseSummary,
      'Deferred summary unavailable', () => scope.tenantId === tenantId)
  } catch {
    return unavailable()
  }
}
