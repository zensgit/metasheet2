import { apiFetch } from '../../utils/api'
import type { ConvertTarget } from '../utils/field-retype-convert'
import { notifyMultitableBeforeSend } from './beforeSend'

export interface ConversionPreview {
  verdict: 'ok' | 'rejected'
  sourceType: 'string'
  targetType: ConvertTarget
  scannedRecordCount: number
  trash: { scanned: number; blocking: number }
  recordCap: number
  cells: { empty: number; converted: number; rejected: number }
  options: { new: number; final: number; limit: number; droppedValidationRuleCount: number }
  rejections: { reason: string; recordCount: number; recordIds: string[] }[]
  previewToken?: string
  confirm?: string
}

interface Revision {
  convertRevisionId: string
  sheetId: string
  fieldId: string
  recordCount: number
}

export interface ConversionResult extends Revision {
  sourceType: 'string'
  targetType: ConvertTarget
  cells: { rewritten: number; unchanged: number }
  options: { final: number; droppedValidationRuleCount: number }
  undo: { confirm: string }
}

interface UndoResult extends Revision {
  undoRevisionId: string
  restoredType: string
  cells: { restored: number; unchanged: number }
}

export class ConversionRefusal extends Error {
  readonly code: string
  readonly reason?: string

  constructor(code: string, reason?: string) {
    super(code)
    this.code = code
    this.reason = reason
  }
}

async function post<Result>(fieldId: string, action: 'preview' | 'execute' | 'undo', body: Record<string, string>): Promise<Result> {
  notifyMultitableBeforeSend()
  const response = await apiFetch(`/api/multitable/fields/${encodeURIComponent(fieldId)}/retype-${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // An expired preview also returns 401; it must not sign the user out.
    suppressUnauthorizedRedirect: true,
  })
  const payload = await response.json()
  if (response.status >= 400 && response.status < 500 && payload?.ok === false && payload.error?.code) {
    throw new ConversionRefusal(payload.error.code, payload.error.details?.reason)
  }
  if (!response.ok || payload?.ok !== true || !payload.data) throw new Error('Unconfirmed conversion response')
  return payload.data
}

export const previewConversion = (fieldId: string, targetType: ConvertTarget) =>
  post<ConversionPreview>(fieldId, 'preview', { targetType })
export const executeConversion = (fieldId: string, previewToken: string, confirm: string) =>
  post<ConversionResult>(fieldId, 'execute', { previewToken, confirm })
export const undoConversion = (fieldId: string, convertRevisionId: string, confirm: string) =>
  post<UndoResult>(fieldId, 'undo', { convertRevisionId, confirm })
