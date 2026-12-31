import { z } from 'zod'
import { classifySelectCellValue, normalizeJson, type MultitableField } from '../multitable/field-codecs'
import { isFieldWriteForbidden, type MultitableFieldPermission } from '../multitable/permission-derivation'
import { getObjectFieldId } from '../multitable/provisioning'
import { isValidLeadTimeDays } from '../multitable/stock-preparation-light-fill'

const id = z.string().min(1).max(255).refine(value => value === value.trim() && !value.includes('\0'))
export const fillHistoryRequest = z.object({
  viewId: id.optional(),
  recordIds: z.array(id).min(1).max(200).refine(ids => new Set(ids).size === ids.length),
}).strict()

// The manual-row copy list includes demandDate and omits notes. Neither that list
// nor the entire human_preserved band is an appropriate write set here.
export const fillHistoryKeys = ['materialType', 'blankType', 'makeOrBuy', 'leadTimeDays', 'notes'] as const
type FillKey = typeof fillHistoryKeys[number]
const shape = {
  projectNo: 'string', active: 'boolean', componentCode: 'string', ext_materialCode: 'string',
  componentName: 'string', componentSpec: 'string',
  materialType: 'select', blankType: 'select', makeOrBuy: 'select', leadTimeDays: 'number', notes: 'string',
} as const
type Logical = keyof typeof shape
export type HistoryFields = {
  projectNo: string
  active: string
  componentCode: string
  ext_materialCode?: string
  componentName?: string
  componentSpec?: string
} & Partial<Record<FillKey, string>>

export function historyFieldIds(projectId: string, objectId: string) {
  return Object.fromEntries(Object.keys(shape).map(key => [key, getObjectFieldId(projectId, objectId, key)])) as Record<Logical, string>
}

// All bindings are direct scalar cells. A retyped formula, lookup, link or
// rollup cannot participate, even as a match key or in a specification warning.
export function bindHistoryFields(
  ids: Record<Logical, string>, fields: readonly MultitableField[], readable: ReadonlySet<string>,
  writable?: Record<string, MultitableFieldPermission>,
): HistoryFields | null {
  const byId = new Map(fields.map(field => [field.id, field]))
  const bind = (key: Logical, human = false) => {
    const field = byId.get(ids[key])
    if (!field || !readable.has(field.id) || field.type !== shape[key]) return
    const stamp = normalizeJson(field.property?.stockPreparation)
    if (stamp.ownership !== (human ? 'human_preserved' : 'plm_system')) return
    if (key === 'ext_materialCode' && (stamp.extension !== true || typeof stamp.packId !== 'string' ||
      !stamp.packId.trim() || !Number.isSafeInteger(stamp.packVersion) || Number(stamp.packVersion) < 1)) return
    if (human && writable && isFieldWriteForbidden(writable[field.id])) return
    return field.id
  }
  const projectNo = bind('projectNo'), active = bind('active'), componentCode = bind('componentCode')
  const ext_materialCode = bind('ext_materialCode')
  // A hidden material code must never become a drawing-number fallback or an oracle.
  if (!projectNo || !active || !componentCode || (byId.has(ids.ext_materialCode) && !ext_materialCode)) return null
  const result: HistoryFields = {
    projectNo, active, componentCode, ext_materialCode,
    componentName: bind('componentName'), componentSpec: bind('componentSpec'),
  }
  for (const key of fillHistoryKeys) result[key] = bind(key, true)
  return fillHistoryKeys.some(key => result[key]) ? result : null
}

type Cells = Record<string, unknown>
function text(value: unknown) { return typeof value === 'string' ? value.trim() : '' }

// Same trimmed, case-sensitive string comparison as crossProjectPrefillCandidates.
// Keep the two namespaces separate even when the printed values are identical.
type HistoryMatch = { material: string | null; drawing: string | null }
export function historyMatch(fields: HistoryFields, data: Cells): HistoryMatch | null {
  const code = fields.ext_materialCode && data[fields.ext_materialCode]
  if (code != null && typeof code !== 'string') return null
  const material = text(code)
  const drawing = text(data[fields.componentCode])
  if (!material && !drawing) return null
  return { material: material ? 'm:' + material : null, drawing: drawing ? 'd:' + drawing : null }
}

export function blankHistoryFields(fields: HistoryFields, data: Cells) {
  return fillHistoryKeys.flatMap(key => {
    const field = fields[key]
    return field && (data[field] == null || data[field] === '') ? [field] : []
  })
}

export type HistorySource = {
  id: string
  updatedAt: string
  projectNo: string
  name?: string
  spec?: string
  values: Partial<Record<FillKey, unknown>>
}
export type HistoryTarget = { recordId: string; version: number; data: Cells }
export type MatchedHistoryTarget = HistoryTarget & { match: HistoryMatch }
type HistoryCandidate = {
  projectNo: string
  sameProject: boolean
  updatedAt: string
  componentName?: string
  componentSpec?: string
  specDiffers: boolean
  values: Record<string, string | number>
  missingOptionFieldIds: string[]
}

export function historyCandidates(
  target: HistoryTarget, fields: HistoryFields, options: ReadonlyMap<string, readonly string[]>,
  // Already authorized and in database order (updated_at DESC, id ASC).
  sources: readonly HistorySource[],
) {
  const candidates: HistoryCandidate[] = []
  for (const source of sources) {
    if (source.id === target.recordId) continue
    const values: Record<string, string | number> = {}
    const missingOptionFieldIds: string[] = []
    for (const key of fillHistoryKeys) {
      const field = fields[key]
      const value = source.values[key]
      if (!field) continue
      if (key === 'leadTimeDays') {
        if (isValidLeadTimeDays(value)) values[field] = value
      } else if (typeof value === 'string' && value.trim()) {
        if (shape[key] === 'select' && classifySelectCellValue(value, options.get(field) ?? []) !== 'ok') {
          missingOptionFieldIds.push(field)
        } else values[field] = value
      }
    }
    if (!Object.keys(values).length && !missingOptionFieldIds.length) continue
    // Descriptions are display-only and cannot turn an otherwise empty row into a candidate.
    const componentName = fields.componentName && text(source.name)
    const componentSpec = fields.componentSpec && text(source.spec)
    candidates.push({
      projectNo: source.projectNo,
      sameProject: source.projectNo === target.data[fields.projectNo],
      updatedAt: source.updatedAt,
      ...(componentName ? { componentName } : {}),
      ...(componentSpec ? { componentSpec } : {}),
      specDiffers: !!fields.componentSpec && source.spec !== undefined && text(source.spec) !== text(target.data[fields.componentSpec]),
      values, missingOptionFieldIds,
    })
    if (candidates.length === 3) break
  }
  return candidates
}

// Resolve each row independently, even when two targets share a key. A row's
// only material hit may be itself. Denied records never reach this decision.
export async function historyCandidatesByRecord(
  targets: readonly MatchedHistoryTarget[], fields: HistoryFields, options: ReadonlyMap<string, readonly string[]>,
  readVisible: (keys: string[]) => Promise<ReadonlyMap<string, readonly HistorySource[]>>,
) {
  const result = new Map<string, HistoryCandidate[]>()
  for (const kind of ['material', 'drawing'] as const) {
    const pending = targets.flatMap(target => {
      const key = target.match[kind]
      return key && !result.has(target.recordId) ? [{ target, key }] : []
    })
    if (!pending.length) continue
    const sources = await readVisible([...new Set(pending.map(item => item.key))])
    for (const { target, key } of pending) {
      const candidates = historyCandidates(target, fields, options, sources.get(key) ?? [])
      if (candidates.length) result.set(target.recordId, candidates)
    }
  }
  return result
}
