import { validateYidaStaticConfig, type YidaProtocolCatalogEntry, type YidaProtocolConfig } from '../../../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { buildYidaSetupConfig, mappableYidaFields, STOCK_PREP_YIDA_SOURCE_FIELDS, stockPrepYidaSourceField, yidaControlOf,
  type YidaSetupMappingRow } from './yidaSetupMapping'
import type { YidaFormFieldDefinition } from './yidaInitialization'
import type { MetaField } from '../../multitable/types'

export type YidaTargetConfig = Extract<YidaProtocolConfig, { intent: 'create' }>
export interface YidaTargetSetting {
  readonly sheetId: string
  readonly targetRef: string
  readonly version: number
  readonly name: string
  readonly enabled: boolean
  readonly viewId?: string
  readonly config: YidaTargetConfig
  readonly columns: readonly Readonly<{ fieldId: string; source: string }>[]
  readonly connectionId: string
}
export type YidaTargetSave = Omit<YidaTargetSetting, 'version'> & { expectedVersion: number; confirmRequired: true }
export type YidaTargetState = Pick<YidaTargetSetting, 'sheetId' | 'targetRef' | 'enabled'> & { expectedVersion: number }
export type YidaTargetDraftInput = Pick<YidaTargetSetting, 'sheetId' | 'targetRef' | 'version'> & { recordId: string }
export type YidaTargetCatalog = Readonly<{
  connectionId: string; appType: string; formUuid: string; fields: readonly YidaFormFieldDefinition[]
}>
export interface YidaSheetMapping extends YidaSetupMappingRow {
  label: string
  fieldId: string
  requiredByForm: boolean
}
export interface YidaTargetMapping {
  config: YidaTargetConfig
  columns: YidaTargetSetting['columns']
}

export function targetConfig(value: unknown): YidaTargetConfig | null {
  const parsed = validateYidaStaticConfig(value)
  if (!parsed.valid || parsed.normalized.version !== 2 || parsed.normalized.intent !== 'create') return null
  return parsed.normalized
}

export function sourceColumnType(field: MetaField) {
  if ((field.property?.stockPreparation as { key?: boolean } | undefined)?.key === true) return null
  if (['number', 'currency', 'percent', 'rating'].includes(field.type)) return 'number'
  return ['string', 'select', 'date', 'url', 'email', 'phone'].includes(field.type) ? 'string' : null
}

// The working sheet and the form use different names for the same business fields.
// Recognise whole labels and keys only. In particular, rawQuantity is not totalQuantity.
const sheetAliases: Record<string, readonly string[]> = {
  projectNo: ['项目编码', 'Project Number'],
  componentCode: ['物料编码', '产品图号', 'Drawing No', 'Drawing Number'],
  componentName: ['产品名称', 'Part Name'],
  specification: ['组件规格', '型号规格', 'Component Specification', 'componentSpec', 'Spec'],
  material: ['材料'],
  version: ['源版本', 'sourceVersion', 'PLM Source Version'],
  parentCode: ['父件图号', 'parentComponentCode', 'Parent Drawing No'],
  quantity: ['总用量', '需求数量', '备料数量', 'totalQuantity', 'Qty'],
}
function aliasKey(name: string) { return name.trim().toLowerCase().replace(/[\s_-]+/gu, '') }
const sourcesByAlias = new Map(STOCK_PREP_YIDA_SOURCE_FIELDS.flatMap(field =>
  [...field.aliases, field.source, ...(sheetAliases[field.source] ?? [])].map(name => [aliasKey(name), field] as const)))

function reliableColumn(field: MetaField): boolean {
  const key = aliasKey(field.name)
  if (!key || ['rawquantity', '单层用量', '原始用量'].includes(key)) return false
  // Older packs installed copies beside the template's 组件规格 and 父组件图号.
  // They can still be picked manually, but must not win by label alone.
  const extension = (field.property?.stockPreparation as { extension?: boolean } | undefined)?.extension
  return !['rawQuantity', 'ext_spec', 'ext_parentDrawingNo'].includes(field.id)
    && !(extension && ['specification', 'parentCode'].includes(sourcesByAlias.get(key)?.source ?? ''))
}

function rowType(row: YidaSheetMapping) { return row.control === 'number' ? 'number' : 'string' }

/** A manual selection can supply either name. Two different known meanings require a human choice. */
export function inferYidaSource(row: YidaSheetMapping, fields: readonly MetaField[]): string {
  const field = fields.find(item => item.id === row.fieldId)
  if (!field || !reliableColumn(field) || sourceColumnType(field) !== rowType(row)) return ''
  const from = sourcesByAlias.get(aliasKey(field.name))
  const to = sourcesByAlias.get(aliasKey(row.label))
  if (from && to && from !== to) return ''
  const standard = from ?? to
  return standard?.type === rowType(row) ? standard.source : ''
}

/** Only the current view's readable fields are passed in. Never replace a saved or manual choice. */
export function autoMatchYidaRows(rows: YidaSheetMapping[], fields: readonly MetaField[], primary: boolean): number {
  const used = new Set(rows.map(row => row.fieldId).filter(Boolean))
  const reserved = new Set(rows.map(row => row.source).filter(Boolean))
  const columns = fields.filter(reliableColumn)
  const matches = rows.flatMap(row => {
    if (row.fieldId) {
      if (!primary || row.source) return []
      return [{ row, source: inferYidaSource(row, columns), fieldId: '', rank: 'selected' }]
    }
    const label = sourcesByAlias.get(aliasKey(row.label))
    const standard = primary && row.source ? stockPrepYidaSourceField(row.source) : label
    if (primary && (!standard || standard.type !== rowType(row) || (label && label !== standard))) return []
    const typed = columns.filter(field => sourceColumnType(field) === rowType(row))
    const exact = typed.filter(field => field.name.trim() === row.label.trim())
    const candidates = exact.length || !standard || standard.type !== rowType(row)
      ? exact : typed.filter(field => sourcesByAlias.get(aliasKey(field.name)) === standard)
    const fieldId = candidates.length === 1 ? candidates[0].id : ''
    if (!fieldId && (!primary || row.source)) return []
    const rank = !fieldId ? 'label' : exact.length ? 'exact' : 'alias'
    return [{ row, source: primary ? standard?.source ?? '' : row.source, fieldId, rank }]
  })

  // Resolve competing rows together so the order of the form never breaks a tie.
  let count = 0
  for (const rank of ['selected', 'exact', 'alias', 'label']) {
    const batch = matches.filter(m => m.rank === rank && !used.has(m.fieldId)
      && (!primary || (m.source !== '' && (m.row.source !== '' || !reserved.has(m.source)))))
    for (const match of batch) {
      const { row, fieldId, source } = match
      if (batch.some(other => other !== match && ((fieldId && other.fieldId === fieldId)
        || (primary && other.source === source)))) continue
      if (primary && !row.source) {
        row.source = source
        reserved.add(source)
      }
      if (fieldId) {
        row.fieldId = fieldId
        used.add(fieldId)
        count++
      }
    }
  }
  return count
}

export function targetMappingRows(catalog: YidaTargetCatalog, fields: readonly MetaField[], primary: boolean,
  previous?: YidaTargetSetting): YidaSheetMapping[] {
  const used = new Set(previous?.config.fieldMap.map(entry => entry.source))
  let alias = 0
  function nextSource() {
    do { alias++ } while (used.has(`col${alias}`))
    return `col${alias}`
  }
  const rows = mappableYidaFields(catalog.fields).map(field => {
    const target = field.fieldId, control = yidaControlOf(field.componentName)!
    const saved = previous?.config.fieldMap.find(entry => entry.target === target)
    const prior = previous?.config.fieldCatalog.find(entry => entry.id === target)
    const source = saved?.source ?? (primary ? '' : nextSource())
    const fieldId = previous?.columns.find(col => col.source === saved?.source)?.fieldId ?? ''
    return { source, target, control, label: field.label || target, fieldId,
      optionsText: prior?.options?.join('\n') ?? '', requiredByForm: field.required === true,
      yidaRequired: field.required === true || prior?.required === true }
  })
  if (!previous) autoMatchYidaRows(rows, fields, primary)
  return rows
}

// All column ids come from the current readable sheet. Extra targets send just
// the checked fields, with the internal identity supplied separately by the server.
export function buildTargetMapping(catalog: YidaTargetCatalog, rows: readonly YidaSheetMapping[], fields: readonly MetaField[],
  primary: boolean): YidaTargetMapping {
  const columns: { fieldId: string; source: string }[] = []
  const fieldCatalog: YidaProtocolCatalogEntry[] = []
  const fieldMap: YidaTargetConfig['fieldMap'] = []
  for (const field of catalog.fields) {
    if (field.required && field.parentId === null && !rows.some(row => row.target === field.fieldId && row.yidaRequired)) {
      throw new Error(`宜搭必填项「${field.label || field.fieldId}」未标为必填或类型不支持，无法保存。`)
    }
  }
  for (const row of rows) {
    if (!row.fieldId && row.yidaRequired) throw new Error(`请为必填项「${row.label}」选择来源列。`)
    const common = { id: row.target, required: row.yidaRequired }
    if (row.control === 'select' || row.control === 'radio') {
      const options = row.optionsText.split(/\r?\n/u).map(v => v.trim()).filter(Boolean)
      if (!options.length && !row.fieldId) continue
      if (!options.length || new Set(options).size !== options.length) throw new Error(`请逐行核对「${row.label}」的选项，不能重复或为空。`)
      fieldCatalog.push({ ...common, control: row.control, options })
    } else fieldCatalog.push({ ...common, control: row.control })
    if (!row.fieldId) continue
    const type = row.control === 'number' ? 'number' : 'string'
    if (!fields.some(f => f.id === row.fieldId && sourceColumnType(f) === type)) throw new Error(`「${row.label}」的来源列不可用或类型不符，请重新选择。`)
    if (columns.some(c => c.fieldId === row.fieldId)) throw new Error('同一来源列只能选择一次。')
    columns.push({ fieldId: row.fieldId, source: row.source })
    fieldMap.push({ source: row.source, target: row.target, type, required: row.yidaRequired })
  }
  if (!columns.length) throw new Error('请至少选择一列。')
  const target = { appType: catalog.appType, formUuid: catalog.formUuid }
  let config: YidaProtocolConfig
  if (primary) {
    const legacy = buildYidaSetupConfig({ ...target, rows: rows.filter(row => row.fieldId) })
    if (!legacy.ok) throw new Error(legacy.issues[0].message)
    config = { ...legacy.config, fieldCatalog }
  } else {
    config = { version: 2, kind: 'yida-form-protocol-static', target, intent: 'create', fieldCatalog, fieldMap,
      businessKey: ['idempotencyKey'], emptyKeyFields: [] }
  }
  const validated = targetConfig(config)
  if (!validated) throw new Error('映射未通过校验，请核对字段类型、选项和目录数量。')
  return { columns, config: validated }
}

// Registration attests the target layout before any real sheet row is read.
export function registrationRows(config: YidaTargetConfig, commandId: string): string {
  const sample: Record<string, string | number> = { idempotencyKey: commandId }
  for (const entry of config.fieldMap) {
    const target = config.fieldCatalog.find(item => item.id === entry.target)
    sample[entry.source] = entry.type === 'number' ? 1 : target?.options?.[0] ?? 'SAMPLE'
  }
  return JSON.stringify([sample])
}
