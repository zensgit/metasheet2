import type { YidaFormFieldDefinition } from './yidaInitialization'
import { fitsYidaSetupControl, mappableYidaFields, STOCK_PREP_YIDA_SOURCE_FIELDS, stockPrepYidaSourceField,
  yidaComponentLabel, yidaControlOf, yidaIdentityBlocked, yidaIdentityHint, type YidaSetupMappingRow } from './yidaSetupMapping'

/**
 * Issue #7092: 防止主要字段对错列. The YiDa field ID an operator picks or types must be the column they mean (备料
 * 「数量」 → 「申请数量」, not 「总数量」). Showing the YiDa title is one aid; this module also names what looks wrong, from
 * the field directory read from the current form only. Pure and values-free: titles and IDs only, no row value, no IO.
 *
 * Name findings are review prompts. Identity and required-field violations block the mapping.
 */
export interface YidaMappingCheckField { readonly fieldId: string; readonly title: string; readonly usedBy: string | null }
export type YidaMappingCheckFlag =
  | { readonly code: 'YIDA_INITIALIZATION_IDENTITY_ALTERED' }
  | { readonly code: 'YIDA_INITIALIZATION_REQUIRED_FIELD' }
  /** No field directory of the current form (switch off, not read yet, or inputs changed since the read). */
  | { readonly code: 'no-catalog' }
  /** The ID is not a field this contract can write on the current form. */
  | { readonly code: 'not-on-form' }
  /** YiDa returned no title for the field. */
  | { readonly code: 'untitled' }
  /** The field's control does not fit the stock-prep field (a number into text, or the reverse). */
  | { readonly code: 'control-mismatch' }
  /** Another field of the form is titled exactly like the stock-prep field. */
  | { readonly code: 'exact-elsewhere'; readonly fields: readonly YidaMappingCheckField[] }
  /** Other fields of the form look like the stock-prep field too (their title contains one of its names). */
  | { readonly code: 'similar-elsewhere'; readonly fields: readonly YidaMappingCheckField[] }
  /** The chosen title holds none of the stock-prep field's usual names. */
  | { readonly code: 'name-unlike' }
  /** The chosen title is exactly another stock-prep field's usual name (图号 → 「父组件图号」): that field's column. */
  | { readonly code: 'other-field-name'; readonly owner: string }
  /** Other fields of the form carry the same title; only the ID tells them apart. */
  | { readonly code: 'same-title'; readonly fields: readonly YidaMappingCheckField[] }

export interface YidaMappingCheck {
  readonly row: number
  readonly source: string
  readonly sourceLabel: string
  /** 主要字段: the seven identity fields and 数量 (they must be mapped). */
  readonly key: boolean
  readonly target: string
  readonly title: string | null
  readonly componentLabel: string | null
  /** A blocked mapping must change. Other findings can be reviewed by the operator. */
  readonly level: 'ok' | 'review' | 'unchecked' | 'blocked'
  readonly flags: readonly YidaMappingCheckFlag[]
}

function looksLike(title: string, names: readonly string[]): boolean {
  return names.some(name => title === name || title.includes(name))
}

function otherOwner(title: string, own: string) {
  return STOCK_PREP_YIDA_SOURCE_FIELDS.find(field => field.source !== own && field.aliases.includes(title))
}
function claimedByOther(title: string, own: string): boolean { return otherOwner(title, own) !== undefined }

/**
 * Check mapped IDs and blocked identity matches. `fields` is the directory of the CURRENT
 * form, or null when there is none; a directory of another form must never be passed.
 */
export function checkYidaMappings(rows: readonly YidaSetupMappingRow[], fields: readonly YidaFormFieldDefinition[] | null): YidaMappingCheck[] {
  const mappable = fields === null ? [] : mappableYidaFields(fields)
  const usedBy = new Map<string, string>()
  for (const row of rows) {
    const source = stockPrepYidaSourceField(row.source), target = row.target.trim()
    if (source && target && !usedBy.has(target)) usedBy.set(target, source.label)
  }
  const describe = (field: YidaFormFieldDefinition, own: string): YidaMappingCheckField => {
    const user = usedBy.get(field.fieldId)
    return Object.freeze({ fieldId: field.fieldId, title: field.label.trim(), usedBy: user !== undefined && user !== own ? user : null })
  }
  const checks: YidaMappingCheck[] = []
  rows.forEach((row, index) => {
    const source = stockPrepYidaSourceField(row.source), target = row.target.trim()
    if (!source) return
    const base = { row: index, source: source.source, sourceLabel: source.label, key: source.identity || source.required, target }
    const field = mappable.find(candidate => candidate.fieldId === target)
    const identityBlocked = yidaIdentityBlocked(source, row, mappable)
    if (identityBlocked || (field?.required === true && row.yidaRequired !== true)) {
      checks.push(Object.freeze({ ...base, title: field?.label.trim() ?? null,
        componentLabel: field ? yidaComponentLabel(field.componentName) : null, level: 'blocked',
        flags: Object.freeze<YidaMappingCheckFlag[]>([{ code: identityBlocked
          ? 'YIDA_INITIALIZATION_IDENTITY_ALTERED' : 'YIDA_INITIALIZATION_REQUIRED_FIELD' }]) }))
      return
    }
    if (!target) return
    if (fields === null) {
      checks.push(Object.freeze({ ...base, title: null, componentLabel: null, level: 'unchecked', flags: Object.freeze<YidaMappingCheckFlag[]>([{ code: 'no-catalog' }]) }))
      return
    }
    if (!field) {
      checks.push(Object.freeze({ ...base, title: null, componentLabel: null, level: 'review', flags: Object.freeze<YidaMappingCheckFlag[]>([{ code: 'not-on-form' }]) }))
      return
    }
    const flags: YidaMappingCheckFlag[] = []
    const title = field.label.trim()
    const fits = (candidate: YidaFormFieldDefinition) => {
      const control = yidaControlOf(candidate.componentName)
      return control !== null && fitsYidaSetupControl(source, control)
    }
    if (!fits(field)) flags.push({ code: 'control-mismatch' })
    const names = source.aliases
    const others = mappable.filter(candidate => candidate.fieldId !== target && fits(candidate))
    if (title === '') flags.push({ code: 'untitled' })
    const exact = names.includes(title)
    // Checked whether or not the chosen title is the usual name: 「数量」 next to 「申请数量」 and 「总数量」 is exactly the
    // case where the wrong column is easy to take. Same-title fields are named by 'same-title' below.
    const exactElsewhere = others.filter(candidate => candidate.label.trim() !== title && names.includes(candidate.label.trim()))
    if (exactElsewhere.length > 0) flags.push({ code: 'exact-elsewhere', fields: Object.freeze(exactElsewhere.map(candidate => describe(candidate, source.label))) })
    // A field titled exactly with another stock-prep field's usual name (「父组件图号」 for 「图号」) belongs to that field.
    const similar = others.filter(candidate => {
      const other = candidate.label.trim()
      return other !== title && !names.includes(other) && looksLike(other, names) && !claimedByOther(other, source.source)
    })
    if (similar.length > 0) flags.push({ code: 'similar-elsewhere', fields: Object.freeze(similar.map(candidate => describe(candidate, source.label))) })
    if (!exact && title !== '' && !looksLike(title, names)) flags.push({ code: 'name-unlike' })
    // The look-alike exemption above never covers the chosen column itself: a title that is another field's usual name
    // means this row took that field's column.
    const owner = exact ? undefined : otherOwner(title, source.source)
    if (owner) flags.push({ code: 'other-field-name', owner: owner.label })
    if (title !== '') {
      const sameTitle = mappable.filter(candidate => candidate.fieldId !== target && candidate.label.trim() === title)
      if (sameTitle.length > 0) flags.push({ code: 'same-title', fields: Object.freeze(sameTitle.map(candidate => describe(candidate, source.label))) })
    }
    checks.push(Object.freeze({ ...base, title, componentLabel: yidaComponentLabel(field.componentName),
      level: flags.length > 0 ? 'review' : 'ok', flags: Object.freeze(flags) }))
  })
  return checks
}

function fieldList(fields: readonly YidaMappingCheckField[]): string {
  return fields.map(field => `「${field.title || '（无标题）'}」${field.fieldId}${field.usedBy ? `（已映射给「${field.usedBy}」）` : ''}`).join('、')
}
/** The plain-language line for one finding. */
export function yidaMappingFlagText(check: YidaMappingCheck, flag: YidaMappingCheckFlag): string {
  switch (flag.code) {
    case 'YIDA_INITIALIZATION_IDENTITY_ALTERED': return yidaIdentityHint(check.sourceLabel)
    case 'YIDA_INITIALIZATION_REQUIRED_FIELD': return `「${check.sourceLabel}」对应的宜搭字段必填，请重新读表并保留必填勾选。`
    case 'no-catalog': return '还没有读到当前表单的字段目录，无法核对这个 ID 对应哪一列：请在第 1 步测试连接并读取表单字段。'
    case 'not-on-form': return '当前表单的字段目录里没有这个 ID（或它不是可写入的单行文本、多行文本、数字、下拉单选、单选字段）。'
    case 'untitled': return '宜搭没有返回这个字段的标题，只能按 ID 核对。'
    case 'control-mismatch': return `「${check.sourceLabel}」是${stockPrepYidaSourceField(check.source)?.type === 'number' ? '数字' : '文本'}，这个字段的控件对不上。`
    case 'exact-elsewhere': return `表单里叫「${check.sourceLabel}」的是 ${fieldList(flag.fields)}，确认没有选错列。`
    case 'similar-elsewhere': return `表单里还有 ${fieldList(flag.fields)} 也像「${check.sourceLabel}」，确认选的是对的那一列。`
    case 'name-unlike': return `所选字段的标题里没有「${check.sourceLabel}」的常见叫法，请确认。`
    case 'other-field-name': return `所选字段「${check.title}」是备料「${flag.owner}」的常见叫法，确认没有把「${flag.owner}」的列选给「${check.sourceLabel}」。`
    case 'same-title': return `表单里还有同名字段 ${fieldList(flag.fields)}，系统按组件 ID 写入，请确认 ID。`
  }
}
