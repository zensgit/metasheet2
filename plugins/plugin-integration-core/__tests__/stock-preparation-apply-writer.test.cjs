'use strict'

// #2253 C4 tests: apply writer. No PLM read, no external DB write, no route/UI,
// and no K3. The fake records API is the MetaSheet write surface.

const assert = require('node:assert/strict')
const path = require('node:path')

const {
  DECISIONS,
  planStockPreparationConflicts,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-planner.cjs'))
const {
  StockPreparationApplyWriterError,
  __internals,
  applyStockPreparationPlan,
  summarizeApplyResultForEvidence,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-apply-writer.cjs'))
const __writerExports = require(path.join(__dirname, '..', 'lib', 'stock-preparation-apply-writer.cjs'))

function row(overrides = {}) {
  const componentSourceId = overrides.componentSourceId || 'PART-A'
  const parentSourceId = overrides.parentSourceId === undefined ? null : overrides.parentSourceId
  const pathTokens = overrides.pathTokens || [componentSourceId]
  return {
    projectNo: 'P-001',
    idempotencyKey: JSON.stringify({
      projectNo: 'P-001',
      componentSourceId,
      parentSourceId,
      path: pathTokens,
    }),
    componentSourceId,
    parentSourceId,
    path: JSON.stringify(pathTokens),
    depth: pathTokens.length - 1,
    componentCode: `${componentSourceId}-CODE`,
    componentName: `${componentSourceId} Name`,
    material: 'Steel',
    sourceVersion: 'V1',
    rawQuantity: 2,
    totalQuantity: 2,
    active: true,
    ...overrides,
  }
}

// `batchCapable` models the W9 host split. A host that DECLARES `supportsFilterValueLists`
// understands an array filter value (`= ANY(...)`); one that does not REFUSES it exactly the way an
// older host's `normalizeQueryFilters` does — so a writer that ignored the capability probe and sent
// a list anyway would fail here rather than quietly get the right answer from a lenient fake.
function createRecordsApi({ existing = [], batchCapable = false } = {}) {
  const rows = existing.map((entry, index) => ({
    id: entry.id || `rec_${index + 1}`,
    sheetId: entry.sheetId || 'sheet_stock_preparation',
    version: entry.version || 1,
    data: { ...(entry.data || entry) },
  }))
  const calls = []
  const matchesFilter = (record, field, value) => {
    if (Array.isArray(value)) {
      if (!batchCapable) throw new Error(`Unsupported filter value for ${field}`)
      return value.some((entry) => record.data[field] === entry)
    }
    return record.data[field] === value
  }
  return {
    rows,
    calls,
    recordsApi: {
      ...(batchCapable ? { supportsFilterValueLists: true } : {}),
      async queryRecords(input) {
        calls.push(['queryRecords', input])
        return rows
          .filter((record) => record.sheetId === input.sheetId)
          .filter((record) => Object.entries(input.filters || {}).every(([field, value]) => matchesFilter(record, field, value)))
          .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
      },
      async createRecord(input) {
        calls.push(['createRecord', input])
        const record = {
          id: `rec_${rows.length + 1}`,
          sheetId: input.sheetId,
          version: 1,
          data: { ...input.data },
        }
        rows.push(record)
        return record
      },
      async patchRecord(input) {
        calls.push(['patchRecord', input])
        const record = rows.find((item) => item.sheetId === input.sheetId && item.id === input.recordId)
        if (!record) throw new Error(`record not found: ${input.recordId}`)
        record.version += 1
        record.data = { ...record.data, ...input.changes }
        return record
      },
    },
  }
}

function createFailingCreateRecordsApi({ error, queryError = null } = {}) {
  const calls = []
  return {
    calls,
    recordsApi: {
      async queryRecords(input) {
        calls.push(['queryRecords', input])
        if (queryError) throw queryError
        return []
      },
      async createRecord(input) {
        calls.push(['createRecord', input])
        throw error || new Error('create failed for P-001 / PART-A / SECRET-OPTION')
      },
      async patchRecord(input) {
        calls.push(['patchRecord', input])
        throw new Error(`unexpected patch for ${input.recordId}`)
      },
    },
  }
}

function target(overrides = {}) {
  return {
    sheetId: 'sheet_stock_preparation',
    ...overrides,
  }
}

function buildPlan() {
  const addRow = row({ componentSourceId: 'PART-ADD', pathTokens: ['PART-ADD'] })
  const updateRow = row({ componentSourceId: 'PART-UPD', pathTokens: ['PART-UPD'], rawQuantity: 5, totalQuantity: 5 })
  const skipRow = row({ componentSourceId: 'PART-SKIP', pathTokens: ['PART-SKIP'] })
  const inactiveExisting = row({ componentSourceId: 'PART-GONE', pathTokens: ['PART-GONE'] })
  const existingUpdate = { ...updateRow, rawQuantity: 4, totalQuantity: 4, notes: 'operator note', materialType: 'human material' }
  const existingSkip = { ...skipRow, notes: 'keep me' }

  return planStockPreparationConflicts({
    expandedRows: [addRow, updateRow, skipRow],
    existingRows: [existingUpdate, existingSkip, inactiveExisting],
    rowErrors: [{ type: 'invalid_quantity', field: 'quantity' }],
    runId: 'run-c4',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
}

async function testApplyCleanDecisionsAndHoldManualConfirm() {
  const plan = buildPlan()
  const updateDecision = plan.decisions.find((entry) => entry.decision === DECISIONS.UPDATE)
  const inactiveDecision = plan.decisions.find((entry) => entry.decision === DECISIONS.INACTIVE)
  const api = createRecordsApi({
    existing: [
      { id: 'rec_update', data: { idempotencyKey: updateDecision.idempotencyKey, notes: 'operator note', materialType: 'human material', rawQuantity: 4 } },
      { id: 'rec_inactive', data: { idempotencyKey: inactiveDecision.idempotencyKey, notes: 'keep gone', active: true } },
    ],
  })

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.status, 'partial', 'manual_confirm is held while clean rows still apply')
  assert.equal(result.counts.created, 1)
  assert.equal(result.counts.updated, 1)
  assert.equal(result.counts.inactive, 1)
  assert.equal(result.counts.skipped, 1)
  assert.equal(result.counts.held, 1)
  assert.equal(result.counts.failed, 0)
  assert.equal(api.calls.filter((call) => call[0] === 'createRecord').length, 1, 'add creates one row')
  assert.equal(api.calls.filter((call) => call[0] === 'patchRecord').length, 2, 'update + inactive patch existing rows')

  const updated = api.rows.find((entry) => entry.id === 'rec_update').data
  assert.equal(updated.rawQuantity, 5)
  assert.equal(updated.notes, 'operator note', 'human field is preserved by omission from patch')
  assert.equal(updated.materialType, 'human material', 'human select field is preserved by omission from patch')
  assert.equal(updated.lastPlmRefreshDecision, DECISIONS.UPDATE)

  const inactive = api.rows.find((entry) => entry.id === 'rec_inactive').data
  assert.equal(inactive.active, false)
  assert.equal(inactive.notes, 'keep gone')
  assert.equal(inactive.lastPlmRefreshDecision, DECISIONS.INACTIVE)

  const evidence = summarizeApplyResultForEvidence(result)
  const text = JSON.stringify(evidence)
  assert.equal(evidence.counts.held, 1)
  assert.ok(!text.includes('P-001'), 'evidence must not include project values')
  assert.ok(!text.includes('PART-ADD'), 'evidence must not include component values')
}

async function testRerunIsIdempotentForAddDecision() {
  const plan = buildPlan()
  const api = createRecordsApi()

  await applyStockPreparationPlan({
    permission: 'admin',
    plan,
    target: target(),
    recordsApi: api.recordsApi,
  })
  const rowCountAfterFirstRun = api.rows.length
  await applyStockPreparationPlan({
    permission: 'admin',
    plan,
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(api.rows.length, rowCountAfterFirstRun, 'rerunning the same plan does not duplicate add rows')
}

async function testUpdateAndInactiveNeverCreateMissingTargets() {
  const addRow = row({ componentSourceId: 'PART-ADDONLY', pathTokens: ['PART-ADDONLY'] })
  const updateRow = row({ componentSourceId: 'PART-MISSING-UPD', pathTokens: ['PART-MISSING-UPD'], totalQuantity: 9 })
  const plan = planStockPreparationConflicts({
    expandedRows: [addRow, updateRow],
    existingRows: [{ ...updateRow, totalQuantity: 8 }],
    runId: 'run-missing-target',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  const api = createRecordsApi()

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.counts.created, 1, 'unrelated add still succeeds')
  assert.equal(result.counts.failed, 1, 'missing update target is a row-level failure')
  assert.equal(result.errors[0].code, 'target_row_not_found')
  assert.equal(api.calls.filter((call) => call[0] === 'createRecord').length, 1, 'update did not create a partial row')
}

async function testPermissionAndHumanFieldGuards() {
  const api = createRecordsApi()
  await assert.rejects(
    () => applyStockPreparationPlan({
      permission: 'read',
      plan: { decisions: [] },
      target: target(),
      recordsApi: api.recordsApi,
    }),
    StockPreparationApplyWriterError,
    'apply requires write/admin',
  )
  assert.equal(api.calls.length, 0, 'permission failure happens before any records API call')

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: {
      decisions: [{
        decision: DECISIONS.ADD,
        idempotencyKey: 'key-human',
        record: {
          idempotencyKey: 'key-human',
          projectNo: 'P-001',
          materialType: 'must not write',
        },
      }],
    },
    target: target(),
    recordsApi: api.recordsApi,
  })
  assert.equal(result.counts.failed, 1)
  assert.equal(result.errors[0].code, 'target_record_validation_failed')
  assert.equal(api.calls.length, 0, 'human-field guard fails before query/create')
}

async function testPlainCreateErrorsBecomeTypedValuesFreeDiagnostics() {
  const api = createFailingCreateRecordsApi({
    error: new Error('Invalid select option for fld_materialType: PART-A / P-001 / SECRET-OPTION'),
  })

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: {
      decisions: [{
        decision: DECISIONS.ADD,
        idempotencyKey: 'key-create-fail',
        record: {
          idempotencyKey: 'key-create-fail',
          projectNo: 'P-001',
          componentSourceId: 'PART-A',
          path: '["PART-A"]',
          active: true,
        },
      }],
    },
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.counts.failed, 1)
  assert.equal(result.errors[0].code, 'select_option_not_found')
  assert.equal(result.errors[0].operation, 'createRecord')
  assert.equal(result.errors[0].message, 'create target row failed: select_option_not_found')
  assert.equal(api.calls.some((call) => call[0] === 'createRecord'), true, 'create path was exercised')

  const evidence = summarizeApplyResultForEvidence(result)
  assert.deepEqual(evidence.errorCodes, ['select_option_not_found'])
  assert.deepEqual(evidence.errorSummaries, [{
    code: 'select_option_not_found',
    count: 1,
    decisions: [DECISIONS.ADD],
    operations: ['createRecord'],
  }])
  const text = JSON.stringify({ result, evidence })
  assert.equal(text.includes('SECRET-OPTION'), false, 'diagnostics must not expose option values')
  assert.equal(text.includes('PART-A / P-001'), false, 'diagnostics must not expose row/project values')
  assert.equal(text.includes('Invalid select option for'), false, 'raw error message must not be surfaced')
  assert.equal(text.includes('"Error"'), false, 'plain Error must not remain the only diagnostic code')
}

async function testPlainQueryErrorsBecomeTypedValuesFreeDiagnostics() {
  const api = createFailingCreateRecordsApi({
    queryError: new Error('Unknown field fld_idempotency_key for project P-001 / component PART-A'),
  })

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: {
      decisions: [{
        decision: DECISIONS.ADD,
        idempotencyKey: 'key-query-fail',
        record: {
          idempotencyKey: 'key-query-fail',
          projectNo: 'P-001',
          componentSourceId: 'PART-A',
          path: '["PART-A"]',
          active: true,
        },
      }],
    },
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.counts.failed, 1)
  assert.equal(result.errors[0].code, 'field_mapping_failed')
  assert.equal(result.errors[0].operation, 'queryRecords')
  assert.equal(result.errors[0].message, 'query target rows failed: field_mapping_failed')
  assert.equal(api.calls.some((call) => call[0] === 'createRecord'), false, 'query failure blocks create')

  const evidence = summarizeApplyResultForEvidence(result)
  assert.deepEqual(evidence.errorCodes, ['field_mapping_failed'])
  assert.deepEqual(evidence.errorSummaries, [{
    code: 'field_mapping_failed',
    count: 1,
    decisions: [DECISIONS.ADD],
    operations: ['queryRecords'],
  }])
  const text = JSON.stringify({ result, evidence })
  assert.equal(text.includes('P-001'), false, 'diagnostics must not expose project values')
  assert.equal(text.includes('PART-A'), false, 'diagnostics must not expose component values')
  assert.equal(text.includes('Unknown field'), false, 'raw query error message must not be surfaced')
}

async function testPlmStringFieldsAreNormalizedBeforeCreate() {
  const api = createRecordsApi()

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: {
      decisions: [{
        decision: DECISIONS.ADD,
        idempotencyKey: 'key-string-normalize',
        record: {
          idempotencyKey: 'key-string-normalize',
          projectNo: 'P-001',
          componentSourceId: 'PART-A',
          parentSourceId: 0,
          path: '["PART-A"]',
          componentCode: 1001,
          componentName: 2002,
          material: 3003,
          sourceVersion: 7,
          rawQuantity: '2',
          totalQuantity: '6',
          active: 'true',
        },
      }],
    },
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.status, 'succeeded')
  const createCall = api.calls.find((call) => call[0] === 'createRecord')
  assert.equal(createCall[1].data.parentSourceId, '0')
  assert.equal(createCall[1].data.componentCode, '1001')
  assert.equal(createCall[1].data.componentName, '2002')
  assert.equal(createCall[1].data.material, '3003')
  assert.equal(createCall[1].data.sourceVersion, '7')
  assert.equal(createCall[1].data.rawQuantity, 2)
  assert.equal(createCall[1].data.totalQuantity, 6)
  assert.equal(createCall[1].data.active, true)
}

async function testTemplateTypeMismatchIsValuesFreeAndLogical() {
  const api = createRecordsApi()

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: {
      decisions: [{
        decision: DECISIONS.ADD,
        idempotencyKey: 'key-type-mismatch',
        record: {
          idempotencyKey: 'key-type-mismatch',
          projectNo: 'P-001',
          componentSourceId: 'PART-A',
          path: '["PART-A"]',
          componentCode: { raw: 'PART-A / P-001 / SECRET-OPTION' },
          active: true,
        },
      }],
    },
    target: target(),
    recordsApi: api.recordsApi,
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.counts.failed, 1)
  assert.equal(api.calls.length, 0, 'type mismatch fails before any target read/write')
  assert.equal(result.errors[0].code, 'target_field_type_mismatch')
  assert.equal(result.errors[0].field, 'componentCode')
  assert.equal(result.errors[0].reason, 'type_mismatch')
  assert.equal(result.errors[0].expectedType, 'string')

  const evidence = summarizeApplyResultForEvidence(result)
  assert.deepEqual(evidence.errorCodes, ['target_field_type_mismatch'])
  assert.deepEqual(evidence.errorSummaries, [{
    code: 'target_field_type_mismatch',
    count: 1,
    decisions: [DECISIONS.ADD],
    operations: [],
    fields: ['componentCode'],
    reasons: ['type_mismatch'],
    expectedTypes: ['string'],
  }])
  const text = JSON.stringify({ result, evidence })
  assert.equal(text.includes('SECRET-OPTION'), false, 'diagnostics must not expose nested values')
  assert.equal(text.includes('PART-A / P-001'), false, 'diagnostics must not expose row/project values')
}

async function testFieldIdMapAndDuplicateTargetKey() {
  const decision = {
    decision: DECISIONS.UPDATE,
    idempotencyKey: 'dup-key',
    patch: {
      totalQuantity: 3,
      lastPlmRefreshDecision: DECISIONS.UPDATE,
    },
  }
  const api = createRecordsApi({
    existing: [
      { id: 'rec_1', data: { fld_idempotencyKey: 'dup-key' } },
      { id: 'rec_2', data: { fld_idempotencyKey: 'dup-key' } },
    ],
  })
  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan: { decisions: [decision] },
    target: target({
      fieldIdMap: {
        idempotencyKey: 'fld_idempotencyKey',
        totalQuantity: 'fld_totalQuantity',
        lastPlmRefreshDecision: 'fld_lastPlmRefreshDecision',
      },
    }),
    recordsApi: api.recordsApi,
  })

  assert.deepEqual(api.calls[0], ['queryRecords', {
    sheetId: 'sheet_stock_preparation',
    filters: { fld_idempotencyKey: 'dup-key' },
    limit: 2,
    offset: 0,
  }])
  assert.equal(result.counts.failed, 1)
  assert.equal(result.errors[0].code, 'duplicate_target_key')
  assert.equal(api.calls.some((call) => call[0] === 'patchRecord'), false, 'duplicate target keys fail before patch')
}

function testInternals() {
  assert.deepEqual(__internals.mapRecordFields({ idempotencyKey: 'k', totalQuantity: 2 }, {
    idempotencyKey: 'fld_key',
  }), {
    fld_key: 'k',
    totalQuantity: 2,
  })
  // W9 attribution: a STRING key value is the server's own `->>` text; anything else is not, and
  // must be reported as unattributable rather than re-derived with `String(value)`.
  assert.equal(__internals.readRecordKeyValue({ data: { fld_key: 'K-1' } }, 'fld_key', 'idempotencyKey'), 'K-1')
  assert.equal(__internals.readRecordKeyValue({ data: { idempotencyKey: 'K-2' } }, 'fld_key', 'idempotencyKey'), 'K-2')
  assert.equal(__internals.readRecordKeyValue({ data: { k: 1 } }, 'k', 'k'), null, 'a JSON number is not `data ->> k`')
  assert.equal(__internals.readRecordKeyValue({ data: { k: true } }, 'k', 'k'), null)
  assert.equal(__internals.readRecordKeyValue({ data: { k: null } }, 'k', 'k'), null)
  assert.equal(__internals.readRecordKeyValue({ data: {} }, 'k', 'k'), null)
  assert.equal(__internals.readRecordKeyValue({}, 'k', 'k'), null)
  assert.equal(__internals.applyStatus({ failed: 1, held: 1 }, 0), 'failed')
  assert.equal(__internals.applyStatus({ failed: 0, held: 1 }, 0), 'held')
  assert.equal(__internals.applyStatus({ failed: 1, held: 0 }, 1), 'partial')
  assert.throws(() => __internals.normalizeTarget({}), StockPreparationApplyWriterError)
}

// W8-4 (L1): the writer opens ONE host metadata scope per apply run so the host stops re-reading
// this target's sheet row / field list / ownership row once per written record (measured on 222:
// 2x `meta_fields` + 2x registry + 3x `meta_sheets` per created row). These assertions pin the
// boundary and the fact that NOTHING else moved: same records calls, same order, same result body,
// same per-row failure semantics.
async function testMetadataCacheScopeIsOpenedOncePerApplyRun() {
  const plan = buildPlan()
  const api = createRecordsApi()
  const scopeCalls = []
  let depth = 0
  let maxDepth = 0
  const recordsApi = {
    async queryRecords(input) {
      scopeCalls.push(['queryRecords', depth])
      return api.recordsApi.queryRecords(input)
    },
    async createRecord(input) {
      scopeCalls.push(['createRecord', depth])
      return api.recordsApi.createRecord(input)
    },
    async patchRecord(input) {
      scopeCalls.push(['patchRecord', depth])
      return api.recordsApi.patchRecord(input)
    },
    async withMetadataCache(operation) {
      depth += 1
      maxDepth = Math.max(maxDepth, depth)
      try {
        return await operation()
      } finally {
        depth -= 1
      }
    },
  }

  const withScope = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi,
  })

  assert.equal(maxDepth, 1, 'exactly one metadata scope is opened, never one per row')
  assert.ok(scopeCalls.length > 0, 'the run actually touched the records API')
  assert.ok(
    scopeCalls.every(([, callDepth]) => callDepth === 1),
    'every records call happens INSIDE the single scope',
  )

  // Byte-for-byte the same answer as a host that offers no such capability at all.
  const baseline = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: createRecordsApi().recordsApi,
  })
  assert.deepEqual(withScope, baseline, 'opening a metadata scope does not change the result body')
  assert.deepEqual(
    Object.keys(summarizeApplyResultForEvidence(withScope)).sort(),
    Object.keys(summarizeApplyResultForEvidence(baseline)).sort(),
    'evidence key set is unchanged',
  )
}

async function testMetadataCacheScopeKeepsPerRowFailureSemantics() {
  const plan = buildPlan()
  const addDecision = plan.decisions.find((entry) => entry.decision === DECISIONS.ADD)
  const base = createRecordsApi()
  let scopes = 0
  const recordsApi = {
    queryRecords: (input) => base.recordsApi.queryRecords(input),
    async createRecord() {
      // Fail ONLY the add row; the update/inactive rows must still be written. A chunk-wide
      // transaction (L3) would lose exactly this contract — the metadata scope must not.
      throw new Error('create failed')
    },
    patchRecord: (input) => base.recordsApi.patchRecord(input),
    async withMetadataCache(operation) {
      scopes += 1
      return operation()
    },
  }
  base.rows.push(
    {
      id: 'rec_update',
      sheetId: 'sheet_stock_preparation',
      version: 1,
      data: {
        idempotencyKey: plan.decisions.find((entry) => entry.decision === DECISIONS.UPDATE).idempotencyKey,
      },
    },
    {
      id: 'rec_inactive',
      sheetId: 'sheet_stock_preparation',
      version: 1,
      data: {
        idempotencyKey: plan.decisions.find((entry) => entry.decision === DECISIONS.INACTIVE).idempotencyKey,
        active: true,
      },
    },
  )

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi,
  })

  assert.ok(addDecision, 'plan has an add decision to fail')
  assert.equal(scopes, 1, 'still one scope, even when a row throws')
  assert.equal(result.counts.failed, 1, 'the bad row is counted failed')
  assert.equal(result.counts.updated, 1, 'the update row was still written')
  assert.equal(result.counts.inactive, 1, 'the inactive row was still written')
  assert.equal(result.written, 2, 'a failing row does not roll back the rows around it')
  assert.equal(result.status, 'partial', 'one bad row does not abort the rest')
}

// The decision loop now runs inside a HOST capability, so "it ran" stopped being visible from the
// writer. A host that resolved `withMetadataCache` without invoking the operation would otherwise
// yield written=0 / errors=[] / status='succeeded', and the chunk runner would advance its
// checkpoint past every decision — rows silently dropped behind a green result.
async function testMetadataCacheScopeThatSkipsTheOperationFailsLoudly() {
  const plan = buildPlan()
  const base = createRecordsApi()
  const recordsApi = {
    queryRecords: (input) => base.recordsApi.queryRecords(input),
    createRecord: (input) => base.recordsApi.createRecord(input),
    patchRecord: (input) => base.recordsApi.patchRecord(input),
    // A host that forgets to call `operation`.
    async withMetadataCache() {},
  }

  await assert.rejects(
    () => applyStockPreparationPlan({
      permission: 'write',
      plan,
      target: target(),
      recordsApi,
    }),
    (error) => {
      assert.ok(error instanceof StockPreparationApplyWriterError)
      assert.equal(error.details.code, 'metadata_scope_incomplete')
      assert.equal(error.details.actual, 0)
      assert.equal(error.details.expected, plan.decisions.length)
      return true
    },
    'a scope that never ran the decisions must not look like a successful apply',
  )
}

// ---------------------------------------------------------------------------
// W9: the per-chunk batch idempotency-key lookup. Every assertion below is about EQUIVALENCE — the
// batch path must answer what the per-row path answers, and every case it cannot answer must fall
// back to the per-row path rather than guess.
const BATCH_KEY_LOOKUP_ENV = 'MULTITABLE_STOCK_PREP_BATCH_KEY_LOOKUP'

async function withBatchKeyLookupEnv(value, run) {
  const had = Object.prototype.hasOwnProperty.call(process.env, BATCH_KEY_LOOKUP_ENV)
  const previous = process.env[BATCH_KEY_LOOKUP_ENV]
  if (value === undefined) delete process.env[BATCH_KEY_LOOKUP_ENV]
  else process.env[BATCH_KEY_LOOKUP_ENV] = value
  try {
    return await run()
  } finally {
    if (had) process.env[BATCH_KEY_LOOKUP_ENV] = previous
    else delete process.env[BATCH_KEY_LOOKUP_ENV]
  }
}

function addDecisionFor(componentSourceId) {
  const record = row({ componentSourceId, pathTokens: [componentSourceId] })
  return { decision: DECISIONS.ADD, idempotencyKey: record.idempotencyKey, record }
}

function countQueryCalls(api) {
  return api.calls.filter((call) => call[0] === 'queryRecords').length
}

// (f) + (a): one query for the whole chunk instead of one per row, and a key that already exists is
// still an update — the batch answer is used, not ignored.
async function testBatchKeyLookupIssuesOneQueryPerChunk() {
  const plan = { decisions: ['PART-1', 'PART-2', 'PART-3', 'PART-4', 'PART-5', 'PART-6'].map(addDecisionFor) }
  const existingKey = plan.decisions[2].idempotencyKey

  const batched = createRecordsApi({
    batchCapable: true,
    existing: [{ id: 'rec_pre', data: { idempotencyKey: existingKey, notes: 'operator note' } }],
  })
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(countQueryCalls(batched), 1, 'a whole chunk costs ONE idempotency-key query')
  const batchQuery = batched.calls.find((call) => call[0] === 'queryRecords')[1]
  assert.deepEqual(
    batchQuery.filters.idempotencyKey,
    plan.decisions.map((decision) => decision.idempotencyKey),
    'the one query carries every key in the chunk, in decision order',
  )
  assert.equal(batchQuery.limit, plan.decisions.length * 2 + 1, 'the batch query is bounded, never open-ended')
  assert.equal(batchedResult.counts.created, 5)
  assert.equal(batchedResult.counts.updated, 1, 'the pre-existing key is updated, not re-created')
  assert.equal(batchedResult.results[2].status, 'updated')
  assert.equal(batchedResult.results[2].recordId, 'rec_pre')

  // Same plan, host that cannot filter by a list: one query PER ROW, and the same answer.
  const perRow = createRecordsApi({
    existing: [{ id: 'rec_pre', data: { idempotencyKey: existingKey, notes: 'operator note' } }],
  })
  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: perRow.recordsApi,
  })
  assert.equal(countQueryCalls(perRow), plan.decisions.length, 'without the capability it is one query per row')
  assert.deepEqual(batchedResult, perRowResult, 'batching changes the number of queries, not the answer')
}

// (b) THE mutation this design has to survive: two decisions carrying the SAME key inside ONE chunk.
// A prefetched index that is not updated after the first write still says "no such row" and the
// second decision inserts a duplicate.
async function testSecondDecisionWithSameKeyInOneChunkUpdatesInsteadOfCreating() {
  const first = addDecisionFor('PART-DUP')
  const plan = {
    decisions: [
      first,
      { ...first, record: { ...first.record, rawQuantity: 9, totalQuantity: 9 } },
    ],
  }

  const batched = createRecordsApi({ batchCapable: true })
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(batchedResult.results[0].status, 'created')
  assert.equal(batchedResult.results[1].status, 'updated', 'the second decision for the same key must NOT create a second row')
  assert.equal(batchedResult.counts.created, 1)
  assert.equal(batchedResult.counts.updated, 1)
  assert.equal(batched.rows.length, 1, 'exactly one target row exists afterwards')
  assert.equal(batched.rows[0].data.rawQuantity, 9, 'the second decision landed on that row')

  const perRow = createRecordsApi()
  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: perRow.recordsApi,
  })
  assert.deepEqual(batchedResult, perRowResult, 'same-key-twice behaves identically on both paths')
  assert.equal(perRow.rows.length, 1)
}

// (c) the duplicate_target_key guard survives batching: it is now "more than one row grouped under
// this key", which is the same question `LIMIT 2` asks per row.
async function testDuplicateTargetKeyStillRefusesUnderBatchLookup() {
  const decision = addDecisionFor('PART-TWIN')
  const plan = { decisions: [decision] }
  const existing = [
    { id: 'rec_a', data: { idempotencyKey: decision.idempotencyKey } },
    { id: 'rec_b', data: { idempotencyKey: decision.idempotencyKey } },
  ]

  const batched = createRecordsApi({ batchCapable: true, existing })
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(batchedResult.counts.failed, 1)
  assert.equal(batchedResult.errors[0].code, 'duplicate_target_key')
  assert.equal(batched.calls.filter((call) => call[0] === 'createRecord').length, 0, 'a duplicate key writes nothing')

  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: createRecordsApi({ existing }).recordsApi,
  })
  assert.deepEqual(batchedResult, perRowResult, 'the duplicate guard reads the same on both paths')
}

// (g) the batch is BOUNDED, and hitting the bound is treated as "I may not have seen everything" —
// the whole chunk falls back to per-row lookups rather than acting on a truncated set.
async function testBatchAtTheUpperBoundFallsBackToPerRowLookup() {
  const decision = addDecisionFor('PART-CROWD')
  const plan = { decisions: [decision] }
  // limit = 1 key * 2 + 1 = 3, and three rows carry the key: the host filled the bound exactly.
  const existing = ['rec_a', 'rec_b', 'rec_c'].map((id) => ({ id, data: { idempotencyKey: decision.idempotencyKey } }))

  const batched = createRecordsApi({ batchCapable: true, existing })
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(countQueryCalls(batched), 2, 'the bounded batch is followed by the per-row query it fell back to')
  assert.equal(batched.calls[0][1].limit, 3, 'the batch asked for one more row than it could ever need')
  assert.equal(batched.calls[1][1].limit, 2, 'the fallback is the unchanged per-row lookup')
  assert.equal(batchedResult.counts.failed, 1)
  assert.equal(batchedResult.errors[0].code, 'duplicate_target_key')

  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: createRecordsApi({ existing }).recordsApi,
  })
  assert.deepEqual(batchedResult, perRowResult, 'a truncated batch changes nothing about the answer')
}

// (d) + (e): the two ways the batch path is not taken — no host capability, and the kill switch —
// produce the SAME result body and the SAME evidence as the batch path, on a full mixed plan.
async function testFallbackPathsMatchTheBatchPathExactly() {
  const existingFor = (plan) => {
    const updateDecision = plan.decisions.find((entry) => entry.decision === DECISIONS.UPDATE)
    const inactiveDecision = plan.decisions.find((entry) => entry.decision === DECISIONS.INACTIVE)
    return [
      { id: 'rec_update', data: { idempotencyKey: updateDecision.idempotencyKey, notes: 'operator note', materialType: 'human material', rawQuantity: 4 } },
      { id: 'rec_inactive', data: { idempotencyKey: inactiveDecision.idempotencyKey, notes: 'keep gone', active: true } },
    ]
  }
  const run = async (options) => {
    const plan = buildPlan()
    const api = createRecordsApi({ ...options, existing: existingFor(plan) })
    const result = await applyStockPreparationPlan({
      permission: 'write',
      plan,
      target: target(),
      recordsApi: api.recordsApi,
    })
    return { api, result }
  }

  const batched = await withBatchKeyLookupEnv(undefined, () => run({ batchCapable: true }))
  const noCapability = await withBatchKeyLookupEnv(undefined, () => run({}))
  const switchedOff = await withBatchKeyLookupEnv('false', () => run({ batchCapable: true }))

  const perRowQueries = countQueryCalls(noCapability.api)
  assert.ok(perRowQueries > 1, 'the per-row baseline really does query more than once')
  assert.equal(countQueryCalls(batched.api), 1, 'default is ON: one query for the chunk')
  assert.equal(countQueryCalls(switchedOff.api), perRowQueries, 'the kill switch restores the per-row lookup')
  assert.ok(
    switchedOff.api.calls.every((call) => call[0] !== 'queryRecords' || !Array.isArray(call[1].filters.idempotencyKey)),
    'with the switch off no list filter is ever sent',
  )

  assert.deepEqual(noCapability.result, batched.result, 'a host without the capability gets the same answer')
  assert.deepEqual(switchedOff.result, batched.result, 'the kill switch changes the answer not at all')
  assert.deepEqual(
    summarizeApplyResultForEvidence(noCapability.result),
    summarizeApplyResultForEvidence(batched.result),
    'evidence is identical on both paths',
  )
  assert.deepEqual(
    summarizeApplyResultForEvidence(switchedOff.result),
    summarizeApplyResultForEvidence(batched.result),
    'evidence is identical with the switch off',
  )
  assert.deepEqual(
    batched.api.rows.map((entry) => entry.data),
    noCapability.api.rows.map((entry) => entry.data),
    'the rows actually written are identical',
  )
}

// A host that DECLARES the capability but answers with rows the writer cannot attribute to a key it
// asked for must not be trusted into a wrong index — the chunk falls back instead.
async function testUnattributableBatchRowsFallBackToPerRowLookup() {
  const decision = addDecisionFor('PART-ODD')
  const plan = { decisions: [decision] }
  const calls = []
  const inner = createRecordsApi({ batchCapable: true })
  const recordsApi = {
    supportsFilterValueLists: true,
    async queryRecords(input) {
      calls.push(input)
      if (Array.isArray(input.filters.idempotencyKey)) {
        // A row with no recognizable key value at all.
        return [{ id: 'rec_mystery', sheetId: input.sheetId, version: 1, data: { componentCode: 'X' } }]
      }
      return inner.recordsApi.queryRecords(input)
    },
    createRecord: (input) => inner.recordsApi.createRecord(input),
    patchRecord: (input) => inner.recordsApi.patchRecord(input),
  }

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi,
  })

  assert.equal(calls.length, 2, 'the unusable batch is followed by the per-row query')
  assert.equal(result.counts.created, 1, 'and the row is written exactly once')
  assert.equal(result.counts.failed, 0)
  assert.equal(inner.rows.length, 1)
}

// The one fake in this file that models PostgreSQL's `data ->> key` TEXT projection instead of JS
// `===`. It has to exist: every other fake here matches with `===`, which cannot distinguish
// "the server matched this row" from "the writer re-derived the same text", and so cannot see the
// bug this guards. A jsonb number keeps the scale it was stored with — `1.0` projects to "1.0" —
// while `JSON.parse('1.0')` is already the JS number 1 and `String(1)` is "1". JS cannot hold that
// difference, so each row carries its `->>` text beside its parsed `data`, exactly as the database
// and the JSON payload hold two different things.
function createPgTextRecordsApi({ existing = [], batchCapable = false, keyField = 'idempotencyKey' } = {}) {
  const rows = existing.map((entry, index) => ({
    id: entry.id || `rec_${index + 1}`,
    sheetId: entry.sheetId || 'sheet_stock_preparation',
    version: 1,
    data: { ...entry.data },
    keyText: entry.keyText,
  }))
  const calls = []
  const matches = (record, field, value) => {
    // Only the key column has a hand-written projection; everything else is an ordinary value.
    const projected = field === keyField ? record.keyText : record.data[field]
    if (Array.isArray(value)) {
      if (!batchCapable) throw new Error(`Unsupported filter value for ${field}`)
      return value.some((entry) => projected === entry)
    }
    return projected === value
  }
  return {
    rows,
    calls,
    recordsApi: {
      ...(batchCapable ? { supportsFilterValueLists: true } : {}),
      async queryRecords(input) {
        calls.push(['queryRecords', input])
        return rows
          .filter((record) => record.sheetId === input.sheetId)
          .filter((record) => Object.entries(input.filters || {}).every(([field, value]) => matches(record, field, value)))
          .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
          .map((record) => ({ id: record.id, sheetId: record.sheetId, version: record.version, data: record.data }))
      },
      async createRecord(input) {
        calls.push(['createRecord', input])
        const record = {
          id: `rec_${rows.length + 1}`,
          sheetId: input.sheetId,
          version: 1,
          data: { ...input.data },
          keyText: String(input.data[keyField]),
        }
        rows.push(record)
        return { id: record.id, sheetId: record.sheetId, version: record.version, data: record.data }
      },
      async patchRecord(input) {
        calls.push(['patchRecord', input])
        const record = rows.find((item) => item.sheetId === input.sheetId && item.id === input.recordId)
        if (!record) throw new Error(`record not found: ${input.recordId}`)
        record.version += 1
        record.data = { ...record.data, ...input.changes }
        return { id: record.id, sheetId: record.sheetId, version: record.version, data: record.data }
      },
    },
  }
}

// (h) A returned row whose key value is not a string must NOT be attributed by re-deriving the
// server's text with `String(value)`. Here the stored key is the jsonb number `1.0`: the server
// answers the `= ANY('{"1.0","1"}')` query with it because `->>` yields "1.0", but `String(1)` is
// "1" — another key in this very chunk. Re-derivation would file the row under "1", patch it with
// THAT decision's payload, and insert a fresh duplicate for "1.0", with `index.has()` returning
// true so no guard ever fires. The chunk must fall back to per-row lookups instead and let the
// database keep deciding.
async function testNonStringKeyValuesFallBackInsteadOfBeingMisattributed() {
  const decisionFor = (key, rawQuantity) => {
    const record = row({ componentSourceId: `PART-${key}`, pathTokens: [`PART-${key}`], rawQuantity, totalQuantity: rawQuantity })
    return { decision: DECISIONS.ADD, idempotencyKey: key, record: { ...record, idempotencyKey: key } }
  }
  // `1.0` already exists in the target sheet; `1` does not. Both are in this chunk.
  const existing = [{ id: 'rec_a', keyText: '1.0', data: { idempotencyKey: 1, notes: 'operator note' } }]
  const plan = { decisions: [decisionFor('1.0', 11), decisionFor('1', 22)] }

  const batched = createPgTextRecordsApi({ batchCapable: true, existing })
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(countQueryCalls(batched), 3, 'the batch is attempted once, then the whole chunk falls back to per-row')
  assert.ok(Array.isArray(batched.calls[0][1].filters.idempotencyKey), 'the first query really was the batch')
  assert.equal(batchedResult.results[0].status, 'updated', 'key `1.0` belongs to the row the server matched')
  assert.equal(batchedResult.results[0].recordId, 'rec_a')
  assert.equal(batchedResult.results[1].status, 'created', 'key `1` is a new row, not a patch of `1.0`')
  assert.equal(batched.rows.length, 2)
  assert.equal(batched.rows[0].data.rawQuantity, 11, 'the existing row carries ITS OWN key’s payload')
  assert.equal(batched.rows[0].data.notes, 'operator note', 'and keeps the operator column')

  const perRow = createPgTextRecordsApi({ existing })
  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: perRow.recordsApi,
  })
  assert.deepEqual(batchedResult, perRowResult, 'an unattributable row costs the speed-up, never the answer')
  assert.deepEqual(
    batched.rows.map((entry) => entry.data),
    perRow.rows.map((entry) => entry.data),
    'and the rows written are identical',
  )
}

// A write that LANDED and then threw — a connection lost after COMMIT is the realistic shape, and
// `createRecord`/`patchRecord` have nothing else outside the transaction. Only the success paths
// keep the prefetched index in step, so a stale empty bucket would make the second decision
// carrying this key insert a SECOND row under one idempotency key: a durable defect that fails
// every future apply of that key with `duplicate_target_key` until someone cleans it up by hand.
async function testWriteThatLandedBeforeThrowingLeavesNoStaleIndexEntry() {
  const first = addDecisionFor('PART-POSTCOMMIT')
  const plan = {
    decisions: [first, { ...first, record: { ...first.record, rawQuantity: 9, totalQuantity: 9 } }],
  }
  const build = (batchCapable) => {
    const inner = createRecordsApi({ batchCapable })
    let creates = 0
    return {
      inner,
      recordsApi: {
        ...(batchCapable ? { supportsFilterValueLists: true } : {}),
        queryRecords: (input) => inner.recordsApi.queryRecords(input),
        async createRecord(input) {
          const created = await inner.recordsApi.createRecord(input)
          creates += 1
          if (creates === 1) throw new Error('connection terminated unexpectedly')
          return created
        },
        patchRecord: (input) => inner.recordsApi.patchRecord(input),
      },
    }
  }

  const batched = build(true)
  const batchedResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: batched.recordsApi,
  })

  assert.equal(batchedResult.results[0].status, 'failed', 'the create reported failure, as it did')
  assert.equal(batchedResult.results[1].status, 'updated', 'the second decision finds the row that landed anyway')
  assert.equal(batched.inner.rows.length, 1, 'ONE row for one idempotency key, never two')
  assert.equal(batched.inner.rows[0].data.rawQuantity, 9, 'and the second decision landed on it')

  const perRow = build(false)
  const perRowResult = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi: perRow.recordsApi,
  })
  assert.deepEqual(batchedResult, perRowResult, 'a write that landed before throwing reads identically on both paths')
  assert.equal(perRow.inner.rows.length, 1)
}

// `rememberWrittenRow` records a real row id or nothing — never a fabricated one. A host that
// creates the row but answers without an id must send the next lookup for that key back to the
// database; assuming "absent" would insert a duplicate, and inventing an id would patch nothing.
async function testCreateWithoutARowIdSendsTheNextLookupBackToTheDatabase() {
  const first = addDecisionFor('PART-NOID')
  const plan = {
    decisions: [first, { ...first, record: { ...first.record, rawQuantity: 7, totalQuantity: 7 } }],
  }
  const inner = createRecordsApi({ batchCapable: true })
  const calls = []
  const recordsApi = {
    supportsFilterValueLists: true,
    async queryRecords(input) {
      calls.push(input)
      return inner.recordsApi.queryRecords(input)
    },
    async createRecord(input) {
      const created = await inner.recordsApi.createRecord(input)
      return { ...created, id: undefined }
    },
    patchRecord: (input) => inner.recordsApi.patchRecord(input),
  }

  const result = await applyStockPreparationPlan({
    permission: 'write',
    plan,
    target: target(),
    recordsApi,
  })

  assert.equal(calls.length, 2, 'the dropped key is asked of the database, not assumed absent')
  assert.ok(!Array.isArray(calls[1].filters.idempotencyKey), 'and it is asked with the unchanged per-row lookup')
  assert.equal(result.results[1].status, 'updated', 'the second decision patches the row that was created')
  assert.equal(inner.rows.length, 1, 'exactly one row exists afterwards')
  assert.equal(inner.rows[0].data.rawQuantity, 7)
}

// A chunk larger than any chunk the capped route can produce falls back rather than building a
// list filter with no ceiling of its own.
async function testOversizedChunkFallsBackToPerRowLookup() {
  const oversized = { decisions: Array.from({ length: 1001 }, (unused, index) => addDecisionFor(`PART-BIG-${index}`)) }
  const api = createRecordsApi({ batchCapable: true })
  await applyStockPreparationPlan({ permission: 'write', plan: oversized, target: target(), recordsApi: api.recordsApi })
  assert.equal(countQueryCalls(api), 1001, 'past the bound it is the per-row path, unchanged')
  assert.ok(
    api.calls.every((call) => call[0] !== 'queryRecords' || !Array.isArray(call[1].filters.idempotencyKey)),
    'and no unbounded list filter is ever sent',
  )

  const atBound = { decisions: oversized.decisions.slice(0, 1000) }
  const bounded = createRecordsApi({ batchCapable: true })
  await applyStockPreparationPlan({ permission: 'write', plan: atBound, target: target(), recordsApi: bounded.recordsApi })
  assert.equal(countQueryCalls(bounded), 1, 'a chunk at the bound is still batched')
}

// The only off switch of a default-ON behaviour has to answer to what an operator types under
// pressure, not to one blessed spelling.
function testKillSwitchAcceptsTheSpellingsOperatorsType() {
  for (const value of ['false', 'FALSE', ' false ', '0', 'off', 'OFF', 'no', 'No']) {
    assert.equal(
      __internals.batchKeyLookupDisabled({ [BATCH_KEY_LOOKUP_ENV]: value }),
      true,
      `${JSON.stringify(value)} must roll the batch lookup back`,
    )
  }
  for (const value of [undefined, '', '   ', 'true', '1', 'on', 'yes', 'falsey']) {
    assert.equal(
      __internals.batchKeyLookupDisabled({ [BATCH_KEY_LOOKUP_ENV]: value }),
      false,
      `${JSON.stringify(value)} must leave the default ON`,
    )
  }
  assert.equal(__internals.batchKeyLookupDisabled({}), false, 'unset is ON')
}

// ── Batch-refresh phase 0 step 1: the project write FENCE (W1–W4) ─────────────────────────────────
// The fence is the lease guard's `beforeWrite`; here a recording stand-in that shares the records
// API's call log, so ORDER is observable.

// Codex review P1-a: the stand-in also carries the guard's host-fence half (the fence it hands the host,
// how it translates a host refusal, the final re-assert), all recorded in the same call log.
const SYN_HOST_FENCE = Object.freeze({
  lock: 'integration_stock_prep_project_write_lock',
  scopeKey: 'spw2:syn-swl-writer',
  leaseId: 'lease-syn-swl-writer',
  fencingEpoch: 3,
  generationToken: 'gen-syn-swl-writer',
})

function recordingFence(calls, { throwAt = null, error = null, reassertError = null, refusal = null, withHostWrite = true } = {}) {
  let n = 0
  return {
    async beforeWrite(meta) {
      calls.push(['fence', { ...meta }])
      n += 1
      if (throwAt !== null && n === throwAt) throw error
    },
    hostWriteFence() {
      return { ...SYN_HOST_FENCE }
    },
    async hostFenceRefused(hostError) {
      calls.push(['hostFenceRefused', hostError && hostError.code])
      return refusal || fenceError()
    },
    async reassert() {
      calls.push(['reassert'])
      if (reassertError) throw reassertError
    },
    // Review round 6 (N6): the host-write bracket, recorded around the host call (W10). `withHostWrite:
    // false` builds the pre-round-6 guard shape, which the writer must refuse (W7c).
    ...(withHostWrite
      ? {
          async withHostWrite(fn) {
            calls.push(['hostWrite', 'enter'])
            try {
              return await fn()
            } finally {
              calls.push(['hostWrite', 'exit'])
            }
          },
        }
      : {}),
  }
}

// A records fake made fence-capable: declares `supportsWriteFence`, logs the fence each write carried
// (`seen`), optionally REFUSES the n-th fenced write the way the host does (nothing written), and hands
// the wrapped fake the input WITHOUT the fence (so its own call log is what it always was).
function fenceCapable(recordsApi, { refuseAt = null, refusalCode = 'PLUGIN_WRITE_FENCE_REJECTED' } = {}) {
  const seen = []
  let n = 0
  const fenced = (method) => async (input = {}) => {
    if (!Object.prototype.hasOwnProperty.call(input, 'writeFence')) return recordsApi[method](input)
    const { writeFence, ...rest } = input
    seen.push([method, writeFence])
    n += 1
    if (refuseAt !== null && n === refuseAt) throw Object.assign(new Error('the write fence no longer holds'), { code: refusalCode, status: 409 })
    return recordsApi[method](rest)
  }
  const api = new Proxy(recordsApi, {
    get(target, key, receiver) {
      if (key === 'supportsWriteFence') return true
      if (key === 'createRecord' || key === 'patchRecord') return fenced(key)
      return Reflect.get(target, key, receiver)
    },
  })
  return { api, seen }
}

function fenceError(code = 'STOCK_PREP_PROJECT_WRITE_LEASE_LOST') {
  return Object.assign(new Error('fenced'), { code, status: 409, fence: true })
}

async function testWriteFenceAbsentOrPassingIsByteIdentical() {
  const plan = buildPlan()
  // Same plan, same starting sheet, three runs: no fence key, fence explicitly null, a fence that passes.
  const runs = []
  for (const variant of ['absent', 'null', 'passing']) {
    const api = createRecordsApi({ existing: seededRowsFor(plan) })
    const input = { permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api.recordsApi).api }
    if (variant === 'null') input.writeFence = null
    if (variant === 'passing') input.writeFence = recordingFence([])
    runs.push(await applyStockPreparationPlan(input))
  }
  assert.equal(Object.prototype.hasOwnProperty.call(runs[0], 'abort'), false, 'W1: no abort key without a fenced stop')
  assert.deepEqual(runs[1], runs[0], 'W1: writeFence null == absent')
  assert.deepEqual(runs[2], runs[0], 'W1: a passing fence leaves the result byte-identical')
}

// The rows the buildPlan() decisions expect to find (UPDATE / INACTIVE targets), so the writer can patch.
function seededRowsFor(plan) {
  return plan.decisions
    .filter((d) => d.decision === DECISIONS.UPDATE || d.decision === DECISIONS.INACTIVE)
    .map((d, i) => ({ id: `rec_seed_${i + 1}`, sheetId: 'sheet_stock_preparation', data: { idempotencyKey: d.idempotencyKey } }))
}

async function testWriteFenceRunsImmediatelyBeforeEveryHostWriteOnly() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(api.calls) })
  const writes = api.calls.filter(([op]) => op === 'createRecord' || op === 'patchRecord')
  const fences = api.calls.filter(([op]) => op === 'fence')
  assert.ok(writes.length >= 2, 'calibration: the plan writes')
  assert.equal(fences.length, writes.length, 'W2: one fence per host write, none for SKIP / MANUAL_CONFIRM')
  // Round 6 (N6): the guard's host-write bracket opens between the fence and the host call (W10 pins the
  // bracket itself); it is the guard's own bookkeeping, so for THIS order check it is transparent.
  const ordered = api.calls.filter(([op]) => op !== 'hostWrite')
  ordered.forEach(([op], i) => {
    if (op === 'createRecord' || op === 'patchRecord') assert.equal(ordered[i - 1][0], 'fence', `W2: ${op} at ${i} is immediately preceded by the fence`)
    if (op === 'fence') {
      assert.ok(['createRecord', 'patchRecord'].includes(ordered[i + 1][0]), 'W2: nothing between the fence and the write')
      assert.equal(ordered[i + 1][0], ordered[i][1].operation, 'W2: the fence names the write it precedes')
    }
  })
  const skippedOrHeld = plan.decisions.filter((d) => d.decision === DECISIONS.SKIP || d.decision === DECISIONS.MANUAL_CONFIRM).length
  assert.ok(skippedOrHeld > 0, 'calibration: the plan has rows that write nothing')
  assert.equal(result.status === 'aborted', false)
}

async function testWriteFenceThrowStopsTheLoopBeforeTheNextWrite() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const writingIndexes = plan.decisions
    .map((d, i) => [d.decision, i])
    .filter(([d]) => d === DECISIONS.ADD || d === DECISIONS.UPDATE || d === DECISIONS.INACTIVE)
    .map(([, i]) => i)
  assert.ok(writingIndexes.length >= 2, 'calibration')
  const error = fenceError()
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(api.calls, { throwAt: 2, error }) })
  const abortedAt = writingIndexes[1]
  assert.equal(result.status, 'aborted', 'W3')
  assert.equal(result.abort.index, abortedAt)
  assert.equal(result.abort.code, 'STOCK_PREP_PROJECT_WRITE_LEASE_LOST')
  assert.equal(result.abort.error, error)
  assert.equal(result.results.length, abortedAt, 'W3: results end before the stopped decision')
  const writes = api.calls.filter(([op]) => op === 'createRecord' || op === 'patchRecord')
  assert.equal(writes.length, 1, 'W3: exactly the one write before the stop; none at or after it')
  assert.equal(result.written, 1)
  assert.equal(result.counts.failed, 0, 'W3: the stop is not a failed row')
  assert.deepEqual(result.errors, [])
  assert.equal(summarizeApplyResultForEvidence(result).status, 'aborted')
}

async function testOrdinaryRowErrorsStillContinueUnderAFence() {
  const plan = buildPlan()
  const failing = createFailingCreateRecordsApi({ error: Object.assign(new Error('invalid select option'), { code: 'VALIDATION_ERROR' }) })
  const fenceCalls = []
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(failing.recordsApi).api, writeFence: recordingFence(fenceCalls) })
  assert.notEqual(result.status, 'aborted', 'W4: a row error is not a fenced stop')
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'abort'), false)
  assert.equal(result.results.length, plan.decisions.length, 'W4: every decision was still attempted')
  assert.ok(result.counts.failed > 0)
}

// ── Codex review P1-a: HOST fenced writes (W5–W9) ────────────────────────────────────────────────────

function writesOf(calls) {
  return calls.filter(([op]) => op === 'createRecord' || op === 'patchRecord')
}

async function testW5EveryHostWriteCarriesTheGuardsHostFence() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const capable = fenceCapable(api.recordsApi)
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: capable.api, writeFence: recordingFence(api.calls) })
  const writes = writesOf(api.calls)
  assert.ok(writes.length >= 2, 'calibration: the plan writes')
  assert.equal(capable.seen.length, writes.length, 'W5: every create / patch carried a host fence')
  for (const [method, fence] of capable.seen) {
    assert.ok(['createRecord', 'patchRecord'].includes(method))
    assert.deepEqual(fence, { ...SYN_HOST_FENCE }, 'W5: the fence is the guard\'s lease + generation, exactly')
  }
  assert.deepEqual(api.calls[api.calls.length - 1], ['reassert'], 'W5: the run ends with ONE final re-assert after the last write')
  assert.equal(api.calls.filter(([op]) => op === 'reassert').length, 1)
  assert.notEqual(result.status, 'aborted')
  // No fence -> no host fence either (the unfenced write is unchanged).
  const bare = createRecordsApi({ existing: seededRowsFor(plan) })
  const bareCapable = fenceCapable(bare.recordsApi)
  await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: bareCapable.api })
  assert.equal(bareCapable.seen.length, 0, 'W5: an unfenced run sends no fence')
}

async function testW6AHostRefusalStopsTheRunAtThatDecision() {
  const plan = buildPlan()
  const writingIndexes = plan.decisions
    .map((d, i) => [d.decision, i])
    .filter(([d]) => d === DECISIONS.ADD || d === DECISIONS.UPDATE || d === DECISIONS.INACTIVE)
    .map(([, i]) => i)
  assert.ok(writingIndexes.length >= 2, 'calibration')
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const capable = fenceCapable(api.recordsApi, { refuseAt: 2 })
  const refusal = fenceError('STOCK_PREP_PROJECT_WRITE_LEASE_LOST')
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: capable.api, writeFence: recordingFence(api.calls, { refusal }) })
  assert.equal(result.status, 'aborted', 'W6: a host fence refusal is a fenced stop, not a failed row')
  assert.equal(result.abort.index, writingIndexes[1], 'W6: stopped AT the refused decision')
  assert.equal(result.abort.error, refusal, 'W6: the guard\'s translation of the host refusal is the stop')
  assert.deepEqual(api.calls.filter(([op]) => op === 'hostFenceRefused'), [['hostFenceRefused', 'PLUGIN_WRITE_FENCE_REJECTED']])
  assert.equal(writesOf(api.calls).length, 1, 'W6: the refused write never reached the records fake; nothing after it ran')
  assert.equal(result.written, 1)
  assert.equal(result.counts.failed, 0)
  assert.equal(api.calls.filter(([op]) => op === 'reassert').length, 0, 'W6: no final re-assert after a stop')
  // A host error that is NOT a fence answer stays an ordinary row failure (W4 semantics).
  const other = createRecordsApi({ existing: seededRowsFor(plan) })
  const otherCapable = fenceCapable(other.recordsApi, { refuseAt: 1, refusalCode: 'VALIDATION_ERROR' })
  const otherResult = await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: otherCapable.api, writeFence: recordingFence(other.calls) })
  assert.notEqual(otherResult.status, 'aborted')
  assert.ok(otherResult.counts.failed >= 1)
  assert.equal(other.calls.filter(([op]) => op === 'hostFenceRefused').length, 0)
}

async function testW7AHostWithoutFenceSupportFailsClosedBeforeAnyIo() {
  const plan = buildPlan()
  // (a) the records surface does not declare supportsWriteFence
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  await assert.rejects(
    applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: api.recordsApi, writeFence: recordingFence(api.calls) }),
    (error) => error.status === 501 && error.code === 'STOCK_PREP_PROJECT_WRITE_LOCK_UNAVAILABLE' && error.details.reason === 'host_fence_unsupported',
  )
  assert.deepEqual(api.calls, [], 'W7: not one records call, not one fence call')
  // (b) the guard cannot supply the host fence
  const api2 = createRecordsApi({ existing: seededRowsFor(plan) })
  const legacyGuard = { async beforeWrite(meta) { api2.calls.push(['fence', meta]) } }
  await assert.rejects(
    applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api2.recordsApi).api, writeFence: legacyGuard }),
    (error) => error.status === 501 && error.details.reason === 'host_fence_unsupported',
  )
  assert.deepEqual(api2.calls, [])
  assert.equal(typeof __writerExports.assertHostFencedWriteSupported, 'function')
  assert.doesNotThrow(() => __writerExports.assertHostFencedWriteSupported(api.recordsApi, null), 'W7: no fence -> nothing required')
  // (c) review round 6 (N6): a guard without the host-write bracket is the pre-round-6 shape — refused the
  // same way, before any IO (its heartbeat could queue behind the holder's own write).
  const api3 = createRecordsApi({ existing: seededRowsFor(plan) })
  await assert.rejects(
    applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api3.recordsApi).api, writeFence: recordingFence(api3.calls, { withHostWrite: false }) }),
    (error) => error.status === 501 && error.details.reason === 'host_fence_unsupported',
  )
  assert.deepEqual(api3.calls, [], 'W7c: refused before any IO')
}

// Review round 6 (N6): EVERY fenced host write runs inside the guard's host-write bracket — the guard
// skips its heartbeat while the host's transaction holds the lease row FOR SHARE. Order in one log:
// fence (pre-write CAS) -> hostWrite enter -> the host call -> hostWrite exit; never a host call outside.
async function testW10EveryFencedHostWriteRunsInsideTheGuardsHostWriteBracket() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(api.calls) })
  assert.notEqual(result.status, 'aborted')
  const writes = writesOf(api.calls)
  assert.ok(writes.length >= 2, 'calibration: the plan writes')
  let depth = 0
  let bracketed = 0
  let enters = 0
  for (const [op, arg] of api.calls) {
    if (op === 'hostWrite' && arg === 'enter') { depth += 1; enters += 1; assert.equal(depth, 1, 'W10: brackets never nest') ; continue }
    if (op === 'hostWrite' && arg === 'exit') { depth -= 1; continue }
    if (op === 'createRecord' || op === 'patchRecord') {
      assert.equal(depth, 1, `W10: ${op} ran OUTSIDE the host-write bracket`)
      bracketed += 1
    }
    if (op === 'fence') assert.equal(depth, 0, 'W10: the pre-write CAS runs before the bracket opens, never inside it')
  }
  assert.equal(depth, 0, 'W10: every bracket closed')
  assert.equal(bracketed, writes.length, 'W10: every host write was bracketed')
  assert.equal(enters, writes.length, 'W10: one bracket per host write (reads are not bracketed)')
  // A refused host write still closes its bracket (the finally), then the guard's translation stops the run.
  const api2 = createRecordsApi({ existing: seededRowsFor(plan) })
  const refusing = fenceCapable(api2.recordsApi, { refuseAt: 1 })
  const stopped = await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: refusing.api, writeFence: recordingFence(api2.calls) })
  assert.equal(stopped.status, 'aborted')
  const opens = api2.calls.filter(([op, arg]) => op === 'hostWrite' && arg === 'enter').length
  const closes = api2.calls.filter(([op, arg]) => op === 'hostWrite' && arg === 'exit').length
  assert.equal(opens, 1)
  assert.equal(closes, 1, 'W10: the bracket is closed on a refusal too')
  // An unfenced run never touches a bracket.
  const api3 = createRecordsApi({ existing: seededRowsFor(plan) })
  await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api3.recordsApi).api })
  assert.equal(api3.calls.filter(([op]) => op === 'hostWrite').length, 0)
}

async function testW8ProductionCallersRequireAFence() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  await assert.rejects(
    applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFenceRequired: true }),
    (error) => error.status === 501 && error.details.reason === 'write_fence_required',
  )
  assert.deepEqual(api.calls, [], 'W8: refused before any IO')
}

// PR-0 (batch-refresh phase 2 step 4, design §7.2 (a)): a plan the planner suspended as a whole is refused by the
// writer itself, before any IO and whatever the caller did — fenced or not. Only the literal `true` suspends; a plan
// without the key (every plan today) is byte-identical to before.
async function testW8bTheWriterRefusesASuspendedPlanWithZeroIo() {
  const plan = { ...buildPlan(), suspended: true }
  for (const fenced of [false, true]) {
    const api = createRecordsApi({ existing: seededRowsFor(plan) })
    const fence = recordingFence(api.calls)
    await assert.rejects(
      applyStockPreparationPlan({
        permission: 'write',
        plan,
        target: target(),
        recordsApi: fenced ? fenceCapable(api.recordsApi).api : api.recordsApi,
        ...(fenced ? { writeFence: fence, writeFenceRequired: true } : {}),
      }),
      (error) => error instanceof StockPreparationApplyWriterError && error.details.code === 'plan_suspended' && error.details.field === 'plan.suspended',
    )
    assert.deepEqual(api.calls, [], `W8b (fenced=${fenced}): refused before any records IO and before any fence CAS`)
  }
  // Not a verdict: a truthy non-boolean is not what the planner emits, and an unset key runs as before
  // (this fixture holds a manual_confirm, so the run is `partial` — what matters is that it WROTE).
  for (const notSuspended of [undefined, false, 'true', 1, {}]) {
    const api = createRecordsApi({ existing: seededRowsFor(plan) })
    const result = await applyStockPreparationPlan({ permission: 'write', plan: { ...buildPlan(), ...(notSuspended === undefined ? {} : { suspended: notSuspended }) }, target: target(), recordsApi: api.recordsApi })
    assert.equal(result.abort, undefined, `W8b: suspended=${JSON.stringify(notSuspended)} is not a suspension`)
    assert.ok(writesOf(api.calls).length >= 2, `W8b: suspended=${JSON.stringify(notSuspended)} still writes`)
  }
}

async function testW9TheFinalReassertTurnsALateLossIntoAStop() {
  const plan = buildPlan()
  const api = createRecordsApi({ existing: seededRowsFor(plan) })
  const lost = fenceError('STOCK_PREP_PROJECT_WRITE_LEASE_LOST')
  const result = await applyStockPreparationPlan({ permission: 'write', plan, target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(api.calls, { reassertError: lost }) })
  assert.equal(result.status, 'aborted', 'W9: a loss after the last write is NOT "succeeded"')
  assert.equal(result.abort.index, plan.decisions.length, 'W9: the stop sits after the last decision')
  assert.equal(result.abort.error, lost)
  assert.equal(result.results.length, plan.decisions.length, 'W9: every decision ran')
  assert.ok(result.written >= 2, 'W9: the writes are reported (partial), not hidden')
  // A non-fence failure of the re-assert is not swallowed.
  const api2 = createRecordsApi({ existing: seededRowsFor(plan) })
  const boom = new Error('not a fence error')
  await assert.rejects(
    applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api2.recordsApi).api, writeFence: recordingFence(api2.calls, { reassertError: boom }) }),
    (error) => error === boom,
  )
}

// Batch-refresh step 6a-1 (S6-1, R-91) — XS-04: the writer marks `writerPhase === 'pre_io'` (with its reason) at EXACTLY
// the four refusals of WRITER_PRE_IO_REASONS, and on nothing a run stops or throws after its first IO: a fenced stop and
// a version-fence stop are returned aborts whose error carries no marker; `metadata_scope_incomplete` (after the loop)
// and the top-level unmarked refusals (a suspended plan) carry none either. The store self-verifies ONLY on the marker.
async function testXS04ThePreIoMarkerSitsOnExactlyTheFourPreIoRefusals() {
  assert.deepEqual(__writerExports.WRITER_PRE_IO_REASONS, ['pull_batch_stamp_admission', 'write_fence_required', 'governance_tripwire', 'host_fence_unsupported'])
  assert.ok(Object.isFrozen(__writerExports.WRITER_PRE_IO_REASONS))
  const marked = async (input, reason) => {
    const calls = []
    const api = createRecordsApi({ existing: seededRowsFor(buildPlan()) })
    let caught = null
    try {
      await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(calls), ...input(api) })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, `${reason}: refused`)
    assert.equal(caught.writerPhase, 'pre_io', `${reason}: marked`)
    assert.equal(caught.writerPreIoReason, reason)
    assert.deepEqual(api.calls, [], `${reason}: no records IO`)
    assert.deepEqual(calls, [], `${reason}: no fence IO`)
    return caught
  }
  // (1) 批次标识's stamp admission (the writer's one copy, R-65): a malformed stamp is 500 STAMP_INVALID before the fence check.
  const stamp = await marked(() => ({ pullBatchStamp: { fieldIds: {} } }), 'pull_batch_stamp_admission')
  assert.equal(stamp.status, 500)
  // (2) the fence required but absent.
  await marked(() => ({ writeFence: undefined, writeFenceRequired: true }), 'write_fence_required')
  // (3) the governance tripwire (its verdict absent).
  const tripwire = await marked(() => ({ writeFenceRequired: true, governance: undefined }), 'governance_tripwire')
  assert.equal(tripwire.details.reason, 'governance_absent')
  // (4) the host cannot honour the fence.
  await marked((api) => ({ recordsApi: api.recordsApi }), 'host_fence_unsupported')
  // NOT marked: a fenced stop at the first write (returned abort), a host refusal (returned abort), the post-loop scope
  // check, and the top-level suspended-plan refusal (deliberately unmarked: fail safe).
  {
    const calls = []
    const api = createRecordsApi({ existing: seededRowsFor(buildPlan()) })
    const result = await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api.recordsApi).api, writeFence: recordingFence(calls, { throwAt: 1, error: fenceError() }) })
    assert.equal(result.status, 'aborted')
    assert.equal(result.abort.error.writerPhase, undefined, 'a fenced stop is never pre_io')
  }
  {
    const calls = []
    const api = createRecordsApi({ existing: seededRowsFor(buildPlan()) })
    const result = await applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: fenceCapable(api.recordsApi, { refuseAt: 1 }).api, writeFence: recordingFence(calls) })
    assert.equal(result.status, 'aborted')
    assert.equal(result.abort.error.writerPhase, undefined, 'a host refusal is never pre_io')
  }
  {
    const base = createRecordsApi()
    const skipping = { queryRecords: (input) => base.recordsApi.queryRecords(input), createRecord: (input) => base.recordsApi.createRecord(input), patchRecord: (input) => base.recordsApi.patchRecord(input), async withMetadataCache() {} }
    await assert.rejects(applyStockPreparationPlan({ permission: 'write', plan: buildPlan(), target: target(), recordsApi: skipping }), (error) => error.details.code === 'metadata_scope_incomplete' && error.writerPhase === undefined)
  }
  await assert.rejects(applyStockPreparationPlan({ permission: 'write', plan: { ...buildPlan(), suspended: true }, target: target(), recordsApi: createRecordsApi().recordsApi }), (error) => error.details.code === 'plan_suspended' && error.writerPhase === undefined)
  // The marker helper refuses a reason outside the closed list (a typo can never mint a new self-verifying site).
  assert.throws(() => __writerExports.__internals.markWriterPreIo(new Error('x'), 'decision_stop'), /not a writer pre-IO reason/)
  // Source pin: every marking call sits in applyStockPreparationPlan BEFORE its decision loop.
  const fs = require('node:fs')
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stock-preparation-apply-writer.cjs'), 'utf8').replace(/\r\n/g, '\n')
  const body = source.slice(source.indexOf('async function applyStockPreparationPlan('), source.indexOf('\nfunction admittedPullBatchStampOf('))
  const loopAt = body.indexOf('const runDecisions = async () =>')
  const sites = Array.from(body.matchAll(/(?:preIo|markWriterPreIo)\('?([a-z_]+)?/g)).map((match) => [match.index, match[0]])
  assert.equal(sites.length, 4, JSON.stringify(sites))
  assert.ok(sites.every(([at]) => at < loopAt), 'every marker sits before the loop')
  assert.equal((source.match(/markWriterPreIo\(/g) || []).length, 3, 'the helper definition, preIo\'s use and the one direct site only')
}

async function testFencedBatchCreates() {
  const decisions = Array.from({ length: 1003 }, (_, index) => addDecisionFor(`PART-P0-${index}`))
  const generationToken = SYN_HOST_FENCE.generationToken
  async function run(entries, { onBatch, existing, withStamp = false } = {}) {
    const { rows, calls, recordsApi } = createRecordsApi({ existing, batchCapable: true })
    const batches = []
    const writeFence = { ...recordingFence(calls), generationToken }
    const result = await applyStockPreparationPlan({
      permission: 'write', target: target(), plan: { decisions: entries },
      writeFenceRequired: true, writeFence, expectedRecords: new Map(),
      governance: { consulted: true, verdict: 'not_governed', generationToken },
      ...(withStamp ? {
        pullBatchStamp: {
          fieldIds: { pullBatch: 'fld_batch', firstPullBatch: 'fld_first' },
          firstPullBatchByKey: new Map(entries.map((entry) => [entry.idempotencyKey, null])),
          allocate: async () => {
            calls.push(['allocate'])
            return { batchId: 'p0', batchNo: 1, label: 'Batch 1 (2026-10-27)', joined: false }
          },
        },
      } : {}),
      recordsApi: {
        ...recordsApi, supportsWriteFence: true,
        async createStockPreparationRecords(input) {
          assert.equal(input.sheetId, target().sheetId)
          assert.deepEqual(input.writeFence, SYN_HOST_FENCE)
          assert.deepEqual(calls.at(-1), ['hostWrite', 'enter'])
          assert.equal(calls.at(-2)[0], 'fence')
          batches.push(input.rows.length)
          const insert = () => {
            const recordIds = input.rows.map((data) => {
              const id = `rec_${rows.length + 1}`
              rows.push({ id, sheetId: input.sheetId, version: 1, data })
              return id
            })
            return { status: 'created', recordIds }
          }
          return onBatch ? onBatch(batches.length, insert) : insert()
        },
      },
    })
    return { rows, calls, result, batches }
  }

  for (const length of [99, 100, 101, 1000, 1001]) {
    const test = await run(decisions.slice(0, length))
    assert.deepEqual(test.batches, Array(Math.floor(length / 100)).fill(100))
    assert.equal(test.calls.filter(([op]) => op === 'createRecord').length, length % 100)
    assert.equal(test.result.written, length)
  }
  const first = await run(decisions, { withStamp: true })
  assert.deepEqual(first.batches, [...Array(10).fill(100), 3])
  assert.equal(first.calls.filter(([op]) => op === 'queryRecords').length, 11)
  assert.equal(first.calls.filter(([op]) => op === 'fence').length, 11)
  assert.equal(first.calls.filter(([op]) => op === 'allocate').length, 1)
  assert.deepEqual(first.calls.at(-1), ['reassert'])
  assert.equal(first.result.pullBatch.stampedRowCount, 1003)
  assert.deepEqual(first.rows.map((row) => row.data), decisions.map(({ record }) => ({ ...record, fld_batch: 'Batch 1 (2026-10-27)', fld_first: 'Batch 1 (2026-10-27)' })))
  assert.deepEqual(first.result.results, decisions.map(({ idempotencyKey }, index) => ({
    index, decision: DECISIONS.ADD, idempotencyKey, status: 'created', recordId: first.rows[index].id,
  })))

  const refused = await run(decisions, { onBatch(n, insert) {
    if (n === 2) throw Object.assign(new Error('lost'), { code: 'PLUGIN_WRITE_FENCE_REJECTED' })
    return insert()
  } })
  assert.equal(refused.result.status, 'aborted')
  assert.equal(refused.result.abort.index, 100)
  assert.equal(refused.result.written, 100)
  assert.equal(refused.rows.length, 100)
  assert.deepEqual(refused.batches, [100, 100])
  const resumed = await run(decisions, { existing: refused.rows })
  assert.equal(resumed.rows.length, 1003)
  assert.equal(new Set(resumed.rows.map((row) => row.data.idempotencyKey)).size, 1003)
  assert.equal(resumed.result.counts.updated, 100)
  assert.equal(resumed.result.counts.created, 903)

  // Only the explicit pre-commit refusal permits per-row replay. Ambiguous COMMIT or a
  // malformed success leaves every attempted row failed, with no second INSERT.
  for (const badReply of [null, { status: 'created', recordIds: ['only-one'] }]) {
    const failed = await run(decisions.slice(0, 102), { onBatch(n, insert) {
      const answer = insert()
      if (n > 1) return answer
      if (badReply) return badReply
      throw new Error('secret-after-commit')
    } })
    assert.equal(failed.rows.length, 102)
    assert.equal(failed.result.counts.failed, 100)
    assert.equal(failed.result.written, 2)
    assert.equal(failed.result.results[100].index, 100)
    assert.ok(!JSON.stringify(failed.result.errors).includes('secret-after-commit'))
  }
  const rollback = await run(decisions.slice(0, 100), { onBatch: () => ({ status: 'rolled_back' }) })
  assert.deepEqual(rollback.batches, [100])
  assert.equal(rollback.calls.filter(([op]) => op === 'createRecord').length, 100)
  assert.equal(rollback.result.written, 100)

  const mixed = decisions.slice(0, 100)
  mixed[3] = mixed[1]
  mixed[4] = { ...mixed[4], record: { ...mixed[4].record, notes: 'human-only' } }
  const protectedRows = await run(mixed, { existing: [{ idempotencyKey: mixed[0].idempotencyKey, notes: 'kept' }] })
  assert.deepEqual(protectedRows.batches, [])
  assert.equal(protectedRows.rows[0].data.notes, 'kept')
  assert.deepEqual(protectedRows.result.counts, { created: 97, updated: 2, inactive: 0, failed: 1, held: 0, skipped: 0 })
  const invalid = decisions.slice(0, 100)
  invalid[1] = { ...invalid[1], record: { ...invalid[1].record, notes: 'forbidden' } }
  const refusedHuman = await run(invalid)
  assert.deepEqual(refusedHuman.batches, [])
  assert.equal(refusedHuman.result.counts.failed, 1)
  assert.equal(refusedHuman.result.counts.created, 99)
  const disabled = await withBatchKeyLookupEnv('off', () => run(decisions.slice(0, 100)))
  assert.deepEqual(disabled.batches, [])
  assert.equal(disabled.result.counts.created, 100)
}

async function main() {
  await withBatchKeyLookupEnv(undefined, testFencedBatchCreates)
  await testXS04ThePreIoMarkerSitsOnExactlyTheFourPreIoRefusals()
  await testW5EveryHostWriteCarriesTheGuardsHostFence()
  await testW6AHostRefusalStopsTheRunAtThatDecision()
  await testW7AHostWithoutFenceSupportFailsClosedBeforeAnyIo()
  await testW8ProductionCallersRequireAFence()
  await testW8bTheWriterRefusesASuspendedPlanWithZeroIo()
  await testW9TheFinalReassertTurnsALateLossIntoAStop()
  await testW10EveryFencedHostWriteRunsInsideTheGuardsHostWriteBracket()
  await testWriteFenceAbsentOrPassingIsByteIdentical()
  await testWriteFenceRunsImmediatelyBeforeEveryHostWriteOnly()
  await testWriteFenceThrowStopsTheLoopBeforeTheNextWrite()
  await testOrdinaryRowErrorsStillContinueUnderAFence()
  await testApplyCleanDecisionsAndHoldManualConfirm()
  await testRerunIsIdempotentForAddDecision()
  await testUpdateAndInactiveNeverCreateMissingTargets()
  await testPermissionAndHumanFieldGuards()
  await testPlainCreateErrorsBecomeTypedValuesFreeDiagnostics()
  await testPlainQueryErrorsBecomeTypedValuesFreeDiagnostics()
  await testPlmStringFieldsAreNormalizedBeforeCreate()
  await testTemplateTypeMismatchIsValuesFreeAndLogical()
  await testFieldIdMapAndDuplicateTargetKey()
  await testMetadataCacheScopeIsOpenedOncePerApplyRun()
  await testMetadataCacheScopeKeepsPerRowFailureSemantics()
  await testMetadataCacheScopeThatSkipsTheOperationFailsLoudly()
  await testBatchKeyLookupIssuesOneQueryPerChunk()
  await testSecondDecisionWithSameKeyInOneChunkUpdatesInsteadOfCreating()
  await testDuplicateTargetKeyStillRefusesUnderBatchLookup()
  await testBatchAtTheUpperBoundFallsBackToPerRowLookup()
  await testFallbackPathsMatchTheBatchPathExactly()
  await testUnattributableBatchRowsFallBackToPerRowLookup()
  await testNonStringKeyValuesFallBackInsteadOfBeingMisattributed()
  await testWriteThatLandedBeforeThrowingLeavesNoStaleIndexEntry()
  await testCreateWithoutARowIdSendsTheNextLookupBackToTheDatabase()
  await testOversizedChunkFallsBackToPerRowLookup()
  testKillSwitchAcceptsTheSpellingsOperatorsType()
  testInternals()

  console.log('stock-preparation-apply-writer.test.cjs OK')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-apply-writer.test.cjs', main)
