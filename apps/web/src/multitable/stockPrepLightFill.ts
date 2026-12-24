import type { StockPrepFillProgress } from './api/stock-prep-row-handoffs'
import { stockPrepHandoffStepPlain } from '../services/integration/stockPreparation/plainLanguage'

export interface StockPrepFillPage {
  selected: boolean
  overLimit?: true
  rows: { id: string; version: number; label: string }[]
  fields: { id: string; name: string }[]
}

function key(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function subset(ids: string[], allowed: ReadonlySet<string>): boolean {
  return Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(id => key(id) && allowed.has(id))
}

/** A visible row is not necessarily eligible. Only the server decides the denominator.
 * Never intersect stale replies with a newer page: that can turn missing rows into a false 100%. */
export function matchFillProgress(sheetId: string, page: StockPrepFillPage, reply: StockPrepFillProgress) {
  if (!reply || reply.available !== true || !key(sheetId) || reply.sheetId !== sheetId ||
    !Array.isArray(reply.rows) || !reply.rows.length || !Array.isArray(reply.roles) || !reply.roles.length) return null
  const rows = new Map(page.rows.map(row => [row.id, row]))
  const fields = new Map(page.fields.map(field => [field.id, field.name]))
  if (rows.size !== page.rows.length || fields.size !== page.fields.length || rows.size > 200) return null
  const eligible = new Set<string>()
  for (const row of reply.rows) {
    if (!key(row?.id) || eligible.has(row.id) || !Number.isSafeInteger(row.version) || row.version < 0 ||
      rows.get(row.id)?.version !== row.version) return null
    eligible.add(row.id)
  }
  const keys = new Set<string>()
  const columns = new Set(fields.keys())
  const pending = new Set<string>()
  const roles = []
  for (const role of reply.roles) {
    if (!key(role?.stepKey) || keys.has(role.stepKey) || typeof role.mine !== 'boolean' ||
      !subset(role.fieldIds, columns) || !role.fieldIds.length || !subset(role.pendingIds, eligible)) return null
    const title = stockPrepHandoffStepPlain(role.stepKey)
    if (!title) return null
    keys.add(role.stepKey)
    const names = role.fieldIds.map(id => fields.get(id))
    if (!names.every(name => typeof name === 'string' && name.trim())) return null
    for (const id of role.fieldIds) columns.delete(id)
    for (const id of role.pendingIds) pending.add(id)
    roles.push({
      key: role.stepKey, title, mine: role.mine, names,
      pending: role.pendingIds.map(id => rows.get(id)!),
      filled: eligible.size - role.pendingIds.length,
    })
  }
  return { total: eligible.size, pending: pending.size, roles, executionCheckAvailable: reply.executionCheckAvailable === true }
}
