'use strict'

// #2253 C3: conflict planner for PLM stock-preparation refreshes.
// Pure and write-free. It consumes C2 expanded rows + existing stock-preparation
// rows + C2 rowErrors, then produces add/update/skip/inactive/manual_confirm
// decisions for a later C4 apply writer. No PLM read, MetaSheet write, route,
// UI, external DB write, or K3 path.

const crypto = require('node:crypto')

const {
  HUMAN_PRESERVED_FIELD_IDS,
  MACHINE_WRITEBACK_FIELD_IDS,
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  normalizeStockPreparationTemplate,
  withOptionalColumns,
} = require('./stock-preparation-templates.cjs')
const { planReparentedPrepFields } = require('./stock-preparation-reparented-prep-fields.cjs')
const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')
const { isRounding, isRoundedTotal } = require('./stock-preparation-quantity.cjs')
const { isTenantExtensionField } = require('./stock-preparation-extension-namespace.cjs')
// 父组件图号 / 父组件名称 for the WORKING SHEET. The expansion row carries the parent only as an
// OBJ_ID (`parentSourceId`), so the readable parent columns have to be resolved by an in-batch
// join. That join already exists — the immutable snapshot line resolves parentDrawingNo /
// parentVersion / parentName through it — and it is REUSED here rather than reimplemented, so the
// working sheet and the snapshot can never disagree about who a row's parent is.
//
// Direction is safe: the mapper pulls in bom-expansion / readonly-intake / common only, none of
// which reaches back into this module, so this is a plain edge and not a load-order cycle (unlike
// stock-preparation-carry-policy.cjs, which does require this module and is therefore lazy below).
const {
  SPEC_KEYS: EXPANSION_SPEC_KEYS,
  __internals: { buildParentIndex: buildExpansionParentIndex },
} = require('./stock-preparation-expansion-snapshot-mapper.cjs')

const DECISIONS = Object.freeze({
  ADD: 'add',
  UPDATE: 'update',
  SKIP: 'skip',
  INACTIVE: 'inactive',
  MANUAL_CONFIRM: 'manual_confirm',
})

const RUN_FIELD_IDS = Object.freeze([
  'lastPlmRefreshRunId',
  'lastPlmRefreshAt',
  'lastPlmRefreshDecision',
  'lastPlmConflictSummary',
])

const LINEAGE_FIELD_IDS = Object.freeze([
  'projectNo',
  'componentSourceId',
  'parentSourceId',
  'path',
])

const IDENTITY_FIELD_IDS = Object.freeze([
  'componentCode',
  'componentName',
  'material',
  'sourceVersion',
])

// Batch-refresh step 5 PR-8: the conflict type of an UPDATE a confirmed change plan authorizes (the continuation
// pairing module's post-condition admits it only as the plan authorizes it).
const CHANGE_PLAN_UPDATE_TYPE = 'change_plan_update'

// The held type of a row whose IDENTITY_FIELD_IDS changed in PLM, and the type of the UPDATE it becomes once the
// person who pulls said yes to it. The row's own conflict summary carries the second one.
const IDENTITY_CONFLICT_TYPE = 'component_identity_conflict'
const CONFIRMED_IDENTITY_UPDATE_TYPE = 'confirmed_identity_update'
// A row of a part with several lines and a line of that part, where nobody can tell whether they belong together.
const UNMATCHED_ROW_TYPE = 'unmatched_duplicate_row'
const CONFIRMED_REPLACEMENT_TYPE = 'confirmed_duplicate_replacement'
const REPLACEMENT_STAMP = JSON.stringify({ type: CONFIRMED_REPLACEMENT_TYPE })

// Frozen persisted vocabulary. Tokens are NEVER removed from this list: table-scope policy
// selections are persisted under `integration:table-action:conflict-policies:` and re-validated
// against this list on read, so dropping a token would turn "this selection does nothing" into
// "this stored row no longer loads" — strictly worse. See IMPLEMENTED/UNIMPLEMENTED below for
// which of these a client may actually SELECT.
const DUPLICATE_EXPANDED_KEY_POLICIES = Object.freeze([
  'hold',
  'keep_multiple_rows',
  'merge_quantity',
  'select_representative',
  'skip_selected',
  'source_correction_required',
])

// The single policy that can turn a duplicate group into write decisions. Pinned as a constant so
// the resolution gate in resolveDuplicateExpandedRows() and the implemented-policy derivation below
// cannot drift apart under a rename.
const DUPLICATE_EXPANDED_KEY_RESOLVING_POLICY = 'keep_multiple_rows'

// The catch-all held reason heldReasonForDuplicatePolicy() returns for any policy the planner has
// no named handling for. A policy that lands here is inert: selecting it is accepted, changes
// nothing, and the rows hold anonymously.
const DUPLICATE_EXPANDED_KEY_UNSUPPORTED_HELD_REASON = 'unsupported_policy'

// ── O1-B: identity for the ANONYMOUS hold families ──────────────────────────
//
// Three planner emitters produce manual_confirm holds WITHOUT an idempotencyKey
// (:1023 expanded-keyless, :1029 existing-keyless, :1035 the c2_row_error
// UMBRELLA — which is `rowError.type || 'c2_row_error'`, an unvalidated
// passthrough covering 10 real BOM-expander types plus the ext-mapping coercion
// codes). The confirmation-decision ledger keys every row on `rowIdentity`, so
// without an identity these holds can only ever be counted, never ledgered.
//
// This block derives a values-free identity from the context the emitters
// ACTUALLY carry — see docs/development/takeover-beiliao-20260821/
// anonymous-hold-identity-spec-20260829.md for the per-family audit. The
// identity is a HASH: component refs, paths and order ids go IN, nothing comes
// back OUT. It is a pure function of the plan input, so the same source state
// reproduces the same identity — the property supersede/reopen leans on.
//
// The prefix is a RESERVED NAMESPACE. A real idempotencyKey is
// `JSON.stringify({projectNo, componentSourceId, parentSourceId, path})`
// (stock-preparation-bom-expansion.cjs makeIdempotencyKey), so it always starts
// with '{' and can never produce this prefix. The ledger fences both directions.
const ANONYMOUS_HOLD_IDENTITY_PREFIX = 'anon-hold:v1:'

// GOV-05 (#5647 方案 (c) 第一刀, 读侧打标). An existing row without an idempotencyKey is one of two
// things, and until now the planner could not tell them apart: a row the plugin wrote (or a legacy
// row from before keys existed), or a FOREIGN row that a person put into the managed table through
// the generic record write (bulk import, manual add, xlsx import, duplicate, form submit). The
// discriminator is `meta_records.created_by`: the plugin's INSERT (core-backend records.ts) does not
// name that column, so it is NULL; the REST create (record-service.ts) stamps the actorId. The read
// side already surfaces it as `record.createdBy` (query-service.ts mapRecordRow), and the ONLY place
// it was dropped was `unmapRecordFields` in stock-preparation-table-actions.cjs, which projects a
// record down to its `data`.
//
// It rides on a Symbol key, deliberately: (i) it can never be forged from jsonb `data` (a `createdBy`
// CELL is just another column); (ii) stableStringify / JSON.stringify / Object.keys skip it, so it
// stays OUT of buildRevision's `existingRows` projection and every outstanding dry-run token keeps
// matching (a string key would move every revision the moment it was set); (iii) object spread copies
// own enumerable symbols, so `normalizeRows`' `{ ...row }` copy keeps it.
//
// FIRST CUT IS READ-SIDE ONLY: the split below changes the conflictType token and adds two summary
// counts. Both rows are still `manual_confirm` holds, nothing is written, nothing is deactivated,
// and `canApply` does not consult holds. `counts` (hashed) gains no key.
const EXISTING_ROW_CREATED_BY = Symbol.for('metasheet.stock-preparation.existingRow.createdBy')

// Batch-refresh step 4 (PR-1, design §6.5): the meta_records `id` and `version` of an existing row,
// which `unmapRecordFields` drops (it projects a record down to its `data`). Attached by the
// project-scoped reader (stock-preparation-table-actions.cjs `readExistingStockPreparationRows`) on
// the SAME terms as EXISTING_ROW_CREATED_BY above: a Symbol key, so stableStringify / JSON.stringify /
// Object.keys never see it and buildRevision, the archive revision, the ledger revision and every
// golden digest stay byte-identical (pinned by stock-preparation-continuation-golden.test.cjs); copied
// by `normalizeRows`' spread; read from the record ENVELOPE only, so a cell named `id` cannot forge it.
// Read ONLY by the continuation pairing module (through `recordRefOf`) to bind a continuation's members
// to concrete record ids and to name hold subjects. Value: frozen `{ id: string, version: number|null }`.
const EXISTING_ROW_RECORD_REF = Symbol.for('metasheet.stock-preparation.existingRow.recordRef')
// A logical and physical column mapped to the same cell in the project read.
const EXISTING_ROW_AMBIGUOUS_FIELDS = Symbol.for('metasheet.stock-preparation.existingRow.ambiguousFields')
const EXISTING_MISSING_KEY_CONFLICT_TYPES = Object.freeze({
  pluginOrLegacy: 'missing_existing_idempotency_key',
  foreign: 'foreign_existing_row_missing_idempotency_key',
})

function isForeignExistingRow(row) {
  const createdBy = isPlainObject(row) ? row[EXISTING_ROW_CREATED_BY] : undefined
  return typeof createdBy === 'string' && createdBy.trim() !== ''
}

// Row-granularity context for the two keyless-ROW families. projectNo is folded
// in but does NOT count as a discriminator: a row carrying nothing but the
// project number addresses nothing, and an identity that addresses nothing is
// worse than an honest refusal (see ANONYMOUS_HOLD_IDENTITY_UNAVAILABLE).
const ANONYMOUS_ROW_IDENTITY_FIELDS = Object.freeze([
  'componentSourceId',
  'parentSourceId',
  'path',
  'depth',
])

// Locus-granularity context for the 10 expander rowError types. Read every one
// of the 12 emit sites before changing this: NONE of them attaches an order id,
// a component ref or a path — `field` (a frozen read-plan source column name),
// `depth` and, for invalid_quantity only, `relation` is the whole of it.
const ANONYMOUS_LOCUS_IDENTITY_FIELDS = Object.freeze(['field', 'depth', 'relation'])

// Cell-granularity context for the ext-mapping coercion codes. The mapper emits
// { type, target, sourceColumn, expectedType } and the expander adds `depth`;
// all four are CONFIG identifiers (an ext_ field id, a source column name, a
// pack-derived type token), never customer values. The planner's `details`
// projection drops target/sourceColumn/expectedType, so the identity reads the
// raw rowError instead of the conflictSummary — deliberately, so conflictSummary
// (which feeds the ledger's inputFingerprint) is left untouched.
const ANONYMOUS_CELL_IDENTITY_FIELDS = Object.freeze(['target', 'sourceColumn', 'expectedType', 'depth'])

const DUPLICATE_SOURCE_DETAIL_FIELDS = Object.freeze([
  'sourceDetailId',
  'detailSourceId',
  'lineSourceId',
  'bomDetailId',
])

const DUPLICATE_SORT_LINE_FIELDS = Object.freeze([
  'sourceSortLine',
  'sortLine',
  'lineNo',
])

class StockPreparationConflictPlannerError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationConflictPlannerError'
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isBlank(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

function optionalString(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StockPreparationConflictPlannerError(`${field} must be a string`, { field })
  }
  return value.trim()
}

function normalizeRows(rows, field) {
  if (rows === undefined || rows === null) return []
  if (!Array.isArray(rows)) {
    throw new StockPreparationConflictPlannerError(`${field} must be an array`, { field })
  }
  return rows.filter(isPlainObject).map((row) => ({ ...row }))
}

function normalizeRunId(value) {
  return optionalString(value, 'runId', 'dry-run')
}

function normalizeIsoTime(value) {
  if (value === undefined || value === null || value === '') {
    return new Date().toISOString()
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed !== '') {
      const timestamp = Date.parse(trimmed)
      if (!Number.isNaN(timestamp)) return new Date(timestamp).toISOString()
    }
  }
  throw new StockPreparationConflictPlannerError('plannedAt must be an ISO string or Date', { field: 'plannedAt' })
}

function normalizeTemplate(template) {
  return normalizeStockPreparationTemplate(template || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
}

function normalizeStrategy(template, override) {
  const strategy = { ...(template.conflictStrategy || {}), ...(isPlainObject(override) ? override : {}) }
  if (strategy.deleteByDefault === true) {
    throw new StockPreparationConflictPlannerError('deleteByDefault is not supported for stock-preparation planning', {
      field: 'conflictStrategy.deleteByDefault',
    })
  }
  if (strategy.preserveHumanFields === false) {
    throw new StockPreparationConflictPlannerError('human-preserved fields must be preserved', {
      field: 'conflictStrategy.preserveHumanFields',
    })
  }
  if (strategy.missingFromPlmPolicy && strategy.missingFromPlmPolicy !== 'mark_inactive') {
    throw new StockPreparationConflictPlannerError('missingFromPlmPolicy must be mark_inactive for v1', {
      field: 'conflictStrategy.missingFromPlmPolicy',
    })
  }
  return {
    addMissing: strategy.addMissing !== false,
    refreshPlmSystemFields: strategy.refreshPlmSystemFields !== false,
    preserveHumanFields: true,
    duplicatePolicy: strategy.duplicatePolicy || 'skip_or_conflict',
    missingFromPlmPolicy: 'mark_inactive',
    deleteByDefault: false,
  }
}

function fieldIdsByOwnership(template, ownership) {
  return template.fields.filter((field) => field.ownership === ownership).map((field) => field.id)
}

// R-71 ⑦.4 PR-4: a machine write-back column (MACHINE_WRITEBACK_FIELD_IDS, today `issueConfirmDate`) is
// plm_system-owned but is NOT the refresh's to write, so it leaves the refresh band exactly as the RUN stamps
// do — here and in derivePackAwarePlmWritableFields, the two derivations every write band is built from.
function isOutsideRefreshBand(id) {
  return RUN_FIELD_IDS.includes(id) || MACHINE_WRITEBACK_FIELD_IDS.includes(id)
}

function plmRefreshFieldIds(template) {
  return fieldIdsByOwnership(template, 'plm_system').filter((id) => !isOutsideRefreshBand(id))
}

function fieldMapForTemplate(template) {
  return new Map((template.fields || []).map((field) => [field.id, field]))
}

// ── PACK-AWARE OWNERSHIP (#5074 follow-up) ────────────────────────────────────
//
// Until now this planner derived its writable set from the FROZEN template alone,
// so a customer pack's `ext_` columns were never written — and "a refresh never
// clobbers a human cell" held by OMISSION, not by decision. Once a pack installs
// `ext_` plm_system columns the refresh has to write them, and the moment it does,
// the human/plm boundary must come from what is ACTUALLY INSTALLED ON THE SHEET.
//
// The classification therefore reads back the `property.stockPreparation` stanza
// the pack installer stamped (buildExtensionFieldProperty in
// stock-preparation-customer-pack-installer.cjs) rather than trusting the pack
// config, the caller, or the template.
//
// FAIL-CLOSED, in this precedence order:
//   1. a `preserveOnRefresh: true` pin WINS over ownership — a deployer can pin a
//      hand-maintained column without restating ownership, and the pin must bite.
//   2. `ownership: 'human_preserved'` -> the HUMAN band (extends the wall).
//   3. `ownership: 'plm_system'` AND `extension === true` -> the WRITABLE band.
//      The extension stamp is REQUIRED: it is the installer's own mark, and
//      without it the stanza did not come from a pack install.
//   4. anything else — no stanza, a malformed stanza, a missing/unknown
//      ownership, a plm_system claim with no extension stamp — is UNCLASSIFIED:
//      NOT writable and NOT human. An unclassified column is a column nobody has
//      decided about, and a refresh must not be the thing that decides.
//
// Only `ext_`-namespaced ids are considered at all. A canonical id appearing in the
// installed set is TEMPLATE-GOVERNED and ignored here, so no installed property can
// ever re-classify a frozen column (e.g. flip `procurementOwner` to plm_system).
//
// PURE: this reads an in-memory projection the CALLER supplies. It performs no I/O.

const PACK_FIELD_OWNERSHIP_REASONS = Object.freeze([
  'invalid_field_id',
  'duplicate_field_id',
  'template_governed',
  'not_extension_namespace',
  'missing_property_stanza',
  'malformed_property_stanza',
  'missing_ownership',
  'unknown_ownership',
  'missing_extension_stamp',
  'human_preserved_ownership',
  'preserve_on_refresh_pinned',
])

const PACK_FIELD_OWNERSHIP_PLM = 'plm_system'
const PACK_FIELD_OWNERSHIP_HUMAN = 'human_preserved'

function normalizeTemplateFieldList(templateFields) {
  if (Array.isArray(templateFields)) return templateFields.filter(isPlainObject)
  if (isPlainObject(templateFields) && Array.isArray(templateFields.fields)) {
    return templateFields.fields.filter(isPlainObject)
  }
  throw new StockPreparationConflictPlannerError('templateFields must be an array of template field descriptors', {
    field: 'templateFields',
  })
}

// Accepts the shapes a caller can realistically hold without inventing a new read:
//   - Array<{ id | fieldId | logicalId, property }>
//   - Map<any, { id | fieldId | logicalId, property }>   (the host fields map, keyed physically)
//   - plain object { [fieldId]: { property } | property-stanza-carrier }
// Every entry is reduced to { fieldId, stanza } and nothing else is trusted.
function normalizeInstalledFieldProperties(installedFieldProperties) {
  if (installedFieldProperties === undefined || installedFieldProperties === null) return []
  let entries
  if (Array.isArray(installedFieldProperties)) {
    entries = installedFieldProperties.map((row) => [undefined, row])
  } else if (installedFieldProperties instanceof Map) {
    entries = Array.from(installedFieldProperties.entries())
  } else if (isPlainObject(installedFieldProperties)) {
    entries = Object.entries(installedFieldProperties)
  } else {
    throw new StockPreparationConflictPlannerError('installedFieldProperties must be an array, Map, or object', {
      field: 'installedFieldProperties',
    })
  }

  return entries.map(([key, row]) => {
    const carrier = isPlainObject(row) ? row : {}
    const fieldId = optionalStringOrNull(carrier.logicalId)
      || optionalStringOrNull(carrier.fieldId)
      || optionalStringOrNull(carrier.id)
      || (typeof key === 'string' ? optionalStringOrNull(key) : null)
    const property = isPlainObject(carrier.property) ? carrier.property : undefined
    const stanza = property && isPlainObject(property.stockPreparation)
      ? property.stockPreparation
      : (isPlainObject(carrier.stockPreparation) ? carrier.stockPreparation : undefined)
    return {
      fieldId,
      hasProperty: property !== undefined || isPlainObject(carrier.stockPreparation),
      stanza,
      stanzaMalformed: property !== undefined
        && property.stockPreparation !== undefined
        && !isPlainObject(property.stockPreparation),
    }
  })
}

function optionalStringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Project the writable / human bands a pack-aware refresh must honour.
 *
 * @param {object} input
 * @param {Array|object} input.templateFields  frozen template field descriptors (or the template).
 * @param {Array|Map|object} [input.installedFieldProperties]  what is ACTUALLY installed on the
 *        sheet. Omit it and the result is byte-identical to the pre-pack behaviour.
 * @returns {{
 *   plmWritableFieldIds: string[],       // template refresh band + qualifying pack columns
 *   humanPreservedFieldIds: string[],    // template human band + declared pack human columns
 *   packPlmWritableFieldIds: string[],
 *   packHumanPreservedFieldIds: string[],
 *   unclassifiedPackFieldIds: string[],
 *   packAware: boolean,
 *   reasons: Array<{fieldId: string, reason: string}>,  // VALUES-FREE (ids + frozen tokens only)
 *   counts: object,
 * }}
 */
function derivePackAwarePlmWritableFields(input = {}) {
  const templateFieldList = normalizeTemplateFieldList(input.templateFields)
  const templateIds = new Set(templateFieldList.map((field) => field.id))
  const baseHuman = templateFieldList
    .filter((field) => field.ownership === PACK_FIELD_OWNERSHIP_HUMAN)
    .map((field) => field.id)
  const basePlm = templateFieldList
    .filter((field) => field.ownership === PACK_FIELD_OWNERSHIP_PLM)
    .map((field) => field.id)
    .filter((id) => !isOutsideRefreshBand(id))

  const packAware = input.installedFieldProperties !== undefined && input.installedFieldProperties !== null
  const installed = normalizeInstalledFieldProperties(input.installedFieldProperties)

  const packPlm = []
  const packHuman = []
  const unclassified = []
  const reasons = []
  const seen = new Set()

  for (const entry of installed) {
    const { fieldId } = entry
    if (!fieldId) {
      reasons.push({ fieldId: '', reason: 'invalid_field_id' })
      continue
    }
    if (seen.has(fieldId)) {
      reasons.push({ fieldId, reason: 'duplicate_field_id' })
      continue
    }
    seen.add(fieldId)

    // The frozen template owns its own columns. An installed property may never move one.
    if (templateIds.has(fieldId)) {
      reasons.push({ fieldId, reason: 'template_governed' })
      continue
    }
    if (!isTenantExtensionField(fieldId)) {
      reasons.push({ fieldId, reason: 'not_extension_namespace' })
      continue
    }
    if (entry.stanzaMalformed) {
      unclassified.push(fieldId)
      reasons.push({ fieldId, reason: 'malformed_property_stanza' })
      continue
    }
    if (!isPlainObject(entry.stanza)) {
      unclassified.push(fieldId)
      reasons.push({ fieldId, reason: 'missing_property_stanza' })
      continue
    }

    const stanza = entry.stanza
    // (1) an explicit pin wins over ownership, in both directions.
    if (stanza.preserveOnRefresh === true) {
      packHuman.push(fieldId)
      reasons.push({ fieldId, reason: 'preserve_on_refresh_pinned' })
      continue
    }
    // (2) declared human -> the wall must now reject it BY NAME.
    if (stanza.ownership === PACK_FIELD_OWNERSHIP_HUMAN) {
      packHuman.push(fieldId)
      reasons.push({ fieldId, reason: 'human_preserved_ownership' })
      continue
    }
    // (3) the ONLY road into the writable band.
    if (stanza.ownership === PACK_FIELD_OWNERSHIP_PLM) {
      if (stanza.extension === true) {
        packPlm.push(fieldId)
        continue
      }
      unclassified.push(fieldId)
      reasons.push({ fieldId, reason: 'missing_extension_stamp' })
      continue
    }
    // (4) fail-closed.
    unclassified.push(fieldId)
    reasons.push({
      fieldId,
      reason: isBlank(stanza.ownership) ? 'missing_ownership' : 'unknown_ownership',
    })
  }

  // Deterministic regardless of the caller's iteration order.
  packPlm.sort()
  packHuman.sort()
  unclassified.sort()
  reasons.sort((left, right) => (left.fieldId === right.fieldId
    ? left.reason.localeCompare(right.reason)
    : left.fieldId.localeCompare(right.fieldId)))

  return {
    plmWritableFieldIds: basePlm.concat(packPlm),
    humanPreservedFieldIds: baseHuman.concat(packHuman),
    packPlmWritableFieldIds: packPlm.slice(),
    packHumanPreservedFieldIds: packHuman.slice(),
    unclassifiedPackFieldIds: unclassified.slice(),
    packAware,
    reasons,
    counts: {
      inspected: installed.length,
      packPlmWritable: packPlm.length,
      packHumanPreserved: packHuman.length,
      unclassified: unclassified.length,
    },
  }
}

// Values-free evidence for the plan summary: ids, frozen reason tokens, counts.
function packAwareOwnershipEvidence(derived) {
  return {
    packPlmWritableFieldIds: derived.packPlmWritableFieldIds.slice(),
    packHumanPreservedFieldIds: derived.packHumanPreservedFieldIds.slice(),
    unclassifiedPackFieldIds: derived.unclassifiedPackFieldIds.slice(),
    counts: { ...derived.counts },
    reasons: derived.reasons.map((entry) => ({ ...entry })),
  }
}

function keyOf(row) {
  return isPlainObject(row) && typeof row.idempotencyKey === 'string' && row.idempotencyKey.trim() !== ''
    ? row.idempotencyKey
    : null
}

function groupByKey(rows) {
  const keyed = new Map()
  const missing = []
  for (const row of rows) {
    const key = keyOf(row)
    if (!key) {
      missing.push(row)
      continue
    }
    const group = keyed.get(key) || []
    group.push(row)
    keyed.set(key, group)
  }
  return { keyed, missing }
}

// Reproduce the old demand on this exact installation, including named edges.
// The new source alone cannot distinguish a rounding correction from a reduction.
function quantityPathKeys(key) {
  let position
  try { position = JSON.parse(key) } catch { return [] }
  const { projectNo, path, relationshipConfigs } = position || {}
  if (!Array.isArray(path) || path.length < 2 || (relationshipConfigs && !Array.isArray(relationshipConfigs))) return []
  const keys = path.map((id, i) => makeIdempotencyKey(projectNo, id, path[i - 1], path.slice(0, i + 1),
    i && relationshipConfigs ? relationshipConfigs.slice(0, i) : undefined))
  return keys.at(-1) === key ? keys : []
}

function isQuantityCorrection(before, after, key, existingByKey, expandedByKey) {
  if (!existingByKey || before === after || !Number.isFinite(before) || !Number.isFinite(after) || !isRounding(before, after)) return false
  const factors = quantityPathKeys(key).map(position => {
    const group = existingByKey.get(position)
    if (group?.length !== 1 || group[0][EXISTING_ROW_AMBIGUOUS_FIELDS] || group[0].active === false) return null
    const next = expandedByKey?.get(position)
    if (expandedByKey && (next?.length !== 1 || next[0].rawQuantity !== group[0].rawQuantity)) return null
    return group[0].rawQuantity
  })
  return isRoundedTotal(before, after, factors)
}

function comparableValue(value) {
  return value === undefined ? null : value
}

function isPrimitiveComparable(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value)
}

function valuesEqual(left, right) {
  const normalizedLeft = comparableValue(left)
  const normalizedRight = comparableValue(right)
  if (normalizedLeft === normalizedRight) return true
  if (isPrimitiveComparable(normalizedLeft) && isPrimitiveComparable(normalizedRight)) return false
  return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight)
}

function normalizeComparableValueForField(value, field) {
  const normalized = comparableValue(value)
  if (normalized === null || !field || !field.type) return normalized
  if (field.type === 'string' || field.type === 'date' || field.type === 'select') {
    if (typeof normalized === 'number' || typeof normalized === 'boolean') return String(normalized)
    return normalized
  }
  if (field.type === 'number') {
    if (typeof normalized === 'number' && Number.isFinite(normalized)) return normalized
    if (typeof normalized === 'string' && normalized.trim()) {
      const parsed = Number(normalized)
      if (Number.isFinite(parsed)) return parsed
    }
    return normalized
  }
  if (field.type === 'boolean') {
    if (typeof normalized === 'boolean') return normalized
    if (typeof normalized === 'string') {
      const lowered = normalized.trim().toLowerCase()
      if (lowered === 'true') return true
      if (lowered === 'false') return false
    }
  }
  return normalized
}

function valuesEqualForTemplateField(left, right, field) {
  return valuesEqual(
    normalizeComparableValueForField(left, field),
    normalizeComparableValueForField(right, field),
  )
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function stableFingerprint(value) {
  return `sha16:${crypto
    .createHash('sha256')
    .update('stock-preparation-duplicate-expanded-key-v1\0')
    .update(String(value))
    .digest('hex')
    .slice(0, 16)}`
}

// ── O1-B identity derivation (pure; see the constant block near the top) ─────

// Scalars are String()-normalised before hashing: the canonical records API can
// hand `depth` back as "2" where the expander produced 2, and an identity that
// flips on that round trip would supersede its own ledger row on every other
// reconcile. Non-scalars go through the key-sorted stringifier.
function anonymousIdentityScalar(value) {
  return value !== null && typeof value === 'object' ? stableStringify(value) : String(value)
}

function anonymousIdentityContext(source, fields) {
  const context = {}
  for (const field of fields) {
    const value = source ? source[field] : undefined
    // isBlank() treats numeric 0 as PRESENT — depth 0 (the BOM root) is a real
    // discriminator and must never be dropped here.
    if (isBlank(value)) continue
    context[field] = anonymousIdentityScalar(value)
  }
  return context
}

function anonymousHoldIdentity(granularity, context) {
  return `${ANONYMOUS_HOLD_IDENTITY_PREFIX}${granularity}:sha256:${crypto
    .createHash('sha256')
    .update(`stock-preparation-anonymous-hold-identity:${granularity}:v1\0`)
    .update(stableStringify(context))
    .digest('hex')
    .slice(0, 32)}`
}

// A keyless expanded/existing row. `undefined` (no identity) when the row
// carries no lineage discriminator at all beyond its project number — that row
// addresses nothing, and a ledger row nothing could ever be matched back to is
// worse than an honest deferral.
function anonymousRowIdentity(conflictType, row, projectNo) {
  const context = anonymousIdentityContext(row, ANONYMOUS_ROW_IDENTITY_FIELDS)
  if (Object.keys(context).length === 0) return undefined
  context.conflictType = conflictType
  if (!isBlank(projectNo)) context.projectNo = anonymousIdentityScalar(projectNo)
  return anonymousHoldIdentity('row', context)
}

// A C2 rowError. Coercion refusals name the mapped CELL they refused (ext
// target x source column x declared type x depth) and get `cell` granularity;
// every other rowError gets `locus` granularity — the (field, depth, relation)
// position, which is genuinely all its emitter attaches. `undefined` when the
// error carries nothing but its type (the unvalidated `c2_row_error` fallback).
function anonymousRowErrorIdentity(conflictType, rowError) {
  const cell = anonymousIdentityContext(rowError, ANONYMOUS_CELL_IDENTITY_FIELDS)
  if (cell.target !== undefined && cell.sourceColumn !== undefined) {
    cell.conflictType = conflictType
    return anonymousHoldIdentity('cell', cell)
  }
  const locus = anonymousIdentityContext(rowError, ANONYMOUS_LOCUS_IDENTITY_FIELDS)
  if (Object.keys(locus).length === 0) return undefined
  locus.conflictType = conflictType
  return anonymousHoldIdentity('locus', locus)
}

function firstPresent(row, fields) {
  for (const field of fields) {
    const value = row && row[field]
    if (!isBlank(value)) return value
  }
  return undefined
}

function stableValue(value) {
  return value === undefined ? null : value
}

function stableKey(value) {
  return stableStringify(stableValue(value))
}

function parentContext(row) {
  return {
    parentSourceId: stableValue(row && row.parentSourceId),
    path: stableValue(row && row.path),
  }
}

function parentContextKey(row) {
  return stableStringify(parentContext(row))
}

function hasParentContext(row) {
  return !isBlank(row && row.parentSourceId) || !isBlank(row && row.path)
}

function allValuesPresent(rows, picker) {
  return rows.every((row) => !isBlank(picker(row)))
}

function distinctCount(rows, picker) {
  return new Set(rows.map((row) => stableKey(picker(row)))).size
}

function groupQuantityShape(rows) {
  if (!allValuesPresent(rows, (row) => row && row.totalQuantity)) return 'unknown'
  return distinctCount(rows, (row) => row.totalQuantity) <= 1 ? 'all_equal' : 'varied'
}

function groupAttributeShape(rows) {
  const fields = ['componentCode', 'componentName', 'material', 'sourceVersion']
  const presentFields = fields.filter((field) => rows.some((row) => !isBlank(row && row[field])))
  if (presentFields.length === 0) return 'unknown'
  return presentFields.every((field) => distinctCount(rows, (row) => row && row[field]) <= 1) ? 'all_equal' : 'varied'
}

function groupParentShape(rows) {
  if (!rows.every(hasParentContext)) return 'unknown'
  return distinctCount(rows, parentContextKey) <= 1 ? 'same_parent' : 'cross_parent'
}

function hasDistinctStableDiscriminator(rows, fields) {
  if (!allValuesPresent(rows, (row) => firstPresent(row, fields))) return false
  return distinctCount(rows, (row) => firstPresent(row, fields)) === rows.length
}

function duplicateExpandedGroupDiagnostic(key, rows, index) {
  const parentShape = groupParentShape(rows)
  const quantityShape = groupQuantityShape(rows)
  const attributeShape = groupAttributeShape(rows)
  const sourceDetail = hasDistinctStableDiscriminator(rows, DUPLICATE_SOURCE_DETAIL_FIELDS)
  const sortLine = hasDistinctStableDiscriminator(rows, DUPLICATE_SORT_LINE_FIELDS)
  const pathParent = parentShape === 'cross_parent'
  return {
    ordinal: index + 1,
    fingerprint: stableFingerprint(key),
    rowCount: rows.length,
    parentShape,
    quantityShape,
    attributeShape,
    stableDiscriminators: {
      sourceDetail,
      pathParent,
      sortLine,
      any: sourceDetail || pathParent || sortLine,
    },
    recommendedDefault: 'hold',
    // Only the policies a client may actually select. `unimplementedPolicies` keeps the refused
    // tokens visible (a stored selection can still name one) without advertising them as choices.
    allowedPolicies: IMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES.slice(),
    unimplementedPolicies: UNIMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES.slice(),
  }
}

function increment(map, key) {
  map.set(key, (map.get(key) || 0) + 1)
}

function sortedDistribution(map, keyName) {
  return Array.from(map.entries())
    .map(([key, count]) => ({ [keyName]: key, groups: count }))
    .sort((left, right) => Number(left[keyName]) - Number(right[keyName]))
}

function shapeCounts(groups, field) {
  const out = {}
  for (const group of groups) out[group[field]] = (out[group[field]] || 0) + 1
  return out
}

function duplicateExpandedKeyDiagnostics(groupedRows) {
  const groups = []
  const distribution = new Map()
  for (const [key, rows] of groupedRows.entries()) {
    if (rows.length <= 1) continue
    increment(distribution, rows.length)
    groups.push(duplicateExpandedGroupDiagnostic(key, rows, groups.length))
  }
  if (groups.length === 0) return undefined
  return {
    conflictType: 'duplicate_expanded_key',
    groupCount: groups.length,
    rowCount: groups.reduce((sum, group) => sum + group.rowCount, 0),
    rowsPerGroup: sortedDistribution(distribution, 'rowCount'),
    parentShapeCounts: shapeCounts(groups, 'parentShape'),
    quantityShapeCounts: shapeCounts(groups, 'quantityShape'),
    attributeShapeCounts: shapeCounts(groups, 'attributeShape'),
    stableDiscriminatorCounts: {
      any: groups.filter((group) => group.stableDiscriminators.any).length,
      sourceDetail: groups.filter((group) => group.stableDiscriminators.sourceDetail).length,
      pathParent: groups.filter((group) => group.stableDiscriminators.pathParent).length,
      sortLine: groups.filter((group) => group.stableDiscriminators.sortLine).length,
    },
    defaultPolicy: 'hold',
    // Only the policies a client may actually select (this is the list the workbench dropdown is
    // built from). `unimplementedPolicies` keeps the refused tokens visible without offering them.
    allowedPolicies: IMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES.slice(),
    unimplementedPolicies: UNIMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES.slice(),
    groups,
  }
}

function duplicateExpandedKeyDiagnosticsForRows(rows) {
  return duplicateExpandedKeyDiagnostics(groupByKey(normalizeRows(rows, 'expandedRows')).keyed)
}

function duplicatePolicySelections(review) {
  const selections = new Map()
  const rows = isPlainObject(review) && Array.isArray(review.selectedPolicies)
    ? review.selectedPolicies
    : []
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    if (typeof row.fingerprint !== 'string' || typeof row.policy !== 'string') continue
    selections.set(row.fingerprint, {
      policy: row.policy,
      scope: typeof row.scope === 'string' ? row.scope : 'default',
    })
  }
  return selections
}

function heldReasonForDuplicatePolicy(policy) {
  if (policy === 'hold') return 'default_hold'
  if (policy === 'source_correction_required') return 'source_correction_required'
  return DUPLICATE_EXPANDED_KEY_UNSUPPORTED_HELD_REASON
}

// DERIVED FROM BEHAVIOUR, not hand-copied. A policy counts as implemented iff the planner does
// something NAMED with it: either it reaches resolution (keep_multiple_rows) or it holds under its
// own named reason. Anything that falls through to the catch-all `unsupported_policy` reason is,
// by definition, inert. This derivation is fail-closed: a token added to the frozen vocabulary
// without planner handling is automatically NOT selectable, and a future slice that implements one
// of the three inert strategies makes it selectable only by giving it real behaviour here.
const IMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES = Object.freeze(
  DUPLICATE_EXPANDED_KEY_POLICIES.filter((policy) => (
    policy === DUPLICATE_EXPANDED_KEY_RESOLVING_POLICY
    || heldReasonForDuplicatePolicy(policy) !== DUPLICATE_EXPANDED_KEY_UNSUPPORTED_HELD_REASON
  )),
)

// merge_quantity / select_representative / skip_selected. Unimplemented BY DECISION, not by
// oversight: each destroys or alters a business quantity (sum / discard / drop) and in a
// materials-requirement context a wrong quantity is a wrong requirement. Implementing them needs a
// design lock, an audit trail and reversibility — a separate owner decision. They stay in the
// frozen vocabulary so stored selections keep loading; they are refused at the selection boundary
// so the refusal lands on the operator who chose one instead of surfacing later as a silent hold.
const UNIMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES = Object.freeze(
  DUPLICATE_EXPANDED_KEY_POLICIES.filter((policy) => !IMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES.includes(policy)),
)

// How the rows of one group can be told apart; the name is part of the key such a row is written under.
const DUPLICATE_DISCRIMINATOR_VALUES = new Map([
  ['sourceDetail', (row) => firstPresent(row, DUPLICATE_SOURCE_DETAIL_FIELDS)],
  ['pathParent', (row) => (hasParentContext(row) ? parentContext(row) : undefined)],
  ['sortLine', (row) => firstPresent(row, DUPLICATE_SORT_LINE_FIELDS)],
])

function duplicateGroupDiscriminator(rows) {
  if (hasDistinctStableDiscriminator(rows, DUPLICATE_SOURCE_DETAIL_FIELDS)) {
    return {
      kind: 'sourceDetail',
      valueForRow: DUPLICATE_DISCRIMINATOR_VALUES.get('sourceDetail'),
    }
  }
  if (rows.every(hasParentContext) && distinctCount(rows, parentContextKey) === rows.length) {
    return {
      kind: 'pathParent',
      valueForRow: DUPLICATE_DISCRIMINATOR_VALUES.get('pathParent'),
    }
  }
  if (hasDistinctStableDiscriminator(rows, DUPLICATE_SORT_LINE_FIELDS)) {
    return {
      kind: 'sortLine',
      valueForRow: DUPLICATE_DISCRIMINATOR_VALUES.get('sortLine'),
    }
  }
  return null
}

// THE BASE of a duplicate-resolved key (`duplicateResolvedKey` below appends `::duplicate:<kind>:<hash>` to the
// expansion's own idempotency key, a JSON object that EMBEDS its projectNo — bom-expansion makeIdempotencyKey).
// The readers that strip the suffix do it through this ONE helper: the continuation core's claim maps (pairing
// `baseKeyOf`), the carry route's project number and the carry executor's key-vs-rows project check (batch-refresh
// step 4 PR-3a review round 1, V50B-16). Two key parsers do NOT strip it and fail closed on a suffixed key BY
// DESIGN (batch-refresh step 4 PR-4, design §23.8 F-15): the pairing's `keyPathTokens` (a continuation root key
// => `structure_changed`) and the continuation store's `parseKey` (a candidate hold's new root key =>
// `new_root_key_unparsable`). A relationship whose ROOT row is duplicate-resolved is UNSUPPORTED: the claim maps
// are base-keyed, so a stripped root would protect / suppress BOTH duplicate twins, one of which is an
// independent row. The candidate detector therefore never emits a confirmable candidate on such a root (it
// answers `candidate_ambiguous`, pairing `detectCandidates`), and the two parsers are the pinned backstops
// (planner suite F-15a / F-15b, store suite ST-F15). A key without the suffix is returned unchanged; a non-string
// is returned as given.
const DUPLICATE_RESOLVED_KEY_SEPARATOR = '::duplicate:'
function baseIdempotencyKeyOf(key) {
  if (typeof key !== 'string') return key
  const at = key.indexOf(DUPLICATE_RESOLVED_KEY_SEPARATOR)
  return at === -1 ? key : key.slice(0, at)
}

function duplicateResolvedKey(baseKey, groupFingerprint, discriminatorKind, discriminatorValue) {
  const discriminatorHash = stableFingerprint(`${groupFingerprint}\0${discriminatorKind}\0${stableStringify(stableValue(discriminatorValue))}`)
  return `${baseKey}::duplicate:${discriminatorKind}:${discriminatorHash}`
}

// The key of a new row for one line. A row never changes its key, so an older row may still hold the one that this line
// number gives; the new row then takes the next `turn`.
function keptRowKey(baseKey, kind, value, turn = 1) {
  const fingerprint = stableFingerprint(baseKey)
  return duplicateResolvedKey(baseKey, turn === 1 ? fingerprint : `${fingerprint}\0${turn}`, kind, value)
}

// The stored rows of each part and place: the one written while there was a single line (`kind` null), and the ones a
// person kept apart (「几条都留着」), whose key says by what. A part's own number may hold the separator too.
const KEPT_ROW_KEY_PATTERN = /^(.*)::duplicate:(sourceDetail|pathParent|sortLine):sha16:[0-9a-f]{16}$/s
function storedRowsByBaseKey(existingKeyed) {
  const groups = new Map()
  for (const [key, rows] of existingKeyed.entries()) {
    const [, baseKey = key, kind = null] = KEPT_ROW_KEY_PATTERN.exec(key) || []
    const group = groups.get(baseKey) || []
    group.push({ key, kind, row: rows[0] })
    groups.set(baseKey, group)
  }
  return groups
}

function onlyOne(list, test) {
  const found = list.filter(test)
  return found.length === 1 ? found[0] : undefined
}

function wasReplaced(entry) {
  return entry.row.active === false && entry.row.lastPlmConflictSummary === REPLACEMENT_STAMP
}

/**
 * Which stored row is which of today's lines? What a person filled in belongs to one line, so a line is planned under the
 * key of its own row. Two things tell: the line's number (当前组件排序号 on the sheet, else the key of a kept row; a row
 * written alone may not say it) and its quantity. One of them is enough only while nothing speaks for another pairing.
 * `gone` are the active rows and `added` the lines that found nothing: with only rows left over, those lines left PLM; with
 * only lines left over, they are new; with both, nobody can tell, and the planner asks.
 */
function matchStoredRows(baseKey, lines, stored, templateFields) {
  const active = stored.filter((entry) => entry.row.active !== false)
  if (stored.length === 0) return { matched: new Map(), gone: [], added: lines.slice() }
  const sameQuantity = (entry, line) => changedFields(line, entry.row, ['rawQuantity', ...LINEAGE_FIELD_IDS], templateFields).length === 0
  const numberOf = (line) => sortNumberOrUndefined(firstPresentValue(line, EXPANSION_SORT_KEYS))

  // Match a complete set of distinct line numbers first. For a large unchanged group, a shrink,
  // or a few edited quantities, only the genuinely unresolved pairs need the cross-product below.
  const kind = active[0]?.kind
  if (kind && active.every((entry) => entry.kind === kind)) {
    const byColumn = kind === 'sortLine' && active.every((entry) => sortNumberOrUndefined(entry.row.ext_componentSortNo) !== undefined)
      && lines.every((line) => isBlank(line.ext_componentSortNo) && numberOf(line) !== undefined)
    if (byColumn || kind !== 'sortLine' || active.every((entry) => sortNumberOrUndefined(entry.row.ext_componentSortNo) === undefined)) {
      const available = new Map(active.map((entry) => [byColumn ? sortNumberOrUndefined(entry.row.ext_componentSortNo) : entry.key, entry]))
      const direct = new Map()
      const seen = new Set()
      const changed = []
      if (available.size === active.length) {
        for (const line of lines) {
          const value = byColumn ? numberOf(line) : DUPLICATE_DISCRIMINATOR_VALUES.get(kind)(line)
          if (isBlank(value)) break
          const key = byColumn ? value : keptRowKey(baseKey, kind, value)
          if (seen.has(key)) break
          seen.add(key)
          const entry = available.get(key)
          available.delete(key)
          if (entry && sameQuantity(entry, line)) direct.set(line, entry)
          else changed.push(line)
        }
        if (direct.size === lines.length) return { matched: direct, gone: [...available.values()], added: [] }
        if (direct.size > 0 && direct.size + changed.length === lines.length && available.size === 0) {
          const paired = new Set(direct.values())
          const rest = matchStoredRows(baseKey, changed, stored.filter((entry) => !paired.has(entry)), templateFields)
          for (const [line, entry] of direct) rest.matched.set(line, entry)
          return rest
        }
      }
    }
  }

  const linesByKey = new Map()
  const storedKeys = new Set(stored.map((entry) => entry.key))
  for (const storedKind of new Set(stored.map((entry) => entry.kind).filter(Boolean))) {
    const remaining = new Set(stored.filter((entry) => entry.kind === storedKind).map((entry) => entry.key))
    // Earlier inactive rows may have been deleted. Also look for later turns of the remaining keys,
    // even when there are fewer rows left than their turn. Stop as soon as all keys are accounted for.
    for (let turn = 1; remaining.size && turn <= Math.max(stored.length, 16); turn += 1) {
      for (const line of lines) {
        const value = DUPLICATE_DISCRIMINATOR_VALUES.get(storedKind)(line)
        if (isBlank(value)) continue
        const key = keptRowKey(baseKey, storedKind, value, turn)
        if (!storedKeys.has(key)) continue
        remaining.delete(key)
        linesByKey.set(key, [...(linesByKey.get(key) || []), line])
      }
    }
  }
  // true, false, or null where one of the two does not say it. A column that the deployment fills itself is no line number.
  const compareNumber = ({ key, kind, row }, line) => {
    const before = sortNumberOrUndefined(row.ext_componentSortNo)
    if ((kind === null || kind === 'sortLine') && isBlank(line.ext_componentSortNo) && before !== undefined && numberOf(line) !== undefined) {
      return before === numberOf(line)
    }
    if (kind === null || isBlank(DUPLICATE_DISCRIMINATOR_VALUES.get(kind)(line))) return null
    return (linesByKey.get(key) || []).includes(line)
  }
  const signs = new Map(stored.map((entry) => [entry, new Map(lines.map((line) => [line, {
    number: compareNumber(entry, line),
    quantity: sameQuantity(entry, line),
  }]))]))
  const number = (entry, line) => signs.get(entry).get(line).number
  const quantity = (entry, line) => signs.get(entry).get(line).quantity
  const either = (entry, line) => number(entry, line) === true || quantity(entry, line)
  const both = (entry, line) => number(entry, line) === true && quantity(entry, line)

  const matched = new Map()
  const inactive = stored.filter((entry) => entry.row.active === false)
  let gone = active
  let added = lines.slice()
  const match = (entry, line) => {
    matched.set(line, entry)
    gone = gone.filter((other) => other !== entry)
    added = added.filter((other) => other !== line)
  }

  // Before kept rows could be paired, a shrink retired all of them and wrote a new row under
  // the clean key. That row may since have been filled in. A retire from an earlier run must
  // never veto its successor. A later retire, e.g. a replacement interrupted mid-write, still can.
  const supersedes = (current, prior) => current.kind === null && prior.kind !== null
    && prior.row.lastPlmRefreshDecision === DECISIONS.INACTIVE
    && ((!wasReplaced(prior) && current.row.lastPlmRefreshRunId && current.row.lastPlmRefreshRunId === prior.row.lastPlmRefreshRunId)
      || Date.parse(current.row.lastPlmRefreshAt) > Date.parse(prior.row.lastPlmRefreshAt))

  // One line, and the only active row is the one written for this place: the same row whatever changed, as for every part
  // with one line — unless a kept row that left is closer to this line.
  if (lines.length === 1 && gone.length === 1 && gone[0].kind === null
    && !inactive.some((entry) => !supersedes(gone[0], entry)
      && (wasReplaced(entry) || number(entry, lines[0]) === true || (quantity(entry, lines[0]) && !quantity(gone[0], lines[0]))))) {
    match(gone[0], lines[0])
  }
  for (const entry of gone) {
    const line = onlyOne(added, (candidate) => both(entry, candidate))
    if (line && onlyOne(gone, (other) => both(other, line))) match(entry, line)
  }
  for (let size = -1; size !== added.length;) {
    size = added.length
    for (const entry of gone) {
      const candidates = added.filter((line) => either(entry, line))
      // A row that does not say its number goes before one that says another number.
      const yields = (other, line) => candidates.length === 1 && number(entry, line) === null && number(other, line) === false
      const isOpen = (line) => !gone.some((other) => other !== entry && either(other, line) && !yields(other, line))
        && (number(entry, line) === true || (
          // By its quantity alone: not where another row, also one that left before, may just as well be this line.
          !gone.some((other) => other !== entry && number(other, line) === null && !added.some((any) => either(other, any)))
          && !inactive.some((other) => !supersedes(entry, other) && either(other, line) && !yields(other, line)
            && !added.some((any) => any !== line && both(other, any)))
        ))
      // Equal quantities alone do not identify a line. A sort order must not choose where human entries land.
      const line = candidates.length === 1 && isOpen(candidates[0]) ? candidates[0] : undefined
      if (line) match(entry, line)
    }
  }
  // A confirmed replacement retires the old entries permanently, even if the pull stops before
  // writing the blank rows. It also supersedes earlier disappearances that fit the same line.
  // The small lane reuses its run id. Only a strictly later disappearance can restore a newer fill.
  const replaced = inactive.filter(wasReplaced)
  const returning = inactive.filter((entry) => !wasReplaced(entry))
  const canReturn = (entry, line) => both(entry, line) && !replaced.some((other) => either(other, line)
    && !(Date.parse(entry.row.lastPlmRefreshAt) > Date.parse(other.row.lastPlmRefreshAt)))
  for (const entry of returning) {
    const line = onlyOne(added, (candidate) => both(entry, candidate))
    if (line && !gone.some((other) => either(other, line)) && onlyOne(returning, (other) => canReturn(other, line)) === entry) match(entry, line)
  }
  // The order in which a yes makes the rows inactive. Wherever the run breaks off, what is left must not look like a pair:
  // a row goes before the ones that spoke against its line.
  const order = (entry) => {
    const candidates = added.filter((line) => either(entry, line))
    if (added.some((line) => number(entry, line) === null)) return 2
    if (candidates.length > 1) return 3
    return candidates.some((line) => number(entry, line) === true) ? 0 : 1
  }
  return { matched, gone: gone.sort((left, right) => order(left) - order(right)), added }
}

function emptyDuplicateResolutionSummary() {
  return {
    conflictType: 'duplicate_expanded_key',
    resolvedPolicy: DUPLICATE_EXPANDED_KEY_RESOLVING_POLICY,
    resolvedGroupCount: 0,
    resolvedRowCount: 0,
    heldGroupCount: 0,
    heldRowCount: 0,
    tableScopeResolvedGroupCount: 0,
    runOnlyResolvedGroupCount: 0,
    heldReasonCounts: {},
    resolvedPolicies: [],
    heldPolicies: [],
  }
}

function addHeldDuplicateResolution(summary, { fingerprint, rows, policy, scope, reason }) {
  summary.heldGroupCount += 1
  summary.heldRowCount += rows.length
  summary.heldReasonCounts[reason] = (summary.heldReasonCounts[reason] || 0) + 1
  summary.heldPolicies.push({
    fingerprint,
    policy,
    scope,
    reason,
    rowCount: rows.length,
  })
}

function addResolvedDuplicateResolution(summary, { fingerprint, rows, policy, scope, discriminatorKind }) {
  summary.resolvedGroupCount += 1
  summary.resolvedRowCount += rows.length
  if (scope === 'table_scope') summary.tableScopeResolvedGroupCount += 1
  if (scope === 'run_only') summary.runOnlyResolvedGroupCount += 1
  summary.resolvedPolicies.push({
    fingerprint,
    policy,
    scope,
    discriminator: discriminatorKind,
    rowCount: rows.length,
    writeEffect: 'add_decisions',
  })
}

function compactDuplicateResolutionSummary(summary) {
  if (!summary || (summary.resolvedGroupCount === 0 && summary.heldGroupCount === 0)) return undefined
  const out = {
    conflictType: summary.conflictType,
    resolvedPolicy: summary.resolvedPolicy,
    resolvedGroupCount: summary.resolvedGroupCount,
    resolvedRowCount: summary.resolvedRowCount,
    heldGroupCount: summary.heldGroupCount,
    heldRowCount: summary.heldRowCount,
    tableScopeResolvedGroupCount: summary.tableScopeResolvedGroupCount,
    runOnlyResolvedGroupCount: summary.runOnlyResolvedGroupCount,
    heldReasonCounts: { ...summary.heldReasonCounts },
  }
  if (summary.resolvedPolicies.length) out.resolvedPolicies = summary.resolvedPolicies.map((row) => ({ ...row }))
  if (summary.heldPolicies.length) out.heldPolicies = summary.heldPolicies.map((row) => ({ ...row }))
  return out
}

function resolveDuplicateExpandedRows({ expandedKeyed, existingKeyed, duplicatePolicyReview, templateFields }) {
  const selections = duplicatePolicySelections(duplicatePolicyReview)
  const storedRows = storedRowsByBaseKey(existingKeyed)
  const matches = new Map()
  const keyed = new Map()
  const inactiveMatches = new Map()
  // The keys of the stored rows, and of the new rows for the lines, that `matchStoredRows` could not pair.
  const unmatched = new Set()
  const duplicateExpandedKeys = new Set()
  const resolution = emptyDuplicateResolutionSummary()

  for (const [key, rows] of expandedKeyed.entries()) {
    const stored = storedRows.get(key) || []
    if (rows.length <= 1 && stored.every((entry) => entry.kind === null && !wasReplaced(entry))) {
      keyed.set(key, rows)
      continue
    }

    const { matched, gone, added } = matchStoredRows(key, rows, stored, templateFields)
    matches.set(key, { matched, gone, added })
    const keyFor = (row, kind) => {
      if (matched.has(row)) return matched.get(row).key
      if (!kind) return key
      const value = DUPLICATE_DISCRIMINATOR_VALUES.get(kind)(row)
      let turn = 1
      while (existingKeyed.has(keptRowKey(key, kind, value, turn))) turn += 1
      return keptRowKey(key, kind, value, turn)
    }
    const setUnmatched = (kind) => {
      if (gone.length === 0 || added.length === 0) return
      for (const rowKey of [...gone.map((entry) => entry.key), ...added.map((row) => keyFor(row, kind))]) unmatched.add(rowKey)
    }
    if (rows.length <= 1) {
      // Keep the replacement under a distinct line key even on a retry after the last retire.
      // A clean key is reserved for an ordinary return or a move from another assembly.
      const kind = !existingKeyed.has(key) && stored.every((entry) => entry.row.active === false && !wasReplaced(entry)) ? null
        : ['sourceDetail', 'sortLine', 'pathParent'].find((name) => !isBlank(DUPLICATE_DISCRIMINATOR_VALUES.get(name)(rows[0])))
      const rowKey = keyFor(rows[0], kind)
      if (!kind && rowKey !== key) inactiveMatches.set(key, rowKey)
      keyed.set(rowKey, [{ ...rows[0], idempotencyKey: rowKey }])
      setUnmatched(kind)
      continue
    }

    const fingerprint = stableFingerprint(key)
    const selected = selections.get(fingerprint) || { policy: 'hold', scope: 'default' }
    if (selected.policy !== DUPLICATE_EXPANDED_KEY_RESOLVING_POLICY) {
      duplicateExpandedKeys.add(key)
      addHeldDuplicateResolution(resolution, {
        fingerprint,
        rows,
        policy: selected.policy,
        scope: selected.scope,
        reason: heldReasonForDuplicatePolicy(selected.policy),
      })
      continue
    }

    const discriminator = duplicateGroupDiscriminator(rows)
    if (!discriminator) {
      duplicateExpandedKeys.add(key)
      addHeldDuplicateResolution(resolution, {
        fingerprint,
        rows,
        policy: selected.policy,
        scope: selected.scope,
        reason: 'missing_stable_discriminator',
      })
      continue
    }

    const resolvedRows = rows.map((row) => ({ ...row, idempotencyKey: keyFor(row, discriminator.kind) }))
    const uniqueResolvedKeys = new Set(resolvedRows.map((row) => row.idempotencyKey))
    if (uniqueResolvedKeys.size !== rows.length) {
      duplicateExpandedKeys.add(key)
      addHeldDuplicateResolution(resolution, {
        fingerprint,
        rows,
        policy: selected.policy,
        scope: selected.scope,
        reason: 'non_unique_resolved_key',
      })
      continue
    }

    for (const row of resolvedRows) keyed.set(row.idempotencyKey, [row])
    setUnmatched(discriminator.kind)
    addResolvedDuplicateResolution(resolution, {
      fingerprint,
      rows,
      policy: selected.policy,
      scope: selected.scope,
      discriminatorKind: discriminator.kind,
    })
  }

  // While a group is held, a row that PLM still has a line for is not gone. Where a line found no row, nobody can say
  // which row left, and all of them stay until the group is decided.
  const staying = new Set()
  for (const key of duplicateExpandedKeys) {
    const { matched, gone, added } = matches.get(key)
    for (const entry of [...matched.values(), ...(added.length > 0 ? gone : [])]) staying.add(entry.key)
  }

  return {
    keyed,
    duplicateExpandedKeys,
    staying,
    unmatched,
    inactiveMatches,
    resolution: compactDuplicateResolutionSummary(resolution),
  }
}

// X6 — 来料**没有**这个键 ≠ 变更。
//
// 「来料给了值」的判据与下游 `pickFields` 的投影判据(`row[field] !== undefined`)是同一个量:
// 键缺席 / 键在但值为 `undefined` ⇒ 这一格根本不会被写进 add 记录或 update 补丁,所以也不能
// 算作变更。此前 `nextRow[field]` 取到 `undefined`,经 `comparableValue` 折成 `null` 后与存量的
// 空串或真值比较必然「不等」⇒ 判成 update,而 patch 里却没有这一列 —— 一条「说变了、什么也
// 没写」、每轮 dry-run 都重现的空 update(#5625 大 BOM 接带的代价 (a)(b);F1c-b 终审 r2 的
// 根行/孤儿行存量空串)。
//
// `null` 是值,不是缺席:键在且值为 `null` / 空串 ⇒ 照 `valuesEqualForTemplateField` 比较
// (`pickFields` 同样会把 `null` 投影进 patch)。存量那一侧不看键的在与不在:来料给了值、存量
// 没有这一列 ⇒ 仍是变更(re-pull 回填改前写入的老行,testExistingRowsAreBackfilledByAReRun)。
function intakeProvidesField(row, field) {
  return row !== null && typeof row === 'object'
    && Object.prototype.hasOwnProperty.call(row, field)
    && row[field] !== undefined
}

function changedFields(nextRow, existingRow, fields, templateFields = new Map()) {
  return fields.filter((field) => intakeProvidesField(nextRow, field)
    && !valuesEqualForTemplateField(nextRow[field], existingRow[field], templateFields.get(field)))
}

function pickFields(row, fields) {
  const out = {}
  for (const field of fields) {
    if (row[field] !== undefined) out[field] = row[field]
  }
  return out
}

// ── 父组件图号 / 父组件名称 / 规格: denormalized onto the working sheet ──────────
//
// The three columns the 备料 working sheet was missing, resolved HERE — at the point the add
// record / update patch is built — and NOT by rewriting the expansion rows, because everything
// upstream of this point keys, groups, fingerprints and adjudicates on those rows: `keyOf`,
// `groupByKey`, `duplicateGroupDiscriminator`'s `stableFingerprint`, and the persisted
// duplicate-resolution key derived from it. Enriching a row before any of that would move
// persisted identities for values nobody adjudicates on. Deriving it here moves nothing.
//
// PARENT (父组件图号/父组件名称): the expansion emits the parent as an OBJ_ID only, so these
// come from the in-batch parent join — the SAME index the immutable snapshot line resolves its
// own parentDrawingNo/parentName through, reused rather than reimplemented.
//
// 规格: the expansion row already carries `spec`, and ONLY where the deployment DECLARED
// readPlan.part.specField (stock-preparation-bom-expansion.cjs). The read is the mapper's own
// closed SPEC_KEYS vocabulary, so the working sheet and the snapshot line accept exactly the
// same keys. It needs a line here at all only because the frozen column id is `componentSpec`
// (the `spec` id belongs to the `ext_` namespace — see the template) — never because the source
// column is guessed. Undeclared => no `spec` key => no `componentSpec` written => empty column.
//
// GRACEFUL ABSENCE throughout: a root row (no parentSourceId), a row whose parent is not in this
// batch, and a deployment with no declared spec slot each add NO key at all. pickFields then
// writes nothing for that column, so an UPDATE never blanks a value that is already there.
// ── F1c: 排序号 / 名称及规格 -> 客户包 ext_ 列 ────────────────────────────────
//
// THE GAP THIS CLOSES. The customer pack already declares 父组件排序号
// (`ext_parentSortNo`), 当前组件排序号 (`ext_componentSortNo`) and 名称及规格
// (`ext_nameAndSpec`) — 21 such ext_ columns were measured on the customer's own
// sheet — and NOT ONE of them was ever written: the only writer of ext_ columns is
// `applyExtFieldMapping`, which reads the PART row, while 明细排序号 lives on the
// BOM DETAIL row (the expansion carries it as `sortLine`) and 名称及规格 is the
// UNSPLIT name (`nameAndSpec` since F1c). Neither is reachable from a part-column
// mapping, so the columns stayed empty on every deployment.
//
// WHY HERE, and not by widening the ext mapping: this is the same seam 父组件图号/
// 父组件名称/规格 already use — the point where the add record / update patch is
// built, AFTER everything that keys, fingerprints and adjudicates on the expansion
// row. Deriving it here moves no persisted identity (see the header below).
//
// THE PACK IS STILL THE AUTHORITY. These three ids only survive `pickFields`, whose
// field list is the PACK-AWARE writable band (`plmWritableFieldIds`): a deployment
// whose pack does not declare the column — or declares it human_preserved, or
// pinned `preserveOnRefresh` — gets nothing written, exactly as before. This code
// can add a KEY to an in-memory row; it cannot add a COLUMN to anybody's sheet and
// cannot promote one into the writable band.
//
// A MAPPED VALUE ALWAYS WINS. If a deployment's own ext mapping already fills one
// of them from a source column, the row arrives carrying it and the
// derivation stands down (`isBlank` check per id) — the deployment's declared
// mapping is measured, this is derived.
//
// F1c-b(已撤,owner 2026-09-15)— 客户包那一对同名副本 `ext_parentDrawingNo` / `ext_parentName`
// 曾在这里从刚写进 `out` 的模板对抄值派生。裁决「留模板对做正本,改中文名,备料包去掉那一对,导出
// 改读模板对」之后,派生连同登记一起撤掉:本函数对这两个 id **既不写也不读**。既有安装上的两列与
// 其值原样保留(受管字段守卫也不允许删),只是不再有写手;部署自己 ext 映射带上来的值照旧由
// pickFields 原样透传 —— 那是测得的,不是这里派生的。派生集合缩小,身份/血缘语义一字未动。
//
// 不派生 `ext_spec`,尽管它与模板 `componentSpec` 同为 规格 二字。模板列今天有两个来源:部署
// 声明的 readPlan.part.specField,以及没声明时由 名称 按第一个空格切出的后段(bom-expansion
// createRow)。包列 `ext_spec` 这条链上从来没有写手,也没有任何一处把两者判定为同义 —— 导出
// (stock-preparation-prep-line-export.cjs:126)只把它当 `componentSpec` 不在时的兼容兜底,而
// 演示脚本把它绑到源的 Specification 列。同名不等于同义,把一个填进另一个是改语义、不是补
// 缺口,留 owner 裁决(见 PR 正文 owner 待办)。
const DENORMALIZED_PLM_FIELD_IDS = Object.freeze([
  'parentComponentCode',
  'parentComponentName',
  'componentSpec',
  'ext_componentSortNo',
  'ext_parentSortNo',
  'ext_nameAndSpec',
])

// 明细排序号 as the pack declares it: a NUMBER column. A source `sort_id` reaches the
// expansion as whatever the driver handed over ('1' as often as 1), so it is coerced
// here and REFUSED when it is not numeric — writing '甲' into a number column is a
// broken cell, and a silently dropped one is the honest outcome (the column is
// display/ordering only; nothing adjudicates on it).
// CLOSED vocabularies, same discipline as the mapper's SPEC_KEYS: the keys an expansion row may
// legitimately carry the 明细排序号 / 名称及规格 under, listed rather than guessed at.
const EXPANSION_SORT_KEYS = Object.freeze(['sortLine', 'componentSortNo'])
const EXPANSION_NAME_AND_SPEC_KEYS = Object.freeze(['nameAndSpec', 'nameAndStandard'])

function sortNumberOrUndefined(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function firstPresentValue(row, keys) {
  for (const key of keys) {
    if (row && !isBlank(row[key])) return row[key]
  }
  return undefined
}

// THE SECOND GATE ON THE DERIVED ext_ COLUMNS (three since F1c; the two F1c-b parent copies were
// retired on 2026-09-15), and the one that
// keeps a pull from FAILING.
//
// `pickFields` already refuses an id outside the pack-aware writable band. That is not enough on
// its own: a deployment can have the pack column INSTALLED (so the band contains it) while the
// table action neither declares nor BINDS it — and an unbound `ext_` id is a hard refusal at the
// write boundary (apply-writer `mapFieldName`, 'unmapped_extension_field'), i.e. the whole row
// fails to write rather than the column coming out empty. Deriving a value into a column the
// target does not bind would therefore turn "this column stays empty" into "this project cannot be
// applied at all".
//
// `extensionFieldIds` is the action's DECLARED extension band. IN EXPLICIT BINDING MODE
// (`target.fieldIdMap` carries explicit bindings) it is the exact list
// `assertTargetFieldMapCompleteness` requires that map to bind — declaring without binding is an
// up-front 422, so on those deployments "declared" really does mean "bound".
//
// NOT UNCONDITIONAL. In implicit mode that whole guarantee is off: the completeness check returns
// early (stock-preparation-table-actions.cjs:559 `if (!targetFieldMapHasExplicitBindings(...))
// return`) and the writer's hard refusal is gated on the same flag
// (stock-preparation-apply-writer.cjs:146 `if (explicit && isTenantExtensionField(field))`), so a
// logical `ext_` id passes through as-is instead of failing. What keeps a derived value off those
// tables is the OTHER gate on its own: the pack-aware writable band `pickFields` applies below
// (pack not installed / column not plm_system-writable => not one character is written).
//
// FAIL-CLOSED: a caller that passes nothing derives nothing, so a future call site that forgets to
// thread it leaves those three columns empty instead of breaking apply.
function canDeriveExtensionField(fieldId, declaredExtensionFieldIds) {
  return declaredExtensionFieldIds instanceof Set && declaredExtensionFieldIds.has(fieldId)
}

function denormalizedPlmFields(row, parentIndex, declaredExtensionFieldIds) {
  const out = {}
  const parentSourceId = row && row.parentSourceId
  // buildParentIndex keys on `optionalString(componentSourceId)`, i.e. trimmed non-empty STRINGS
  // only. The lookup mirrors that exactly rather than coercing, so the two can never disagree
  // about which ids are joinable.
  //
  // FIRST OCCURRENCE WINS when the same 父件 appears more than once in a batch (it does — one
  // component can sit under several paths): the index is built with
  // `if (sourceId && !index.has(sourceId))` (stock-preparation-expansion-snapshot-mapper.cjs:133),
  // so a later occurrence never replaces an earlier one. The same component record carries the same
  // code/name on every path it appears on (a property of the source data, not a code guarantee),
  // and the template pair below reads this one index (the snapshot line's parentDrawingNo /
  // parentName read the same index in the mapper, so the two pipelines agree on who the parent is).
  if (parentIndex && typeof parentSourceId === 'string' && parentSourceId.trim() !== '') {
    const parent = row.sourceRelationship ? parentIndex.parentOccurrence(row.parentOccurrenceKey) : parentIndex.get(parentSourceId.trim())
    if (parent) {
      if (!isBlank(parent.componentCode)) out.parentComponentCode = parent.componentCode
      // 父组件名称 = 父件的 **未切分** 名称及规格(老系统 StockInfoController 754-755:
      //   stockInfo.setParentComponentName(parentBomInfo.getIdentityName())  —— identityName 全串),
      // 不是 F1c 切出来的首段。切分只改了 当前组件 那一侧的 名称 列(createRow 的
      // splitNameAndSpec),父件这一侧老系统从来没切过,导出第 5 列打印的就是全串。行上现成有
      // 全串(展开层 createRow 落的 `nameAndSpec`),所以这里先取它,取不到才退回 componentName
      // —— 退回路径覆盖两种行:改前写进去的老行(componentName 本来就是全串),以及源行没有
      // 名称及规格 的行(两个键都空,什么也不写)。
      const parentName = firstPresentValue(parent, EXPANSION_NAME_AND_SPEC_KEYS)
      if (!isBlank(parentName)) out.parentComponentName = parentName
      else if (!isBlank(parent.componentName)) out.parentComponentName = parent.componentName
      // 父组件排序号 — THE PARENT ROW'S OWN 明细排序号, resolved through the same in-batch join
      // as 父组件图号/父组件名称 just above.
      //
      // DELIBERATELY NOT WHAT 老系统 WROTE. `fillBasicStockInfo` 756 sets
      // `parentComponentSortId = bomInfo.getSortId()` — the CHILD's own sort id — so the legacy
      // column holds a copy of 当前组件排序号 and says nothing about the parent. That is a bug we
      // are not copying into a column labelled 父组件排序号: the value that makes the column mean
      // its own label (and makes a parent band sortable) is the parent's sort id.
      if (canDeriveExtensionField('ext_parentSortNo', declaredExtensionFieldIds) && isBlank(row.ext_parentSortNo)) {
        const parentSortNo = sortNumberOrUndefined(firstPresentValue(parent, EXPANSION_SORT_KEYS))
        if (parentSortNo !== undefined) out.ext_parentSortNo = parentSortNo
      }
    }
  }
  const spec = firstPresentValue(row, EXPANSION_SPEC_KEYS)
  if (spec !== undefined) out.componentSpec = spec
  // 当前组件排序号 — the 明细栏 `sort_id` the expansion已经读进内存 (`sortLine`) 却一直无处可落。
  if (canDeriveExtensionField('ext_componentSortNo', declaredExtensionFieldIds) && isBlank(row && row.ext_componentSortNo)) {
    const componentSortNo = sortNumberOrUndefined(firstPresentValue(row, EXPANSION_SORT_KEYS))
    if (componentSortNo !== undefined) out.ext_componentSortNo = componentSortNo
  }
  // 名称及规格 — the UNSPLIT PLM identityName. 图号 + 名称 + 规格 are the split halves; this is the
  // cell the customer's own workbook prints, and the column 老系统 exports at index 6.
  if (canDeriveExtensionField('ext_nameAndSpec', declaredExtensionFieldIds) && isBlank(row && row.ext_nameAndSpec)) {
    const nameAndSpec = firstPresentValue(row, EXPANSION_NAME_AND_SPEC_KEYS)
    if (nameAndSpec !== undefined) out.ext_nameAndSpec = nameAndSpec
  }
  return Object.keys(out).length > 0 ? out : null
}

// Returns the row unchanged (same object identity) when nothing resolves, so a plan over a batch
// with no resolvable parents and no declared spec slot is byte-identical to the pre-change one.
function withDenormalizedPlmFields(row, parentIndex, declaredExtensionFieldIds) {
  const derived = denormalizedPlmFields(row, parentIndex, declaredExtensionFieldIds)
  return derived ? { ...row, ...derived } : row
}

function assertNoHumanFields(payload, humanFields, context) {
  for (const field of humanFields) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      throw new StockPreparationConflictPlannerError(`${context} must not include human-preserved field ${field}`, {
        field,
        context,
      })
    }
  }
}

// R-71 ⑦.4 PR-4: the same shape of wall for the machine write-back columns. They are already outside
// `plmFields` (so `pickFields` cannot pick one), and this makes any OTHER road — a denormalization, an ext
// mapping, a change-plan entry, a forged row — fail loudly instead of letting a refresh write the column.
function assertNoMachineWritebackFields(payload, context) {
  for (const field of MACHINE_WRITEBACK_FIELD_IDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      throw new StockPreparationConflictPlannerError(`${context} must not include machine write-back field ${field}`, {
        field,
        context,
      })
    }
  }
}

function sameStringSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  const leftSet = new Set(left)
  if (leftSet.size !== left.length) return false
  const rightSet = new Set(right)
  if (rightSet.size !== right.length) return false
  return right.every((value) => leftSet.has(value))
}

function runPatch(runId, plannedAt, decision, conflictSummary = '') {
  return {
    lastPlmRefreshRunId: runId,
    lastPlmRefreshAt: plannedAt,
    lastPlmRefreshDecision: decision,
    lastPlmConflictSummary: conflictSummary,
  }
}

function makeConflictSummary(type, details = {}) {
  const out = { type }
  for (const [key, value] of Object.entries(details)) {
    if (value !== undefined && value !== null && value !== '') out[key] = value
  }
  return out
}

function addDecision(decisions, counts, decision) {
  decisions.push(decision)
  counts[decision.decision] += 1
}

function manualConfirm(decisions, counts, input) {
  const decision = {
    decision: DECISIONS.MANUAL_CONFIRM,
    idempotencyKey: input.idempotencyKey,
    conflictSummary: makeConflictSummary(input.type, input.details),
    changedFields: Array.isArray(input.changedFields) ? input.changedFields.slice() : [],
    source: input.source || 'planner',
  }
  // O1-B. The reserved namespace is enforced HERE too, not only at the ledger:
  // a keyed hold whose key looks like a derived anonymous identity would let a
  // forged plan claim a ledger row that belongs to a different addressing
  // scheme. Fail closed rather than key it.
  if (typeof decision.idempotencyKey === 'string' && decision.idempotencyKey.startsWith(ANONYMOUS_HOLD_IDENTITY_PREFIX)) {
    throw new StockPreparationConflictPlannerError('idempotencyKey must not use the reserved anonymous-hold identity namespace', {
      field: 'idempotencyKey',
    })
  }
  // Added LAST and only when present, so every keyed hold's decision object is
  // byte-identical to the pre-O1-B one.
  if (input.derivedRowIdentity) decision.derivedRowIdentity = input.derivedRowIdentity
  addDecision(decisions, counts, decision)
}

function makeAddDecision(row, runId, plannedAt, plmFields, humanFields) {
  const record = {
    ...pickFields(row, plmFields),
    ...runPatch(runId, plannedAt, DECISIONS.ADD),
  }
  assertNoHumanFields(record, humanFields, 'add record')
  assertNoMachineWritebackFields(record, 'add record')
  return {
    decision: DECISIONS.ADD,
    idempotencyKey: row.idempotencyKey,
    record,
    conflictSummary: makeConflictSummary('add_missing'),
  }
}

// A deployment whose read plan declares no specification column (`specificationFromName`) gets 规格 from what follows the
// first space of PLM's 名称及规格. A new name with nothing after it then means that the part has no specification any
// more, and the old one next to the new name would be a part that PLM never had. Where the sheet has the column 名称及规格,
// it shows whether the old value came from there; a value from anywhere else stays, as in every update. Where it has not,
// the old name is the only source there was: people cannot write into 规格 (human-write-lock.ts).
function specificationLeftWithName(row, existingRow, specificationFromName, nameChanged) {
  const before = existingRow.ext_nameAndSpec
  const now = firstPresentValue(row, EXPANSION_NAME_AND_SPEC_KEYS)
  if (specificationFromName !== true || row.componentSpec !== undefined || now === undefined || isBlank(existingRow.componentSpec)) return false
  if (isBlank(before)) return nameChanged
  if (typeof before !== 'string' || now === before) return false
  const cut = before.indexOf(' ')
  return cut >= 0 && before.slice(cut + 1) === existingRow.componentSpec
}

function makeUpdateDecision(row, existing, runId, plannedAt, plmFields, humanFields, changed, type = 'plm_system_refresh') {
  const patch = {
    ...pickFields(row, plmFields),
    ...runPatch(runId, plannedAt, DECISIONS.UPDATE, JSON.stringify({ type, changedFields: changed })),
  }
  assertNoHumanFields(patch, humanFields, 'update patch')
  assertNoMachineWritebackFields(patch, 'update patch')
  return {
    decision: DECISIONS.UPDATE,
    idempotencyKey: row.idempotencyKey,
    patch,
    changedFields: changed,
    conflictSummary: makeConflictSummary(type, { changedFieldCount: changed.length }),
  }
}

function makeSkipDecision(row) {
  return {
    decision: DECISIONS.SKIP,
    idempotencyKey: row.idempotencyKey,
    conflictSummary: makeConflictSummary('unchanged'),
  }
}

// Batch-refresh step 5 PR-8 — THE CONTROLLED UPDATE (design §10.3 (2); plan §3.4 step 3 「受控更新机器字段。不改键、
// 不搬结构、不覆盖人工填写」): ONE UPDATE per authorized record, with the plan's after values, the source unit
// when configured and the RUN stamps — never the whole plm band (no `active`, no lineage, no key,
// path or parent), never a human column. `key` is the existing row's own key (for a continued relationship's row: its
// OLD key — the one exception to "continued rows receive no patch", plan §4). The values are THIS computation's (the
// first pass observed them); the version the writer fences on comes from the apply's in-lease read, never from here.
function makeChangePlanUpdateDecision(key, entry, runId, plannedAt, humanFields, changePlanId, designUnit) {
  const changed = Object.keys(entry.writeFields).sort()
  const patch = {}
  for (const fieldId of changed) patch[fieldId] = entry.writeFields[fieldId].after
  if (designUnit !== undefined) patch.designUnit = designUnit
  Object.assign(patch, runPatch(runId, plannedAt, DECISIONS.UPDATE, JSON.stringify({ type: CHANGE_PLAN_UPDATE_TYPE, changePlanId, changedFields: changed })))
  assertNoHumanFields(patch, humanFields, 'change plan patch')
  assertNoMachineWritebackFields(patch, 'change plan patch')
  return {
    decision: DECISIONS.UPDATE,
    idempotencyKey: key,
    patch,
    changedFields: changed,
    conflictSummary: makeConflictSummary(CHANGE_PLAN_UPDATE_TYPE, { changePlanId, changedFieldCount: changed.length }),
  }
}

// ── W4 carry wiring (execution-plan W4a; adjudication Layer 3) ───────────────
//
// The carry-policy module is required LAZILY, inside the plan pass, because it
// imports THIS module for the frozen DECISIONS vocabulary — a top-level require
// here would be a load-order cycle. By first call both modules are fully loaded.
let lazyCarryPolicyModule = null
function carryPolicyModule() {
  if (!lazyCarryPolicyModule) lazyCarryPolicyModule = require('./stock-preparation-carry-policy.cjs')
  return lazyCarryPolicyModule
}

// Batch-refresh step 4 (PR-1): the continuation pairing module imports THIS module at its top (for the
// field bands, `changedFields`, the record-ref Symbol), so it is required LAZILY here — the same
// arrangement as the carry-policy module above. Reached only when a caller passes `continuation`.
let lazyContinuationModule = null
function continuationModule() {
  if (!lazyContinuationModule) lazyContinuationModule = require('./stock-preparation-continuation-pairing.cjs')
  return lazyContinuationModule
}

function makeContinuationSkipDecision(key, type, details) {
  return {
    decision: DECISIONS.SKIP,
    idempotencyKey: key,
    conflictSummary: makeConflictSummary(type, details),
  }
}

// Map ONE planCarry outcome for an ADD row into plan artifacts. The write
// semantics are deliberately layered, never rewritten (adjudication §3.1: 接线
// + 存在性判定, not new decision logic):
//   * NO_CARRY            → nothing rides the plan; counted in the summary.
//   * CARRY_VIA_CONFIRM   → the ADD stays (human-free — the wall still asserts)
//       and a manual_confirm HOLD rides beside it under the closed
//       carry_reattach_requires_confirm type, CARRYING the proposal object.
//       manual_confirm is DELIBERATELY the planner literal so the apply-writer
//       routes the hold to `held` unchanged, while the proposal itself (decision
//       'carry_via_confirm') can NEVER enter the apply path — the writer's
//       unsupported_decision throw stands between it and any write. The carried
//       write happens ONLY via the K2 applyCarryViaConfirm executor.
//   * MANUAL_CONFIRM      → the carry module's own hold object rides verbatim
//       (carry_ambiguous_component_source / carry_reattach_requires_confirm /
//       carry_conflicting_source_content), again beside the human-free ADD:
//       holding row CREATION would wedge the later K2 carry (its target row
//       must exist), and the thing the hold protects — the human context —
//       cannot leak through an ADD the wall already strips.
// The proposal hold's conflict type and its EXACT emitted conflictSummary, defined ONCE.
//
// The ledger's carry confirm path RECOMPUTES the proposal fingerprint from the submitted decision
// rather than trusting the client's `inputFingerprint` (the P1 fix). That recomputation must use
// byte-identically the same summary this emitter puts on the hold, so both sides read it from here
// and a drift breaks a test instead of silently making every carry confirm unverifiable.
const CARRY_PROPOSAL_CONFLICT_TYPE = 'carry_reattach_requires_confirm'
const CARRY_PROPOSAL_CONFLICT_SUMMARY = Object.freeze(makeConflictSummary(CARRY_PROPOSAL_CONFLICT_TYPE, { proposed: true }))
// The proposal hold's `changedFields`, likewise shared with the verifier.
const CARRY_PROPOSAL_CHANGED_FIELDS = Object.freeze([])

function emitCarryOutcome({ decisions, counts, carryDecision, carryStats }) {
  const carry = carryPolicyModule()
  if (carryDecision.decision === carry.CARRY_DECISIONS.NO_CARRY) {
    carryStats.counts.noCarry += 1
    carryStats.noCarryByReason[carryDecision.reason] = (carryStats.noCarryByReason[carryDecision.reason] || 0) + 1
    return
  }
  if (carryDecision.decision === carry.CARRY_DECISIONS.CARRY_VIA_CONFIRM) {
    carryStats.counts.carryViaConfirm += 1
    carryStats.holdsByConflictType[CARRY_PROPOSAL_CONFLICT_TYPE] =
      (carryStats.holdsByConflictType[CARRY_PROPOSAL_CONFLICT_TYPE] || 0) + 1
    addDecision(decisions, counts, {
      decision: DECISIONS.MANUAL_CONFIRM,
      idempotencyKey: carryDecision.idempotencyKey,
      conflictSummary: { ...CARRY_PROPOSAL_CONFLICT_SUMMARY },
      changedFields: CARRY_PROPOSAL_CHANGED_FIELDS.slice(),
      source: 'carry_policy',
      carryProposal: carryDecision,
    })
    return
  }
  // planCarry's closed vocabulary leaves exactly MANUAL_CONFIRM; its builder
  // already validated the conflictType against the frozen carry set.
  carryStats.counts.manualConfirm += 1
  const holdType = carryDecision.conflictSummary && carryDecision.conflictSummary.type
  if (holdType) carryStats.holdsByConflictType[holdType] = (carryStats.holdsByConflictType[holdType] || 0) + 1
  addDecision(decisions, counts, carryDecision)
}

function makeInactiveDecision(existing, runId, plannedAt, humanFields, replaced) {
  const type = replaced ? CONFIRMED_REPLACEMENT_TYPE : 'missing_from_plm'
  const patch = {
    active: false,
    ...runPatch(runId, plannedAt, DECISIONS.INACTIVE, JSON.stringify({ type })),
  }
  assertNoHumanFields(patch, humanFields, 'inactive patch')
  assertNoMachineWritebackFields(patch, 'inactive patch')
  return {
    decision: DECISIONS.INACTIVE,
    idempotencyKey: existing.idempotencyKey,
    patch,
    conflictSummary: makeConflictSummary(type),
  }
}

function completedSpecConflictsWithConfirmation(input, first, authorization, continuation) {
  if (input.reopenProtectedSpecification !== true || first.suspended !== true) return false
  const count = first.holds.length
  if (![1, 2].includes(count) || authorization.records.size !== count) return false
  if (count === 2 && (first.counts[DECISIONS.MANUAL_CONFIRM] || continuation.continuations.length
    || !sameStringSet(continuation.changePlan.recordIds, [...authorization.records.keys()]))) return false
  const pairing = continuationModule()
  const eligible = count === 2 ? pairing.isOrdinarySpecificationOnlyChange : pairing.isOrdinaryProtectedSpecificationChange
  const targets = []
  for (const hold of first.holds) {
    const { detail } = hold
    if (hold.kind !== 'content_change' || hold.continuationId || hold.confirmable || hold.notConfirmableReason !== 'needs_step5'
      || !eligible(detail) || detail.inContinuation !== null || hold.subject?.recordId !== detail.recordId) return false
    const record = authorization.records.get(detail.recordId)
    if (!record || record.root || record.inContinuation || record.key !== detail.key) return false
    const fields = Object.keys(record.writeFields)
    if (fields.length !== Object.keys(detail.fields).length || fields.some(id => !Object.hasOwn(detail.fields, id)
      || record.writeFields[id].before !== detail.fields[id].before || record.writeFields[id].after !== detail.fields[id].after)) return false
    const matches = input.existingRows.filter(row => row.idempotencyKey === record.key
      || row[EXISTING_ROW_RECORD_REF]?.id === record.recordId)
    if (matches.length !== 1) return false
    const [row] = matches
    const ref = row[EXISTING_ROW_RECORD_REF]
    if (row.idempotencyKey !== record.key || ref?.id !== record.recordId || !Number.isSafeInteger(ref.version)
      || ref.version < 1 || ref.version !== detail.recordVersion || row.active !== true
      || row.projectNo !== continuation.projectNo || !row.parentSourceId
      || (count === 2 && (row[EXISTING_ROW_AMBIGUOUS_FIELDS] || (row.componentSpec ?? null) !== record.writeFields.componentSpec.before))) return false
    targets.push({ row, after: record.writeFields.componentSpec.after })
  }
  // Validate every target before accepting a completion on any one of them.
  const { changesProtectedStockPreparationSpec } = require('./stock-preparation-selected-dispatch-plan.cjs')
  return targets.some(({ row, after }) => changesProtectedStockPreparationSpec(row, after))
}

function planStockPreparationConflicts(input = {}) {
  // Batch-refresh step 4 (PR-1) — the GOVERNED-PROJECT input (design §6.1). Server-held, never
  // request-supplied. ONLY `undefined` means "not governed": the plan below is then BYTE-IDENTICAL to the
  // pre-step-4 planner (invariant (i), pinned on a second-pull sheet by
  // stock-preparation-continuation-golden.test.cjs). Anything else is validated through the pairing
  // module's closed key set; a store state other than 'ok' — or `null` — refuses rather than planning
  // "without continuations" (invariant (ii)).
  const continuationInput = input.continuation === undefined
    ? null
    : continuationModule().normalizeContinuationInput(input.continuation)
  if (!continuationInput || !continuationInput.changePlan) return planOnce(input, continuationInput, null)
  // Batch-refresh step 5 PR-8 (design §10.3 (2)) — A CONFIRMED CHANGE PLAN, TWO PASSES. Pass 1 is the governed plan
  // exactly as without the plan (content detection kept on for the plan's records, M4); the pairing core compares its
  // content-class holds with the plan (`changePlanAuthorizationOf`). `matches` => pass 2 plans with the plan's
  // AUTHORIZATION (those changes become the controlled-update UPDATEs; every other hold stays); `stale` => pass 1
  // stands (its holds re-open, the reconciliation invalidates the plan). Either way the values-free verdict rides
  // `plan.continuation.changePlan` (the lanes bind the token / execution to it). Pure CPU, twice the planning cost
  // for a project that holds a confirmed plan (stated in the PR body).
  const first = planOnce(input, continuationInput, null)
  const checked = continuationModule().changePlanAuthorizationOf({ input: continuationInput, holds: first.holds || [] })
  const verdict = checked.verdict === 'matches' && completedSpecConflictsWithConfirmation(input, first, checked.authorization, continuationInput)
    ? { ...checked, verdict: 'stale', reason: 'protected_spec_change', authorization: null }
    : checked
  const chosen = verdict.verdict === 'matches' ? planOnce(input, continuationInput, verdict.authorization) : first
  const stanza = Object.freeze({
    id: continuationInput.changePlan.id,
    verdict: verdict.verdict,
    ...(verdict.reason ? { reason: verdict.reason } : {}),
    recordCount: verdict.observedRecordCount,
    authorizedUpdates: chosen.decisions.filter((decision) => decision.conflictSummary && decision.conflictSummary.type === CHANGE_PLAN_UPDATE_TYPE).length,
  })
  chosen.summary.continuation = { ...chosen.summary.continuation, changePlan: { ...stanza } }
  chosen.continuation = { ...chosen.continuation, changePlan: { ...stanza } }
  return chosen
}

// Changing occurrence identity on a populated project would turn existing child records into
// removals and additions, separating them from procurement replies. Refuse an in-place switch.
function assertCompatibleBomPositions(expanded, existing, relationshipProjectNo) {
  const byProject = new Map(relationshipProjectNo ? [[relationshipProjectNo, true]] : [])
  for (const row of expanded) {
    if (row.parentSourceId) byProject.set(row.projectNo, Boolean(row.sourceRelationship))
    else if (!byProject.has(row.projectNo)) byProject.set(row.projectNo, false)
  }
  for (const row of existing) {
    if (row.active === false || !row.parentSourceId || !byProject.has(row.projectNo) || (typeof row.idempotencyKey === 'string' && row.idempotencyKey.startsWith('manual:'))) continue
    let namedPosition = false
    if (typeof row.idempotencyKey === 'string' && row.idempotencyKey.includes('"relationshipConfigs":')) {
      try { namedPosition = Array.isArray(JSON.parse(row.idempotencyKey).relationshipConfigs) } catch { /* A legacy duplicate key can have a suffix. */ }
    }
    if (namedPosition !== byProject.get(row.projectNo)) {
      throw new StockPreparationConflictPlannerError('BOM relationship identity differs from existing project records', { field: 'readPlan.bomDetail' })
    }
  }
}

function planOnce(input, continuationInput, changePlanAuthorization) {
  const normalized = normalizeTemplate(input.template)
  const strategy = normalizeStrategy(normalized, input.conflictStrategy)
  const runId = normalizeRunId(input.runId)
  const plannedAt = normalizeIsoTime(input.plannedAt)
  const expandedRows = normalizeRows(input.expandedRows, 'expandedRows')
  const existingRows = normalizeRows(input.existingRows, 'existingRows')
  assertCompatibleBomPositions(expandedRows, existingRows, input.relationshipProjectNo)
  const rowErrors = normalizeRows(input.rowErrors, 'rowErrors')
  // W4 carry opt-in. Absent/null => null => the plan below is BYTE-IDENTICAL to
  // the pre-wiring planner (invariant (i)); present => validated through the
  // carry module's own closed vocabulary (fail-closed on any unknown key/value).
  const carryPolicy = input.carryPolicy === undefined || input.carryPolicy === null
    ? null
    : carryPolicyModule().normalizeCarryPolicy(input.carryPolicy)

  const writeUnit = input.designUnitWritable !== false
    && (expandedRows.some(row => row.designUnit !== undefined) || existingRows.some(row => !isBlank(row.designUnit)))
  const template = writeUnit && input.designUnitWritable ? withOptionalColumns(normalized) : normalized
  const templateHumanFields = fieldIdsByOwnership(template, 'human_preserved')
  if (!sameStringSet(HUMAN_PRESERVED_FIELD_IDS.slice(), templateHumanFields)) {
    throw new StockPreparationConflictPlannerError('human field whitelist drifted from template', {
      field: 'template.fields',
    })
  }
  // Pack-aware bands. With no installedFieldProperties this returns exactly the
  // template-derived sets, in template order — the pre-pack behaviour, unchanged.
  const ownership = derivePackAwarePlmWritableFields({
    templateFields: template.fields,
    installedFieldProperties: input.installedFieldProperties,
  })
  // F1c — the action's DECLARED extension band, threaded by the two call sites that have it
  // (table-actions' dry-run and the large-BOM job planner). Read ONLY by `denormalizedPlmFields`'s
  // derived ext_ columns (F1c: 排序号两列 + 名称及规格; F1c-b: 父组件图号/父组件名称 的包列);
  // absent => nothing is derived (see canDeriveExtensionField).
  const declaredExtensionFieldIds = Array.isArray(input.extensionFieldIds)
    ? new Set(input.extensionFieldIds.filter((fieldId) => typeof fieldId === 'string' && fieldId !== ''))
    : null
  const humanFields = ownership.humanPreservedFieldIds
  const templateFields = fieldMapForTemplate(template)
  const plmFields = ownership.plmWritableFieldIds.filter(id => writeUnit || !templateFields.get(id)?.optionalColumn)
  const counts = {
    [DECISIONS.ADD]: 0,
    [DECISIONS.UPDATE]: 0,
    [DECISIONS.SKIP]: 0,
    [DECISIONS.INACTIVE]: 0,
    [DECISIONS.MANUAL_CONFIRM]: 0,
  }
  const decisions = []

  // Built over the WHOLE batch as read, before dedup/resolution, exactly as the snapshot mapper
  // builds it — a parent is a parent whether or not its own row later lands in a duplicate group.
  const parentIndex = buildExpansionParentIndex(expandedRows)

  const expanded = groupByKey(expandedRows)
  const existing = groupByKey(existingRows)
  const resolvedExpanded = resolveDuplicateExpandedRows({
    expandedKeyed: expanded.keyed,
    existingKeyed: existing.keyed,
    duplicatePolicyReview: input.duplicatePolicyReview,
    templateFields,
  })

  // O1-B: the three ANONYMOUS emitters. Each hold now carries a derived,
  // values-free identity when its row/error offers one — the loop variables
  // used to be discarded outright, which is exactly why these classes could
  // never be ledgered. `details` and `conflictSummary` are UNCHANGED: the
  // identity rides beside them so no existing fingerprint moves.
  for (const row of expanded.missing) {
    manualConfirm(decisions, counts, {
      type: 'missing_expanded_idempotency_key',
      source: 'expanded_row',
      derivedRowIdentity: anonymousRowIdentity('missing_expanded_idempotency_key', row, row.projectNo),
    })
  }
  const existingRowsMissingKey = { pluginOrLegacy: 0, foreign: 0 }
  for (const row of existing.missing) {
    // GOV-05: same hold, same source, same identity recipe — only the NAME differs by created_by.
    const origin = isForeignExistingRow(row) ? 'foreign' : 'pluginOrLegacy'
    const conflictType = EXISTING_MISSING_KEY_CONFLICT_TYPES[origin]
    existingRowsMissingKey[origin] += 1
    manualConfirm(decisions, counts, {
      type: conflictType,
      source: 'existing_row',
      derivedRowIdentity: anonymousRowIdentity(conflictType, row, row.projectNo),
    })
  }
  for (const rowError of rowErrors) {
    const rowErrorType = rowError.type || 'c2_row_error'
    manualConfirm(decisions, counts, {
      type: rowErrorType,
      source: 'c2_row_error',
      details: {
        field: rowError.field,
        depth: rowError.depth,
        relation: rowError.relation,
      },
      derivedRowIdentity: anonymousRowErrorIdentity(rowErrorType, rowError),
    })
  }

  const duplicateExpandedKeys = resolvedExpanded.duplicateExpandedKeys
  for (const key of duplicateExpandedKeys) {
    const rows = expanded.keyed.get(key) || []
    if (rows.length > 1) {
      manualConfirm(decisions, counts, {
        idempotencyKey: key,
        type: 'duplicate_expanded_key',
        source: 'expanded_rows',
        details: { count: rows.length },
      })
    }
  }
  const duplicateExistingKeys = new Set()
  for (const [key, rows] of existing.keyed.entries()) {
    if (rows.length > 1) {
      duplicateExistingKeys.add(key)
      manualConfirm(decisions, counts, {
        idempotencyKey: key,
        type: 'duplicate_existing_key',
        source: 'existing_rows',
        details: { count: rows.length },
      })
    }
  }

  // Batch-refresh step 4 (PR-1) — governed planning, computed ONCE from the same grouped maps: the
  // continuation projection (design §6.2), the verification of every continuation (§6.3, pilot or
  // not), and on pilot projects the candidate / dropped-head detection (§6.6). `null` for an
  // ungoverned plan, and then nothing below reads it.
  const governed = continuationInput
    ? continuationModule().prepareGovernedPlanning({
        input: continuationInput,
        template,
        installedFieldProperties: input.installedFieldProperties,
        expandedRows,
        existingRows,
        expanded,
        existing,
        duplicateExistingKeys,
        parentIndex,
        declaredExtensionFieldIds,
        humanFields,
        // Step 5 PR-8: the second pass's authorization (null on every other plan).
        authorization: changePlanAuthorization,
        changePlanUnitRows: changePlanAuthorization && plmFields.includes('designUnit')
          && normalized.fields.some(field => field.id === 'designUnit') ? resolvedExpanded.keyed : null,
      })
    : null

  function addChangePlanUpdate(key, entry) {
    addDecision(decisions, counts, makeChangePlanUpdateDecision(
      key, entry, runId, plannedAt, humanFields, governed.authorization.changePlanId, governed.changePlanUnitFor(key),
    ))
  }

  const { staying, unmatched } = resolvedExpanded
  // The person who pulls was told how many rows cannot be paired, and said yes: the old ones become inactive with what is
  // filled in there, and PLM's lines are added blank. Nothing moves from the one to the other.
  const replacesUnmatched = input.acceptIdentityUpdates === true

  // W4 carry: the pool of carry SOURCES is exactly the prior-batch rows this
  // plan's missing-from-PLM sweep treats as inactive — the already-inactive ones
  // (SKIP already_inactive below) as they stand, and the ones the sweep is ABOUT
  // to mark, annotated active:false so planCarry's precondition reads the state
  // the plan itself establishes. The membership condition mirrors the sweep's
  // own, byte for byte. Built only under opt-in — a no-config plan never touches
  // this path.
  let carrySources = null
  let carryStats = null
  if (carryPolicy) {
    carrySources = []
    carryStats = {
      counts: { noCarry: 0, carryViaConfirm: 0, manualConfirm: 0 },
      noCarryByReason: {},
      holdsByConflictType: {},
    }
    for (const [key, rows] of existing.keyed.entries()) {
      if (resolvedExpanded.keyed.has(key) || duplicateExistingKeys.has(key) || staying.has(key) || unmatched.has(key)) continue
      // Step 4: a row a continuation protects (or a suspended candidate's old row) is NOT swept, so it
      // is not a predecessor either (design §6.2, third consumer).
      if (governed && (governed.continuedRefFor(key) || governed.candidateProtectHoldFor(key))) continue
      const existingRow = rows[0]
      carrySources.push(existingRow.active === false ? existingRow : { ...existingRow, active: false })
    }
  }

  // A live row moving under an assembly takes precedence over an old inactive row there.
  // Offer the vacant canonical position to the carry planner. Only a verified move gets it.
  const canReparent = input.preserveReparentedPrepFields === true && !governed && !carryPolicy && strategy.addMissing
  const { inactiveMatches } = resolvedExpanded
  const carryTargets = canReparent && inactiveMatches.size > 0 ? new Map(resolvedExpanded.keyed) : resolvedExpanded.keyed
  if (canReparent) {
    for (const key of inactiveMatches.keys()) carryTargets.set(key, expanded.keyed.get(key))
  }
  // Only a live position absent from both key sets can donate preparation fields.
  const reparented = canReparent && existingRows.some((row) => row.active === true
    && !expanded.keyed.has(row.idempotencyKey) && !carryTargets.has(row.idempotencyKey))
    ? planReparentedPrepFields({
        existingRows,
        expandedRows,
        existingByKey: existing.keyed,
        expandedByKey: expanded.keyed,
        resolvedByKey: carryTargets,
        canCarryFrom: (row) => !isForeignExistingRow(row) && (row[EXISTING_ROW_RECORD_REF]?.version ?? 0) > 0,
        // Match the in-place identity check on the split name, including absent intake values.
        nameUnchanged: (previous, next) => changedFields(next, previous, ['componentName'], templateFields).length === 0,
      })
    : null
  for (const [key, dormantKey] of inactiveMatches) {
    if (!reparented?.sources.has(key)) continue
    resolvedExpanded.keyed.delete(dormantKey)
    resolvedExpanded.keyed.set(key, expanded.keyed.get(key))
  }
  // Key holds by the raw position, including a duplicate group before its keys are resolved.
  for (const [key, type] of reparented?.holds ?? []) {
    manualConfirm(decisions, counts, { idempotencyKey: key, type, source: 'reparented_prep_fields' })
  }

  for (const [key, rows] of resolvedExpanded.keyed.entries()) {
    if (duplicateExpandedKeys.has(key) || duplicateExistingKeys.has(key) || reparented?.holds.has(baseIdempotencyKeyOf(key))) continue
    // The ONE place the working sheet's row is composed. Everything below — the add record, the
    // refresh comparison that decides UPDATE vs SKIP, and the update patch — sees the same
    // derived parent columns, which is also why a re-pull BACKFILLS them onto rows written
    // before this change: an existing row with no parentDrawing and a resolvable parent is a
    // plm_system-field change like any other.
    const incoming = withDenormalizedPlmFields(rows[0], parentIndex, declaredExtensionFieldIds)
    const existingGroup = existing.keyed.get(key)
    const existingRow = existingGroup && existingGroup[0]
    // 源单位消失时只清除旧值，空行不写占位。
    const row = writeUnit && isBlank(incoming.designUnit) && !isBlank(existingRow?.designUnit)
      ? { ...incoming, designUnit: null } : incoming
    if (governed) {
      // Step 4, design §6.2 consumer 1 (the ADD branch) — and stricter: a key a continuation claims, from
      // EITHER end, receives no write decision on ANY branch it can reach (an occupied new position would
      // otherwise UPDATE / revive a copy; a protected old row would otherwise be patched).
      const continued = governed.continuedRefFor(key)
      if (continued) {
        // Step 5 PR-8: NO change-plan exception on this branch. A continued OLD key that is still in the expansion (its own
        // order line came back) makes the relationship verify `demand_changed` (a reconfirm, not content), so no confirmed
        // plan matches and nothing could be authorized here; a plan's old-row UPDATEs come from the sweep below only.
        addDecision(decisions, counts, makeContinuationSkipDecision(key, continued.type, { continuationId: continued.ref.continuationId }))
        continue
      }
      // PR-3a (TD-15(i), O-5; TD-14, O-4): a candidate's new-subtree key — free (would be ADDed) OR already
      // occupied by an inactive tombstone / an active copy (would be revived / patched) — is SKIPped, compared
      // as its BASE key so a resolved duplicate group cannot escape.
      const candidateHold = governed.candidatePositionHoldFor(key)
      if (candidateHold) {
        addDecision(decisions, counts, makeContinuationSkipDecision(key, 'suspended_continuation_candidate', { holdFingerprint: candidateHold }))
        continue
      }
    }
    if (!existingRow) {
      // Step 5 PR-8 review fix N3-a (round 2): on a governed project, a key whose reviewed / written content is gone from
      // the sheet (the row deleted) is HELD when the source no longer carries the reviewed value — the decision below
      // stays as computed and the suspension dominates (no token), as for every content hold.
      if (governed) governed.noteMissingReviewedRow(row, key)
      if (unmatched.has(key) && !replacesUnmatched && strategy.addMissing) {
        manualConfirm(decisions, counts, { idempotencyKey: key, type: UNMATCHED_ROW_TYPE, source: 'expanded_row' })
      } else if (strategy.addMissing) {
        const add = makeAddDecision(row, runId, plannedAt, plmFields, humanFields)
        const predecessor = reparented?.sources.get(key)
        if (predecessor) add.prepFieldsFromKey = predecessor
        addDecision(decisions, counts, add)
        if (carryPolicy) {
          // planCarry BEFORE anything can write (adjudication §3.1): one closed
          // decision per candidate ADD, mapped to plan artifacts — never a
          // silent field write. Its errors (e.g. a sourceless row under a
          // cross-key policy) propagate fail-closed rather than degrade.
          emitCarryOutcome({
            decisions,
            counts,
            carryDecision: carryPolicyModule().planCarry(carrySources, row, carryPolicy, { template }),
            carryStats,
          })
        }
      } else {
        manualConfirm(decisions, counts, {
          idempotencyKey: key,
          type: 'add_missing_disabled',
          source: 'conflict_strategy',
        })
      }
      continue
    }

    const lineageChanges = changedFields(row, existingRow, LINEAGE_FIELD_IDS, templateFields)
    if (lineageChanges.length > 0) {
      manualConfirm(decisions, counts, {
        idempotencyKey: key,
        type: 'lineage_mismatch',
        source: 'existing_row',
        changedFields: lineageChanges,
        details: { changedFieldCount: lineageChanges.length },
      })
      // Step 4, D-4: on a governed project the legacy hold is ALSO a step-4 structure hold (suspends;
      // never acknowledgeable, never the content path — C07).
      if (governed) governed.noteStructureChange(existingRow, lineageChanges)
      continue
    }

    const identityChanges = changedFields(row, existingRow, IDENTITY_FIELD_IDS, templateFields)
    const clearsSpecification = !governed && plmFields.includes('componentSpec')
      && (identityChanges.length > 0 || strategy.refreshPlmSystemFields)
      && specificationLeftWithName(row, existingRow, input.specificationFromName, identityChanges.includes('componentName'))
    if (identityChanges.length > 0 || clearsSpecification) {
      // Step 5 PR-8 (correction C1): a material / version / code / name change is a held identity conflict — unless a
      // confirmed change plan authorizes exactly it, which makes it the plan's controlled UPDATE.
      const authorized = governed ? governed.authorizedChangeFor(existingRow) : null
      if (authorized) {
        addChangePlanUpdate(existingRow.idempotencyKey, authorized)
        continue
      }
      // The person who pulls said yes to these rows: the UPDATE an ordinary refresh of the row writes, also where
      // `refreshPlmSystemFields` is off. They were told the row gets the new PLM content; a new name next to the old
      // quantity would be a row that PLM never had. A governed project has its own review and never comes here.
      if (!governed && input.acceptIdentityUpdates === true) {
        const renamed = clearsSpecification ? { ...row, componentSpec: null } : row
        const changed = changedFields(renamed, existingRow, plmFields, templateFields)
        addDecision(decisions, counts, makeUpdateDecision(renamed, existingRow, runId, plannedAt, plmFields, humanFields, changed, CONFIRMED_IDENTITY_UPDATE_TYPE))
        continue
      }
      manualConfirm(decisions, counts, {
        idempotencyKey: key,
        type: IDENTITY_CONFLICT_TYPE,
        source: 'existing_row',
        changedFields: identityChanges.length > 0 ? identityChanges : ['componentSpec'],
        details: { changedFieldCount: identityChanges.length || 1, ...(clearsSpecification ? { clearsSpecification } : {}) },
      })
      // Step 4, D-4: governed => a step-4 content hold (identity fields are content triggers; a changed
      // part id would be structure, and never reaches here — the key carries it).
      if (governed) governed.noteContentChange(row, existingRow, { reason: 'component_identity_conflict' })
      continue
    }

    const refreshChanges = strategy.refreshPlmSystemFields ? changedFields(row, existingRow, plmFields, templateFields) : []
    // A canonical production window bounds actual writes. Leave a legacy total
    // alone if correcting its last digits would be the only reason to write.
    if (input.targetObjectId === STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId
      && refreshChanges.length === 1 && refreshChanges[0] === 'totalQuantity'
      && isQuantityCorrection(existingRow.totalQuantity, row.totalQuantity, key, existing.keyed, expanded.keyed)) {
      refreshChanges.pop()
    }
    // Step 4, design §6.7 (pilot projects only): a change in a content-trigger field suspends the whole
    // pull; the decision itself stays what the planner computed (the suspension dominates). PR-3a (O-3,
    // TD-13): detected REGARDLESS of `conflictStrategy.refreshPlmSystemFields` — with the strategy off a
    // material change would otherwise reach a governed pilot sheet unheld. `noteContentChange` compares the
    // trigger fields itself and returns when none changed.
    // Step 5 PR-8: detection also covers the records a confirmed plan writes, pilot or not (M4); the plan's own
    // change of this row is its controlled UPDATE (REGARDLESS of `refreshPlmSystemFields`, like the detection, O-3).
    // Review fix N3-a (round 2): an INACTIVE row is skipped (a revive is not a content change) — except under a key the
    // reviews / the written plan left content on: its revive with other content is held like any content change, and the
    // plan's UPDATE writes it without reviving (the revive comes on the pass after the review).
    if (governed && governed.detectsContentOf(existingRow) && (existingRow.active !== false || governed.isReviewedKey(existingRow))) {
      const authorized = governed.authorizedChangeFor(existingRow)
      if (authorized) {
        addChangePlanUpdate(existingRow.idempotencyKey, authorized)
        continue
      }
      governed.noteContentChange(row, existingRow, { reason: 'plm_system_refresh' })
    }
    if (refreshChanges.length === 0) {
      addDecision(decisions, counts, makeSkipDecision(row))
      continue
    }
    addDecision(decisions, counts, makeUpdateDecision(row, existingRow, runId, plannedAt, plmFields, humanFields, refreshChanges))
  }

  const replaced = new Map()
  for (const [key, rows] of existing.keyed.entries()) {
    if (resolvedExpanded.keyed.has(key) || duplicateExistingKeys.has(key) || (expanded.keyed.has(key) && staying.has(key))) continue
    if (governed) {
      // Step 4, design §6.2 consumer 2 (the sweep), placed BEFORE `already_inactive`: an inactive old
      // row under a continuation is a verification failure (old_record_inactive), not a silent skip.
      const continued = governed.continuedRefFor(key)
      if (continued) {
        // 沿用行只按旧键更新，不搬动结构。
        const authorizedOld = governed.authorizedContinuedUpdateFor(key, rows[0])
        if (authorizedOld) {
          addChangePlanUpdate(rows[0].idempotencyKey, authorizedOld)
          continue
        }
        addDecision(decisions, counts, makeContinuationSkipDecision(key, continued.type, { continuationId: continued.ref.continuationId }))
        continue
      }
      const protectHold = governed.candidateProtectHoldFor(key)
      if (protectHold) {
        addDecision(decisions, counts, makeContinuationSkipDecision(key, 'suspended_continuation_candidate', { holdFingerprint: protectHold }))
        continue
      }
    }
    if (staying.has(key)) {
      const candidateHold = governed && governed.candidatePositionHoldFor(key)
      if (candidateHold) {
        addDecision(decisions, counts, makeContinuationSkipDecision(key, 'suspended_continuation_candidate', { holdFingerprint: candidateHold }))
      }
      continue
    }
    const existingRow = rows[0]
    if (existingRow.active === false) {
      addDecision(decisions, counts, {
        decision: DECISIONS.SKIP,
        idempotencyKey: key,
        conflictSummary: makeConflictSummary('already_inactive'),
      })
      continue
    }
    if (reparented?.protectedKeys.has(key)) continue
    if (unmatched.has(key) && !replacesUnmatched) {
      manualConfirm(decisions, counts, { idempotencyKey: key, type: UNMATCHED_ROW_TYPE, source: 'existing_row' })
      continue
    }
    const inactive = makeInactiveDecision(existingRow, runId, plannedAt, humanFields, unmatched.has(key))
    if (unmatched.has(key)) {
      replaced.set(key, inactive)
      counts[DECISIONS.INACTIVE] += 1
      continue
    }
    const successor = reparented?.successors.get(key)
    if (successor) inactive.prepFieldsSuccessorKey = successor
    addDecision(decisions, counts, inactive)
  }
  // Before the new rows, in the order of `matchStoredRows`: a run that breaks off leaves nothing that looks like a pair.
  decisions.unshift(...[...unmatched].filter((key) => replaced.has(key)).map((key) => replaced.get(key)))

  // The key is ADDED ONLY when the caller supplied installed properties, so a
  // legacy (pack-unaware) call still produces a byte-identical plan object.
  const packAwareOwnership = ownership.packAware ? packAwareOwnershipEvidence(ownership) : undefined

  // W4 carry summary stanza — values-free (policy tokens, counts, closed reason
  // and conflict-type vocabularies), and ADDED ONLY under opt-in so a no-config
  // plan stays byte-identical (invariant (i)).
  const carrySummary = carryPolicy
    ? {
        carryPolicy: { ...carryPolicy },
        counts: { ...carryStats.counts },
        noCarryByReason: { ...carryStats.noCarryByReason },
        holdsByConflictType: { ...carryStats.holdsByConflictType },
      }
    : undefined

  // Step 4 — invariant (iii) over the EMITTED decisions (fail closed), then the hold set. A governed
  // plan with any hold is SUSPENDED as a whole (design D4): never a manual_confirm hold, so nothing that
  // acknowledges manual_confirm can push it, and `valid` is false (invariant (iv)).
  let continuationOutcome = null
  if (governed) {
    continuationModule().assertContinuationPostCondition(decisions, governed)
    continuationOutcome = governed.finalize(decisions)
  }
  const suspended = continuationOutcome ? continuationOutcome.suspended : false

  return {
    valid: counts[DECISIONS.MANUAL_CONFIRM] === 0 && !suspended,
    runId,
    plannedAt,
    decisions,
    counts,
    summary: {
      runIdPresent: !isBlank(runId),
      plannedAtPresent: !isBlank(plannedAt),
      counts: { ...counts },
      expandedRows: expandedRows.length,
      existingRows: existingRows.length,
      rowErrors: rowErrors.length,
      humanPreservedFields: humanFields.slice(),
      plmSystemFields: plmFields.slice(),
      conflictTypes: Array.from(new Set(decisions.map((decision) => decision.conflictSummary && decision.conflictSummary.type).filter(Boolean))).sort(),
      // GOV-05: two counts, NOT in `counts` (which buildRevision hashes) — summary-only, and
      // spread CONDITIONALLY: a batch with no keyless existing row keeps its whole-plan JSON
      // byte-identical to the pre-GOV-05 planner (the carry pre-wiring golden and the pack-aware
      // control digest both pin that). Absent => both counts are zero.
      ...(existing.missing.length > 0 ? { existingRowsMissingKey: { ...existingRowsMissingKey } } : {}),
      duplicateExpandedKeyDiagnostics: duplicateExpandedKeyDiagnostics(expanded.keyed),
      duplicateExpandedKeyResolution: resolvedExpanded.resolution,
      ...(packAwareOwnership ? { packAwareOwnership } : {}),
      ...(carrySummary ? { carry: carrySummary } : {}),
      // Step 4 — values-free (counts, closed tokens, continuation ids); spread ONLY for a governed plan.
      ...(continuationOutcome ? { continuation: { ...continuationOutcome.summary } } : {}),
    },
    // Step 4 — ONLY for a governed plan (design §6.8). `holds` are PRIVATE (values-bearing): they never
    // enter `summary`, `summarizeConflictPlanForEvidence`, dry-run evidence or any revision.
    ...(continuationOutcome
      ? {
          suspended,
          holds: continuationOutcome.holds,
          continuation: { ...continuationOutcome.summary },
        }
      : {}),
  }
}

// The held rows a person can answer in the pull itself: how many, which of the four fields changed, or only 规格 (rows per
// field id), in how many of them a yes also empties 规格, how many old rows a yes makes inactive and how many new ones it adds because
// nobody can tell which belong together, and whether nothing else is held. Null without such a row. In a governed plan the
// changed fields are for its own review.
function heldIdentityChangesOf(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.decisions)) return null
  const held = plan.decisions.filter((decision) => decision.decision === DECISIONS.MANUAL_CONFIRM)
  const rows = plan.continuation ? [] : held.filter((decision) => decision.source === 'existing_row' && decision.conflictSummary.type === IDENTITY_CONFLICT_TYPE)
  const replaced = held.filter((decision) => decision.conflictSummary.type === UNMATCHED_ROW_TYPE)
  if (rows.length === 0 && replaced.length === 0) return null
  const changedFieldCounts = {}
  for (const fieldId of [...IDENTITY_FIELD_IDS, 'componentSpec']) {
    const count = rows.filter((decision) => decision.changedFields.includes(fieldId)).length
    if (count > 0) changedFieldCounts[fieldId] = count
  }
  const clearedSpecCount = rows.filter((decision) => decision.conflictSummary.clearsSpecification === true).length
  const replacedRowCount = replaced.filter((decision) => decision.source === 'existing_row').length
  return {
    rowCount: rows.length,
    changedFieldCounts,
    ...(clearedSpecCount > 0 ? { clearedSpecCount } : {}),
    ...(replaced.length > 0 ? { replacedRowCount, replacedLineCount: replaced.length - replacedRowCount } : {}),
    onlyHolds: rows.length + replaced.length === held.length && plan.suspended !== true,
  }
}

// Is the request a yes to these held rows (heldIdentityChangesOf)? Only when nothing else is held, and only with the
// numbers the person was told of: the specifications a yes empties, and the old rows it makes inactive. A plan that does
// that to others than those is not what they saw.
function saysYesToIdentityUpdates(input, held) {
  return input.acceptIdentityUpdates === true && Boolean(held && held.onlyHolds)
    && (input.clearedSpecCount || 0) === (held.clearedSpecCount || 0) && (input.replacedRowCount || 0) === (held.replacedRowCount || 0)
}

function acceptedIdentityUpdateCount(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.decisions)) return 0
  return plan.decisions.filter((decision) => decision.decision === DECISIONS.UPDATE
    && isPlainObject(decision.conflictSummary) && decision.conflictSummary.type === CONFIRMED_IDENTITY_UPDATE_TYPE).length
}

function summarizeConflictPlanForEvidence(plan = {}) {
  const summary = isPlainObject(plan.summary) ? plan.summary : {}
  const heldIdentityChanges = heldIdentityChangesOf(plan)
  const acceptedIdentityUpdates = acceptedIdentityUpdateCount(plan)
  return {
    valid: plan.valid === true,
    runIdPresent: summary.runIdPresent === true,
    plannedAtPresent: summary.plannedAtPresent === true,
    counts: isPlainObject(summary.counts) ? { ...summary.counts } : {},
    expandedRows: Number(summary.expandedRows || 0),
    existingRows: Number(summary.existingRows || 0),
    rowErrors: Number(summary.rowErrors || 0),
    humanPreservedFields: Array.isArray(summary.humanPreservedFields) ? summary.humanPreservedFields.slice() : [],
    plmSystemFields: Array.isArray(summary.plmSystemFields) ? summary.plmSystemFields.slice() : [],
    conflictTypes: Array.isArray(summary.conflictTypes) ? summary.conflictTypes.slice() : [],
    // GOV-05: passed through ONLY when the planner produced it, so evidence summarized from an
    // older plan stays byte-identical.
    ...(isPlainObject(summary.existingRowsMissingKey)
      ? {
          existingRowsMissingKey: {
            pluginOrLegacy: Number(summary.existingRowsMissingKey.pluginOrLegacy || 0),
            foreign: Number(summary.existingRowsMissingKey.foreign || 0),
          },
        }
      : {}),
    duplicateExpandedKeyDiagnostics: isPlainObject(summary.duplicateExpandedKeyDiagnostics)
      ? JSON.parse(JSON.stringify(summary.duplicateExpandedKeyDiagnostics))
      : undefined,
    duplicateExpandedKeyResolution: isPlainObject(summary.duplicateExpandedKeyResolution)
      ? JSON.parse(JSON.stringify(summary.duplicateExpandedKeyResolution))
      : undefined,
    packAwareOwnership: isPlainObject(summary.packAwareOwnership)
      ? JSON.parse(JSON.stringify(summary.packAwareOwnership))
      : undefined,
    // W4 carry: values-free stanza, passed through ONLY when present so
    // no-config evidence stays byte-identical.
    ...(isPlainObject(summary.carry) ? { carry: JSON.parse(JSON.stringify(summary.carry)) } : {}),
    // Step 4: the values-free continuation stanza, ONLY when present. `plan.holds` is never read here.
    ...(isPlainObject(summary.continuation) ? { continuation: JSON.parse(JSON.stringify(summary.continuation)) } : {}),
    // Values-free, and only when there are such rows: what the page asks about, and what a yes made of them.
    ...(heldIdentityChanges ? { identityChanges: heldIdentityChanges } : {}),
    ...(acceptedIdentityUpdates > 0 ? { acceptedIdentityUpdates } : {}),
  }
}

module.exports = {
  DECISIONS,
  RUN_FIELD_IDS,
  CHANGE_PLAN_UPDATE_TYPE,
  CONFIRMED_IDENTITY_UPDATE_TYPE,
  CONFIRMED_REPLACEMENT_TYPE,
  LINEAGE_FIELD_IDS,
  IDENTITY_FIELD_IDS,
  DENORMALIZED_PLM_FIELD_IDS,
  ANONYMOUS_HOLD_IDENTITY_PREFIX,
  EXISTING_ROW_CREATED_BY,
  EXISTING_ROW_RECORD_REF,
  EXISTING_ROW_AMBIGUOUS_FIELDS,
  EXISTING_MISSING_KEY_CONFLICT_TYPES,
  CARRY_PROPOSAL_CONFLICT_TYPE,
  CARRY_PROPOSAL_CONFLICT_SUMMARY,
  CARRY_PROPOSAL_CHANGED_FIELDS,
  DUPLICATE_EXPANDED_KEY_POLICIES,
  DUPLICATE_EXPANDED_KEY_RESOLVING_POLICY,
  DUPLICATE_EXPANDED_KEY_UNSUPPORTED_HELD_REASON,
  IMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES,
  UNIMPLEMENTED_DUPLICATE_EXPANDED_KEY_POLICIES,
  PACK_FIELD_OWNERSHIP_REASONS,
  StockPreparationConflictPlannerError,
  acceptedIdentityUpdateCount,
  baseIdempotencyKeyOf,
  derivePackAwarePlmWritableFields,
  duplicateExpandedKeyDiagnosticsForRows,
  heldIdentityChangesOf,
  saysYesToIdentityUpdates,
  planStockPreparationConflicts,
  summarizeConflictPlanForEvidence,
  __internals: {
    makeChangePlanUpdateDecision,
    anonymousHoldIdentity,
    anonymousRowErrorIdentity,
    anonymousRowIdentity,
    assertNoHumanFields,
    assertNoMachineWritebackFields,
    changedFields,
    denormalizedPlmFields,
    withDenormalizedPlmFields,
    normalizeInstalledFieldProperties,
    packAwareOwnershipEvidence,
    pickFields,
    heldReasonForDuplicatePolicy,
    duplicateExpandedKeyDiagnosticsForRows,
    duplicateGroupDiscriminator,
    duplicateResolvedKey,
    fieldMapForTemplate,
    groupByKey,
    quantityPathKeys,
    isQuantityCorrection,
    isForeignExistingRow,
    normalizeStrategy,
    normalizeIsoTime,
    normalizeComparableValueForField,
    plmRefreshFieldIds,
    isOutsideRefreshBand,
    sameStringSet,
    stableFingerprint,
    valuesEqual,
    valuesEqualForTemplateField,
  },
}
