'use strict'

const freshProjectWriteLock = () => require('./stock-preparation-project-write-lock-kit.cjs').createInMemoryProjectWriteLock({ timers: 'real' })
const { PROJECT_WRITE_LOCK_TABLE } = require('../../lib/stock-preparation-project-write-lock.cjs')

const { consumableMap } = require('./consumable-storage.cjs')

// 一个项目一张备料表 — ONE in-memory substrate for the project-sheet route suites (S2, R-36).
//
// Shared by `stock-preparation-project-target-pack-reinstall.test.cjs` and the permission matrix's
// switch-ON pass, so "the create passes for a puller" is measured against routes that really
// provision, register and grant — not against the 404 the switch-off harness answers.
//
// What is REAL: the route stack (`registerIntegrationRoutes`), the project-target store and the
// pack-install store (over one memory db), the customer-pack catalog built from server config, the
// installer, and the field-permission invariant (`support/stock-preparation-write-scope-port.cjs`).
// What is FAKE: the host provisioning (but with real per-object field sets, so the DB-backed
// field-existence probe judges what the installer actually landed), the records API, the PLM source
// adapter, the audit store and the tenant directory. Synthetic values only.

const assert = require('node:assert/strict')
const path = require('node:path')

const LIB = path.join(__dirname, '..', '..', 'lib')
const httpRoutes = require(path.join(LIB, 'http-routes.cjs'))
const { REFRESH_DECISION_AUDIT } = require(path.join(LIB, 'stock-preparation-refresh-decisions.cjs'))
const { AUDIT_TABLE, STOCK_PREP_AUDIT_ACTIONS, __internals: auditInternals } = require(path.join(LIB, 'stock-preparation-audit-store.cjs'))
const { createStockPreparationProjectTargetStore } = require(path.join(LIB, 'stock-preparation-project-target-store.cjs'))
const { createStockPreparationMaterialRulePlanStore } = require(path.join(LIB, 'stock-preparation-material-rule-plan-store.cjs'))
const { RULE_PLAN_TABLE } = require(path.join(LIB, 'stock-preparation-material-rule-plans.cjs'))
const { createStockPreparationPackInstallStore } = require(path.join(LIB, 'stock-preparation-pack-install-store.cjs'))
const {
  PROJECT_SHEETS_ENABLED_ENV,
  PROJECT_SHEET_GRANT_ROLE_IDS_ENV,
  deriveProjectSheetObjectId,
} = require(path.join(LIB, 'stock-preparation-project-targets.cjs'))
const { PLM_STOCK_PREPARATION_ACTION_ID } = require(path.join(LIB, 'stock-preparation-table-actions.cjs'))
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require(path.join(LIB, 'stock-preparation-templates.cjs'))

const TEMPLATE_FIELD_IDS = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => field.id)
const PROJECT_TARGET_TABLE = 'integration_stock_prep_project_target'
const PACK_INSTALL_TABLE = 'integration_stock_prep_pack_installs'

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/** One in-memory db for BOTH stores, table by table. */
function makeMemoryDb(lockDb) {
  const tables = new Map()
  const calls = []
  // S4 fix round 1: the advisory lock is a REAL per-key FIFO mutex here, released when the
  // transaction's callback settles — so a suite can force the interleaving a missing (or released
  // too early) lock would allow, instead of a lock that only records that it was asked for.
  const lockTails = new Map()
  // S3 fix round 2 (F4): the keys a transaction HOLDS right now (blocking or try), so the non-blocking
  // `tryAdvisoryXactLock` answers exactly what PostgreSQL would: false at once while another transaction holds it.
  const heldKeys = new Set()
  const rowsOf = (table) => {
    if (!tables.has(table)) tables.set(table, [])
    return tables.get(table)
  }
  const matches = (row, where) => Object.entries(where || {}).every(([c, v]) => (row[c] === undefined ? null : row[c]) === (v === undefined ? null : v))
  const duplicate = (constraint) => Object.assign(new Error('dup'), { code: '23505', constraint })
  // The shared rule plans' primary key and partial unique index, checked for the row an insert or update would store.
  const requireUniquePlan = (next, current = null) => {
    const others = rowsOf(RULE_PLAN_TABLE).filter((r) => r !== current)
    if (others.some((r) => r.id === next.id)) throw duplicate('integration_stock_prep_rule_plan_pkey')
    if (next.status === 'active' && others.some((r) => r.status === 'active' && r.tenant_id === next.tenant_id && r.name_key === next.name_key)) {
      throw duplicate('stock_prep_rule_plan_active_name')
    }
  }
  const api = {
    tables,
    calls,
    rowsOf,
    async transaction(fn) {
      calls.push('transaction')
      const releases = []
      const trx = {
        ...api,
        async setLocalLockTimeout(ms) {
          assert.ok(Number.isInteger(ms) && ms > 0)
          calls.push('setLocalLockTimeout')
        },
        async setTransactionIsolationLevel(level) {
          calls.push('isolation:' + level)
        },
        async advisoryXactLock(key) {
          calls.push(`advisoryXactLock:${key}`)
          const previous = lockTails.get(key) || Promise.resolve()
          let release
          const held = new Promise((resolve) => { release = resolve })
          lockTails.set(key, previous.then(() => held))
          await previous
          heldKeys.add(key)
          releases.push(() => { heldKeys.delete(key); release() })
        },
        async tryAdvisoryXactLock(key) {
          calls.push(`tryAdvisoryXactLock:${key}`)
          if (heldKeys.has(key)) return false
          heldKeys.add(key)
          releases.push(() => { heldKeys.delete(key) })
          return true
        },
      }
      try {
        return await fn(trx)
      } finally {
        for (const release of releases) release()
      }
    },
    async selectOne(table, where) { calls.push(`selectOne:${table}`); return rowsOf(table).find((r) => matches(r, where)) || null },
    async select(table, { where, limit, orderBy, sinceLastProjectDelete } = {}) {
      calls.push(`select:${table}`)
      let found = rowsOf(table).filter((r) => matches(r, where))
      if (table === AUDIT_TABLE) {
        // The insert stub stamps Dates. Seeded UTC fixtures can carry all six fractional digits.
        const at = row => {
          const iso = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
          return iso.replace(/(?:\.(\d+))?Z$/, (_suffix, fraction = '') => `.${fraction.padEnd(6, '0')}Z`)
        }
        if (sinceLastProjectDelete === true) {
          if (where?.action === 'prep_line_export') {
            found = found.filter(r => !['export_refused', 'bom_reconciliation'].includes(r.mode))
          }
          const deletes = rowsOf(table).filter(r => r.action === 'project_delete' && r.mode === 'confirmed')
          found = found.filter(r => !deletes.some(d =>
            d.tenant_id === r.tenant_id && d.project_id === r.project_id && at(d) > at(r)))
        }
        if (orderBy?.[0] === 'created_at' && orderBy[1] === 'DESC') {
          found.sort((a, b) => at(b).localeCompare(at(a)))
        }
      }
      return typeof limit === 'number' ? found.slice(0, limit) : found
    },
    async insertOne(table, row) {
      calls.push(`insertOne:${table}`)
      const rows = rowsOf(table)
      if (table === PROJECT_TARGET_TABLE && rows.some((r) => r.tenant_id === row.tenant_id && r.project_no === row.project_no)) {
        throw duplicate('uniq_integration_stock_prep_project_target_scope')
      }
      if (table === RULE_PLAN_TABLE) requireUniquePlan(row)
      const stored = { archived_at: null, created_at: new Date('2026-10-09T00:00:00Z'), ...row }
      rows.push(stored)
      return [stored]
    },
    async countRows(table, where) { calls.push(`countRows:${table}`); return rowsOf(table).filter((r) => matches(r, where)).length },
    // S4: the lifecycle transitions read the row FOR UPDATE and write with a compare-and-set where.
    async selectOneForUpdate(table, where) {
      calls.push(`selectOneForUpdate:${table}`)
      // Lifecycle transactions pin the actual lease row owned by the write-lock kit.
      if (table === PROJECT_WRITE_LOCK_TABLE && lockDb) return lockDb.selectOne(table, where)
      return rowsOf(table).find((r) => matches(r, where)) || null
    },
    async updateRow(table, set, where) {
      calls.push(`updateRow:${table}`)
      const hit = rowsOf(table).filter((r) => matches(r, where))
      if (table === RULE_PLAN_TABLE) for (const row of hit) requireUniquePlan({ ...row, ...set }, row)
      for (const row of hit) Object.assign(row, set)
      return hit.map((row) => ({ ...row }))
    },
    async upsertOne(table, row, { conflictColumns = [], updateColumns = [] } = {}) {
      calls.push(`upsertOne:${table}`)
      const rows = rowsOf(table)
      const key = Object.fromEntries(conflictColumns.map((c) => [c, row[c]]))
      const existing = rows.find((r) => matches(r, key))
      const now = new Date('2026-10-09T01:00:00Z')
      if (existing) {
        for (const column of updateColumns) existing[column] = column === 'last_install_at' ? now : row[column]
        return [existing]
      }
      const stored = { ...row, last_install_at: now, created_at: now }
      rows.push(stored)
      return [stored]
    },
  }
  return api
}

/**
 * The host provisioning surface with REAL per-object field sets: `ensureObject` lands the template's
 * columns, `ensureMissingObjectFields` lands a pack's (ON CONFLICT DO NOTHING), `patchObjectFieldProperty`
 * merges, and the DB-backed reads answer from exactly what landed. `state.failFieldWrite` makes the
 * additive write throw (a genuine mid-install host failure).
 */
function makeProvisioning({ stampsSystemKind = false, fieldReads = false, gridExportClosure = false } = {}) {
  const calls = []
  const objects = new Map()
  const state = { failFieldWrite: false }
  const keyOf = (projectId, objectId) => `${projectId}/${objectId}`
  const sheetIdOf = (projectId, objectId) => `sheet_${projectId}_${objectId}`.replace(/[^A-Za-z0-9_]/g, '_')
  const fieldIdOf = (objectId, fieldId) => `fld_${objectId.slice(-8)}_${fieldId}`
  const api = {
    calls,
    objects,
    state,
    sheetIdOf,
    // PR B (OPT-IN, `fieldReads`): the per-field READ the PLM column lock and the pilot readiness probe
    // use. Opt-in because `markProjectSheetPlmSystemColumns` reads-before-writes only when the host offers
    // it, and the suites that predate it pin the host calls of a host WITHOUT it.
    ...(fieldReads ? {
      async getObjectField({ projectId, objectId, fieldId }) {
        calls.push(['getObjectField', objectId, fieldId])
        const object = objects.get(keyOf(projectId, objectId))
        const field = object && object.fields.get(fieldId)
        return field ? { id: fieldIdOf(objectId, fieldId), name: field.name, type: field.type, property: clone(field.property || {}) } : null
      },
    } : {}),
    // PR B (OPT-IN, `gridExportClosure`): the host's #6507 grid-export closure port pair — set-once,
    // idempotent, derived-sheet-checked the way plugin-scope.ts checks it. `gridExportClosures` is the
    // host column (sheetId -> stamp); `gridExportClosureCalls` logs every stamp request with its ids.
    gridExportClosures: new Map(),
    gridExportClosureCalls: [],
    ...(gridExportClosure ? {
      async closeSheetGridExport({ projectId, sheetId, objectId, actorId }) {
        calls.push(['closeSheetGridExport', sheetId])
        api.gridExportClosureCalls.push({ projectId, sheetId, objectId, actorId: actorId ?? null })
        if (sheetIdOf(projectId, objectId) !== sheetId) {
          throw Object.assign(new Error('the sheet is not the one derived for this project and objectId'), { status: 422, code: 'MULTITABLE_GRID_EXPORT_CLOSURE_SHEET_MISMATCH' })
        }
        if (!objects.has(keyOf(projectId, objectId))) {
          throw Object.assign(new Error('sheet not live'), { status: 404, code: 'MULTITABLE_SHEET_NOT_LIVE' })
        }
        const existing = api.gridExportClosures.get(sheetId)
        if (existing) return { sheetId, present: true, closure: 'stock_prep_pilot', closedAt: existing.closedAt, closedBy: existing.closedBy, alreadyClosed: true }
        const stamp = { closedAt: '2026-10-23T00:00:00.000Z', closedBy: actorId ?? null }
        api.gridExportClosures.set(sheetId, stamp)
        return { sheetId, present: true, closure: 'stock_prep_pilot', closedAt: stamp.closedAt, closedBy: stamp.closedBy, alreadyClosed: false }
      },
      async getSheetGridExportClosure({ projectId, sheetId, objectId }) {
        calls.push(['getSheetGridExportClosure', sheetId])
        if (sheetIdOf(projectId, objectId) !== sheetId) {
          throw Object.assign(new Error('the sheet is not the one derived for this project and objectId'), { status: 422, code: 'MULTITABLE_GRID_EXPORT_CLOSURE_SHEET_MISMATCH' })
        }
        const existing = api.gridExportClosures.get(sheetId)
        return {
          sheetId,
          present: objects.has(keyOf(projectId, objectId)),
          closure: existing ? 'stock_prep_pilot' : null,
          closedAt: existing ? existing.closedAt : null,
          closedBy: existing ? existing.closedBy : null,
        }
      },
    } : {}),
    // S3 fix round 1 (R8c): the host's declaration that it stamps `systemKind` at INSERT. OPT-IN here — a
    // mount without it is an OLDER host, on which the overview legs refuse before any IO, so every suite
    // that predates the overview sees exactly the host calls and audit rows it always saw.
    ...(stampsSystemKind ? { supportsSystemKindStamp: true } : {}),
    getObjectSheetId: (projectId, objectId) => sheetIdOf(projectId, objectId),
    getFieldId: (_projectId, objectId, fieldId) => fieldIdOf(objectId, fieldId),
    getObjectViewId: (_projectId, objectId, viewId) => `view_${objectId.slice(-8)}_${viewId}`,
    async findObjectSheet({ projectId, objectId }) {
      calls.push(['findObjectSheet', objectId])
      const object = objects.get(keyOf(projectId, objectId))
      // S3: the host reports the server-owned `system_kind` it stamped at provisioning (null otherwise).
      return object ? { id: sheetIdOf(projectId, objectId), baseId: object.baseId, name: object.name, description: null, systemKind: object.systemKind ?? null } : null
    },
    async resolveFieldIds({ objectId, fieldIds }) {
      calls.push(['resolveFieldIds', objectId])
      return Object.fromEntries(fieldIds.map((id) => [id, fieldIdOf(objectId, id)]))
    },
    async resolveExistingObjectFieldIds({ projectId, objectId, fieldIds }) {
      calls.push(['resolveExistingObjectFieldIds', objectId, [...fieldIds]])
      const object = objects.get(keyOf(projectId, objectId))
      if (!object) return {}
      return Object.fromEntries(fieldIds.filter((id) => object.fields.has(id)).map((id) => [id, fieldIdOf(objectId, id)]))
    },
    async readObjectFieldsContent({ projectId, objectId, fieldIds }) {
      calls.push(['readObjectFieldsContent', objectId])
      const object = objects.get(keyOf(projectId, objectId))
      if (!object) return {}
      const out = {}
      for (const id of fieldIds) if (object.fields.has(id)) out[id] = clone(object.fields.get(id))
      return out
    },
    async ensureObject({ projectId, baseId, descriptor, systemKind }) {
      calls.push(['ensureObject', descriptor.id])
      const fields = new Map()
      descriptor.fields.forEach((field, order) => fields.set(field.id, { name: field.name, type: field.type, property: clone(field.property || {}), order }))
      // S3: the host-owned stamp, stored on INSERT only (an existing object keeps whatever it had)
      // and reported back on the sheet — exactly what the real host does (provisioning.ts).
      const existing = objects.get(keyOf(projectId, descriptor.id))
      const stamped = existing ? (existing.systemKind ?? null) : (typeof systemKind === 'string' && systemKind ? systemKind : null)
      objects.set(keyOf(projectId, descriptor.id), { baseId: baseId ?? null, name: descriptor.name, fields, systemKind: stamped })
      return {
        baseId: baseId ?? null,
        sheet: { id: sheetIdOf(projectId, descriptor.id), baseId: baseId ?? null, name: descriptor.name, description: null, systemKind: stamped },
        fields: descriptor.fields.map((field, order) => ({ id: fieldIdOf(descriptor.id, field.id), sheetId: sheetIdOf(projectId, descriptor.id), name: field.name, type: field.type, property: {}, order })),
      }
    },
    async ensureMissingObjectFields({ projectId, objectId, fields }) {
      calls.push(['ensureMissingObjectFields', objectId, fields.map((field) => field.id)])
      if (state.failFieldWrite) throw Object.assign(new Error('host refused the column write'), { code: 'SYNTHETIC_HOST_REFUSAL' })
      const object = objects.get(keyOf(projectId, objectId))
      if (!object) throw new Error(`no object ${objectId}`)
      const added = []
      const skipped = []
      for (const field of fields) {
        if (object.fields.has(field.id)) { skipped.push(fieldIdOf(objectId, field.id)); continue }
        object.fields.set(field.id, { name: field.name, type: field.type, property: clone(field.property || {}), order: field.order ?? object.fields.size })
        added.push(fieldIdOf(objectId, field.id))
      }
      return { addedFieldIds: added, skippedExistingFieldIds: skipped }
    },
    async patchObjectFieldProperty({ projectId, objectId, fieldId, propertyPatch }) {
      calls.push(['patchObjectFieldProperty', objectId, fieldId])
      const object = objects.get(keyOf(projectId, objectId))
      const field = object && object.fields.get(fieldId)
      if (!field) throw new Error(`no field ${fieldId}`)
      field.property = { ...field.property, ...clone(propertyPatch) }
      return { id: fieldIdOf(objectId, fieldId), property: field.property }
    },
    async ensureObjectDefaultView({ objectId }) { calls.push(['ensureObjectDefaultView', objectId]); return { created: true, existingViewCount: 0 } },
    async ensureView({ projectId, sheetId, descriptor }) {
      calls.push(['ensureView', descriptor.id, descriptor.objectId, sheetId])
      return { id: api.getObjectViewId(projectId, descriptor.objectId, descriptor.id), sheetId, name: descriptor.name, type: 'grid', filterInfo: {}, sortInfo: {}, groupInfo: {}, hiddenFieldIds: [], config: {} }
    },
    async ensureSystemBase({ baseId }) { calls.push(['ensureSystemBase', baseId]); return { baseId, created: true } },
    async isSheetOwnedByProject(sheetId, projectId) {
      calls.push(['isSheetOwnedByProject', sheetId, projectId])
      return [...objects.keys()].some((key) => key.startsWith(`${projectId}/`) && sheetIdOf(projectId, key.slice(projectId.length + 1)) === sheetId)
    },
    async findObjectView() { calls.push(['findObjectView']); return null },
    grantCalls: [],
    async grantSheetRoleWrite(input) {
      calls.push(['grantSheetRoleWrite', input.sheetId])
      api.grantCalls.push(input)
      return { sheetId: input.sheetId, granted: api.grantCalls.length === 1 ? [...input.roleIds] : [], alreadyGranted: api.grantCalls.length === 1 ? [] : [...input.roleIds] }
    },
    // S3 fix round 1 (R1): the overview's G1 READ port — add-only, idempotent per (sheet, role).
    overviewGrantCalls: [],
    overviewReadGrants: new Set(),
    async grantOverviewRoleRead(input) {
      calls.push(['grantOverviewRoleRead', input.sheetId])
      api.overviewGrantCalls.push(input)
      const granted = []
      const alreadyGranted = []
      for (const roleId of input.roleIds) {
        const key = `${input.sheetId}::${roleId}`
        if (api.overviewReadGrants.has(key)) alreadyGranted.push(roleId)
        else { api.overviewReadGrants.add(key); granted.push(roleId) }
      }
      return { sheetId: input.sheetId, granted, alreadyGranted }
    },
  }
  return api
}

/** Seed an object with the template's columns plus `extraFieldIds`, as a host that already has it. */
function seedObject(provisioning, projectId, objectId, extraFieldIds = []) {
  const fields = new Map()
  TEMPLATE_FIELD_IDS.forEach((id, order) => fields.set(id, { name: id, type: 'string', property: {}, order }))
  extraFieldIds.forEach((id, index) => fields.set(id, { name: id, type: 'string', property: {}, order: 1000 + index }))
  provisioning.objects.set(`${projectId}/${objectId}`, { baseId: null, name: 'seeded', fields })
}

function sourceData(projectNo) {
  return {
    DN_PDM_PathExAttrInfo: [{ FileCode: projectNo, Parent_OBJ_ID: 'PATH-SYN' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-SYN' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER-SYN', path_id: 'PATH-SYN' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'ORDER-SYN', part_id: 'PART-SYN', quantity: '2' }],
    DN_PDM_PartLibraryInfo: [{ OBJ_ID: 'PART-SYN', IdentityNo: 'SYN-0001', IdentityName: 'Synthetic part', Material: 'Synthetic', SysVer: 'V1' }],
    DN_PDM_BomHeadInfo: [],
    DN_PDM_BomDetailsInfo: [],
  }
}

function makeSourceAdapter(projectNo) {
  const data = sourceData(projectNo)
  const calls = []
  return {
    calls,
    adapter: {
      async read(input = {}) {
        calls.push(clone(input))
        const rows = Array.isArray(data[input.object]) ? data[input.object] : []
        const found = rows.filter((row) => Object.entries(input.filters || {}).every(([field, expected]) => row[field] === expected))
        return { records: found.map(clone), nextCursor: null, done: true }
      },
    },
  }
}

/**
 * S3 fix round 2 (F3): what the HOST does (plugin-scope.ts) — a GENERIC record write to a sheet the host stamped
 * `stock_prep_overview` is refused for every caller; the overview is written only through
 * `records.stockPreparationOverview`, which takes a PROJECT id and derives the sheet. `stampedOverviewSheet(id)`
 * answers from the fake host's provisioning state.
 */
const OVERVIEW_OBJECT_ID = 'plm_stock_preparation_project_overview'
function overviewReadOnlyError() {
  return Object.assign(new Error('Records of the read-only stock-preparation project overview are written only by its own plugin port'), {
    status: 403,
    code: 'STOCK_PREP_OVERVIEW_READ_ONLY',
    details: { reason: 'generic_write' },
  })
}

function makeRecordsApi({ provisioning = null } = {}) {
  const rows = []
  const calls = []
  const stampedOverviewSheet = (sheetId) => Boolean(provisioning) && [...provisioning.objects.entries()].some(([key, object]) => {
    const slash = key.lastIndexOf('/')
    return object.systemKind === 'stock_prep_overview' && provisioning.sheetIdOf(key.slice(0, slash), key.slice(slash + 1)) === sheetId
  })
  const refuseOverview = (sheetId) => { if (stampedOverviewSheet(sheetId)) throw overviewReadOnlyError() }
  const api = {
    calls,
    // Step-4 review follow-ups (item 11): the HOST's filter and paging semantics
    // (packages/core-backend/src/multitable/query-service.ts `queryRecords`) — equality on `data ->> k` with
    // String() coercion (an object as its JSON text), a `null` filter matches only rows WITHOUT the key
    // (`data -> k IS NULL`; an explicit JSON null is a present key), a value list matches any element, then
    // OFFSET / LIMIT. Rows keep insertion order (the host orders by id text; no suite depends on cross-page
    // order). `search` / `orderBy` are not modelled.
    async queryRecords(input = {}) {
      calls.push(['queryRecords', input.sheetId])
      const filters = input.filters && typeof input.filters === 'object' ? input.filters : {}
      const textOf = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value))
      const hit = (row) => Object.entries(filters).every(([key, wanted]) => {
        const data = row.data || {}
        const present = Object.prototype.hasOwnProperty.call(data, key) && data[key] !== undefined
        if (wanted === null || wanted === undefined) return !present
        if (!present || data[key] === null) return false
        const text = textOf(data[key])
        return Array.isArray(wanted) ? wanted.map(String).includes(text) : text === String(wanted)
      })
      const matched = rows.filter((row) => row.sheetId === input.sheetId && hit(row))
      const offset = Number.isInteger(input.offset) ? input.offset : 0
      return matched.slice(offset, Number.isInteger(input.limit) ? offset + input.limit : undefined).map(clone)
    },
    async createRecord(input = {}) { calls.push(['createRecord', input.sheetId]); refuseOverview(input.sheetId); const created = { id: `rec_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...(input.data || {}) } }; rows.push(created); return clone(created) },
    async patchRecord(input = {}) { calls.push(['patchRecord', input.sheetId]); refuseOverview(input.sheetId); return { id: input.recordId, sheetId: input.sheetId, version: 2, data: { ...(input.changes || {}) } } },
    // S3 fix round 1 (R3): the plugin SDK delete (since fix round 2 the overview deletes through its port).
    async deleteRecord(input = {}) {
      calls.push(['deleteRecord', input.sheetId])
      refuseOverview(input.sheetId)
      const index = rows.findIndex((row) => row.id === input.recordId && row.sheetId === input.sheetId)
      if (index >= 0) rows.splice(index, 1)
      return { id: input.recordId, sheetId: input.sheetId, version: 1 }
    },
  }
  // S3 fix round 2 (F3): the overview port — the host derives the sheet from the PROJECT and writes only a
  // stamped overview; it forwards to the CURRENT raw writers (minus the generic refusal) so a suite can still
  // see / fail them.
  const portSheet = (projectId) => {
    const sheetId = provisioning ? provisioning.sheetIdOf(projectId, OVERVIEW_OBJECT_ID) : null
    if (!sheetId || !stampedOverviewSheet(sheetId)) {
      throw Object.assign(new Error('not the overview'), { status: 403, code: 'STOCK_PREP_OVERVIEW_READ_ONLY', details: { reason: 'not_overview' } })
    }
    return sheetId
  }
  api.stockPreparationOverview = {
    calls: [],
    async createRecord({ projectId, data } = {}) {
      const sheetId = portSheet(projectId)
      api.stockPreparationOverview.calls.push(['createRecord', sheetId])
      calls.push(['overview.createRecord', sheetId])
      const created = { id: `rec_${rows.length + 1}`, sheetId, version: 1, data: { ...(data || {}) } }
      rows.push(created)
      return clone(created)
    },
    async patchRecord({ projectId, recordId, changes } = {}) {
      const sheetId = portSheet(projectId)
      api.stockPreparationOverview.calls.push(['patchRecord', sheetId])
      calls.push(['overview.patchRecord', sheetId])
      return { id: recordId, sheetId, version: 2, data: { ...(changes || {}) } }
    },
    async deleteRecord({ projectId, recordId } = {}) {
      const sheetId = portSheet(projectId)
      api.stockPreparationOverview.calls.push(['deleteRecord', sheetId])
      calls.push(['overview.deleteRecord', sheetId])
      const index = rows.findIndex((row) => row.id === recordId && row.sheetId === sheetId)
      if (index >= 0) rows.splice(index, 1)
      return { id: recordId, sheetId, version: 1 }
    },
  }
  return api
}

/** The records fake only counts patches. For a suite that reads what they leave in the rows; answers the list of them. */
function replayPatches(records) {
  const patches = []
  const queryBase = records.queryRecords.bind(records)
  const patchBase = records.patchRecord.bind(records)
  records.queryRecords = async (input) => (await queryBase(input)).map((record) => patches
    .filter((patch) => patch.recordId === record.id)
    .reduce((row, patch) => ({ ...row, version: row.version + 1, data: { ...row.data, ...patch.changes } }), record))
  records.patchRecord = async (input) => {
    await patchBase(input)
    patches.push({ recordId: input.recordId, sheetId: input.sheetId, changes: { ...input.changes } })
    return (await records.queryRecords({ sheetId: input.sheetId })).find((record) => record.id === input.recordId)
  }
  return patches
}

function inertService(methods) {
  const service = {}
  for (const method of methods) service[method] = async () => { throw new Error(`unexpected service call: ${method}`) }
  return service
}

function baseServices(sourceAdapter, lock = freshProjectWriteLock().lock) {
  const system = (input = {}) => ({
    id: input.id,
    tenantId: input.tenantId,
    name: 'Readonly PLM SQL (synthetic)',
    kind: 'data-source:sql-readonly',
    role: 'source',
    status: 'active',
    config: { dataSourceId: 'ds_synthetic', object: 'DN_PDM_PathExAttrInfo' },
  })
  return {
    // Batch-refresh phase 0 step 1: apply holds the project write lease (fails closed 501 without the lock).
    stockPreparationProjectWriteLock: lock,
    externalSystemRegistry: {
      ...inertService(['upsertExternalSystem', 'deleteExternalSystem', 'listExternalSystems']),
      async getExternalSystem(input = {}) { return system(input) },
      async getExternalSystemForAdapter(input = {}) { return { ...system(input), credentials: {} } },
    },
    adapterRegistry: { createAdapter() { return sourceAdapter }, listAdapterKinds() { return [] } },
    pipelineRegistry: inertService(['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns']),
    pipelineRunner: inertService(['runPipeline']),
    deadLetterStore: inertService(['listDeadLetters']),
    stagingInstaller: inertService(['installStaging', 'listStagingDescriptors']),
    templateRegistry: inertService(['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate']),
    readSourceConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    readSourceCompositionConfigStore: inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
    bridgeAgentChecklistStore: inertService(['saveVersion', 'approve', 'retire', 'getForApply']),
  }
}

/**
 * Mount the real route stack over the substrate. Options:
 *   tenantId / projectNo — the synthetic scope the source adapter answers for;
 *   switchOn             — MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED === 'true' for this mount;
 *   grantRoleIds         — the G1 env role list (unset = G2, no grant call);
 *   envObjectId          — the deployment's env target object (seeded with template + `envExtFieldIds`);
 *   extensionFieldIds    — the action's declared ext band;
 *   packs                — the server catalog (`stockPreparationCustomerPacks`);
 *   ledger               — [{ packId, packVersion, objectId?, status? }] seeded install-ledger rows;
 *   fieldPermissions     — the host's field-permission port (or null: no port);
 *   sourceBindingStore   — optional `stockPreparationSourceBindingStore` (a throwing one models an
 *                          unreachable binding table behind the deployment lookup);
 *   configExtras / serviceExtras — S4: merged into the plugin config / the services (a handoff
 *                          chain and store, a reconcile lease, an xlsx exporter) so the §6 route
 *                          table can drive every route on one substrate.
 */
function mountProjectSheetRoutes({
  tenantId,
  projectNo,
  switchOn = true,
  // S3 fix round 1: a host that declares the overview stamp (see makeProvisioning). Off = an older host.
  stampsSystemKind = false,
  // PR B: a host with per-field reads / the #6507 grid-export closure port pair (see makeProvisioning).
  fieldReads = false,
  gridExportClosure = false,
  // S3 fix round 1: the route logger (default: silent) — a suite that pins a values-free warn passes its own.
  logger = { info() {}, warn() {}, error() {} },
  grantRoleIds = null,
  envObjectId,
  envExtFieldIds = [],
  extensionFieldIds = [],
  packs = {},
  ledger = [],
  fieldPermissions = null,
  sourceBindingStore = null,
  configExtras = {},
  serviceExtras = {},
  writerActivity,
  // Further host ports on `context.services` (the organization port of a deployment with several).
  hostServices = {},
  // PR-4: options for the refresh governance wiring (e.g. `{ lockOnRefreshDb: true }`: one fake db for the store
  // and the REAL lock, so the decision routes' in-transaction bump runs on the store's handle).
  refreshOptions = {},
} = {}) {
  const staging = `${tenantId}:integration-core`
  const routes = new Map()
  const auditAppends = []
  const provisioning = makeProvisioning({ stampsSystemKind, fieldReads, gridExportClosure })
  if (envObjectId) seedObject(provisioning, staging, envObjectId, envExtFieldIds)
  const records = makeRecordsApi({ provisioning })
  const source = makeSourceAdapter(projectNo)
  const { db: lockDb, lock } = freshProjectWriteLock()
  const db = makeMemoryDb(lockDb)
  const context = {
    services: { stockPreparationProjectWriterActivity: writerActivity, ...hostServices },
    api: {
      http: { addRoute(method, routePath, handler) { routes.set(`${method.toUpperCase()} ${routePath}`, handler) } },
      // P1-a: the fake host declares + enforces the write fence, as the real host does.
      multitable: { provisioning, records: require('./stock-preparation-project-write-lock-kit.cjs').withFakeHostWriteFence(records) },
    },
    storage: consumableMap(),
    config: {
      stockPreparationTableActions: [{
        actionId: PLM_STOCK_PREPARATION_ACTION_ID,
        source: { externalSystemId: 'plm_sql_source_synthetic', kind: 'data-source:sql-readonly' },
        target: { sheetId: 'sheet_env_synthetic', objectId: envObjectId || 'plm_stock_preparation_sandbox_synthetic_env', fieldIdMap: {} },
        ...(extensionFieldIds.length ? { extensionFieldIds } : {}),
      }],
      stockPrepApplySandbox: { enabled: true, allowedTargetObjectIds: [envObjectId || 'plm_stock_preparation_sandbox_synthetic_env'] },
      stockPreparationCustomerPacks: packs,
      ...configExtras,
    },
  }
  const services = Object.assign(baseServices(source.adapter, lock), serviceExtras)
  services.stockPreparationAuditStore = {
    async append(entry) {
      auditInternals.assertValuesFreeDetail(entry.detail)
      assert.ok(STOCK_PREP_AUDIT_ACTIONS.includes(entry.action), `audit action ${entry.action} is in the closed vocabulary`)
      auditAppends.push(entry)
      return { ok: true }
    },
    // Pre-enable hardening F-4(c): the in-transaction append (the real store inserts on `trx`). The memory db
    // here does not roll back, so this records the row like `append` and pins that it was handed a TRANSACTION
    // handle (one carrying the advisory lock the registry's transactions take) — atomicity itself is real-DB.
    async appendWithin(trx, entry) {
      assert.ok(trx && typeof trx.advisoryXactLock === 'function', 'appendWithin is handed a transaction handle')
      auditInternals.assertValuesFreeDetail(entry.detail)
      assert.ok(STOCK_PREP_AUDIT_ACTIONS.includes(entry.action), `audit action ${entry.action} is in the closed vocabulary`)
      auditAppends.push(entry)
      return { ok: true }
    },
    async supportsAction() { return { supported: true, reason: 'check_constraint_accepts' } },
    async list() { return { rowCount: 0, entries: [] } },
  }
  let n = 0
  services.stockPreparationProjectTargetStore = createStockPreparationProjectTargetStore({ db, idGenerator: () => `pt-${(n += 1)}` })
  services.stockPreparationPackInstallStore = createStockPreparationPackInstallStore({ db, idGenerator: () => `pi-${(n += 1)}` })
  // A suite that sets `stockPreparationMaterialRulePlanStore` in `serviceExtras` (null: not wired) keeps its own.
  if (!Object.prototype.hasOwnProperty.call(serviceExtras, 'stockPreparationMaterialRulePlanStore')) {
    services.stockPreparationMaterialRulePlanStore = createStockPreparationMaterialRulePlanStore({
      db, idGenerator: () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, '0')}`,
    })
  }
  // S3 fix round 2 (F6): the operator-scope's tenant-membership lookup is IO too — recorded, so a suite can pin
  // "switch off = not even the scope lookup".
  const tenantDirectoryCalls = []
  services.tenantPrincipalDirectory = {
    async verifyTenantMembership(input = {}) {
      tenantDirectoryCalls.push({ userId: input.userId, tenantId: input.tenantId })
      return { member: true }
    },
  }
  if (fieldPermissions) services.stockPreparationFieldPermissions = fieldPermissions
  if (sourceBindingStore) services.stockPreparationSourceBindingStore = sourceBindingStore
  for (const entry of ledger) {
    db.rowsOf(PACK_INSTALL_TABLE).push({
      id: `seed-${entry.packId}-${entry.objectId || envObjectId}`, tenant_id: tenantId, workspace_id: null, project_id: staging,
      object_id: entry.objectId || envObjectId, pack_id: entry.packId, pack_version: String(entry.packVersion), mode: 'install',
      status: entry.status || 'installed', installed_fields_json: [], summary_json: {}, warnings_json: [],
      last_install_at: new Date('2026-10-01T00:00:00Z'),
    })
  }
  const previous = {}
  for (const key of [PROJECT_SHEETS_ENABLED_ENV, PROJECT_SHEET_GRANT_ROLE_IDS_ENV, 'MULTITABLE_STOCK_PREP_OWN_BASE']) {
    previous[key] = process.env[key]
    delete process.env[key]
  }
  if (switchOn) process.env[PROJECT_SHEETS_ENABLED_ENV] = 'true'
  if (grantRoleIds) process.env[PROJECT_SHEET_GRANT_ROLE_IDS_ENV] = grantRoleIds.join(',')
  // Batch-refresh step 4 PR-3a: the REAL refresh governance (reader + continuation store) every planning and
  // writing route now consults — over the routes' own lock and registry store. A suite that sets
  // `stockPreparationRefreshGovernance` in `serviceExtras` (even to null: an unwired deployment) opts out.
  const refresh = Object.prototype.hasOwnProperty.call(serviceExtras, 'stockPreparationRefreshGovernance')
    ? null
    : require('./stock-preparation-refresh-governance-wiring.cjs').wireRefreshGovernance(services, refreshOptions)
  // This kit uses separate in-memory tables for the registry and governance. Route only the
  // registry lock to its table, and require the caller's actual decision transaction first.
  const registry = services.stockPreparationProjectTargetStore
  const getActiveWithin = registry.getActiveRegistrationIdWithin
  if (refresh) registry.getActiveRegistrationIdWithin = (input, trx) => {
    assert.equal(trx, refresh.db.lastTransactionHandle)
    return getActiveWithin(input, {
      selectOneForUpdate(table, where) {
        assert.equal(table, PROJECT_TARGET_TABLE)
        return db.selectOneForUpdate(table, where)
      },
    })
  }
  httpRoutes.registerIntegrationRoutes({ context, services, logger })
  return {
    routes, auditAppends, provisioning, records, source, db, lockDb, context, staging, tenantDirectoryCalls,
    // PR-3a: the governance environment the routes consult (null when the suite opted out).
    refresh,
    // PR B: the service objects the routes captured at mount, so a suite can patch one in place (a registry
    // that answers its list read, an audit store whose vocabulary probe refuses).
    services,
    // S3 fix round 1: the REAL registry store the routes use, for suites that drive the overview module directly.
    projectTargetStore: services.stockPreparationProjectTargetStore,
    // Codex review P1-b: the lock the routes use, so a suite can seed what an expansion observed.
    projectWriteLock: services.stockPreparationProjectWriteLock || null,
    projectObjectId: (no = projectNo) => deriveProjectSheetObjectId(tenantId, no),
    registryRows: () => db.rowsOf(PROJECT_TARGET_TABLE),
    /**
     * S4: register `no` directly (no route, no audit) — its sheet provisioned on the fake host with
     * the template's columns, the row active or archived (`archived_at` set iff archived, as 087's
     * CHECK requires). Clears the host call log so a test sees only what IT caused.
     */
    seedRegistryRow(no = projectNo, { archived = false, tenant = tenantId } = {}) {
      const projectIdFor = `${tenant}:integration-core`
      const objectId = deriveProjectSheetObjectId(tenant, no)
      seedObject(provisioning, projectIdFor, objectId)
      const sheetId = provisioning.sheetIdOf(projectIdFor, objectId)
      db.rowsOf(PROJECT_TARGET_TABLE).push({
        id: `seed-${tenant}-${no}`, tenant_id: tenant, project_no: no, sheet_id: sheetId, object_id: objectId,
        status: archived ? 'archived' : 'active', created_by: 'seed', created_at: new Date('2026-10-08T00:00:00Z'),
        archived_at: archived ? new Date('2026-10-09T00:00:00Z') : null, archived_by: archived ? 'seed' : null,
        restored_at: null, restored_by: null, updated_at: new Date('2026-10-08T00:00:00Z'),
      })
      provisioning.calls.length = 0
      db.calls.length = 0
      return { sheetId, objectId }
    },
    ledgerRowsOn: (objectId) => db.rowsOf(PACK_INSTALL_TABLE).filter((row) => row.object_id === objectId),
    restore() { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } },
  }
}

// Exercise the route against the actual keep audit entries collected by the harness.
// The database predicate and its parameter binding are covered separately by db.test.cjs.
function observeKeptHoldReads(h) {
  const reads = []
  h.services.stockPreparationAuditStore.listKeptHoldIds = async (input) => {
    reads.push(input)
    const { tenantId, holdIds } = input
    return h.auditAppends
      .filter(row => row.tenantId === tenantId && row.action === REFRESH_DECISION_AUDIT.decisionAction
        && row.mode === REFRESH_DECISION_AUDIT.modes.kept && holdIds.includes(row.subjectId))
      .map(row => row.subjectId)
  }
  return reads
}

function createResponse() {
  return {
    statusCode: 200, body: undefined, headers: {},
    status(code) { this.statusCode = code; return this },
    json(body) { this.body = body; return this },
    setHeader(name, value) { this.headers[name] = value; return this },
    send(payload) { this.sentBuffer = payload; return this },
  }
}

async function call(routes, method, routePath, req = {}) {
  const handler = routes.get(`${method.toUpperCase()} ${routePath}`)
  assert.ok(handler, `route ${method} ${routePath} is registered`)
  const res = createResponse()
  const request = { user: req.user, body: req.body || {}, query: req.query || {}, params: req.params || {} }
  if (req.headers !== undefined) request.headers = req.headers
  if (req.authenticatedTenantId !== undefined) request.authenticatedTenantId = req.authenticatedTenantId
  await handler(request, res)
  return res
}

module.exports = {
  TEMPLATE_FIELD_IDS,
  PROJECT_TARGET_TABLE,
  PACK_INSTALL_TABLE,
  clone,
  makeMemoryDb,
  makeProvisioning,
  makeRecordsApi,
  replayPatches,
  makeSourceAdapter,
  baseServices,
  inertService,
  seedObject,
  mountProjectSheetRoutes,
  observeKeptHoldReads,
  call,
}
