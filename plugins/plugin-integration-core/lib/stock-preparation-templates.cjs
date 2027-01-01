'use strict'

// #2253 C1: stock-preparation table template + BOM-read feasibility gate.
// Schema-only and latent. It provisions no sheet, reads no PLM data, writes no
// MetaSheet rows, and exposes no runtime route. This mirrors the DF-T3a
// reference-mapping template contract: normalize a safe manifest and build an
// empty sheet structure that cannot carry customer rows or executable SQL.

const { scrubSecretStringValue } = require('./payload-redaction.cjs')

const STOCK_PREPARATION_FIELD_TYPES = Object.freeze(['string', 'number', 'boolean', 'date', 'select'])
const STOCK_PREPARATION_FIELD_OWNERSHIPS = Object.freeze(['plm_system', 'human_preserved'])
const STOCK_PREPARATION_OWNERSHIP_SET = new Set(STOCK_PREPARATION_FIELD_OWNERSHIPS)
const STOCK_PREPARATION_TYPE_SET = new Set(STOCK_PREPARATION_FIELD_TYPES)

// ---------------------------------------------------------------------------
// DISPLAY LANGUAGE of the tables provisioned from these templates.
//
// The first customer-facing deployment created every managed sheet with the
// English template names below. The operator could not read them, so 66 field
// headers and 4 sheet names were renamed BY HAND, directly against that
// deployment's database. That cost repeats at every customer until the
// templates carry the names themselves -- which is what the additive `labelZh`
// on each field and on each template's own sheet name is for.
//
// This product has no server-side deployment language: locale lives entirely in
// the web app (`apps/web/src/composables/useLocale.ts`, the `metasheet_locale`
// localStorage key), and the backend has never known which one a deployment
// speaks. So ONE narrow setting is introduced here, in the plugin's existing
// `MULTITABLE_STOCK_PREP_*` env style, and it is read in exactly one place.
//
// UNSET -- the state every deployment that exists today is in -- resolves to
// `en`, and every structure built from these templates is byte-for-byte what it
// is today.
const TEMPLATE_LABEL_LOCALE_ENV = 'MULTITABLE_STOCK_PREP_TABLE_LABEL_LOCALE'
const DEFAULT_TEMPLATE_LABEL_LOCALE = 'en'
const TEMPLATE_LABEL_LOCALES = Object.freeze(['en', 'zh-CN'])

// Accepts the spellings a human actually types into an env file, mirroring the
// web app's own normalization. Anything else -- including a typo -- resolves to
// English rather than throwing: a mis-spelled DISPLAY LANGUAGE must never be
// able to block provisioning of the tables themselves.
function normalizeTemplateLabelLocale(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase().replace(/_/g, '-') : ''
  if (raw === 'zh' || raw === 'zh-cn' || raw === 'zh-hans' || raw === 'zh-hans-cn') return 'zh-CN'
  return DEFAULT_TEMPLATE_LABEL_LOCALE
}

// THE one place the deployment's table-display language is read. Every builder
// below takes an explicit `locale` option that DEFAULTS to this, so a caller (or
// a test) can drive either leg without touching process.env while production
// keeps a single authority.
function resolveTemplateLabelLocale(env = process.env) {
  return normalizeTemplateLabelLocale(env ? env[TEMPLATE_LABEL_LOCALE_ENV] : undefined)
}

// Pick the display name of one labelled thing -- a field, or a template's own
// sheet name. `label` is always present and is the fallback; `labelZh` is purely
// additive and is used only when the deployment asked for Chinese.
function pickTemplateLabel(labelled, locale) {
  if (!labelled) return undefined
  if (normalizeTemplateLabelLocale(locale) === 'zh-CN' && typeof labelled.labelZh === 'string' && labelled.labelZh) {
    return labelled.labelZh
  }
  return labelled.label
}

// DEFAULT VIEW NAMES, beside the labels they belong with. A managed table is created
// with one grid view (a sheet with zero views cannot be opened, and blocks its base),
// and that view needs a human name in the SAME language the sheet and its columns got.
// These are labelled things exactly like a template or a field, so they go through the
// same `pickTemplateLabel` + `resolveTemplateLabelLocale` mechanism -- there is no second
// locale reader anywhere. With the locale unset, both resolve to the English name.
const STOCK_PREPARATION_DEFAULT_VIEW_LABELS = Object.freeze({
  // The canonical main table and every sandbox target.
  records: Object.freeze({ label: 'All Records', labelZh: '全部记录' }),
  // The confirmation-decision ledger.
  decisions: Object.freeze({ label: 'All Decisions', labelZh: '全部裁决' }),
})

// `options.locale` is the creation-time display language, defaulting -- like every other
// builder here -- to the deployment setting.
function pickDefaultViewName(kind, options = {}) {
  const labelled = STOCK_PREPARATION_DEFAULT_VIEW_LABELS[kind]
  if (!labelled) {
    throw new StockPreparationTemplateError(`unknown default view kind: ${String(kind)}`)
  }
  const locale = options.locale === undefined ? resolveTemplateLabelLocale() : options.locale
  return pickTemplateLabel(labelled, locale)
}

// B3: the display name of the stock-preparation OWN BASE (the plugin-owned system base the main
// table and the confirmation ledger are created in on a fresh install). A labelled thing like
// every view name above, through the same one locale reader -- zh-CN gives 备料, anything else
// the English name.
const STOCK_PREPARATION_OWN_BASE_LABEL = Object.freeze({ label: 'Stock preparation', labelZh: '备料' })

function pickOwnBaseName(options = {}) {
  const locale = options.locale === undefined ? resolveTemplateLabelLocale() : options.locale
  return pickTemplateLabel(STOCK_PREPARATION_OWN_BASE_LABEL, locale)
}

const REQUIRED_SYSTEM_FIELDS = Object.freeze([
  'projectNo',
  'idempotencyKey',
  'componentSourceId',
  'path',
  'totalQuantity',
  'active',
  'lastPlmRefreshRunId',
  'lastPlmRefreshDecision',
  'lastPlmConflictSummary',
])

// THE HUMAN WHITELIST -- the load-bearing vocabulary. Growing it is an INDEPENDENT
// DESIGN GATE (general-prep-execution-plan-20260722.md §3): every id listed here is
// simultaneously (a) refused to the apply-writer, so a PLM refresh can never write it
// (assertNoHumanFields, stock-preparation-apply-writer.cjs), (b) carried across a
// re-import by the carry policy, (c) required by the conflict-planner's drift check to
// equal the template's human band exactly, and (d) the only fields a suggestion operator
// may propose into. Adding an id here is therefore not a label change -- it is a
// simultaneous statement about four subsystems, which is why it may never be done by a
// repair verb or any other runtime path.
const HUMAN_PRESERVED_FIELD_IDS = Object.freeze([
  'materialType',
  'blankType',
  'stockPreparationStatus',
  'demandDate',
  'leadTimeDays',
  'notes',
  'procurementReply',
  'warehouseConfirmation',
  // 备料-time human decision: 自制 or 外购. See the field declaration on the main
  // template for why this is neither a PLM column nor an ERP column.
  'makeOrBuy',
  // The DEPARTMENTAL RESPONSE BAND. The legacy 备料 system carried purchasing and
  // warehouse as two separate 1:1 tables, each with its own typed completion flag and
  // real dates; that collapsed into one sheet, and only the two free-text remarks
  // survived. These four restore the machine-readable half.
  'procurementDone',
  'procurementReplyDate',
  'warehouseDone',
  'actualArrivalDate',
])

// MACHINE WRITE-BACK COLUMNS (R-71 ⑦.4 PR-4, plan D4). A column listed here is plm_system-owned -- so the
// project sheet's human write lock covers it automatically (stock-preparation-project-targets.cjs derives
// the lock set from ownership) and a person can never edit it -- but it is written by ONE originating
// machine path that is NOT the PLM refresh: today 发料确认日期 (`issueConfirmDate`), which the separate YiDa
// issue-confirm write-back (PR-5, not in this module) fills once a form is acknowledged. The K2 carry
// confirm (stock-preparation-confirm-writes.cjs) only COPIES an existing value onto the re-keyed successor
// row, into an empty cell (owner ruling 2026-11-17); it never originates or overwrites one.
//
// Every PLM refresh therefore treats these ids as OUTSIDE its writable band:
//   * the conflict planner drops them from the plm_system refresh band (beside RUN_FIELD_IDS) and THROWS
//     if one ever appears in an add record / update patch / change-plan patch / inactive patch;
//   * the apply writer refuses them on the same four payloads, and because its PR-8 one-re-read band is
//     derived from the planner's writable band, a write-back landing between plan and apply is "a column
//     the plugin does not write moved" (send the patch once more), never `machine_columns_moved`.
//
// It is NOT the human whitelist: growing HUMAN_PRESERVED_FIELD_IDS is an independent design gate and would
// make the column human-editable, which is the opposite of what a machine-recorded date means. It is not a
// third ownership either (that would move the ownership enum, the repair ownership check and pack
// classification). Frozen; every id is asserted below to be a non-key, non-required plm_system column of
// the frozen main template.
const MACHINE_WRITEBACK_FIELD_IDS = Object.freeze([
  'issueConfirmDate',
])

const FEASIBILITY_FORBIDDEN_MECHANISMS = Object.freeze([
  'raw_sql',
  'recursive_cte',
  'stored_procedure',
  'vendor_api_call',
])

// Keys that would smuggle rows, executable payloads, or customer business values
// into a schema-only manifest. Runtime slices must get values from the tenant
// workspace/source at execution time, not from this contract.
const FORBIDDEN_CONTENT_KEYS = Object.freeze([
  'rows',
  'records',
  'data',
  'values',
  'content',
  'sample',
  'payload',
  'payloadTemplate',
  'rawSql',
  'sql',
  'query',
  'storedProcedure',
])

class StockPreparationTemplateError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationTemplateError'
    this.details = details
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new StockPreparationTemplateError(`${field} is required`, { field })
  }
  return value.trim()
}

function optionalString(value, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new StockPreparationTemplateError(`${field} must be a string`, { field })
  }
  return value.trim()
}

function requiredBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new StockPreparationTemplateError(`${field} must be a boolean`, { field })
  }
  return value
}

function isSecretShaped(str) {
  return scrubSecretStringValue(str) !== str
}

function assertSafeSchemaString(value, field) {
  const str = requiredString(value, field)
  if (isSecretShaped(str)) {
    throw new StockPreparationTemplateError(`${field} must not be secret-shaped`, { field })
  }
  return str
}

// Additive Chinese display name, for a field or for a template's own sheet name.
// It NEVER replaces `label`: every reader that uses `label` today keeps seeing
// exactly the same string, and `labelZh` is consulted only by pickTemplateLabel.
function optionalLabelZh(input, field) {
  const labelZh = optionalString(input ? input.labelZh : undefined, field)
  if (!labelZh) return undefined
  if (isSecretShaped(labelZh)) {
    throw new StockPreparationTemplateError(`${field} must not be secret-shaped`, { field })
  }
  return labelZh
}

function assertNoContentKeys(input, field) {
  if (!isPlainObject(input)) return
  for (const key of FORBIDDEN_CONTENT_KEYS) {
    if (key in input) {
      throw new StockPreparationTemplateError(`${field} must not carry "${key}" (schema only)`, {
        field: field ? `${field}.${key}` : key,
      })
    }
  }
}

function normalizeOptionSource(input, field) {
  if (input === undefined || input === null) return undefined
  if (!isPlainObject(input)) {
    throw new StockPreparationTemplateError(`${field} must be an object`, { field })
  }
  assertNoContentKeys(input, field)
  const type = assertSafeSchemaString(input.type, `${field}.type`)
  if (!['config_info', 'contract'].includes(type)) {
    throw new StockPreparationTemplateError(`${field}.type must be config_info or contract`, { field: `${field}.type`, value: type })
  }
  const key = assertSafeSchemaString(input.key, `${field}.key`)
  return { type, key }
}

function normalizeField(field, index) {
  const at = `fields[${index}]`
  if (!isPlainObject(field)) {
    throw new StockPreparationTemplateError(`${at} must be an object`, { field: at })
  }
  assertNoContentKeys(field, at)
  for (const contentKey of ['value', 'default', 'options', 'values']) {
    if (contentKey in field) {
      throw new StockPreparationTemplateError(`${at} must not carry ${contentKey} (schema only, no customer values)`, {
        field: `${at}.${contentKey}`,
      })
    }
  }
  const id = assertSafeSchemaString(field.id, `${at}.id`)
  const label = assertSafeSchemaString(field.label || field.name || id, `${at}.label`)
  const type = assertSafeSchemaString(field.type, `${at}.type`)
  if (!STOCK_PREPARATION_TYPE_SET.has(type)) {
    throw new StockPreparationTemplateError(
      `${at}.type must be one of ${STOCK_PREPARATION_FIELD_TYPES.join(', ')}`,
      { field: `${at}.type`, value: type },
    )
  }
  const ownership = assertSafeSchemaString(field.ownership, `${at}.ownership`)
  if (!STOCK_PREPARATION_OWNERSHIP_SET.has(ownership)) {
    throw new StockPreparationTemplateError(
      `${at}.ownership must be one of ${STOCK_PREPARATION_FIELD_OWNERSHIPS.join(', ')}`,
      { field: `${at}.ownership`, value: ownership },
    )
  }
  const labelZh = optionalLabelZh(field, `${at}.labelZh`)
  const out = { id, label, type, ownership }
  if (labelZh) out.labelZh = labelZh
  if (field.required !== undefined) out.required = requiredBoolean(field.required, `${at}.required`)
  if (field.key !== undefined) out.key = requiredBoolean(field.key, `${at}.key`)
  const optionSource = normalizeOptionSource(field.optionSource, `${at}.optionSource`)
  if (optionSource) out.optionSource = optionSource

  if (ownership === 'human_preserved') {
    out.preserveOnRefresh = true
  } else if (field.preserveOnRefresh === true) {
    throw new StockPreparationTemplateError(`${at}.preserveOnRefresh must not be true for PLM/system fields`, {
      field: `${at}.preserveOnRefresh`,
    })
  }
  return out
}

function normalizeConflictStrategy(input = {}) {
  const strategy = input === undefined || input === null ? {} : input
  if (!isPlainObject(strategy)) {
    throw new StockPreparationTemplateError('conflictStrategy must be an object', { field: 'conflictStrategy' })
  }
  assertNoContentKeys(strategy, 'conflictStrategy')
  return {
    addMissing: strategy.addMissing !== undefined ? requiredBoolean(strategy.addMissing, 'conflictStrategy.addMissing') : true,
    refreshPlmSystemFields: strategy.refreshPlmSystemFields !== undefined ? requiredBoolean(strategy.refreshPlmSystemFields, 'conflictStrategy.refreshPlmSystemFields') : true,
    preserveHumanFields: strategy.preserveHumanFields !== undefined ? requiredBoolean(strategy.preserveHumanFields, 'conflictStrategy.preserveHumanFields') : true,
    duplicatePolicy: optionalString(strategy.duplicatePolicy, 'conflictStrategy.duplicatePolicy') || 'skip_or_conflict',
    missingFromPlmPolicy: optionalString(strategy.missingFromPlmPolicy, 'conflictStrategy.missingFromPlmPolicy') || 'mark_inactive',
    deleteByDefault: strategy.deleteByDefault !== undefined ? requiredBoolean(strategy.deleteByDefault, 'conflictStrategy.deleteByDefault') : false,
  }
}

function normalizeFeasibilityRelation(input, index) {
  const at = `feasibilityGate.relationDescriptors[${index}]`
  if (!isPlainObject(input)) {
    throw new StockPreparationTemplateError(`${at} must be an object`, { field: at })
  }
  assertNoContentKeys(input, at)
  const relation = {
    id: assertSafeSchemaString(input.id, `${at}.id`),
    kind: assertSafeSchemaString(input.kind, `${at}.kind`),
  }
  if (!['root_by_project', 'children_by_parent'].includes(relation.kind)) {
    throw new StockPreparationTemplateError(`${at}.kind must be root_by_project or children_by_parent`, {
      field: `${at}.kind`,
      value: relation.kind,
    })
  }
  for (const key of ['object', 'matchField', 'parentField', 'childField', 'sourceIdField']) {
    const value = optionalString(input[key], `${at}.${key}`)
    if (value !== undefined) {
      if (isSecretShaped(value)) {
        throw new StockPreparationTemplateError(`${at}.${key} must not be secret-shaped`, { field: `${at}.${key}` })
      }
      relation[key] = value
    }
  }
  if (relation.kind === 'root_by_project') {
    for (const key of ['matchField', 'sourceIdField']) {
      if (!relation[key]) {
        throw new StockPreparationTemplateError(`${at}.${key} is required for root_by_project`, {
          field: `${at}.${key}`,
        })
      }
    }
  }
  if (relation.kind === 'children_by_parent') {
    for (const key of ['parentField', 'childField', 'sourceIdField']) {
      if (!relation[key]) {
        throw new StockPreparationTemplateError(`${at}.${key} is required for children_by_parent`, {
          field: `${at}.${key}`,
        })
      }
    }
  }
  return relation
}

function normalizeBomReadFeasibilityGate(input) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTemplateError('feasibilityGate must be an object', { field: 'feasibilityGate' })
  }
  assertNoContentKeys(input, 'feasibilityGate')
  const mode = assertSafeSchemaString(input.mode, 'feasibilityGate.mode')
  if (mode !== 'flat_parameterized_reads') {
    throw new StockPreparationTemplateError('feasibilityGate.mode must be flat_parameterized_reads', {
      field: 'feasibilityGate.mode',
      value: mode,
    })
  }
  const sourceKind = assertSafeSchemaString(input.sourceKind, 'feasibilityGate.sourceKind')
  if (sourceKind !== 'data-source:sql-readonly') {
    throw new StockPreparationTemplateError('feasibilityGate.sourceKind must be data-source:sql-readonly', {
      field: 'feasibilityGate.sourceKind',
      value: sourceKind,
    })
  }
  const matchField = assertSafeSchemaString(input.matchField, 'feasibilityGate.matchField')
  if (matchField !== 'FileCode') {
    throw new StockPreparationTemplateError('feasibilityGate.matchField must be FileCode for v1', {
      field: 'feasibilityGate.matchField',
      value: matchField,
    })
  }
  const status = optionalString(input.status, 'feasibilityGate.status') || 'requires_customer_schema'
  if (!['requires_customer_schema', 'confirmed_flat_reads'].includes(status)) {
    throw new StockPreparationTemplateError('feasibilityGate.status must be requires_customer_schema or confirmed_flat_reads', {
      field: 'feasibilityGate.status',
      value: status,
    })
  }
  const forbiddenMechanisms = Array.isArray(input.forbiddenMechanisms)
    ? input.forbiddenMechanisms.map((value, index) => assertSafeSchemaString(value, `feasibilityGate.forbiddenMechanisms[${index}]`))
    : [...FEASIBILITY_FORBIDDEN_MECHANISMS]
  for (const mechanism of FEASIBILITY_FORBIDDEN_MECHANISMS) {
    if (!forbiddenMechanisms.includes(mechanism)) {
      throw new StockPreparationTemplateError(`feasibilityGate.forbiddenMechanisms must include ${mechanism}`, {
        field: 'feasibilityGate.forbiddenMechanisms',
        missing: mechanism,
      })
    }
  }
  const relationDescriptors = Array.isArray(input.relationDescriptors)
    ? input.relationDescriptors.map(normalizeFeasibilityRelation)
    : []
  const kinds = new Set(relationDescriptors.map((relation) => relation.kind))
  for (const required of ['root_by_project', 'children_by_parent']) {
    if (!kinds.has(required)) {
      throw new StockPreparationTemplateError(`feasibilityGate.relationDescriptors must include ${required}`, {
        field: 'feasibilityGate.relationDescriptors',
        missing: required,
      })
    }
  }
  return {
    mode,
    sourceKind,
    matchField,
    sourceIdField: optionalString(input.sourceIdField, 'feasibilityGate.sourceIdField') || 'OBJ_ID',
    status,
    forbiddenMechanisms,
    relationDescriptors,
  }
}

function normalizeStockPreparationTemplate(input) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTemplateError('template must be a plain object')
  }
  assertNoContentKeys(input, 'template')
  const fields = Array.isArray(input.fields) ? input.fields.map(normalizeField) : []
  if (fields.length === 0) {
    throw new StockPreparationTemplateError('fields must be a non-empty array', { field: 'fields' })
  }
  const byId = new Map(fields.map((field) => [field.id, field]))
  // 旧主表可以缺列，其他字段不能通过配置放宽检查。
  const unit = byId.get('designUnit')
  if (unit?.ownership === 'plm_system') unit.optionalColumn = true
  if (byId.size !== fields.length) {
    throw new StockPreparationTemplateError('field ids must be unique', { field: 'fields' })
  }
  for (const required of REQUIRED_SYSTEM_FIELDS) {
    const field = byId.get(required)
    if (!field || field.ownership !== 'plm_system') {
      throw new StockPreparationTemplateError(`template must include PLM/system field ${required}`, {
        field: 'fields',
        missing: required,
      })
    }
  }
  for (const required of HUMAN_PRESERVED_FIELD_IDS) {
    const field = byId.get(required)
    if (!field || field.ownership !== 'human_preserved' || field.preserveOnRefresh !== true) {
      throw new StockPreparationTemplateError(`template must include human-preserved field ${required}`, {
        field: 'fields',
        missing: required,
      })
    }
  }
  const keyFields = Array.isArray(input.keyFields)
    ? input.keyFields.map((value, index) => assertSafeSchemaString(value, `keyFields[${index}]`))
    : ['idempotencyKey']
  if (!keyFields.includes('idempotencyKey')) {
    throw new StockPreparationTemplateError('keyFields must include idempotencyKey', { field: 'keyFields' })
  }
  const labelZh = optionalLabelZh(input, 'labelZh')
  return {
    id: assertSafeSchemaString(input.id, 'id'),
    objectId: assertSafeSchemaString(input.objectId || input.id, 'objectId'),
    label: assertSafeSchemaString(input.label || input.name || input.id, 'label'),
    ...(labelZh ? { labelZh } : {}),
    version: optionalString(input.version, 'version') || 'v1',
    keyFields,
    feasibilityGate: normalizeBomReadFeasibilityGate(input.feasibilityGate),
    conflictStrategy: normalizeConflictStrategy(input.conflictStrategy),
    fields,
  }
}

// `options.locale` is the CREATION-TIME display language. Omitted, it resolves to
// the deployment setting, which is `en` unless a deployment opted in -- so the
// structure this returns is unchanged for every deployment that exists today.
// Field IDS, order, types and required-ness never depend on it; only the human
// display names do.
function buildSheetStructureFromTemplate(template, options = {}) {
  const normalized = normalizeStockPreparationTemplate(template)
  const locale = options.locale === undefined ? resolveTemplateLabelLocale() : options.locale
  return {
    objectId: normalized.objectId,
    label: pickTemplateLabel(normalized, locale),
    keyFields: normalized.keyFields.slice(),
    fields: normalized.fields.map((field, order) => {
      const out = {
        id: field.id,
        name: pickTemplateLabel(field, locale),
        type: field.type,
        order,
      }
      if (field.required) out.property = { validation: [{ type: 'required' }] }
      return out
    }),
    rows: [],
  }
}

function summarizeTemplateForEvidence(template) {
  const normalized = normalizeStockPreparationTemplate(template)
  return {
    id: normalized.id,
    objectId: normalized.objectId,
    version: normalized.version,
    feasibilityGate: {
      mode: normalized.feasibilityGate.mode,
      sourceKind: normalized.feasibilityGate.sourceKind,
      matchField: normalized.feasibilityGate.matchField,
      status: normalized.feasibilityGate.status,
      forbiddenMechanisms: normalized.feasibilityGate.forbiddenMechanisms.slice(),
      relationDescriptorKinds: normalized.feasibilityGate.relationDescriptors.map((relation) => relation.kind),
    },
    fieldOwnership: normalized.fields.map((field) => ({
      id: field.id,
      ownership: field.ownership,
      type: field.type,
      required: field.required === true,
      optionSource: field.optionSource ? { ...field.optionSource } : undefined,
    })),
    humanPreservedFields: normalized.fields
      .filter((field) => field.ownership === 'human_preserved')
      .map((field) => field.id),
    plmSystemFields: normalized.fields
      .filter((field) => field.ownership === 'plm_system')
      .map((field) => field.id),
    conflictStrategy: { ...normalized.conflictStrategy },
  }
}

function normalizeStockPreparationMvpTableTemplate(input) {
  if (!isPlainObject(input)) {
    throw new StockPreparationTemplateError('mvp table template must be a plain object')
  }
  assertNoContentKeys(input, 'mvpTable')
  const fields = Array.isArray(input.fields) ? input.fields.map(normalizeField) : []
  if (fields.length === 0) {
    throw new StockPreparationTemplateError('mvp table fields must be a non-empty array', { field: 'fields' })
  }
  const byId = new Map(fields.map((field) => [field.id, field]))
  if (byId.size !== fields.length) {
    throw new StockPreparationTemplateError('mvp table field ids must be unique', { field: 'fields' })
  }
  const keyFields = Array.isArray(input.keyFields)
    ? input.keyFields.map((value, index) => assertSafeSchemaString(value, `keyFields[${index}]`))
    : []
  if (!keyFields.length) {
    throw new StockPreparationTemplateError('mvp table keyFields must be a non-empty array', { field: 'keyFields' })
  }
  for (const keyField of keyFields) {
    if (!byId.has(keyField)) {
      throw new StockPreparationTemplateError(`mvp table key field ${keyField} must exist`, {
        field: 'keyFields',
        missing: keyField,
      })
    }
  }
  const requiredFields = Array.isArray(input.requiredFields)
    ? input.requiredFields.map((value, index) => assertSafeSchemaString(value, `requiredFields[${index}]`))
    : keyFields.slice()
  for (const required of requiredFields) {
    const field = byId.get(required)
    if (!field) {
      throw new StockPreparationTemplateError(`mvp table required field ${required} must exist`, {
        field: 'requiredFields',
        missing: required,
      })
    }
    if (field.required !== true) {
      throw new StockPreparationTemplateError(`mvp table required field ${required} must be marked required`, {
        field: required,
      })
    }
  }
  const labelZh = optionalLabelZh(input, 'labelZh')
  return {
    id: assertSafeSchemaString(input.id, 'id'),
    objectId: assertSafeSchemaString(input.objectId || input.id, 'objectId'),
    label: assertSafeSchemaString(input.label || input.name || input.id, 'label'),
    ...(labelZh ? { labelZh } : {}),
    version: optionalString(input.version, 'version') || 'v1',
    role: optionalString(input.role, 'role') || 'supporting',
    keyFields,
    requiredFields,
    fields,
  }
}

// Same locale contract as buildSheetStructureFromTemplate. The nine frozen MVP
// templates carry no `labelZh`, so they are unaffected in either leg; the
// confirmation-decision LEDGER, which does carry one, is created readable.
function buildSheetStructureFromMvpTableTemplate(template, options = {}) {
  const normalized = normalizeStockPreparationMvpTableTemplate(template)
  const locale = options.locale === undefined ? resolveTemplateLabelLocale() : options.locale
  return {
    objectId: normalized.objectId,
    label: pickTemplateLabel(normalized, locale),
    keyFields: normalized.keyFields.slice(),
    fields: normalized.fields.map((field, order) => {
      const out = {
        id: field.id,
        name: pickTemplateLabel(field, locale),
        type: field.type,
        order,
      }
      if (field.required) out.property = { validation: [{ type: 'required' }] }
      return out
    }),
    rows: [],
  }
}

function summarizeMvpTableTemplatesForEvidence(templates) {
  const tableTemplates = templates || STOCK_PREPARATION_MVP_TABLE_TEMPLATES
  return {
    tableCount: tableTemplates.length,
    tables: tableTemplates.map((template) => {
      const normalized = normalizeStockPreparationMvpTableTemplate(template)
      return {
        id: normalized.id,
        objectId: normalized.objectId,
        version: normalized.version,
        role: normalized.role,
        keyFields: normalized.keyFields.slice(),
        requiredFields: normalized.requiredFields.slice(),
        fieldCounts: {
          total: normalized.fields.length,
          plmSystem: normalized.fields.filter((field) => field.ownership === 'plm_system').length,
          humanPreserved: normalized.fields.filter((field) => field.ownership === 'human_preserved').length,
          required: normalized.fields.filter((field) => field.required === true).length,
        },
        optionSources: normalized.fields
          .filter((field) => field.optionSource)
          .map((field) => ({
            field: field.id,
            type: field.optionSource.type,
            key: field.optionSource.key,
          })),
      }
    }),
  }
}

// `extra` carries the optional per-field flags -- `required`, `key`, `optionSource`
// -- and `labelZh`, the field's Chinese display name. `labelZh` is ADDITIVE: `label`
// stays the English/fallback name every existing reader already uses, and only a
// deployment that asked for Chinese ever creates the column with `labelZh`.
function field(id, label, type, ownership, extra = {}) {
  return { id, label, type, ownership, ...extra }
}

const STOCK_PREPARATION_MAIN_TABLE_TEMPLATE = Object.freeze(normalizeStockPreparationTemplate({
  id: 'plm.stock-preparation.main.v1',
  objectId: 'plm_stock_preparation_main',
  label: 'PLM Stock Preparation Main',
  labelZh: '备料主表',
  version: 'v1',
  keyFields: ['idempotencyKey'],
  feasibilityGate: {
    mode: 'flat_parameterized_reads',
    sourceKind: 'data-source:sql-readonly',
    matchField: 'FileCode',
    sourceIdField: 'OBJ_ID',
    status: 'requires_customer_schema',
    forbiddenMechanisms: FEASIBILITY_FORBIDDEN_MECHANISMS,
    relationDescriptors: [
      {
        id: 'root-by-project-filecode',
        kind: 'root_by_project',
        matchField: 'FileCode',
        sourceIdField: 'OBJ_ID',
      },
      {
        id: 'children-by-parent-source-id',
        kind: 'children_by_parent',
        parentField: 'parentSourceId',
        childField: 'componentSourceId',
        sourceIdField: 'OBJ_ID',
      },
    ],
  },
  conflictStrategy: {
    addMissing: true,
    refreshPlmSystemFields: true,
    preserveHumanFields: true,
    duplicatePolicy: 'skip_or_conflict',
    missingFromPlmPolicy: 'mark_inactive',
    deleteByDefault: false,
  },
  fields: [
    field('projectNo', 'Project No', 'string', 'plm_system', { required: true, labelZh: '项目号' }),
    field('idempotencyKey', 'Idempotency Key', 'string', 'plm_system', { required: true, key: true, labelZh: '唯一键' }),
    // 规格 P(owner 2026-09-15):PLM 物料ID / BOM 路径 / 组件规格 三个中文名只影响**新装**的建表名 —— labelZh
    // 只在 pickTemplateLabel 建表那一刻被读,从不当改名用;既有安装(222)按现有名字不动。
    field('componentSourceId', 'Component Source ID', 'string', 'plm_system', { required: true, labelZh: 'PLM 物料ID' }),
    field('parentSourceId', 'Parent Source ID', 'string', 'plm_system', { labelZh: '父件源ID' }),
    // 父组件图号 / 父组件名称. The WORKING SHEET has always denormalized the PLM columns a human
    // needs in front of their eyes (图号/名称/材料/总用量 below); the parent was the exception —
    // only ever an OBJ_ID (`parentSourceId` above), which nobody can read. These two close that
    // gap on EXACTLY the terms the snapshot line's own parentName was added on (#5436): OPTIONAL
    // and plm_system-owned, so rows written before this change simply carry no such column and
    // nothing downstream may require one, and EXISTING INSTALLS gain the columns through the
    // additive W2 repair verb (repairStockPreparationCanonicalTarget) rather than a migration.
    //
    // They are DENORMALIZED, not authoritative: the immutable versioned record of what PLM said
    // remains plm_stock_preparation_bom_snapshot_line. Both sides resolve the parent through the
    // same in-batch parent index (stock-preparation-expansion-snapshot-mapper.cjs buildParentIndex,
    // reused by stock-preparation-conflict-planner.cjs), so they cannot disagree about who the
    // parent is. A root row has no parent and therefore no value — absence, not an empty string.
    //
    // THE IDS ARE NOT `parentDrawing`/`parentName`/`spec` — deliberately, and not a style choice.
    // `ext_` extension ids are governed as a DISJOINT namespace whose suffix may never equal a
    // frozen template field id (stock-preparation-extension-namespace.cjs, FIELD_ID_TEMPLATE_
    // COLLISION — the rule exists precisely for "a NEW frozen template field added under the same
    // bare name"). When these three columns were added they reached the sheet ONLY as pack columns,
    // and the pack of that day owned `ext_parentDrawingNo`, `ext_parentName` and `ext_spec`
    // (lib/customer-packs/factory-a.rehearsal.cjs; the parent pair was retired from the pack on
    // 2026-09-15, but it stays INSTALLED on existing deployments). Freezing `parentName` or `spec`
    // would make every install carrying those columns fail its own pack validation. So the ids follow the main
    // table's OWN vocabulary instead — `componentCode` is 图号 here, therefore 父组件图号 is
    // `parentComponentCode` — which collides with nothing and reads as a first-class column.
    //
    // 正本(owner 2026-09-15 裁决「留模板对,改中文名,备料包去掉那一对,导出改读模板对」):这两列是
    // 父组件图号 / 父组件名称 的唯一持有者。客户包曾另声明一对同名派生副本(`ext_parentDrawingNo` /
    // `ext_parentName`,F1c-b,由规划器从这两列抄值),现已从包声明、规划器派生与导出读侧一起撤掉。
    // 既有安装上那两列与其值原样保留(受管字段守卫也不允许删),只是不再有写手。
    field('parentComponentCode', 'Parent Component Code', 'string', 'plm_system', { labelZh: '父组件图号' }),
    field('parentComponentName', 'Parent Component Name', 'string', 'plm_system', { labelZh: '父组件名称' }),
    field('path', 'BOM Path', 'string', 'plm_system', { required: true, labelZh: 'BOM 路径' }),
    field('depth', 'BOM Depth', 'number', 'plm_system', { labelZh: 'BOM层级' }),
    // 图号, deliberately NOT a translation of "Component Code". The customer's own
    // PLM calls this column `IdentityNo` 图号 and the legacy 备料 system used the
    // same word -- the table speaks the customer's vocabulary, not ours.
    field('componentCode', 'Component Code', 'string', 'plm_system', { labelZh: '图号' }),
    field('componentName', 'Component Name', 'string', 'plm_system', { labelZh: '名称' }),
    // 规格 — one of the seven fields a 备料 pull must carry, and until now reaching the working
    // sheet ONLY as a customer-pack extension column (`ext_spec`). Native here, on the same terms
    // as the two parent columns above (id likewise not `spec`, for the namespace reason spelled
    // out there), and fed from the same DECLARED read-plan slot the snapshot line's `spec` is fed
    // from (readPlan.part.specField, absent by default — stock-preparation-bom-expansion.cjs).
    // A deployment that declares no spec column persists no spec: an empty column, never a
    // guessed source column.
    // labelZh 「组件规格」 而不是 「规格」(owner 2026-09-15):导出表头仍是 规格(prep-line-export 自己的
    // label,不读这里);模板列名与客户包 `ext_spec` 的 「规格」 不再同名,新装的表两列分得开。
    field('componentSpec', 'Component Specification', 'string', 'plm_system', { labelZh: '组件规格' }),
    field('material', 'Material', 'string', 'plm_system', { labelZh: '材料' }),
    field('sourceVersion', 'PLM Source Version', 'string', 'plm_system', { labelZh: '源版本' }),
    field('rawQuantity', 'Raw Quantity', 'number', 'plm_system', { labelZh: '单层用量' }),
    field('totalQuantity', 'Total Quantity', 'number', 'plm_system', { required: true, labelZh: '总用量' }),
    field('active', 'Active', 'boolean', 'plm_system', { required: true, labelZh: '有效' }),
    field('lastPlmRefreshRunId', 'Last PLM Refresh Run ID', 'string', 'plm_system', { labelZh: '最近刷新RunID' }),
    field('lastPlmRefreshAt', 'Last PLM Refresh At', 'date', 'plm_system', { labelZh: '最近刷新时间' }),
    field('lastPlmRefreshDecision', 'Last PLM Refresh Decision', 'select', 'plm_system', {
      labelZh: '最近刷新决定',
      optionSource: { type: 'contract', key: 'plm_stock_preparation_decision_v1' },
    }),
    field('lastPlmConflictSummary', 'Last PLM Conflict Summary', 'string', 'plm_system', { labelZh: '冲突摘要' }),
    field('materialType', 'Material Type', 'select', 'human_preserved', {
      labelZh: '材料类型',
      optionSource: { type: 'config_info', key: 'material_type' },
    }),
    field('blankType', 'Blank Type', 'select', 'human_preserved', {
      labelZh: '毛胚类型',
      optionSource: { type: 'config_info', key: 'blank_type' },
    }),
    field('stockPreparationStatus', 'Stock Preparation Status', 'select', 'human_preserved', {
      labelZh: '备料状态',
      optionSource: { type: 'config_info', key: 'stock_preparation_status' },
    }),
    field('demandDate', 'Demand Date', 'date', 'human_preserved', { labelZh: '需求日期' }),
    field('leadTimeDays', 'Lead Time Days', 'number', 'human_preserved', { labelZh: '提前周期(天)' }),
    field('notes', 'Notes', 'string', 'human_preserved', { labelZh: '备注' }),
    field('procurementReply', 'Procurement Reply', 'string', 'human_preserved', { labelZh: '采购回复' }),
    field('warehouseConfirmation', 'Warehouse Confirmation', 'string', 'human_preserved', { labelZh: '仓库确认' }),

    // ------------------------------------------------------------------
    // 自制/外购 -- THE FORK. Appended, never interleaved: every column above keeps
    // the order value it has today, so an existing deployment's grid does not move.
    //
    // WHY IT IS HUMAN-OWNED AND NOT SOURCED. It was investigated as an upstream
    // attribute first: the customer's PLM part dictionary (DN_PM_PartExAttrInfo, 73
    // rows / 21 active) carries 客户名称 / 产品编号 / 设备规格 / 重量 / 总重 / 备注 /
    // 名称 / 图号 / 材料 / 型号 / 品牌 / 描述 / 技术要求 / 物料编码 / 旧编码 / 供货范围 /
    // 表面处理 / 包装运输 / 特殊要求 / 制造·检验验收标准 / 规格 -- and no make-or-buy
    // attribute at all. It is a 备料-time decision a human makes, so it is
    // human_preserved and a PLM refresh may never write it.
    //
    // WHY IT MATTERS STRUCTURALLY. Every row today unconditionally carries BOTH
    // `procurementReply` and `warehouseConfirmation`, so the model cannot express
    // WHICH follow-up a given row concerns. This column is the fork that makes
    // 采购跟进 and 仓库跟进 separable. It is a FIELD, not a router: nothing in this
    // module or its callers branches on it, and no auto-assignment reads it.
    //
    // NO VOCABULARY IS FROZEN HERE, deliberately -- and that is the codebase
    // convention, not a shortcut. `normalizeField` above REFUSES `options` /
    // `values` / `value` / `default` on any field descriptor ("schema only, no
    // customer values"), so a select column names a SOURCE and never a literal set.
    // The customer's real 自制/外购 vocabulary lives in their own `config_info`
    // dictionary and reaches the column two supported ways, exactly as
    // `materialType` / `blankType` / `stockPreparationStatus` do: the option-sync
    // preset (field-option-sync-contract.cjs, `make_or_buy` → `makeOrBuy`), or a
    // customer pack's `optionSets` entry. A platform-side default list would be a
    // vocabulary we cannot justify for any specific factory.
    field('makeOrBuy', 'Make or Buy', 'select', 'human_preserved', {
      labelZh: '自制/外购',
      optionSource: { type: 'config_info', key: 'make_or_buy' },
    }),

    // ------------------------------------------------------------------
    // THE DEPARTMENTAL RESPONSE BAND.
    //
    // The legacy 备料 system had three 1:1 tables (`stock_info` + `purchase_info` +
    // `warehouse_info`); purchasing and warehouse each had a typed `is_done`
    // completion flag and real dates. That collapsed into ONE sheet, and only the
    // two free-text remarks (`procurementReply` / `warehouseConfirmation`, kept
    // above unchanged) survived the collapse. With no machine-readable completion
    // state, a handoff/notification flow has nothing to advance on.
    //
    // `boolean` is the platform's checkbox-shaped type and is in
    // STOCK_PREPARATION_FIELD_TYPES, so the completion markers are booleans rather
    // than a select over a two-value vocabulary nobody has to maintain.
    //
    // These are FIELDS, NOT A WORKFLOW ENGINE. There is no state machine, no
    // ordering constraint between the flag and the date, and nothing that clears
    // one when the other changes -- a sibling PR owns the turn signal.
    //
    // All four are human_preserved, so `preserveOnRefresh: true` is DERIVED by
    // normalizeField (never authored) and the apply-writer's `assertNoHumanFields`
    // wall refuses them to every PLM refresh the moment they join
    // HUMAN_PRESERVED_FIELD_IDS above.
    field('procurementDone', 'Procurement Done', 'boolean', 'human_preserved', { labelZh: '采购完成' }),
    field('procurementReplyDate', 'Procurement Reply Date', 'date', 'human_preserved', { labelZh: '采购回复日期' }),
    field('warehouseDone', 'Warehouse Done', 'boolean', 'human_preserved', { labelZh: '仓库完成' }),
    // 实际到货日期 -- what actually arrived and when, deliberately NOT a second
    // demand date. `demandDate` (需求日期) stays production-owned above.
    field('actualArrivalDate', 'Actual Arrival Date', 'date', 'human_preserved', { labelZh: '实际到货日期' }),

    // ------------------------------------------------------------------
    // R-71 ⑦.4 PR-4 -- two columns, appended in ONE template change so an existing project sheet needs
    // exactly one repair (PR-3: the project-sheet repair route adds missing template columns and locks
    // them). Until that repair has run on a sheet, its pull stops with a recoverable 422
    // TARGET_SCHEMA_INCOMPLETE; nothing is written and running the repair clears it.
    //
    // 发料确认日期. plm_system so a person can never edit it (the lock set is derived from ownership), and
    // listed in MACHINE_WRITEBACK_FIELD_IDS above so a PLM refresh never writes it either: its only
    // originating writer is the YiDa issue-confirm write-back (PR-5); the carry confirm copies an existing
    // value onto the re-keyed successor (empty cell only). The id is not `materialCode` or anything else a pack
    // `ext_` column already ends with (stock-preparation-extension-namespace.cjs refuses such a pair).
    field('issueConfirmDate', 'Issue Confirm Date', 'date', 'plm_system', { labelZh: '发料确认日期' }),
    // 项目规格型号. An EMPTY column for now: which PLM attribute it denormalizes is field question F1, still
    // open, so nothing in the read plan or the planner produces a `projectSpecModel` key -- the column
    // stays empty (a pull never invents a source column). Filling it is a later slice (PR-6).
    field('projectSpecModel', 'Project Spec Model', 'string', 'plm_system', { labelZh: '项目规格型号' }),
    field('designUnit', 'Design Unit', 'string', 'plm_system', { labelZh: '单位' }),
  ],
}))

function withOptionalColumns(template) {
  const missing = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.filter(field =>
    field.optionalColumn && !template.fields.some(current => current.id === field.id))
  return missing.length ? { ...template, fields: template.fields.concat(missing) } : template
}

// MACHINE_WRITEBACK_FIELD_IDS checked against the frozen template at load, not trusted: each id must be a
// plm_system column (so the human lock covers it), never the key or a REQUIRED_SYSTEM_FIELDS member (a
// refresh must be able to build a whole row without it), and never on the human whitelist.
function assertMachineWritebackContract({
  template = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  machineWritebackFieldIds = MACHINE_WRITEBACK_FIELD_IDS,
} = {}) {
  const byId = new Map((template.fields || []).map((entry) => [entry.id, entry]))
  for (const fieldId of machineWritebackFieldIds) {
    const entry = byId.get(fieldId)
    if (!entry) {
      throw new StockPreparationTemplateError(`machine write-back field is not a template column: ${fieldId}`)
    }
    if (entry.ownership !== 'plm_system') {
      throw new StockPreparationTemplateError(`machine write-back field must be plm_system: ${fieldId}`)
    }
    if (entry.key === true || (template.keyFields || []).includes(fieldId) || entry.required === true
      || REQUIRED_SYSTEM_FIELDS.includes(fieldId) || HUMAN_PRESERVED_FIELD_IDS.includes(fieldId)) {
      throw new StockPreparationTemplateError(`machine write-back field must be an optional non-key column: ${fieldId}`)
    }
  }
  return true
}

assertMachineWritebackContract()

// ---------------------------------------------------------------------------
// 备料填写视图 — THE FILL VIEW's CONTRACT (ids only, never values).
//
// WHY A VIEW AND NOT A TEMPLATE CHANGE. The first real deployment's main table shows all 33
// columns, 12 of which are machine plumbing the person filling the sheet can do nothing with
// (源ID/路径/层级/刷新痕迹). A template edit cannot fix that: an EXISTING object is either
// already ready or refused, never re-described (see stock-preparation-target-provisioning.cjs,
// `buildStockPreparationTargetDescriptor`), so nothing in the template can hide a column on a
// table that already exists. A VIEW can, it works on existing installs, and it carries the
// sort/group/filter the same operator asked for. Nothing here renames or drops a column.
//
// IT IS DISPLAY, NOT PERMISSION. `hidden_field_ids` is read by the grid; field permissions,
// the export projection and the apply writer do not consult it and must not be told they do.
// Anyone who may open the sheet may unhide these columns.
//
// THE TWO VIEW IDS LIVE HERE TOGETHER so no module can hold a private copy of either. The
// fill view is the plugin's OWN view (`prep-fill`); `default` is the HOST's default-view id
// (packages/core-backend/src/multitable/provisioning.ts, DEFAULT_OBJECT_VIEW_LOGICAL_ID),
// mirrored by the board suite. They must never be the same token: the default view is the one
// a deployment may have hand-tuned, and `ensureObjectDefaultView`'s never-touch-existing-views
// guarantee is exactly what an upsert onto `default` would hole.
const STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID = 'prep-fill'
const STOCK_PREPARATION_DEFAULT_VIEW_LOGICAL_ID = 'default'

const STOCK_PREPARATION_FILL_VIEW_LABEL = Object.freeze({
  label: 'Stock Preparation Fill',
  labelZh: '备料填写视图',
})

// The 12 plm_system columns the fill view hides — the exact set the customer pointed at.
// Every id is asserted below to be a plm_system column of the frozen main template, so this
// list can never hide a human-owned column (the band a person fills) by a typo or a rename.
// `parentComponentCode` / `parentComponentName` / `componentSpec` 不在这张清单里,而且不该在:
//   * 它们是填表人要看的列(父组件图号 / 父组件名称 / 组件规格),这张清单是**全局常量**,藏了就是
//     对所有部署都藏。
//   * `parentComponentCode` 更是藏不得:这张视图按它分组、按它排序,`assertFillViewContract` 明文
//     拒绝「排序/分组用一列却把它藏起来」。
//   历史:F1c 时客户包另装着一对同名派生副本(`ext_parentDrawingNo` / `ext_parentName`),222 上两套
//   并存确实重复;当时替 owner 定的口径是「只在装了包的部署上藏包列」,而视图描述符读不到已装字段,
//   所以没动。owner 2026-09-15 裁决走了另一条路:**留模板对做正本,包不再声明那一对副本**(声明、
//   规划器派生、导出读侧一起撤),于是这里没有东西要藏;既有安装上那两列由运维在 All Records 视图
//   里隐藏,不归这张清单管(它只能点名模板 id,`ensureStockPreparationFillView` 会拒掉 ext_ id)。
const STOCK_PREPARATION_FILL_VIEW_HIDDEN_FIELD_IDS = Object.freeze([
  'idempotencyKey',
  'componentSourceId',
  'parentSourceId',
  'path',
  'depth',
  'sourceVersion',
  'rawQuantity',
  'active',
  'lastPlmRefreshRunId',
  'lastPlmRefreshAt',
  'lastPlmRefreshDecision',
  'lastPlmConflictSummary',
])

// 按父组件分组、组内按图号排序 — the legacy 备料 system's own order
// (`order by parent_component_code, component_sort_id`), expressed with the columns this
// table actually has. Ascending only; `desc` is written explicitly so the stored shape is
// the one the grid and the meta route parse (`sortInfo.rules[].desc`).
// F1c 的差距,明说:导出走的是深度优先 BOM 树序(prep-line-export `orderRowsAsBomTree`),而视图
// 排序表达不了树 —— 它只有「按列排」。第二键也换不成 明细排序号:那一列只存在于客户包
// (`ext_componentSortNo`),而 `ensureStockPreparationFillView` 要求视图点名的每个 id 都在**模板**
// 里(否则视图会指向一堆不存在的列)。所以视图保持「按父组件图号分组、组内按图号」,树序只在导出
// 里有;冻结模板哪天真有了 明细排序号 列,第二键就该换成它。
const STOCK_PREPARATION_FILL_VIEW_SORT_FIELD_IDS = Object.freeze(['parentComponentCode', 'componentCode'])
const STOCK_PREPARATION_FILL_VIEW_GROUP_FIELD_IDS = Object.freeze(['parentComponentCode'])
// A refresh MARKS rows inactive rather than deleting them (`missingFromPlmPolicy: 'mark_inactive'`),
// so a fill view that did not filter would show rows PLM no longer reports beside live ones.
const STOCK_PREPARATION_FILL_VIEW_ACTIVE_FILTER_FIELD_ID = 'active'

// Consistency between this contract and the frozen template, checked at load rather than
// trusted: an id that is not a plm_system column of the main table, a sort/group column that
// is hidden (a group header nobody can see), or a fill id equal to the host's default view id
// are all authoring mistakes that would otherwise surface as a silently wrong view on a
// customer's table.
function assertFillViewContract({
  template = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  hiddenFieldIds = STOCK_PREPARATION_FILL_VIEW_HIDDEN_FIELD_IDS,
  sortFieldIds = STOCK_PREPARATION_FILL_VIEW_SORT_FIELD_IDS,
  groupFieldIds = STOCK_PREPARATION_FILL_VIEW_GROUP_FIELD_IDS,
  activeFilterFieldId = STOCK_PREPARATION_FILL_VIEW_ACTIVE_FILTER_FIELD_ID,
  fillViewLogicalId = STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID,
  defaultViewLogicalId = STOCK_PREPARATION_DEFAULT_VIEW_LOGICAL_ID,
} = {}) {
  if (fillViewLogicalId === defaultViewLogicalId) {
    throw new StockPreparationTemplateError(
      'the fill view must not be the default view: upserting the default view would hole the host\'s never-touch-existing-views guarantee',
    )
  }
  const ownershipById = new Map((template.fields || []).map((field) => [field.id, field.ownership]))
  const hidden = new Set(hiddenFieldIds)
  for (const fieldId of hiddenFieldIds) {
    if (!ownershipById.has(fieldId)) {
      throw new StockPreparationTemplateError(`fill view hides an unknown field: ${fieldId}`)
    }
    if (ownershipById.get(fieldId) !== 'plm_system') {
      throw new StockPreparationTemplateError(`fill view may only hide plm_system columns: ${fieldId}`)
    }
  }
  for (const fieldId of [...sortFieldIds, ...groupFieldIds, activeFilterFieldId]) {
    if (!ownershipById.has(fieldId)) {
      throw new StockPreparationTemplateError(`fill view orders by an unknown field: ${fieldId}`)
    }
  }
  for (const fieldId of [...sortFieldIds, ...groupFieldIds]) {
    if (hidden.has(fieldId)) {
      throw new StockPreparationTemplateError(`fill view cannot sort or group by a column it hides: ${fieldId}`)
    }
  }
  return true
}

assertFillViewContract()

// ---------------------------------------------------------------------------
// 批次标识 — THE PULL-BATCH BAND (batch-identifier design §4.1-§4.3, register R-65; owner decisions 2026-10-27 and
// 2026-11-07). Two MACHINE-written string columns: 首次批次 (`firstPullBatch`, the first batch in which this material
// appeared in the project) and 本次拉取 (`pullBatch`, the batch of the pull that CREATED the row). Written only by the
// apply writer's create leg and the owner-gated install (later PRs); never by a person. Nothing reads these exports
// yet (BI-1b / BI-2 wire them).
//
// DELIBERATELY OUTSIDE STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields (owner 2026-11-07: keep it outside). Every
// completeness gate reads the template (`assertTargetFieldMapCompleteness`, `assertTargetFieldsExist` — a new
// template column would make EVERY existing sheet answer 422 TARGET_SCHEMA_INCOMPLETE on its next pull —, the target
// inspect / ensure replay, the readiness `target_fields_present`), and so does every band the refresh compares,
// triggers on or digests (the pack-aware plm band, the step-4 trigger list and settlement digest, PR-8's written band,
// the template evidence goldens). Kept out, each of them stays byte-identical by construction. Mutant M-BI-1 ("add the
// band to the template") must turn the completeness and golden suites red.
//
// THE PROPERTY. Created with `humanWriteLock: 'plm_system'` (read-only to every person, admins included, from the very
// call that creates the column) and the `stockPreparationPullBatch` marker — the CONTRACT by which a host-side stamper
// (the manual-row band stamp) finds the two columns without knowing their ids, and which carries the 人工补充 literal
// in the sheet's own locale (the host cannot import the plugin's vocabulary; the sheet's locale lives in the ledger).
//
// ORDER is chosen when the band is created (design §10.3; the page setting `placement`): `left` = −2 / −1
// (meta_fields."order" is a plain integer with no CHECK), `right` = after the last existing column. Not in the constant.
const {
  PULL_BATCH_BAND_FIELD_IDS,
  PULL_BATCH_CONFIG_VALUES: PULL_BATCH_SETTINGS_VOCABULARY,
  PULL_BATCH_MANUAL_LABELS,
} = require('./stock-preparation-pull-batch.cjs')

const STOCK_PREPARATION_PULL_BATCH_FIELDS = Object.freeze([
  Object.freeze({ id: PULL_BATCH_BAND_FIELD_IDS.firstPullBatch, label: 'First Pull Batch', labelZh: '首次批次', type: 'string' }),
  Object.freeze({ id: PULL_BATCH_BAND_FIELD_IDS.pullBatch, label: 'Pull Batch', labelZh: '本次拉取', type: 'string' }),
])
const STOCK_PREPARATION_PULL_BATCH_FIELD_IDS = Object.freeze(STOCK_PREPARATION_PULL_BATCH_FIELDS.map((entry) => entry.id))
const STOCK_PREPARATION_PULL_BATCH_BAND_MARKER = 'v1'
// The page setting's own vocabulary (the pure module's), so the placement the settings accept and the placement the
// band can be created at are one list.
const STOCK_PREPARATION_PULL_BATCH_PLACEMENTS = PULL_BATCH_SETTINGS_VOCABULARY.placement

function pullBatchBandProperty(locale) {
  const lang = normalizeTemplateLabelLocale(locale)
  return Object.freeze({
    humanWriteLock: 'plm_system',
    stockPreparationPullBatch: Object.freeze({ band: STOCK_PREPARATION_PULL_BATCH_BAND_MARKER, manualLabel: PULL_BATCH_MANUAL_LABELS[lang] }),
  })
}

/** True for a field property this band created (the marker and the PLM lock, never the field id). */
function isPullBatchBandProperty(property) {
  return isPlainObject(property)
    && property.humanWriteLock === 'plm_system'
    && isPlainObject(property.stockPreparationPullBatch)
    && property.stockPreparationPullBatch.band === STOCK_PREPARATION_PULL_BATCH_BAND_MARKER
}

/**
 * The two descriptors `ensureMissingObjectFields` creates the band from, in the sheet's label locale, with the
 * placement's order and the lock property. `maxExistingOrder` (a safe integer) is required for `right`.
 */
function pullBatchBandFieldDescriptors({ locale, placement, maxExistingOrder } = {}) {
  if (!STOCK_PREPARATION_PULL_BATCH_PLACEMENTS.includes(placement)) {
    throw new StockPreparationTemplateError('unknown pull-batch band placement', { field: 'placement' })
  }
  if (placement === 'right' && !Number.isSafeInteger(maxExistingOrder)) {
    throw new StockPreparationTemplateError('a right-hand pull-batch band needs the sheet\'s largest field order', { field: 'maxExistingOrder' })
  }
  const lang = normalizeTemplateLabelLocale(locale)
  return Object.freeze(STOCK_PREPARATION_PULL_BATCH_FIELDS.map((entry, index) => Object.freeze({
    id: entry.id,
    name: pickTemplateLabel(entry, lang),
    type: entry.type,
    order: placement === 'left' ? index - STOCK_PREPARATION_PULL_BATCH_FIELDS.length : maxExistingOrder + index + 1,
    property: pullBatchBandProperty(lang),
  })))
}

// Load-time, like assertFillViewContract: the band ids are disjoint from every frozen template id, from the human
// whitelist and from the tenant `ext_` namespace, and no fill-view constant (hidden / sort / group / filter) names them
// — so the fill and to-fill views can never hide them by a later edit (design §10.4).
function assertPullBatchBandContract({
  template = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  bandFieldIds = STOCK_PREPARATION_PULL_BATCH_FIELD_IDS,
  hiddenFieldIds = STOCK_PREPARATION_FILL_VIEW_HIDDEN_FIELD_IDS,
  sortFieldIds = STOCK_PREPARATION_FILL_VIEW_SORT_FIELD_IDS,
  groupFieldIds = STOCK_PREPARATION_FILL_VIEW_GROUP_FIELD_IDS,
  activeFilterFieldId = STOCK_PREPARATION_FILL_VIEW_ACTIVE_FILTER_FIELD_ID,
} = {}) {
  const templateIds = new Set((template.fields || []).map((entry) => entry.id))
  const human = new Set(HUMAN_PRESERVED_FIELD_IDS)
  const fillIds = new Set([...hiddenFieldIds, ...sortFieldIds, ...groupFieldIds, activeFilterFieldId])
  if (bandFieldIds.length !== 2 || new Set(bandFieldIds).size !== bandFieldIds.length) {
    throw new StockPreparationTemplateError('the pull-batch band is exactly two distinct ids')
  }
  for (const id of bandFieldIds) {
    if (templateIds.has(id)) throw new StockPreparationTemplateError(`the pull-batch band must stay outside the main template: ${id}`)
    if (human.has(id)) throw new StockPreparationTemplateError(`the pull-batch band is machine-written, never human: ${id}`)
    if (id.startsWith('ext_')) throw new StockPreparationTemplateError(`the pull-batch band is not a tenant extension: ${id}`)
    if (fillIds.has(id)) throw new StockPreparationTemplateError(`the fill view must never hide, sort, group or filter by the pull-batch band: ${id}`)
  }
  return true
}

assertPullBatchBandContract()

// The fill view's own name, in the same language the sheet and its columns were created in —
// through the one locale reader every other label goes through, never a second one.
function pickFillViewName(options = {}) {
  const locale = options.locale === undefined ? resolveTemplateLabelLocale() : options.locale
  return pickTemplateLabel(STOCK_PREPARATION_FILL_VIEW_LABEL, locale)
}

// B-stage takeover decision ledger (FIRST CUT). This is deliberately NOT part of the frozen
// nine-table MVP surface: canonical stock-preparation remains the only business fact table,
// while this one supporting object stores revision-bound human decisions only. Customer-entered
// resolution values stay strings; no customer dictionary is frozen into a contract select.
// The field vocabulary is the full converged shape (kept identical to the agreed cross-checkout
// reference so future slices need no schema migration), even though the first cut only ever
// writes the subset that the duplicate_expanded_key x keep_multiple_rows flow needs.
const STOCK_PREPARATION_CONFIRMATION_DECISION_TABLE_TEMPLATE = Object.freeze(normalizeStockPreparationMvpTableTemplate({
  id: 'plm.stock-preparation.confirmation-decision.v1',
  objectId: 'plm_stock_preparation_confirmation_decision',
  label: 'Stock Preparation Confirmation Decision',
  labelZh: '备料确认账本',
  version: 'v1',
  role: 'confirmation_decision',
  keyFields: ['decisionId'],
  requiredFields: [
    'decisionId',
    'stableDecisionKey',
    'projectNo',
    'rowIdentity',
    'conflictType',
    'inputFingerprint',
    'status',
    'openedAt',
  ],
  fields: [
    field('decisionId', 'Decision ID', 'string', 'plm_system', { required: true, key: true, labelZh: '裁决ID' }),
    field('stableDecisionKey', 'Stable Decision Key', 'string', 'plm_system', { required: true, labelZh: '稳定裁决键' }),
    field('projectNo', 'Project No', 'string', 'plm_system', { required: true, labelZh: '项目号' }),
    field('rowIdentity', 'Row Identity', 'string', 'plm_system', { required: true, labelZh: '行身份' }),
    field('conflictType', 'Conflict Type', 'string', 'plm_system', { required: true, labelZh: '冲突类型' }),
    field('inputFingerprint', 'Input Fingerprint', 'string', 'plm_system', { required: true, labelZh: '输入指纹' }),
    field('sourceRevision', 'Source Revision', 'string', 'plm_system', { labelZh: '源修订' }),
    field('status', 'Status', 'string', 'plm_system', { required: true, labelZh: '状态' }),
    field('openedAt', 'Opened At', 'date', 'plm_system', { required: true, labelZh: '开启时间' }),
    field('resolutionAction', 'Resolution Action', 'string', 'human_preserved', { labelZh: '处理动作' }),
    field('resolvedValue', 'Resolved Value', 'string', 'human_preserved', { labelZh: '录入值' }),
    field('resolvedAuxValue', 'Resolved Auxiliary Value', 'string', 'human_preserved', { labelZh: '录入辅助值' }),
    field('notes', 'Notes', 'string', 'human_preserved', { labelZh: '备注' }),
    field('confirmedBy', 'Confirmed By', 'string', 'plm_system', { labelZh: '确认人' }),
    field('confirmedAt', 'Confirmed At', 'date', 'plm_system', { labelZh: '确认时间' }),
    field('supersededAt', 'Superseded At', 'date', 'plm_system', { labelZh: '作废时间' }),
  ],
}))

// 一个项目一张备料表 — THE PROJECT OVERVIEW (S3 of ADR adr-stock-prep-project-sheets-20261008 §5;
// register R-37). One plugin-managed sheet per tenant staging project, keyed by `projectNo`, ONE ROW
// PER REGISTRY ROW. Every column is an AGGREGATE or a HANDLE: counts, enums, server clocks, the
// three O2(a) project-level texts the registry stores, and the O1 deep link (a `/multitable/<sheet>/
// <view>` PATH to the project's 待填写 view — two ids, never a host). The field types this module
// allows (string / number / boolean / date / select) make it STRUCTURALLY impossible for a detail
// row to land here, and the overview suite pins the field-id set to exactly this list.
//
// The sheet is HOST-LEVEL READ-ONLY (Q5): the host stamps `system_kind = 'stock_prep_overview'`
// at provisioning (never deletable, excluded from history contiguity, still listed) and the
// capability clamp leaves every non-plugin principal — admins included — `canRead` / `canExport`
// only. The project sheet is the ONE data source; this is a PROJECTION, refreshed by the plugin
// (`POST …/project-overview/refresh`), never a second writer (no O3).
//
// `status` (active | archived) is the column the two provisioned views filter on: 「进行中」 and
// 「已归档」 — a grid cannot draw 「主列表 + 下方分区」, so two views it is (ADR §5 「只读」).
const STOCK_PREPARATION_PROJECT_OVERVIEW_TABLE_TEMPLATE = Object.freeze(normalizeStockPreparationMvpTableTemplate({
  id: 'plm.stock-preparation.project-overview.v1',
  objectId: 'plm_stock_preparation_project_overview',
  label: 'Stock Preparation Project Overview',
  labelZh: '备料项目总览',
  version: 'v1',
  role: 'project_overview',
  keyFields: ['projectNo'],
  requiredFields: ['projectNo', 'status'],
  fields: [
    field('projectNo', 'Project No', 'string', 'plm_system', { required: true, key: true, labelZh: '项目号' }),
    // O1: the deep link to THIS project's 待填写 view — `/multitable/<sheetId>/<todoViewId>`.
    field('sheetLink', 'Stock Prep Sheet', 'string', 'plm_system', { labelZh: '备料表' }),
    // The posture (server-side `stockPrepPosture`, 「已归档」 first) as the display text, plus the
    // closed enum key so a reader can filter without parsing a sentence.
    field('posture', 'Posture', 'string', 'plm_system', { labelZh: '状态' }),
    field('postureKey', 'Posture Key', 'string', 'plm_system', { labelZh: '状态键' }),
    field('status', 'Registry Status', 'string', 'plm_system', { required: true, labelZh: '登记状态' }),
    // O2(a): the three project-level columns, PROJECTED from the registry. Edited only through the
    // plugin's project-fields route; this sheet is read-only to people.
    field('responsibleLabel', 'Responsible', 'string', 'plm_system', { labelZh: '负责人' }),
    field('note', 'Note', 'string', 'plm_system', { labelZh: '备注' }),
    field('plannedFinishOn', 'Planned Finish', 'date', 'plm_system', { labelZh: '计划完成' }),
    field('rowCount', 'Material Rows', 'number', 'plm_system', { labelZh: '物料行数' }),
    field('activeRowCount', 'Active Rows', 'number', 'plm_system', { labelZh: '有效行数' }),
    // ADR §5 「溢出时带「超过」」: true when the bounded count is a floor, not a total.
    field('countsBounded', 'Counts Exceed Bound', 'boolean', 'plm_system', { labelZh: '行数超过上限' }),
    field('procurementOpenCount', 'Procurement Open', 'number', 'plm_system', { labelZh: '采购未完成' }),
    field('warehouseOpenCount', 'Warehouse Open', 'number', 'plm_system', { labelZh: '仓库未完成' }),
    field('pendingDecisionCount', 'Pending Decisions', 'number', 'plm_system', { labelZh: '等您拿主意' }),
    field('missingComponentsCount', 'Missing Components', 'number', 'plm_system', { labelZh: '卡住了' }),
    field('lastPullAt', 'Last Pull At', 'date', 'plm_system', { labelZh: '最近拉取' }),
    field('lastPullOutcome', 'Last Pull Outcome', 'string', 'plm_system', { labelZh: '最近拉取结果' }),
    field('countsAt', 'Counts As Of', 'date', 'plm_system', { labelZh: '截至' }),
  ],
}))

// The two views the overview is created with (ADR §5): 「进行中」 (status ≠ archived) is the first —
// and therefore default — view; 「已归档」 the second. Logical ids, derived by the host into view ids.
const STOCK_PREPARATION_PROJECT_OVERVIEW_VIEWS = Object.freeze([
  Object.freeze({ id: 'overview-active', label: 'In Progress', labelZh: '进行中', status: 'active' }),
  Object.freeze({ id: 'overview-archived', label: 'Archived', labelZh: '已归档', status: 'archived' }),
])

const STOCK_PREPARATION_MVP_TABLE_TEMPLATES = Object.freeze([
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.project.v1',
    objectId: 'plm_stock_preparation_project',
    label: 'Stock Preparation Project',
    version: 'v1',
    role: 'project',
    keyFields: ['projectId'],
    requiredFields: ['projectId', 'sourceProjectNo'],
    fields: [
      field('projectId', 'Project ID', 'string', 'plm_system', { required: true, key: true }),
      field('sourceProjectNo', 'Source Project No', 'string', 'plm_system', { required: true }),
      field('projectName', 'Project Name', 'string', 'plm_system'),
      field('sourceSystem', 'Source System', 'string', 'plm_system'),
      field('projectStatus', 'Project Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_project_status_v1' },
      }),
      field('lastSyncRunId', 'Last Sync Run ID', 'string', 'plm_system'),
      field('lastSyncedAt', 'Last Synced At', 'date', 'plm_system'),
      field('owner', 'Owner', 'string', 'human_preserved'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.bom-snapshot-batch.v1',
    objectId: 'plm_stock_preparation_bom_snapshot_batch',
    label: 'PLM BOM Snapshot Batch',
    version: 'v1',
    role: 'bom_snapshot_batch',
    keyFields: ['snapshotBatchId'],
    requiredFields: ['snapshotBatchId', 'projectId', 'snapshotVersion', 'syncRunId'],
    fields: [
      field('snapshotBatchId', 'Snapshot Batch ID', 'string', 'plm_system', { required: true, key: true }),
      field('projectId', 'Project ID', 'string', 'plm_system', { required: true }),
      field('sourceSystem', 'Source System', 'string', 'plm_system'),
      field('sourceBomId', 'Source BOM ID', 'string', 'plm_system'),
      field('snapshotVersion', 'Snapshot Version', 'number', 'plm_system', { required: true }),
      field('syncRunId', 'Sync Run ID', 'string', 'plm_system', { required: true }),
      field('snapshotStatus', 'Snapshot Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_snapshot_status_v1' },
      }),
      field('createdAt', 'Created At', 'date', 'plm_system'),
      field('createdBy', 'Created By', 'string', 'plm_system'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.bom-snapshot-line.v1',
    objectId: 'plm_stock_preparation_bom_snapshot_line',
    label: 'PLM BOM Snapshot Line',
    version: 'v1',
    role: 'bom_snapshot_line',
    keyFields: ['snapshotLineId'],
    requiredFields: ['snapshotLineId', 'snapshotBatchId', 'pathKey'],
    fields: [
      field('snapshotLineId', 'Snapshot Line ID', 'string', 'plm_system', { required: true, key: true }),
      field('snapshotBatchId', 'Snapshot Batch ID', 'string', 'plm_system', { required: true }),
      // THE SEVEN FIELDS A 备料 PULL MUST CARRY (owner spec): 父组件图号 / 父组件名称 / 当前组件图号 /
      // 当前组件名称 / 规格 / 材料 / 总数量. Drawing numbers, versions and per-level quantity landed with
      // the MVP; `material` landed with the fingerprint decomposition; `parentName` / `childName` /
      // `spec` / `totalQuantity` land here. Every one of them is OPTIONAL and plm_system-owned, on the
      // same terms `material` was added: batches persisted before this change simply carry no such
      // column, nothing downstream may require one, and EXISTING INSTALLS heal via the W2 repair verb
      // (repairStockPreparationMvpTargets) rather than a migration.
      field('parentDrawingNo', 'Parent Drawing No', 'string', 'plm_system'),
      field('parentVersion', 'Parent Version', 'string', 'plm_system'),
      field('parentName', 'Parent Name', 'string', 'plm_system'),
      field('childDrawingNo', 'Child Drawing No', 'string', 'plm_system'),
      field('childVersion', 'Child Version', 'string', 'plm_system'),
      field('childName', 'Child Name', 'string', 'plm_system'),
      // Fingerprint decomposition (stock-prep-change-adjudication-20260901): persisted so the diff can
      // raise material_changed by name. Optional — historical batches carry no material field, and the
      // diff engine falls back to the sourceFingerprint for that dimension when either side lacks it.
      // Existing installs gain the column via the W2 repair verb (repairStockPreparationMvpTargets).
      field('material', 'Material', 'string', 'plm_system'),
      // 规格. Only present when the deployment DECLARED a spec column on its read plan
      // (readPlan.part.specField, defaulted to absent — see stock-preparation-bom-expansion.cjs);
      // a deployment without one persists no spec, which is absence, not emptiness.
      field('spec', 'Specification', 'string', 'plm_system'),
      field('bomLevel', 'BOM Level', 'number', 'plm_system'),
      field('pathKey', 'Path Key', 'string', 'plm_system', { required: true }),
      field('designQty', 'Design Quantity', 'number', 'plm_system'),
      field('designUnit', 'Design Unit', 'string', 'plm_system'),
      // 总数量 — the per-level `designQty` multiplied down the path. The MVP kept ONLY the per-level
      // quantity, so the rollup the warehouse actually orders against was computed by the expansion
      // and then dropped at persist. Both are kept now; neither replaces the other.
      field('totalQuantity', 'Total Quantity', 'number', 'plm_system'),
      field('lineStatus', 'Line Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_bom_line_status_v1' },
      }),
      field('sourceFingerprint', 'Source Fingerprint', 'string', 'plm_system'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.erp-material-master.v1',
    objectId: 'plm_stock_preparation_erp_material_master',
    label: 'ERP/K3 Material Master Cache',
    version: 'v1',
    role: 'erp_material_master',
    keyFields: ['erpMaterialId'],
    requiredFields: ['erpMaterialId', 'erpMaterialCode', 'erpMaterialInternalId'],
    fields: [
      field('erpMaterialId', 'ERP Material ID', 'string', 'plm_system', { required: true, key: true }),
      field('erpMaterialCode', 'ERP Material Code', 'string', 'plm_system', { required: true }),
      field('erpMaterialInternalId', 'ERP/K3 Material Internal ID', 'string', 'plm_system', { required: true }),
      field('erpMaterialName', 'ERP Material Name', 'string', 'plm_system'),
      field('erpSpec', 'ERP Specification', 'string', 'plm_system'),
      field('baseUnit', 'Base Unit', 'string', 'plm_system'),
      field('inventoryUnit', 'Inventory Unit', 'string', 'plm_system'),
      field('issueUnit', 'Issue Unit', 'string', 'plm_system'),
      field('unitGroup', 'Unit Group', 'string', 'plm_system'),
      field('materialStatus', 'Material Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_material_status_v1' },
      }),
      field('lastSyncedAt', 'Last Synced At', 'date', 'plm_system'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.material-mapping.v1',
    objectId: 'plm_stock_preparation_material_mapping',
    label: 'PLM to ERP Material Mapping',
    version: 'v1',
    role: 'material_mapping',
    keyFields: ['mappingId'],
    requiredFields: ['mappingId', 'plmDrawingNo', 'versionPolicy', 'matchStatus'],
    fields: [
      field('mappingId', 'Mapping ID', 'string', 'plm_system', { required: true, key: true }),
      field('plmDrawingNo', 'PLM Drawing No', 'string', 'plm_system', { required: true }),
      field('plmVersion', 'PLM Version', 'string', 'plm_system'),
      field('plmMaterialName', 'PLM Material Name', 'string', 'plm_system'),
      field('plmSpec', 'PLM Specification', 'string', 'plm_system'),
      field('erpMaterialCode', 'ERP Material Code', 'string', 'plm_system'),
      field('erpMaterialInternalId', 'ERP/K3 Material Internal ID', 'string', 'plm_system'),
      field('erpMaterialName', 'ERP Material Name', 'string', 'plm_system'),
      field('erpSpec', 'ERP Specification', 'string', 'plm_system'),
      field('versionPolicy', 'Version Policy', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_version_policy_v1' },
      }),
      field('matchStatus', 'Match Status', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_match_status_v1' },
      }),
      field('matchMethod', 'Match Method', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_match_method_v1' },
      }),
      field('confidence', 'Confidence', 'number', 'plm_system'),
      field('isActive', 'Is Active', 'boolean', 'plm_system'),
      field('confirmedBy', 'Confirmed By', 'string', 'human_preserved'),
      field('confirmedAt', 'Confirmed At', 'date', 'human_preserved'),
      field('notes', 'Notes', 'string', 'human_preserved'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.unit-conversion-rule.v1',
    objectId: 'plm_stock_preparation_unit_conversion_rule',
    label: 'Stock Preparation Unit Conversion Rule',
    version: 'v1',
    role: 'unit_conversion_rule',
    keyFields: ['conversionRuleId'],
    requiredFields: ['conversionRuleId', 'plmUnit', 'erpIssueUnit', 'conversionFactor', 'scopeType'],
    fields: [
      field('conversionRuleId', 'Conversion Rule ID', 'string', 'plm_system', { required: true, key: true }),
      field('plmUnit', 'PLM Unit', 'string', 'plm_system', { required: true }),
      field('erpIssueUnit', 'ERP Issue Unit', 'string', 'plm_system', { required: true }),
      field('conversionFactor', 'Conversion Factor', 'number', 'plm_system', { required: true }),
      field('scopeType', 'Scope Type', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_unit_scope_type_v1' },
      }),
      field('scopeKey', 'Scope Key', 'string', 'plm_system'),
      field('lossRate', 'Loss Rate', 'number', 'plm_system'),
      field('roundingRule', 'Rounding Rule', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_rounding_rule_v1' },
      }),
      field('minimumIssueQty', 'Minimum Issue Quantity', 'number', 'plm_system'),
      field('source', 'Rule Source', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_unit_rule_source_v1' },
      }),
      field('requiresConfirmation', 'Requires Confirmation', 'boolean', 'plm_system'),
      field('isActive', 'Is Active', 'boolean', 'plm_system'),
      field('effectiveFrom', 'Effective From', 'date', 'plm_system'),
      field('effectiveTo', 'Effective To', 'date', 'plm_system'),
      field('confirmedBy', 'Confirmed By', 'string', 'human_preserved'),
      field('confirmedAt', 'Confirmed At', 'date', 'human_preserved'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.line.v1',
    objectId: 'plm_stock_preparation_line',
    label: 'Stock Preparation Line',
    version: 'v1',
    role: 'stock_preparation_line',
    keyFields: ['stockPrepLineId'],
    requiredFields: ['stockPrepLineId', 'projectId', 'snapshotBatchId', 'snapshotLineId', 'prepStatus'],
    fields: [
      field('stockPrepLineId', 'Stock Preparation Line ID', 'string', 'plm_system', { required: true, key: true }),
      field('projectId', 'Project ID', 'string', 'plm_system', { required: true }),
      field('snapshotBatchId', 'Snapshot Batch ID', 'string', 'plm_system', { required: true }),
      field('snapshotLineId', 'Snapshot Line ID', 'string', 'plm_system', { required: true }),
      field('parentDrawingNo', 'Parent Drawing No', 'string', 'plm_system'),
      field('childDrawingNo', 'Child Drawing No', 'string', 'plm_system'),
      field('childVersion', 'Child Version', 'string', 'plm_system'),
      field('erpMaterialCode', 'ERP Material Code', 'string', 'plm_system'),
      field('erpMaterialInternalId', 'ERP/K3 Material Internal ID', 'string', 'plm_system'),
      field('designQty', 'PLM Design Quantity', 'number', 'plm_system'),
      field('designUnit', 'PLM Design Unit', 'string', 'plm_system'),
      field('conversionFactor', 'Conversion Factor', 'number', 'plm_system'),
      field('lossRate', 'Loss Rate', 'number', 'plm_system'),
      field('issueQtyRaw', 'ERP Issue Quantity Raw', 'number', 'plm_system'),
      field('issueQtyFinal', 'ERP Issue Quantity Final', 'number', 'plm_system'),
      field('issueUnit', 'ERP Issue Unit', 'string', 'plm_system'),
      field('mappingStatus', 'Mapping Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_match_status_v1' },
      }),
      field('unitStatus', 'Unit Status', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_unit_status_v1' },
      }),
      field('prepStatus', 'Preparation Status', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_prep_status_v1' },
      }),
      field('exceptionCount', 'Exception Count', 'number', 'plm_system'),
      field('createdFromRunId', 'Created From Run ID', 'string', 'plm_system'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.exception-confirmation.v1',
    objectId: 'plm_stock_preparation_exception_confirmation',
    label: 'Stock Preparation Exception Confirmation',
    version: 'v1',
    role: 'exception_confirmation',
    keyFields: ['exceptionId'],
    requiredFields: ['exceptionId', 'projectId', 'exceptionType', 'status'],
    fields: [
      field('exceptionId', 'Exception ID', 'string', 'plm_system', { required: true, key: true }),
      field('projectId', 'Project ID', 'string', 'plm_system', { required: true }),
      field('snapshotBatchId', 'Snapshot Batch ID', 'string', 'plm_system'),
      field('snapshotLineId', 'Snapshot Line ID', 'string', 'plm_system'),
      field('stockPrepLineId', 'Stock Preparation Line ID', 'string', 'plm_system'),
      field('exceptionType', 'Exception Type', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_exception_type_v1' },
      }),
      field('severity', 'Severity', 'select', 'plm_system', {
        optionSource: { type: 'contract', key: 'stock_preparation_exception_severity_v1' },
      }),
      field('status', 'Status', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_exception_status_v1' },
      }),
      field('message', 'Message', 'string', 'plm_system'),
      field('resolutionAction', 'Resolution Action', 'select', 'human_preserved', {
        optionSource: { type: 'contract', key: 'stock_preparation_resolution_action_v1' },
      }),
      field('resolvedBy', 'Resolved By', 'string', 'human_preserved'),
      field('resolvedAt', 'Resolved At', 'date', 'human_preserved'),
    ],
  }),
  normalizeStockPreparationMvpTableTemplate({
    id: 'plm.stock-preparation.run.v1',
    objectId: 'plm_stock_preparation_run',
    label: 'Stock Preparation Sync/Generation Run',
    version: 'v1',
    role: 'run_record',
    keyFields: ['runId'],
    requiredFields: ['runId', 'runType', 'status', 'startedAt'],
    fields: [
      field('runId', 'Run ID', 'string', 'plm_system', { required: true, key: true }),
      field('runType', 'Run Type', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_run_type_v1' },
      }),
      field('status', 'Status', 'select', 'plm_system', {
        required: true,
        optionSource: { type: 'contract', key: 'stock_preparation_run_status_v1' },
      }),
      field('startedAt', 'Started At', 'date', 'plm_system', { required: true }),
      field('finishedAt', 'Finished At', 'date', 'plm_system'),
      field('inputShape', 'Input Shape', 'string', 'plm_system'),
      field('resultShape', 'Result Shape', 'string', 'plm_system'),
      field('createdBy', 'Created By', 'string', 'plm_system'),
    ],
  }),
])

const STOCK_PREPARATION_MVP_REQUIRED_OBJECT_IDS = Object.freeze(
  STOCK_PREPARATION_MVP_TABLE_TEMPLATES.map((template) => template.objectId),
)

module.exports = {
  STOCK_PREPARATION_FIELD_TYPES,
  STOCK_PREPARATION_FIELD_OWNERSHIPS,
  REQUIRED_SYSTEM_FIELDS,
  HUMAN_PRESERVED_FIELD_IDS,
  MACHINE_WRITEBACK_FIELD_IDS,
  assertMachineWritebackContract,
  FEASIBILITY_FORBIDDEN_MECHANISMS,
  TEMPLATE_LABEL_LOCALE_ENV,
  TEMPLATE_LABEL_LOCALES,
  DEFAULT_TEMPLATE_LABEL_LOCALE,
  normalizeTemplateLabelLocale,
  resolveTemplateLabelLocale,
  pickTemplateLabel,
  STOCK_PREPARATION_DEFAULT_VIEW_LABELS,
  pickDefaultViewName,
  STOCK_PREPARATION_OWN_BASE_LABEL,
  pickOwnBaseName,
  STOCK_PREPARATION_FILL_VIEW_LOGICAL_ID,
  STOCK_PREPARATION_DEFAULT_VIEW_LOGICAL_ID,
  STOCK_PREPARATION_FILL_VIEW_LABEL,
  STOCK_PREPARATION_FILL_VIEW_HIDDEN_FIELD_IDS,
  STOCK_PREPARATION_FILL_VIEW_SORT_FIELD_IDS,
  STOCK_PREPARATION_FILL_VIEW_GROUP_FIELD_IDS,
  STOCK_PREPARATION_FILL_VIEW_ACTIVE_FILTER_FIELD_ID,
  assertFillViewContract,
  pickFillViewName,
  // 批次标识 (BI-1a, R-65): the band outside the template, its property and descriptors (no caller yet).
  STOCK_PREPARATION_PULL_BATCH_FIELDS,
  STOCK_PREPARATION_PULL_BATCH_FIELD_IDS,
  STOCK_PREPARATION_PULL_BATCH_BAND_MARKER,
  STOCK_PREPARATION_PULL_BATCH_PLACEMENTS,
  pullBatchBandProperty,
  pullBatchBandFieldDescriptors,
  isPullBatchBandProperty,
  assertPullBatchBandContract,
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  STOCK_PREPARATION_CONFIRMATION_DECISION_TABLE_TEMPLATE,
  // S3 (R-37): the project overview template and its two views.
  STOCK_PREPARATION_PROJECT_OVERVIEW_TABLE_TEMPLATE,
  STOCK_PREPARATION_PROJECT_OVERVIEW_VIEWS,
  STOCK_PREPARATION_MVP_TABLE_TEMPLATES,
  STOCK_PREPARATION_MVP_REQUIRED_OBJECT_IDS,
  StockPreparationTemplateError,
  normalizeStockPreparationTemplate,
  withOptionalColumns,
  normalizeStockPreparationMvpTableTemplate,
  normalizeBomReadFeasibilityGate,
  buildSheetStructureFromTemplate,
  buildSheetStructureFromMvpTableTemplate,
  summarizeTemplateForEvidence,
  summarizeMvpTableTemplatesForEvidence,
  __internals: {
    isPlainObject,
    assertNoContentKeys,
    normalizeField,
    optionalLabelZh,
    normalizeOptionSource,
    normalizeConflictStrategy,
    normalizeFeasibilityRelation,
    isSecretShaped,
    FORBIDDEN_CONTENT_KEYS,
  },
}
