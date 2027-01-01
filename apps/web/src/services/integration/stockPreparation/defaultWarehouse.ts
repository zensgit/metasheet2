import { apiFetch } from '../../../utils/api'
import { buildQueryString, type IntegrationApiEnvelope, type IntegrationScope } from '../workbench'
import { clampErrorCode } from './projectSync'

export const STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT_CODE = 'STOCK_PREP_DEFAULT_WAREHOUSE_VERSION_CONFLICT'
export const STOCK_PREP_DEFAULT_WAREHOUSE_INVALID_CODE = 'STOCK_PREP_DEFAULT_WAREHOUSE_INVALID'

export interface StockPrepDefaultWarehouseSetting {
  warehouseCode: string | null
  version: number
  updatedAt: string | null
}

export interface StockPrepDefaultWarehouseSetResult {
  setting: StockPrepDefaultWarehouseSetting
  written: boolean
}

export interface StockPreparationDefaultWarehouseApi {
  get(): Promise<StockPrepDefaultWarehouseSetting>
  set(expectedVersion: number, warehouseCode: string): Promise<StockPrepDefaultWarehouseSetResult>
}

export class StockPreparationDefaultWarehouseCallError extends Error {
  status: number
  code: string | null

  constructor(status: number, code: string | null) {
    super(`stock-preparation default warehouse call failed (${status})`)
    this.name = 'StockPreparationDefaultWarehouseCallError'
    this.status = status
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function clampSetting(raw: unknown): StockPrepDefaultWarehouseSetting | null {
  if (!isRecord(raw)) return null
  if (raw.warehouseCode !== null && (typeof raw.warehouseCode !== 'string'
    || raw.warehouseCode.trim() !== raw.warehouseCode
    || Array.from(raw.warehouseCode).length > 64
    || /[\u0000-\u001f\u007f-\u009f]/u.test(raw.warehouseCode))) return null
  if (!Number.isSafeInteger(raw.version) || (raw.version as number) < 0) return null
  if (raw.updatedAt !== null && (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt)))) return null
  return {
    warehouseCode: raw.warehouseCode as string | null,
    version: raw.version as number,
    updatedAt: raw.updatedAt as string | null,
  }
}

function clampSetResult(raw: unknown): StockPrepDefaultWarehouseSetResult | null {
  if (!isRecord(raw) || typeof raw.written !== 'boolean') return null
  const setting = clampSetting(raw.setting)
  return setting ? { setting, written: raw.written } : null
}

async function readEnvelope<T>(response: Response | undefined, clamp: (raw: unknown) => T | null): Promise<T> {
  let payload: unknown = null
  try { payload = await response?.json() } catch { payload = null }
  const status = typeof response?.status === 'number' ? response.status : 0
  const envelope = isRecord(payload) ? payload as unknown as IntegrationApiEnvelope<unknown> : null
  if (!response?.ok || envelope?.ok === false) {
    throw new StockPreparationDefaultWarehouseCallError(status, clampErrorCode(envelope?.error?.code))
  }
  const data = envelope && envelope.ok === true ? clamp(envelope.data) : null
  if (!data) throw new StockPreparationDefaultWarehouseCallError(status, null)
  return data
}

const ROUTE = '/api/integration/stock-preparation/default-warehouse'

export function createStockPreparationDefaultWarehouseApi(scope: IntegrationScope): StockPreparationDefaultWarehouseApi {
  const query = buildQueryString({ tenantId: scope.tenantId, workspaceId: scope.workspaceId })
  // The save names the organization too, so a page left open across a switch is refused, not saved elsewhere.
  const url = `${ROUTE}${query ? `?${query}` : ''}`
  return {
    async get() {
      return readEnvelope(await apiFetch(url), clampSetting)
    },
    async set(expectedVersion, warehouseCode) {
      const response = await apiFetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedVersion, warehouseCode }),
      })
      return readEnvelope(response, clampSetResult)
    },
  }
}
