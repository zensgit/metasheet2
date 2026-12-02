/**
 * Display mapping for the W3-2A purchase and expense previews.
 * Echoes authoritative sample strings. Does not multiply, sum, or invent a currency.
 */
import { apiGet } from '../utils/api'

export const DEFAULT_CATALOG_AMOUNT_EXAMPLE_PATH = '/api/approvals/default-catalog/amount-examples'

const DECIMAL = /^(0|[1-9]\d*)(\.\d+)?$/
const UNIT_CODE = /^[A-Z]{3}$/
const CONTRACT = 'w3-2a-v1'

export interface CatalogPreviewCopy {
  formTitle: (builtinKey: string) => string | null
  effect: (effect: string) => string | null
  field: (key: string) => string | null
  role: (key: string) => string | null
  rolePending: string
  unitPending: string
  unitConfigured: string
}

export interface PresentedCatalogPreview {
  unit:
    | { status: 'pending_configuration'; label: string }
    | { status: 'configured'; label: string; code: string }
  forms: Array<{
    builtinKey: string
    title: string
    effect: string
    fields: Array<{ key: string; label: string; columns: Array<{ key: string; label: string }> }>
    roles: Array<{ key: string; label: string; bindingLabel: string }>
    lines: Array<{ key: string; cells: Array<{ key: string; value: string }> }>
    total: string
  }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decimal(value: unknown): value is string {
  return typeof value === 'string' && DECIMAL.test(value)
}

function purchaseCells(line: Record<string, unknown>): Array<{ key: string; value: string }> | null {
  if (!decimal(line.quantity) || !decimal(line.unitPrice) || !decimal(line.subtotal)) return null
  return [
    { key: 'quantity', value: line.quantity },
    { key: 'unitPrice', value: line.unitPrice },
    { key: 'subtotal', value: line.subtotal },
  ]
}

function expenseCells(line: Record<string, unknown>): Array<{ key: string; value: string }> | null {
  if (!decimal(line.amount)) return null
  return [{ key: 'amount', value: line.amount }]
}

function presentUnit(
  value: unknown,
  copy: CatalogPreviewCopy,
): PresentedCatalogPreview['unit'] | null {
  if (!isRecord(value)) return null
  if (value.status === 'pending_configuration') {
    return { status: 'pending_configuration', label: copy.unitPending }
  }
  if (value.status === 'configured' && typeof value.code === 'string' && UNIT_CODE.test(value.code)) {
    return { status: 'configured', label: copy.unitConfigured, code: value.code }
  }
  return null
}

export function presentDefaultCatalogFormPreview(
  envelope: unknown,
  copy: CatalogPreviewCopy,
): PresentedCatalogPreview | null {
  if (!isRecord(envelope) || envelope.ok !== true || !isRecord(envelope.data)) return null
  const data = envelope.data
  if (data.contractVersion !== CONTRACT || !Array.isArray(data.forms)) return null
  const unit = presentUnit(data.unit, copy)
  if (!unit) return null

  const forms: PresentedCatalogPreview['forms'] = []
  for (const form of data.forms) {
    if (!isRecord(form) || typeof form.builtinKey !== 'string') return null
    const title = copy.formTitle(form.builtinKey)
    const effect = typeof form.effect === 'string' ? copy.effect(form.effect) : null
    if (!title || !effect || !Array.isArray(form.fields) || !Array.isArray(form.roles) || !isRecord(form.example)) {
      return null
    }
    const fields: PresentedCatalogPreview['forms'][number]['fields'] = []
    for (const field of form.fields) {
      if (!isRecord(field) || typeof field.key !== 'string') return null
      const label = copy.field(field.key)
      if (!label) return null
      const columns: PresentedCatalogPreview['forms'][number]['fields'][number]['columns'] = []
      if (field.columns !== undefined) {
        if (!Array.isArray(field.columns)) return null
        for (const column of field.columns) {
          if (typeof column !== 'string') return null
          const columnLabel = copy.field(column)
          if (!columnLabel) return null
          columns.push({ key: column, label: columnLabel })
        }
      }
      fields.push({ key: field.key, label, columns })
    }
    const roles: PresentedCatalogPreview['forms'][number]['roles'] = []
    for (const role of form.roles) {
      if (!isRecord(role) || typeof role.key !== 'string' || role.binding !== 'pending_configuration') return null
      const label = copy.role(role.key)
      if (!label) return null
      roles.push({ key: role.key, label, bindingLabel: copy.rolePending })
    }
    if (!Array.isArray(form.example.lines) || !decimal(form.example.total)) return null
    const lines: PresentedCatalogPreview['forms'][number]['lines'] = []
    for (const line of form.example.lines) {
      if (!isRecord(line) || typeof line.key !== 'string') return null
      const cells = form.builtinKey === 'purchase.request'
        ? purchaseCells(line)
        : form.builtinKey === 'reimbursement.expense'
          ? expenseCells(line)
          : null
      if (!cells) return null
      lines.push({ key: line.key, cells })
    }
    forms.push({ builtinKey: form.builtinKey, title, effect, fields, roles, lines, total: form.example.total })
  }
  return { unit, forms }
}

export function loadDefaultCatalogAmountExamples(): Promise<unknown> {
  // Optional preview read. A late 401 from the previous session must not sign out the newer one.
  return apiGet(DEFAULT_CATALOG_AMOUNT_EXAMPLE_PATH, { suppressUnauthorizedRedirect: true })
}
