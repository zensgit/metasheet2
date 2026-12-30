import { validateYidaStaticConfig, type YidaSelection, type YidaProtocolCatalogEntry, type YidaProtocolConfig } from '../../../../../plugins/plugin-integration-core/lib/yida-static-plan.mjs'
import { buildYidaSetupConfig, dropRawForProject, mappableYidaFields, rawYidaChoiceIssue, STOCK_PREP_YIDA_SOURCE_FIELDS, stockPrepYidaSourceField, yidaControlOf,
  type YidaSetupControl, type YidaSetupMappingRow } from './yidaSetupMapping'
import { validYidaOption, type YidaFormFieldDefinition } from './yidaInitialization'
import type { MetaField } from '../../multitable/types'

export type YidaTargetConfig = Extract<YidaProtocolConfig, { intent: 'create' }>
export const yidaClosedReasons = Object.freeze({
  FORM_READ_REQUIRED: '表单字段未核对通过。请重新读取表单，核对字段和选项后保存。',
  CONNECTION_CHANGED: '连接已更新。请重新读取表单并保存。',
  CONNECTION_REVOKED: '所选连接已失效。请换一个连接，重新读取表单并保存。',
  TARGET_CREDENTIAL_UNAVAILABLE: '登记目标的凭据不可用。请联系管理员恢复凭据后再保存。',
  KEY_MISMATCH: '关键字段的对应与登记时不一致。请按登记时的对应修改后再保存。',
  ORGANIZATION_MISMATCH: '所选连接与登记目标的组织不同。请换用同一组织的连接后再保存。',
})
export type YidaClosedReason = keyof typeof yidaClosedReasons
export interface YidaTargetSetting {
  readonly sheetId: string
  readonly targetRef: string
  readonly version: number
  readonly name: string
  readonly enabled: boolean
  readonly closedReason?: YidaClosedReason
  readonly notice?: 'CREDENTIAL_MISMATCH'
  readonly viewId?: string
  readonly config: YidaTargetConfig
  readonly columns: readonly Readonly<{ fieldId: string; source: string }>[]
  readonly connectionId: string
}
export type YidaTargetSave = Omit<YidaTargetSetting, 'version' | 'closedReason' | 'notice'> & {
  expectedVersion: number
  registrationId?: string
  expectedDraftVersion?: number
  confirmRequired: true
  reread?: 'retry' | 'failed' | 'changed'
}
export type YidaTargetState = Pick<YidaTargetSetting, 'sheetId' | 'targetRef' | 'enabled'> & { expectedVersion: number }
export type YidaTargetDraftInput = Pick<YidaTargetSetting, 'sheetId' | 'targetRef' | 'version'> & { recordId: string }
export type YidaTargetCatalog = Readonly<{
  connectionId: string; appType: string; formUuid: string; fields: readonly YidaFormFieldDefinition[]
}>
export interface YidaSheetMapping extends YidaSetupMappingRow {
  label: string
  edited?: true
  fieldId: string
  requiredByForm: boolean
  /** The form's own list from the latest read, when it could be read. */
  formOptions?: readonly string[]
}

// The server keeps the generic conflict code and names the cause in a header, so older pages still understand it.
const settingReasons = ['YIDA_SETTING_CHANGED', 'YIDA_SETTING_EXISTS', 'YIDA_SETTING_TARGET_MISMATCH',
  'YIDA_SETTING_CONNECTION_CHANGED'] as const
export type YidaSettingReason = typeof settingReasons[number]
export function yidaSettingReason(code: string, headers: Pick<Headers, 'get'>): YidaSettingReason | undefined {
  if (code !== 'YIDA_INITIALIZATION_CONFLICT') return undefined
  const value = headers.get('X-Yida-Setting-Reason')
  return settingReasons.find(reason => reason === value)
}

export function isYidaChoice(control: YidaSetupControl): control is Exclude<YidaSetupControl, 'number' | 'text'> {
  return control === 'select' || control === 'radio' || control === 'multiSelect' || control === 'checkbox'
}
export function yidaTargetOptions(text: string): string[] {
  return text.split(/\r?\n/u).map(value => value.trim()).filter(Boolean)
}
/** How the written list differs from the form's. The order means nothing to YiDa. */
export function yidaOptionDifference(text: string, form: readonly string[]) {
  const written = new Set<string>(), repeated = new Set<string>(), available = new Set(form)
  for (const value of yidaTargetOptions(text)) {
    if (written.has(value)) repeated.add(value)
    written.add(value)
  }
  return { added: form.filter(value => !written.has(value)), gone: [...written].filter(value => !available.has(value)),
    repeated: [...written].filter(value => repeated.has(value)) }
}
// `identity`: the row is one of the 产品资料表 identity fields. A record already in the form is known by these
// values, so the server refuses every push that would change one or send it as a list; refused when saving.
export function yidaChoiceIssue(row: YidaSheetMapping, identity = false): string {
  const selection = row.selection
  if (selection?.mode === 'raw') return rawYidaChoiceIssue(row, identity)
  const options = yidaTargetOptions(row.optionsText)
  if (!options.length) return '请填写宜搭中已有的选项值，每行一个。'
  if (options.length > 64 || !options.every(validYidaOption)) return '最多填写 64 个选项，每项限 128 个字符，不能含控制字符。'
  if (new Set(options).size !== options.length) return '宜搭选项不能重复。'
  const multiple = row.control === 'multiSelect' || row.control === 'checkbox'
  if (identity && (multiple || selection?.mode === 'fixed'
    || (selection?.mode === 'map' && selection.entries.some(entry => entry.values[0] !== entry.from)))) {
    return '身份字段必须原样发送，不能改成其他选项，也不能用多选。'
  }
  if (!selection) return ''
  const check = (values: string[]) => {
    if (!values.length || (!multiple && values.length !== 1)) return multiple ? '请至少选择一个宜搭选项。' : '请选择一个宜搭选项。'
    return new Set(values).size === values.length && values.every(value => options.includes(value))
      ? '' : '已选值重复或已从选项中移除，请重新选择。'
  }
  if (selection.mode === 'fixed') return check(selection.values)
  if (!selection.entries.length || selection.entries.length > 64) return '请填写 1 至 64 条对应关系。'
  const used = new Set<string>()
  for (const { from, values } of selection.entries) {
    if (!validYidaOption(from)) return '请填写备料表中的值，限 128 个字符，首尾不能带空格。'
    if (used.has(from)) return '一个备料值只能对应一条规则。'
    used.add(from)
    const issue = check(values)
    if (issue) return issue
  }
  return ''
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

/** Only columns this account can read are passed in. Never replace a saved or manual choice. */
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
        dropRawForProject(row)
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
  previous?: YidaTargetSetting, draft: readonly YidaSheetMapping[] = []): YidaSheetMapping[] {
  const used = new Set([...previous?.config.fieldMap ?? [], ...draft].map(entry => entry.source))
  let alias = 0
  function nextSource() {
    do { alias++ } while (used.has(`col${alias}`))
    return `col${alias}`
  }
  const rows = mappableYidaFields(catalog.fields).map((field): YidaSheetMapping => {
    const target = field.fieldId, control = yidaControlOf(field.componentName)!
    const label = field.label || target, requiredByForm = field.required === true
    const formOptions = field.options, formText = formOptions?.join('\n') ?? ''
    const typed = draft.find(row => row.target === target)
    if (typed?.control === control) {
      return { ...typed, label, requiredByForm, formOptions, yidaRequired: requiredByForm || typed.yidaRequired,
        // Hidden while writing as is: a list this page copied follows the form, a typed one waits for the way back.
        optionsText: typed.optionsEdited || (typed.optionsText.trim() && !(typed.selection?.mode === 'raw'
          && typed.optionsText === typed.formOptions?.join('\n'))) ? typed.optionsText : formText }
    }
    // A field that changed type starts blank. Its saved mapping was made for the old type too.
    const oldField = previous?.config.fieldCatalog.find(entry => entry.id === target)
    const base = typed || (previous?.closedReason && oldField?.control !== control) ? undefined : previous
    const saved = base?.config.fieldMap.find(entry => entry.target === target)
    const prior = base && oldField
    const source = saved?.source ?? (primary ? '' : nextSource())
    const fieldId = base?.columns.find(col => col.source === saved?.source)?.fieldId ?? ''
    // A saved row without a selection uses exact option matching. Only new choices start in raw mode.
    const selection = prior?.selection ? JSON.parse(JSON.stringify(prior.selection)) as YidaSelection
      : !prior && isYidaChoice(control) ? { mode: 'raw' as const } : undefined
    return { source, target, control, label, fieldId,
      optionsText: prior?.options?.join('\n') ?? formText, requiredByForm, formOptions,
      ...(selection ? { selection } : {}),
      yidaRequired: requiredByForm || prior?.required === true }
  })
  // After a re-read an empty row may be the administrator's own choice, so nothing is matched for them.
  if (!previous && !draft.length) autoMatchYidaRows(rows, fields, primary)
  return rows
}

/** Labels of the filled-in rows a re-read could not keep: the field is gone or has another type now. */
export function droppedYidaRows(draft: readonly YidaSheetMapping[], rows: readonly YidaSheetMapping[]): string[] {
  // A list this page only copied from the form is nothing the administrator filled in.
  const written = (row: YidaSheetMapping) => row.optionsText.trim() !== '' && row.optionsText !== row.formOptions?.join('\n')
  return draft.filter(old => (old.fieldId || written(old) || (old.selection && old.selection.mode !== 'raw'))
    && !rows.some(row => row.target === old.target && row.control === old.control)).map(old => old.label)
}

/** Only the fields being sent and the form's own requirements need another confirmation.
 * A different order of fields or options has no effect on the mapping. */
export function changedYidaFields(before: YidaTargetCatalog, after: YidaTargetCatalog, rows: readonly YidaSheetMapping[]) {
  const mapped = new Map(rows.filter(row => row.fieldId).map(row => [row.target, row.selection?.mode]))
  const oldFields = before.fields.filter(field => field.parentId === null && (field.required || mapped.has(field.fieldId)))
  const newFields = after.fields.filter(field => field.parentId === null)
  const changes: string[] = []
  for (const old of oldFields) {
    const next = newFields.find(field => field.fieldId === old.fieldId)
    const name = '「' + (old.label || old.fieldId) + '」'
    if (!next) changes.push(name + '已移除')
    else if (next.componentName !== old.componentName) changes.push(name + '类型已变')
    else if (next.label !== old.label) changes.push(name + '已改名为「' + (next.label || next.fieldId) + '」')
    else if (next.required !== old.required) changes.push(name + '必填要求已变')
    else if (mapped.get(old.fieldId) !== 'raw'
      && (old.options?.length !== next.options?.length || old.options?.some(value => !next.options?.includes(value)))) {
      changes.push(name + '选项已变')
    }
  }
  for (const field of newFields) {
    if (field.required && !oldFields.some(old => old.fieldId === field.fieldId)) {
      changes.push('「' + (field.label || field.fieldId) + '」现在必填')
    }
  }
  return changes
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
    if (isYidaChoice(row.control)) {
      if (!row.fieldId) continue
      const issue = yidaChoiceIssue(row, primary && stockPrepYidaSourceField(row.source)?.identity === true)
      if (issue) throw new Error('「' + row.label + '」' + issue)
      fieldCatalog.push(row.selection?.mode === 'raw'
        ? { ...common, control: row.control, selection: row.selection }
        : { ...common, control: row.control, options: yidaTargetOptions(row.optionsText),
          ...(row.selection ? { selection: row.selection } : {}) })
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
    const rule = target && 'selection' in target ? target.selection : undefined
    sample[entry.source] = entry.type === 'number' ? 1
      : rule?.mode === 'map' ? rule.entries[0].from : target?.options?.[0] ?? 'SAMPLE'
  }
  return JSON.stringify([sample])
}
