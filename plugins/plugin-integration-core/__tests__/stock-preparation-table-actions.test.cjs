'use strict'

// #2253 C5-1 tests: backend parameterized stock-preparation action contract.
// Locks server-side dry-run token binding, recompute-before-apply, target-scoped
// records API, and values-free evidence. No UI, no external DB write, no K3.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createBridgeAgentReadonlyAdapter } = require('../lib/adapters/bridge-agent-readonly-adapter.cjs')
const { createDataSourceSqlReadonlySourceAdapter } = require('../lib/adapters/data-source-sql-readonly-source-adapter.cjs')
const { buildStockPreparationFillViewDescriptor } = require('../lib/stock-preparation-target-provisioning.cjs')
const { withoutReadPhaseClock } = require('./support/dry-run-read-phase-clock.cjs')

const {
  PLM_STOCK_PREPARATION_ACTION_ID,
  StockPreparationTableActionError,
  applyStockPreparationAction: rawApplyStockPreparationAction,
  stockPreparationSourceContentDigest,
  assertStockPrepApplySandboxAllowed,
  resolveStockPrepApplySandboxPolicy,
  createStockPreparationTableActionRegistry,
  dryRunStockPreparationAction: rawDryRunStockPreparationAction,
  largeBomBackgroundExpansionCaps,
  normalizeStockPreparationActionConfig,
  createTargetScopedRecordsApi,
  __internals: tableActionInternals,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-table-actions.cjs'))
// Batch-refresh phase 0 step 1: apply requires the project write guard (the route holds the lease) and an
// applicable dry-run binds its token to the plan generation. This suite predates that, so it calls the lib
// through the REAL lock module (in memory, support/stock-preparation-project-write-lock-kit.cjs) exactly the way
// the routes do: the dry-run with the generation binder, the apply inside the lease with the guard.
const projectWriteLockHarness = require(path.join(__dirname, 'support', 'stock-preparation-project-write-lock-kit.cjs')).createLibWriteLockHarness()
const applyStockPreparationAction = projectWriteLockHarness.wrapApply(rawApplyStockPreparationAction)
const dryRunStockPreparationAction = projectWriteLockHarness.wrapDryRun(rawDryRunStockPreparationAction)
const largeBomJobs = require('../lib/stock-preparation-large-bom-jobs.cjs')

// A hand-forged token must also carry a CURRENT plan-generation binding (bumped the way an applicable
// preview would) to get past the binding check — so the forgery tests below still prove what they always
// proved: the RECOMPUTE refuses, whatever the token says.
async function currentWriteBindingFor(action, parameters) {
  const generation = await projectWriteLockHarness.lock.bumpGeneration(projectWriteLockHarness.scopeOf({ action, parameters }), { reason: 'small_preview' })
  return { writeScope: generation.scopeKey, writeGeneration: generation.generation, writeGenerationToken: generation.generationToken }
}
const {
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-templates.cjs'))
const {
  PLM_STOCK_PREPARATION_BOM_READ_PLAN,
  ROW_ERROR_LIMIT_CEILING,
  expandPlmProjectBom,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-bom-expansion.cjs'))
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const { projectReceivedSnapshot } = require('../lib/stock-preparation-snapshot-reads.cjs')
const {
  DECISIONS,
  __internals: plannerInternals,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-planner.cjs'))
const {
  saveTableScopeConflictPolicies,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-policies.cjs'))
const {
  normalizeExtFieldMapping,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-ext-field-mapping.cjs'))
const {
  FACTORY_A_REHEARSAL_PACK,
} = require(path.join(__dirname, '..', 'lib', 'customer-packs', 'factory-a.rehearsal.cjs'))
const {
  PROD_CANONICAL_OBJECT_ID,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-production-policy.cjs'))

// Read off the REAL committed pack rather than a hand-typed stand-in, so the ext_ write-口 scope
// assertions below cannot quietly disagree with the pack about which ids it declares.
const PACK_EXTENSION_FIELD_IDS = FACTORY_A_REHEARSAL_PACK.extensionFields.map((field) => field.id)
const UNDECLARED_EXT_FIELD_ID = 'ext_notInAnyPackWhatsoever'

const PHYSICAL_FIELD_ID_MAP = Object.fromEntries(
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => [field.id, `fld_${field.id}`]),
)

// FOS-4b-3 P0 sandbox gate: apply-logic tests run against the test target objectId 'stockPreparationMain',
// so they must pass an explicit sandbox policy enabling it. (Gate negative controls are tested directly via
// assertStockPrepApplySandboxAllowed below.)
const SANDBOX_POLICY = { enabled: true, allowedTargetObjectIds: ['stockPreparationMain'] }

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.get(key) || null
    },
    async set(key, value) {
      map.set(key, clone(value))
    },
    async delete(key) {
      map.delete(key)
    },
    // Atomic claim, like the host's DELETE ... RETURNING: read and remove in one synchronous step.
    async consume(key) {
      if (!map.has(key)) return null
      const value = map.get(key)
      map.delete(key)
      return value === undefined ? null : JSON.parse(JSON.stringify(value))
    },
  }
}

function baseAction(overrides = {}) {
  return {
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    source: {
      externalSystemId: 'plm_source_1',
      kind: 'data-source:sql-readonly',
    },
    target: {
      sheetId: 'sheet_stock',
      objectId: 'stockPreparationMain',
    },
    ...overrides,
  }
}

function basePlmData(overrides = {}) {
  return {
    DN_PDM_PathExAttrInfo: [{ FileCode: 'P-001', Parent_OBJ_ID: 'PATH-1' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-1' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER-1', path_id: 'PATH-1' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2' }],
    DN_PDM_PartLibraryInfo: [{ OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' }],
    DN_PDM_BomHeadInfo: [],
    DN_PDM_BomDetailsInfo: [],
    ...overrides,
  }
}

function childBomPlmData(overrides = {}) {
  return basePlmData({
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'B-001', IdentityName: 'Bolt', Material: 'Iron', SysVer: 'V1' },
    ],
    DN_PDM_BomHeadInfo: [{ part_id: 'PART-A', bom_id: 'BOM-A', SysVer: 'V1', bom_able: true }],
    DN_PDM_BomDetailsInfo: [{ bom_pid: 'BOM-A', part_id: 'PART-B', Bom_ExAttr1: '3' }],
    ...overrides,
  })
}

function duplicateRootPlmData(overrides = {}) {
  return basePlmData({
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2', sort_id: '10' },
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '3', sort_id: '20' },
    ],
    ...overrides,
  })
}

function rootPartFingerprint(projectNo = 'P-001', componentSourceId = 'PART-A') {
  return plannerInternals.stableFingerprint(JSON.stringify({
    projectNo,
    componentSourceId,
    parentSourceId: null,
    path: [componentSourceId],
  }))
}

function createSourceAdapter(data = basePlmData()) {
  const calls = []
  return {
    calls,
    adapter: {
      async read(input = {}) {
        calls.push(clone(input))
        assert.ok(input.object, 'source read has object')
        assert.ok(input.filters && Object.keys(input.filters).length > 0, 'source read has equality filters')
        const rows = Array.isArray(data[input.object]) ? data[input.object] : []
        const matches = rows.filter((row) =>
          Object.entries(input.filters || {}).every(([field, expected]) => row[field] === expected),
        )
        const offset = input.cursor ? Number(input.cursor) : 0
        const limit = input.limit || 1000
        const records = matches.slice(offset, offset + limit).map(clone)
        return {
          records,
          done: offset + records.length >= matches.length,
          nextCursor: offset + records.length < matches.length ? String(offset + records.length) : null,
          metadata: { limit, hasMore: offset + records.length < matches.length },
        }
      },
    },
  }
}

function createRecordsApi({ existing = [], failCreateWith = null } = {}) {
  const rows = existing.map((entry, index) => ({
    id: entry.id || `rec_${index + 1}`,
    sheetId: entry.sheetId || 'sheet_stock',
    version: entry.version || 1,
    data: { ...(entry.data || entry) },
  }))
  const calls = []
  return {
    rows,
    calls,
    recordsApi: {
      async queryRecords(input = {}) {
        calls.push(['queryRecords', clone(input)])
        return rows
          .filter((record) => record.sheetId === input.sheetId)
          .filter((record) => Object.entries(input.filters || {}).every(([field, value]) => record.data[field] === value))
          .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
          .map(clone)
      },
      async createRecord(input = {}) {
        calls.push(['createRecord', clone(input)])
        if (failCreateWith) throw failCreateWith
        const record = {
          id: `rec_${rows.length + 1}`,
          sheetId: input.sheetId,
          version: 1,
          data: { ...(input.data || {}) },
        }
        rows.push(record)
        return clone(record)
      },
      async patchRecord(input = {}) {
        calls.push(['patchRecord', clone(input)])
        const record = rows.find((row) => row.sheetId === input.sheetId && row.id === input.recordId)
        if (!record) throw new Error(`record not found: ${input.recordId}`)
        if (input.expectedVersion !== undefined && record.version !== input.expectedVersion) {
          throw Object.assign(new Error('record version moved'), { code: 'VERSION_CONFLICT' })
        }
        record.version += 1
        record.data = { ...record.data, ...(input.changes || {}) }
        return clone(record)
      },
      async replaceStockPreparationRecord({ sheetId, predecessorId, expectedVersion, predecessorChanges, data }) {
        const predecessor = rows.find((row) => row.sheetId === sheetId && row.id === predecessorId)
        const before = clone(predecessor)
        await this.patchRecord({ sheetId, recordId: predecessorId, changes: predecessorChanges, expectedVersion })
        try {
          return await this.createRecord({ sheetId, data })
        } catch (error) {
          Object.assign(predecessor, before)
          throw error
        }
      },
    },
  }
}

async function testRegistryListsConfiguredMetadataWithoutTargetSecrets() {
  const registry = createStockPreparationTableActionRegistry({
    actions: [baseAction({
      label: 'sheet_stock private action label',
      template: {
        ...STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
        label: 'sheet_stock private target label',
      },
    })],
  })
  const actions = await registry.listTableActions()
  assert.equal(actions.length, 1)
  assert.equal(actions[0].actionId, PLM_STOCK_PREPARATION_ACTION_ID)
  assert.equal(actions[0].configured, true)
  assert.equal(actions[0].label, 'Apply to target table')
  assert.equal(actions[0].display.genericActionKind, 'apply_to_target_table')
  assert.equal(actions[0].display.commandLabel, 'Apply to target table')
  assert.equal(actions[0].display.commandLabelZh, 'Apply 到目标表')
  assert.equal(actions[0].display.targetLabel, 'configured target table')
  assert.equal(actions[0].display.targetLabelZh, '已配置目标表')
  assert.equal(actions[0].display.presetLabel, 'PLM stock-preparation preset')
  assert.equal(actions[0].display.policyLabel, 'fresh dry-run token + server recompute')
  assert.deepEqual(actions[0].parameters.map((param) => param.id), ['projectNo'])
  assert.equal(actions[0].parameters[0].binding, undefined, 'public parameter metadata hides source binding details')
  const text = JSON.stringify(actions)
  assert.equal(text.includes('sheet_stock'), false, 'public action metadata does not expose target sheetId')
  assert.equal(text.includes('plm_source_1'), false, 'public action metadata does not expose source binding')

  const unconfigured = createStockPreparationTableActionRegistry()
  assert.equal((await unconfigured.listTableActions())[0].configured, false)
  await assert.rejects(
    () => unconfigured.getTableAction({ actionId: PLM_STOCK_PREPARATION_ACTION_ID }),
    /not configured/,
  )
}

async function testDryRunRequiresAllowlistedParametersAndStoresToken() {
  const source = createSourceAdapter()
  const records = createRecordsApi()
  const storage = createMemoryStorage()

  await assert.rejects(
    () => dryRunStockPreparationAction({
      action: baseAction(),
      parameters: { projectNo: 'P-001', sheetId: 'evil' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
    }),
    /unsupported parameter: sheetId/,
    'operator cannot add extra parameters',
  )

  const dryRun = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: ' P-001 ' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'ready')
  assert.equal(typeof dryRun.dryRunToken, 'string')
  assert.equal(dryRun.counts.add, 1)
  assert.equal(records.calls[0][1].sheetId, 'sheet_stock', 'existing-row read is scoped to configured target sheet')
  assert.deepEqual(records.calls[0][1].filters, { projectNo: 'P-001' }, 'existing-row read filters to one project')
  assert.equal(JSON.stringify(dryRun.evidence).includes('P-001'), false, 'evidence hides project value')
  assert.equal(JSON.stringify(dryRun.evidence).includes('Assembly'), false, 'evidence hides component name')
}

async function testDryRunUsesPhysicalTargetFieldMapForExistingRowFilter() {
  const source = createSourceAdapter()
  const records = createRecordsApi()
  const storage = createMemoryStorage()

  const dryRun = await dryRunStockPreparationAction({
    action: baseAction({
      target: {
        sheetId: 'sheet_stock',
        objectId: 'stockPreparationMain',
        fieldIdMap: PHYSICAL_FIELD_ID_MAP,
      },
    }),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'ready')
  assert.deepEqual(
    records.calls[0][1].filters,
    { fld_projectNo: 'P-001' },
    'canonical target bindings with physical ids filter existing rows by the physical project field',
  )
  assert.equal(JSON.stringify(dryRun.evidence).includes('P-001'), false, 'field-map dry-run evidence hides project value')
}

async function testBridgePageMustBeCompleteBeforePreviewAndApply() {
  const kind = 'bridge:legacy-sql-readonly'
  const data = childBomPlmData()
  for (let i = 2; i <= 21; i++) {
    const id = `C${i}`
    data.DN_PDM_PartLibraryInfo.push({ OBJ_ID: id, IdentityNo: id, SysVer: 'V1' })
    data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-A', part_id: id, Bom_ExAttr1: 1 })
  }
  const source = createSourceAdapter(data).adapter
  const detailOffsets = []
  const sql = createDataSourceSqlReadonlySourceAdapter({
    system: { kind: 'data-source:sql-readonly', config: { dataSourceId: 'synthetic' } },
    context: { api: { dataSources: {
      test: assert.fail, getSchema: assert.fail, getTableInfo: assert.fail,
      async select(_id, object, { where, limit, offset }) {
        if (object === 'DN_PDM_BomDetailsInfo') detailOffsets.push(offset)
        const page = await source.read({ object, filters: where, limit, cursor: offset })
        return { data: page.records }
      },
    } } },
  })
  function bridge(legacy) {
    return createBridgeAgentReadonlyAdapter({
      system: { id: 'bridge_source', kind },
      fetchImpl: async (url, { body }) => {
        const { filters, limit } = JSON.parse(body)
        const { records, done } = await source.read({ object: new URL(url).pathname.split('/').pop(), filters, limit })
        const page = { records, limit, nextCursor: null, filtersApplied: true,
          ...(legacy ? { done: true } : { done, hasMore: !done }) }
        return { ok: true, text: async () => JSON.stringify(page) }
      },
    })
  }
  function fixture(sourceAdapter, readConcurrency = 4) {
    const target = createRecordsApi()
    const action = baseAction({ readConcurrency })
    if (sourceAdapter === sql) action.pageLimit = 21
    else action.source.kind = kind
    const input = {
      action, parameters: { projectNo: 'P-001' }, sourceAdapter,
      recordsApi: target.recordsApi, tokenStore: createMemoryStorage(), includeMissingComponents: true,
    }
    return {
      target,
      preview: () => dryRunStockPreparationAction(input),
      apply: (dryRunToken) => applyStockPreparationAction({ ...input, dryRunToken, sandboxPolicy: SANDBOX_POLICY, permission: 'write' }),
      tokens: input.tokenStore.map,
    }
  }
  const complete = fixture(sql)
  const preview = await complete.preview()
  assert.equal(preview.status, 'ready')
  assert.equal((await complete.apply(preview.dryRunToken)).status, 'succeeded')
  assert.equal(complete.target.rows.length, 22)
  assert.deepEqual(detailOffsets, [0, 21, 0, 21], 'SQL reads past an exact full page on both preview and apply')

  async function refused(legacy, width) {
    const pull = fixture(bridge(legacy), width)
    const result = await pull.preview()
    if (result.dryRunToken) await pull.apply(result.dryRunToken)
    assert.equal(pull.target.rows.length, 0, 'a capped answer must never reach the sheet')
    assert.equal(result.status, 'failed')
    assert.equal(result.largeBom, false)
    assert.equal(result.canApply, false)
    assert.equal(result.dryRunToken, null)
    assert.equal(result.counts.add, 0)
    assert.equal(pull.target.calls.length, 0, 'no planning against a truncated expansion')
    assert.equal(pull.tokens.size, 0)
    assert.deepEqual(result.evidence.expansion.errorTypes, ['read_page_incomplete'])
    assert.equal(/P-001|PART-A|BOM-A/.test(JSON.stringify(result)), false)
  }
  for (const width of [1, 4]) {
    await refused(true, width)
    await refused(false, width)
  }

  const extra = data.DN_PDM_BomDetailsInfo.pop()
  await refused(true, 4) // Even an exact 20 is ambiguous on the old agent.
  const exact = fixture(bridge(false))
  const ready = await exact.preview()
  assert.equal(ready.status, 'ready')
  assert.equal((await exact.apply(ready.dryRunToken)).status, 'succeeded')
  assert.equal(exact.target.rows.length, 21)

  // The source can grow between the preview and the in-lease recomputation.
  const changed = fixture(bridge(false))
  const token = (await changed.preview()).dryRunToken
  data.DN_PDM_BomDetailsInfo.push(extra)
  await assert.rejects(() => changed.apply(token), { status: 409, code: 'STOCK_PREP_READ_PAGE_INCOMPLETE', details: { partial: false } })
  assert.equal(changed.target.rows.length, 0)
  assert.equal(changed.tokens.size, 0)

  data.DN_PDM_OrderDetailInfo.unshift({ order_id: 'ORDER-1', part_id: 'UNRESOLVED', quantity: '1' })
  const mixed = await fixture(bridge(false)).preview()
  assert.deepEqual(mixed.evidence.expansion.errorTypes, ['missing_component', 'read_page_incomplete'])
  assert.equal(mixed.missingComponents, undefined, 'never offer a partial list of missing parts')
  assert.equal(JSON.stringify(mixed).includes('UNRESOLVED'), false)
}

async function testBridgeSourceKindRequiresExplicitMatchingReadPlanAndCanDryRun() {
  const source = createSourceAdapter()
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const action = normalizeStockPreparationActionConfig(baseAction({
    source: {
      externalSystemId: 'bridge_source_1',
      workspaceId: 'workspace_source',
      kind: 'bridge:legacy-sql-readonly',
    },
  }))

  assert.equal(action.source.kind, 'bridge:legacy-sql-readonly')
  assert.equal(action.source.workspaceId, 'workspace_source', 'source workspace binding is preserved for route lookup')
  assert.equal(action.source.readPlan.sourceKind, 'bridge:legacy-sql-readonly', 'omitted readPlan sourceKind inherits the explicit Bridge source kind')

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'ready')
  assert.equal(dryRun.counts.add, 1)
  assert.equal(source.calls.every((call) => call.filters && Object.keys(call.filters).length > 0), true, 'Bridge C5 dry-run still uses equality-filtered flat reads')

  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({
      source: {
        externalSystemId: 'bridge_source_1',
        kind: 'bridge:legacy-sql-readonly',
        readPlan: { ...action.source.readPlan, sourceKind: 'data-source:sql-readonly' },
      },
    })),
    /source\.readPlan\.sourceKind must match source\.kind/,
    'Bridge source cannot carry a data-source readPlan by accident',
  )
}

async function testTargetFieldMapIncompleteFailsBeforeReads() {
  const source = createSourceAdapter()
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const action = baseAction({
    target: {
      sheetId: 'sheet_stock',
      objectId: 'stockPreparationMain',
      fieldIdMap: {
        projectNo: 'fld_project_no',
        componentSourceId: 'fld_component_source_id',
      },
    },
  })

  function assertTargetSchemaIncomplete(error) {
    assert.equal(error.name, 'StockPreparationTableActionError')
    assert.equal(error.status, 422)
    assert.equal(error.code, 'TARGET_SCHEMA_INCOMPLETE')
    assert.equal(error.details.fieldMapMode, 'explicit')
    assert.equal(error.details.targetObjectId, 'stockPreparationMain')
    assert.ok(error.details.missingFields.includes('idempotencyKey'), 'idempotencyKey is required')
    assert.ok(error.details.missingFields.includes('path'), 'path is required')
    assert.ok(error.details.missingFields.includes('lastPlmRefreshDecision'), 'refresh decision is required')
    assert.equal(JSON.stringify(error.details).includes('sheet_stock'), false, 'error details do not expose sheetId')
    return true
  }

  await assert.rejects(
    () => dryRunStockPreparationAction({
      action,
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
    }),
    assertTargetSchemaIncomplete,
  )
  assert.equal(source.calls.length, 0, 'dry-run target preflight fails before PLM source reads')
  assert.equal(records.calls.length, 0, 'dry-run target preflight fails before target reads')

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: 'not-used',
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
    }),
    assertTargetSchemaIncomplete,
  )
  assert.equal(source.calls.length, 0, 'apply target preflight fails before PLM source reads')
  assert.equal(records.calls.length, 0, 'apply target preflight fails before target reads or writes')
}

async function testApplyRequiresTokenRecomputesAndScopesTarget() {
  const storage = createMemoryStorage()
  const source = createSourceAdapter()
  const records = createRecordsApi()
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
    }),
    /dryRunToken is required/,
    'apply cannot jump straight past dry-run',
  )

  const result = await applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'write',
  })

  assert.equal(result.status, 'succeeded')
  assert.equal(result.permission, 'write')
  assert.equal(result.apply.counts.created, 1)
  const createCall = records.calls.find((call) => call[0] === 'createRecord')
  assert.equal(createCall[1].sheetId, 'sheet_stock', 'C4 writes only the configured target sheet')
  assert.equal(JSON.stringify(result.evidence).includes('P-001'), false, 'apply evidence hides project value')
  assert.equal(JSON.stringify(result.evidence).includes('A-001'), false, 'apply evidence hides component code')

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
    }),
    /missing, expired, or already used/,
    'dry-run token is one-use',
  )
}

async function testSavedKeepMultipleRowsPolicyRequiresFreshReviewAndAppliesResolvedRows() {
  const storage = createMemoryStorage()
  const source = createSourceAdapter(duplicateRootPlmData())
  const records = createRecordsApi()
  const action = normalizeStockPreparationActionConfig(baseAction())
  const fingerprint = rootPartFingerprint()

  await saveTableScopeConflictPolicies({
    action,
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'keep_multiple_rows' }],
    },
  })

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-07T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'ready')
  assert.equal(dryRun.counts.add, 2)
  assert.equal(dryRun.counts.manual_confirm, 0)
  assert.equal(typeof dryRun.dryRunToken, 'string')
  const resolution = dryRun.evidence.plan.duplicateExpandedKeyResolution
  assert.equal(resolution.resolvedGroupCount, 1)
  assert.equal(resolution.resolvedRowCount, 2)
  assert.equal(resolution.tableScopeResolvedGroupCount, 1, 'previously saved table-scope policy is explicitly shown as active')
  assert.equal(resolution.resolvedPolicies[0].discriminator, 'sortLine')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.writeEffect, 'add_decisions_require_ack')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.selectedPolicies[0].scope, 'table_scope')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.selectedPolicies[0].policy, 'keep_multiple_rows')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.selectedPolicies[0].writeEffect, 'add_decisions_require_ack')
  assert.equal(JSON.stringify(dryRun.evidence).includes('P-001'), false, 'duplicate resolution evidence hides project value')
  assert.equal(JSON.stringify(dryRun.evidence).includes('sort_id'), false, 'duplicate resolution evidence hides source column internals')

  await saveTableScopeConflictPolicies({
    action,
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'hold' }],
    },
  })
  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      policyStore: storage,
      permission: 'write',
      acceptDuplicateResolution: true,
    }),
    /does not match the current dry-run revision/,
    'saved table-scope policy changes after review invalidate the dry-run token',
  )

  await saveTableScopeConflictPolicies({
    action,
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'keep_multiple_rows' }],
    },
  })
  const unacknowledgedDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-07T09:00:30.000Z',
  })
  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: unacknowledgedDryRun.dryRunToken,
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      policyStore: storage,
      permission: 'write',
    }),
    /acceptDuplicateResolution=true/,
    'resolved duplicate groups require explicit apply acknowledgement',
  )

  const reviewedDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-07T09:01:00.000Z',
  })
  const result = await applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: reviewedDryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    permission: 'write',
    acceptDuplicateResolution: true,
  })

  assert.equal(result.status, 'succeeded')
  assert.equal(result.apply.counts.created, 2)
  const createCalls = records.calls.filter((call) => call[0] === 'createRecord')
  assert.equal(createCalls.length, 2)
  assert.equal(new Set(createCalls.map((call) => call[1].data.idempotencyKey)).size, 2)
  assert.equal(createCalls.every((call) => String(call[1].data.idempotencyKey).includes('::duplicate:sortLine:')), true)
  assert.equal(JSON.stringify(result.evidence).includes('P-001'), false, 'apply evidence hides project value')
  assert.equal(JSON.stringify(result.evidence).includes('A-001'), false, 'apply evidence hides component code')

  const repullDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-07T09:02:00.000Z',
  })
  const repullResolution = repullDryRun.evidence.plan.duplicateExpandedKeyResolution
  assert.equal(repullDryRun.status, 'ready')
  assert.equal(repullDryRun.counts.add, 0, 'resolved duplicate rows re-pull by deterministic keys instead of adding again')
  assert.equal(repullDryRun.counts.manual_confirm, 0, 'resolved-key rows are not misclassified as base-key clean-to-collision')
  assert.equal(repullDryRun.counts.skip + repullDryRun.counts.update, 2, 're-pull reaches skip/update, not duplicate add')
  assert.equal(repullResolution.resolvedGroupCount, 1)
  assert.equal(repullResolution.heldReasonCounts.clean_to_collision_requires_review || 0, 0)
}

async function testSavedSourceCorrectionPolicyKeepsDuplicateHeldAndWritesNothing() {
  const storage = createMemoryStorage()
  const source = createSourceAdapter(duplicateRootPlmData())
  const records = createRecordsApi()
  const action = normalizeStockPreparationActionConfig(baseAction())
  const fingerprint = rootPartFingerprint()

  await saveTableScopeConflictPolicies({
    action,
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint, policy: 'source_correction_required' }],
    },
  })

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-08T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'manual_confirm_required')
  assert.equal(dryRun.counts.add, 0)
  assert.equal(dryRun.counts.update, 0)
  assert.equal(dryRun.counts.skip, 0)
  assert.equal(dryRun.counts.inactive, 0)
  assert.equal(dryRun.counts.manual_confirm, 1)
  assert.equal(typeof dryRun.dryRunToken, 'string')

  const resolution = dryRun.evidence.plan.duplicateExpandedKeyResolution
  assert.equal(resolution.resolvedGroupCount, 0)
  assert.equal(resolution.heldGroupCount, 1)
  assert.equal(resolution.heldRowCount, 2)
  assert.equal(resolution.heldReasonCounts.source_correction_required, 1)
  assert.equal(resolution.heldReasonCounts.unsupported_policy || 0, 0)
  assert.equal(resolution.heldPolicies[0].policy, 'source_correction_required')
  assert.equal(resolution.heldPolicies[0].reason, 'source_correction_required')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.writeEffect, 'manual_confirm_held')
  assert.equal(dryRun.evidence.plan.conflictPolicyReview.selectedPolicies[0].writeEffect, 'manual_confirm_held')

  const result = await applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    permission: 'write',
    acceptManualConfirmHold: true,
  })

  assert.equal(result.status, 'held')
  assert.equal(result.apply.counts.created, 0)
  assert.equal(result.apply.counts.updated, 0)
  assert.equal(result.apply.counts.inactive, 0)
  assert.equal(result.apply.counts.held, 1)
  assert.equal(records.calls.some((call) => call[0] === 'createRecord'), false, 'source correction never creates target rows')
  assert.equal(records.calls.some((call) => call[0] === 'patchRecord'), false, 'source correction never patches target rows')

  const text = JSON.stringify({ dryRun: dryRun.evidence, apply: result.evidence })
  for (const sensitive of ['P-001', 'PART-A', 'A-001', 'Assembly', 'sort_id', 'ORDER-1']) {
    assert.equal(text.includes(sensitive), false, `source-correction evidence hides ${sensitive}`)
  }
}

// POLICY HONESTY — the two STORED boundaries, tested at their real call sites.
//
// merge_quantity / select_representative / skip_selected are unimplemented by decision and are
// refused 422 CONFLICT_POLICY_NOT_IMPLEMENTED when a client SELECTS one. Both places where such a
// value can arrive from STORAGE must keep working, or the guard would turn stored artifacts into
// new failures. The two call sites are exercised separately below.

// (a) The table-scope policy store, end-to-end through dry-run AND apply. The record is written
//     straight into storage because today's write path refuses to create one.
async function testStoredUnimplementedTableScopePolicyStillDryRunsAndApplies() {
  for (const policy of ['merge_quantity', 'select_representative', 'skip_selected']) {
    const storage = createMemoryStorage()
    const source = createSourceAdapter(duplicateRootPlmData())
    const records = createRecordsApi()
    const action = normalizeStockPreparationActionConfig(baseAction())
    const fingerprint = rootPartFingerprint()

    // Seed the policy store as an older release would have — never through today's guarded write.
    const { __internals: policyInternals } = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-policies.cjs'))
    storage.map.set(policyInternals.conflictPolicyStoreKey(action), {
      version: 1,
      conflictType: 'duplicate_expanded_key',
      actionId: action.actionId,
      targetScopeFingerprint: policyInternals.targetScopeFingerprint(action),
      policies: [{ fingerprint, policy, approvedAt: '2026-06-08T09:00:00.000Z', approvedBy: 'admin-user' }],
    })

    const dryRun = await dryRunStockPreparationAction({
      action,
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      policyStore: storage,
      plannedAt: '2026-06-08T09:00:00.000Z',
    })

    // The stored token loads, reaches the planner, and holds under the catch-all reason — exactly
    // the behaviour it had before the selection guard existed.
    assert.equal(dryRun.status, 'manual_confirm_required', `stored ${policy} still plans`)
    const resolution = dryRun.evidence.plan.duplicateExpandedKeyResolution
    assert.equal(resolution.heldReasonCounts.unsupported_policy, 1, `stored ${policy} still holds as unsupported_policy`)
    assert.equal(resolution.heldPolicies[0].policy, policy, 'the held row still names the stored token')
    assert.equal(dryRun.evidence.plan.conflictPolicyReview.selectedPolicies[0].policy, policy)
    assert.equal(typeof dryRun.dryRunToken, 'string')

    // And apply still completes rather than erroring out on the stored value.
    const result = await applyStockPreparationAction({
      sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      policyStore: storage,
      permission: 'write',
      acceptManualConfirmHold: true,
    })
    assert.equal(result.status, 'held', `stored ${policy} apply completes and holds`)
    assert.equal(result.apply.counts.held, 1)
    assert.equal(result.apply.counts.created, 0, `stored ${policy} must never create rows`)
    assert.equal(result.apply.counts.updated, 0, `stored ${policy} must never patch rows`)
  }

  // POSITIVE CONTROL: a working policy still resolves through the very same stored path, so the
  // assertions above are not passing merely because every stored policy holds.
  const storage = createMemoryStorage()
  const source = createSourceAdapter(duplicateRootPlmData())
  const records = createRecordsApi()
  const action = normalizeStockPreparationActionConfig(baseAction())
  await saveTableScopeConflictPolicies({
    action,
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [{ fingerprint: rootPartFingerprint(), policy: 'keep_multiple_rows' }],
    },
  })
  const resolvedDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: '2026-06-08T09:00:00.000Z',
  })
  assert.equal(
    resolvedDryRun.evidence.plan.duplicateExpandedKeyResolution.resolvedGroupCount,
    1,
    'keep_multiple_rows still resolves through the same stored table-scope path',
  )
}

// (b) The SERVER-MINTED dry-run token record, at applyStockPreparationAction's own call site.
//     A token issued before the selection guard landed can still carry an unimplemented policy;
//     re-validating it as a fresh selection would 422 a stored artifact.
//     What this pins: apply's normalization ACCEPTS the stored value and proceeds to the ordinary
//     revision check. (It cannot reach a successful apply, because buildRevision hashes
//     conflictPolicyReview — rewriting the token's review necessarily changes the revision.)
async function testStoredDryRunTokenPolicyIsNotRevalidatedAsASelection() {
  for (const policy of ['merge_quantity', 'select_representative', 'skip_selected']) {
    const storage = createMemoryStorage()
    const source = createSourceAdapter(duplicateRootPlmData())
    const records = createRecordsApi()
    const action = normalizeStockPreparationActionConfig(baseAction())

    // Mint a real token the normal way, with a policy that is selectable today.
    const dryRun = await dryRunStockPreparationAction({
      action,
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      policyStore: storage,
      plannedAt: '2026-06-08T09:00:00.000Z',
      conflictPolicyReview: {
        conflictType: 'duplicate_expanded_key',
        scope: 'run_only',
        policies: [{ fingerprint: rootPartFingerprint(), policy: 'hold' }],
      },
    })
    assert.equal(typeof dryRun.dryRunToken, 'string')

    // Rewrite the STORED record to name an unimplemented policy — i.e. a token minted under the
    // older contract. This has to go around the write path, which now refuses to produce one.
    const tokenKey = [...storage.map.keys()].find((key) => key.startsWith('integration:table-action:dry-run-token:'))
    assert.equal(typeof tokenKey, 'string', 'the dry-run token record must be in the store')
    const record = storage.map.get(tokenKey)
    record.conflictPolicyReview = {
      conflictType: 'duplicate_expanded_key',
      scope: 'run_only',
      policies: [{ fingerprint: rootPartFingerprint(), policy }],
    }
    storage.map.set(tokenKey, record)

    let caught
    try {
      await applyStockPreparationAction({
        sandboxPolicy: SANDBOX_POLICY,
        action,
        parameters: { projectNo: 'P-001' },
        dryRunToken: dryRun.dryRunToken,
        sourceAdapter: source.adapter,
        recordsApi: records.recordsApi,
        tokenStore: storage,
        policyStore: storage,
        permission: 'write',
        acceptManualConfirmHold: true,
      })
    } catch (error) {
      caught = error
    }

    // The load-bearing assertion: apply did NOT reject the stored token for naming an
    // unimplemented policy. It got past normalization to the ordinary revision check.
    assert.notEqual(
      caught && caught.code,
      'CONFLICT_POLICY_NOT_IMPLEMENTED',
      `a stored dry-run token naming ${policy} must not be re-validated as a fresh selection`,
    )
    assert.equal(
      caught && caught.code,
      'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH',
      'the stored review is accepted, so apply proceeds to the normal revision check',
    )
    assert.equal(records.calls.some((call) => call[0] === 'createRecord'), false, 'no rows are written')
  }
}

async function testLargeBomBoundedDryRunBlocksApplyToken() {
  const source = createSourceAdapter(childBomPlmData())
  const records = createRecordsApi()
  const storage = createMemoryStorage()

  const dryRun = await dryRunStockPreparationAction({
    action: baseAction({ maxRows: 1 }),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  assert.equal(dryRun.status, 'large_bom_bounded')
  assert.equal(dryRun.largeBom, true)
  assert.equal(dryRun.canApply, false)
  assert.equal(dryRun.dryRunToken, null, 'bounded large-BOM dry-run must not issue an apply token')
  assert.deepEqual([...storage.map.keys()], [], 'bounded large-BOM dry-run stores no token')
  assert.deepEqual(dryRun.boundedPreview.errorTypes, ['max_rows_exceeded'])
  assert.equal(dryRun.boundedPreview.complete, false)
  assert.equal(dryRun.boundedPreview.authoritative, false)
  assert.equal(dryRun.evidence.expansion.largeBom, true)
  assert.deepEqual(dryRun.evidence.expansion.boundedPreview.errorTypes, ['max_rows_exceeded'])
  assert.equal(JSON.stringify(dryRun.evidence).includes('P-001'), false, 'bounded evidence hides project value')
  assert.equal(JSON.stringify(dryRun.evidence).includes('PART-B'), false, 'bounded evidence hides component source id')
}

// THE INTERACTIVE LANE IS UNTOUCHED BY THE BACKGROUND CAPS. The `largeBom`
// block only supplies numbers to the background full-expansion worker, so a
// dry-run against an action that carries one must be byte-identical to a
// dry-run against the same action without it — same status, same
// `boundedPreview`, and the same `revision`, which is what an apply token is
// bound to. If this ever drifts, adding a background cap would silently
// invalidate every outstanding dry-run token.
async function testLargeBomCapsDoNotMoveTheInteractiveDryRun() {
  async function dryRunWith(actionOverrides) {
    const source = createSourceAdapter(childBomPlmData())
    const records = createRecordsApi()
    return dryRunStockPreparationAction({
      action: baseAction(actionOverrides),
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: createMemoryStorage(),
      plannedAt: '2026-06-04T09:00:00.000Z',
    })
  }

  const bounded = await dryRunWith({ maxRows: 1 })
  const boundedWithCaps = await dryRunWith({
    maxRows: 1,
    largeBom: { maxRows: 200000, maxPages: 1000, maxReadCount: 600000, maxElapsedMs: 3600000 },
  })
  assert.equal(bounded.status, 'large_bom_bounded')
  // R67 ③: the read phase's wall-clock reading is the one value two calls do not share.
  assert.deepEqual(withoutReadPhaseClock(boundedWithCaps), withoutReadPhaseClock(bounded), 'a background cap block does not move the bounded dry-run')

  // And the same on the path that DOES issue a token: everything but the token
  // itself (a fresh random string each call) must match.
  const ready = await dryRunWith({})
  const readyWithCaps = await dryRunWith({ largeBom: { maxRows: 200000 } })
  assert.equal(ready.status, 'ready')
  assert.equal(typeof ready.dryRunToken, 'string')
  const { dryRunToken: _a, ...readyRest } = ready
  const { dryRunToken: _b, ...readyWithCapsRest } = readyWithCaps
  assert.deepEqual(withoutReadPhaseClock(readyWithCapsRest), withoutReadPhaseClock(readyRest), 'a background cap block does not move the ready dry-run')
  assert.equal(readyWithCaps.revision, ready.revision, 'and it does not move the revision an apply token binds')
}

async function testLargeBomBoundedApplyRejectsMatchingTokenBeforeWrites() {
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const action = baseAction({ maxRows: 1 })
  const parameters = { projectNo: 'P-001' }
  const plannedAt = '2026-06-04T09:00:00.000Z'

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters,
    sourceAdapter: createSourceAdapter(childBomPlmData()).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt,
  })

  assert.equal(dryRun.status, 'large_bom_bounded')
  assert.equal(dryRun.canApply, false)
  assert.equal(dryRun.dryRunToken, null)

  const forgedMatchingToken = await tableActionInternals.createDryRunToken(storage, {
    actionId: action.actionId,
    parametersHash: tableActionInternals.hashJson(parameters),
    revision: dryRun.revision,
    conflictPolicyReview: null,
    ...(await currentWriteBindingFor(action, parameters)),
  })

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters,
      dryRunToken: forgedMatchingToken,
      sourceAdapter: createSourceAdapter(childBomPlmData()).adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
      plannedAt,
    }),
    (error) => {
      assert.equal(error.code, 'TABLE_ACTION_DRY_RUN_NOT_APPLYABLE')
      return true
    },
    'bounded large-BOM recompute remains non-applyable even with a matching token',
  )

  const writeCalls = records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord')
  assert.equal(writeCalls.length, 0, 'bounded large-BOM apply rejection must happen before any target write')
  assert.deepEqual([...storage.map.keys()], [], 'token is consumed once even when the recomputed dry-run is not applyable')
}

async function testMissingChildBomDryRunBlocksApplyTokenAndWrites() {
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const action = baseAction()
  const parameters = { projectNo: 'P-001' }
  const plannedAt = '2026-06-04T09:00:00.000Z'
  const missingChildData = childBomPlmData({ DN_PDM_BomDetailsInfo: [] })

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters,
    sourceAdapter: createSourceAdapter(missingChildData).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt,
  })

  assert.equal(dryRun.status, 'failed')
  assert.equal(dryRun.largeBom, false)
  assert.equal(dryRun.canApply, false)
  assert.equal(dryRun.dryRunToken, null, 'incomplete assembly must not issue an apply token')
  assert.equal(dryRun.counts.manual_confirm > 0, true, 'row is still visible as a held planning issue')
  assert.equal(dryRun.evidence.expansion.errorTypes.includes('missing_child_bom'), true)
  assert.deepEqual([...storage.map.keys()], [], 'incomplete assembly dry-run stores no token')
  assert.equal(JSON.stringify(dryRun.evidence).includes('P-001'), false, 'incomplete assembly evidence hides project value')
  assert.equal(JSON.stringify(dryRun.evidence).includes('BOM-A'), false, 'incomplete assembly evidence hides BOM ids')

  const forgedMatchingToken = await tableActionInternals.createDryRunToken(storage, {
    actionId: action.actionId,
    parametersHash: tableActionInternals.hashJson(parameters),
    revision: dryRun.revision,
    conflictPolicyReview: null,
    ...(await currentWriteBindingFor(action, parameters)),
  })

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters,
      dryRunToken: forgedMatchingToken,
      sourceAdapter: createSourceAdapter(missingChildData).adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
      plannedAt,
      acceptManualConfirmHold: true,
    }),
    (error) => {
      assert.equal(error.code, 'TABLE_ACTION_DRY_RUN_NOT_APPLYABLE')
      return true
    },
    'incomplete assembly remains non-applyable even when manual-confirm hold is accepted',
  )

  const writeCalls = records.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord')
  assert.equal(writeCalls.length, 0, 'incomplete assembly apply rejection must happen before any target write')
}

async function testReadPageLimitBoundedDryRunAndDepthHardFailureStayDistinct() {
  const records = createRecordsApi()

  {
    const source = createSourceAdapter(basePlmData({
      DN_PDM_PathExAttrInfo: [
        { FileCode: 'P-001', Parent_OBJ_ID: 'PATH-1' },
        { FileCode: 'P-001', Parent_OBJ_ID: 'PATH-2' },
      ],
    }))
    const dryRun = await dryRunStockPreparationAction({
      action: baseAction({ pageLimit: 1, maxPages: 1 }),
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: createMemoryStorage(),
      plannedAt: '2026-06-04T09:00:00.000Z',
    })

    assert.equal(dryRun.status, 'large_bom_bounded')
    assert.equal(dryRun.largeBom, true)
    assert.equal(dryRun.canApply, false)
    assert.equal(dryRun.dryRunToken, null)
    assert.deepEqual(dryRun.boundedPreview.errorTypes, ['read_page_limit_exceeded'])
    assert.equal(dryRun.boundedPreview.maxPages, 1)
  }

  {
    const source = createSourceAdapter(childBomPlmData())
    const dryRun = await dryRunStockPreparationAction({
      action: baseAction({ maxDepth: 0 }),
      parameters: { projectNo: 'P-001' },
      sourceAdapter: source.adapter,
      recordsApi: records.recordsApi,
      tokenStore: createMemoryStorage(),
      plannedAt: '2026-06-04T09:00:00.000Z',
    })

    assert.equal(dryRun.status, 'failed')
    assert.equal(dryRun.largeBom, false)
    assert.equal(dryRun.canApply, false)
    assert.equal(dryRun.dryRunToken, null)
    assert.equal(dryRun.evidence.expansion.errorTypes.includes('max_depth_exceeded'), true)
  }
}

async function testApplyNormalizesNumericPlmDisplayFieldsBeforeCreate() {
  const storage = createMemoryStorage()
  const source = createSourceAdapter(basePlmData({
    DN_PDM_PartLibraryInfo: [{
      OBJ_ID: 'PART-A',
      IdentityNo: 1001,
      IdentityName: 2002,
      Material: 3003,
      SysVer: 7,
    }],
  }))
  const records = createRecordsApi()
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  const result = await applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'admin',
  })

  assert.equal(result.status, 'succeeded')
  const createCall = records.calls.find((call) => call[0] === 'createRecord')
  assert.equal(createCall[1].data.componentCode, '1001')
  assert.equal(createCall[1].data.componentName, '2002')
  assert.equal(createCall[1].data.material, '3003')
  assert.equal(createCall[1].data.sourceVersion, '7')
  assert.equal(typeof createCall[1].data.rawQuantity, 'number')
  assert.equal(typeof createCall[1].data.totalQuantity, 'number')
  assert.equal(createCall[1].data.active, true)
  assert.equal(JSON.stringify(result.evidence).includes('1001'), false, 'apply evidence hides component code value')

  const followUp = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T10:00:00.000Z',
  })

  assert.equal(followUp.status, 'ready', 'post-create dry-run should not require manual confirmation for type-only drift')
  assert.equal(followUp.counts.add, 0, 'post-create dry-run must not duplicate-add')
  assert.equal(followUp.counts.manual_confirm, 0, 'type-normalized existing rows must not be held')
  assert.equal(followUp.counts.skip, 1, 'unchanged post-create row skips cleanly')
}

async function testApplySurfacesTypedValuesFreeRowFailureDiagnostics() {
  const storage = createMemoryStorage()
  const source = createSourceAdapter()
  const records = createRecordsApi({
    failCreateWith: new Error('Invalid select option for fld_material_type: P-001 PART-A secret-label'),
  })
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  const result = await applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'admin',
  })

  assert.equal(result.status, 'failed')
  assert.equal(result.apply.counts.failed, 1)
  assert.deepEqual(result.apply.errorCodes, ['select_option_not_found'])
  assert.deepEqual(result.apply.errorSummaries, [{
    code: 'select_option_not_found',
    count: 1,
    decisions: [DECISIONS.ADD],
    operations: ['createRecord'],
  }])
  assert.equal(JSON.stringify(result.evidence).includes('P-001'), false, 'apply evidence hides project value')
  assert.equal(JSON.stringify(result.evidence).includes('PART-A'), false, 'apply evidence hides component value')
  assert.equal(JSON.stringify(result.evidence).includes('secret-label'), false, 'apply evidence hides option labels')
  assert.equal(JSON.stringify(result.evidence).includes('Invalid select option'), false, 'apply evidence hides raw error message')
  assert.equal(JSON.stringify(result.apply).includes('"Error"'), false, 'plain Error is not the response diagnostic')
}

async function testApplyDetectsDataShiftAndManualConfirmHold() {
  const storage = createMemoryStorage()
  const originalSource = createSourceAdapter()
  const shiftedSource = createSourceAdapter(basePlmData({
    DN_PDM_OrderDetailInfo: [{ order_id: 'ORDER-1', part_id: 'PART-A', quantity: '3' }],
  }))
  const records = createRecordsApi()
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: originalSource.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })

  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: shiftedSource.adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
      permission: 'write',
    }),
    /does not match the current dry-run revision/,
    'apply recomputes and rejects data shifted after review',
  )

  const manualStorage = createMemoryStorage()
  const sourceWithRowError = createSourceAdapter(basePlmData({
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2' },
      { order_id: 'ORDER-1', part_id: 'PART-MISSING', quantity: '1' },
    ],
  }))
  const manualDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: sourceWithRowError.adapter,
    recordsApi: records.recordsApi,
    tokenStore: manualStorage,
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  assert.equal(manualDryRun.status, 'manual_confirm_required')
  await assert.rejects(
    () => applyStockPreparationAction({ sandboxPolicy: SANDBOX_POLICY,
      action,
      parameters: { projectNo: 'P-001' },
      dryRunToken: manualDryRun.dryRunToken,
      sourceAdapter: sourceWithRowError.adapter,
      recordsApi: records.recordsApi,
      tokenStore: manualStorage,
      permission: 'write',
    }),
    /manual-confirm rows require acceptManualConfirmHold=true/,
  )
}

// W8-4 (L1): the target fence builds a FRESH api object, so anything the host offers that is not
// explicitly forwarded is invisible to every caller behind it. `withMetadataCache` carries no
// sheetId and reads no row, so it is forwarded verbatim — and a host that does not offer it must
// leave the scoped api without it rather than fabricating a stub.
async function testTargetScopedApiForwardsTheHostMetadataCacheCapability() {
  const seen = []
  const hostApi = {
    queryRecords: async () => [],
    createRecord: async () => ({ id: 'rec_1' }),
    patchRecord: async () => ({ id: 'rec_1' }),
    withMetadataCache: async (operation) => {
      seen.push('scope')
      return operation()
    },
  }
  const scoped = await createTargetScopedRecordsApi(hostApi, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped' })
  assert.equal(typeof scoped.withMetadataCache, 'function', 'the memo capability survives the target fence')
  assert.equal(await scoped.withMetadataCache(async () => 'inner'), 'inner', 'the operation result passes through')
  assert.deepEqual(seen, ['scope'], 'the host capability, not a local stub, did the work')

  // Read-only callers get it too: their queryRecords hits the same constant metadata reads.
  const readOnly = await createTargetScopedRecordsApi(hostApi, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped', readOnly: true })
  assert.equal(typeof readOnly.withMetadataCache, 'function', 'read-only scoped api also carries the memo')

  const { withMetadataCache, ...hostWithout } = hostApi
  const withoutCapability = await createTargetScopedRecordsApi(hostWithout, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped' })
  assert.equal('withMetadataCache' in withoutCapability, false, 'never fabricated when the host lacks it')
}

// W9: the same fence, the same rule, for the array-filter DECLARATION. It is data, not a method,
// so an unforwarded declaration silently turns the batch key lookup off forever; an INVENTED one
// sends a list to a host that rejects it. Both spellings of `not declared` (absent, and an
// explicit false) must leave the scoped api without it.
async function testTargetScopedApiForwardsTheHostFilterValueListDeclaration() {
  const hostApi = {
    supportsFilterValueLists: true,
    queryRecords: async () => [],
    createRecord: async () => ({ id: 'rec_1' }),
    patchRecord: async () => ({ id: 'rec_1' }),
  }
  const scoped = await createTargetScopedRecordsApi(hostApi, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped' })
  assert.equal(scoped.supportsFilterValueLists, true, 'the declaration survives the target fence')

  // Also in `logical` mode: `toPhysicalKeys` rewrites filter KEYS and never touches values, so a
  // list value crosses the fence unchanged.
  const logical = await createTargetScopedRecordsApi(
    hostApi,
    { sheetId: 'sheet_main', objectId: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId },
    { resolvedFieldIds: Object.fromEntries(STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.fields.map((field) => [field.id, `fld_${field.id}`])) },
  )
  assert.equal(logical.supportsFilterValueLists, true, 'forwarded in logical translation mode too')
  await logical.queryRecords({ filters: { idempotencyKey: ['k1', 'k2'] } })

  const readOnly = await createTargetScopedRecordsApi(hostApi, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped', readOnly: true })
  assert.equal(readOnly.supportsFilterValueLists, true, 'read-only scoped api carries it as well')

  const { supportsFilterValueLists, ...hostWithout } = hostApi
  const absent = await createTargetScopedRecordsApi(hostWithout, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped' })
  assert.equal('supportsFilterValueLists' in absent, false, 'never fabricated when the host is silent')

  const denying = await createTargetScopedRecordsApi({ ...hostWithout, supportsFilterValueLists: false }, { sheetId: 'sheet_main' }, { fieldIdTranslation: 'pre_mapped' })
  assert.equal('supportsFilterValueLists' in denying, false, 'an explicit false is not forwarded as true')
}

function quantityData(root, child) {
  const data = childBomPlmData()
  data.DN_PDM_OrderDetailInfo[0].quantity = root
  data.DN_PDM_BomDetailsInfo[0].Bom_ExAttr1 = child
  return data
}

function createPullFixture(data) {
  const records = createRecordsApi()
  const options = {
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(data).adapter,
    recordsApi: records.recordsApi,
    tokenStore: createMemoryStorage(),
  }
  return {
    records,
    options,
    source: data,
    preview: () => dryRunStockPreparationAction(options),
    apply: (dryRun, extra = {}) => applyStockPreparationAction({
      ...options,
      sandboxPolicy: SANDBOX_POLICY,
      permission: 'write',
      dryRunToken: dryRun.dryRunToken,
      ...extra,
    }),
  }
}

async function testDecimalQuantitiesOnPull() {
  // An already exact product keeps the pre-fix preview revision and source digest.
  const exact = createPullFixture(quantityData('2.50000', '0.40'))
  const preview = await exact.preview()
  assert.equal(preview.revision, 'c8d1691f7352bed3bc0c05b402f1529dedf72e97397d7cfc7920ea7b281f3f68')
  const applied = await exact.apply(preview)
  assert.equal(stockPreparationSourceContentDigest(applied.sourceContentRevision), '00d3f796688d3c4a9f14fcc579f1ca26')

  const outcomes = []
  for (const data of [quantityData('100', '0.29'), quantityData('100000001', '100000001')]) {
    const pull = createPullFixture(data)
    const dry = await pull.preview()
    const result = await pull.apply(dry, { acceptManualConfirmHold: true })
    const expansionResult = await expandPlmProjectBom({ projectNo: 'P-001', sourceAdapter: createSourceAdapter(data).adapter })
    const { snapshotLines } = planBomSnapshotSyncRun({
      permission: 'admin', projectId: 'P', snapshotBatchId: 'B', snapshotVersion: 1,
      syncRunId: 'R', sourceSystem: 'S', expansionResult,
    })
    const lines = new Map(snapshotLines.map(line => [line.snapshotLineId, line]))
    const received = projectReceivedSnapshot({ lines }).rows.map(row => row.receivedQuantity)
    const written = pull.records.rows.map(row => row.data.totalQuantity)
    outcomes.push([dry.status, result.status, result.apply.counts.held, written, received])
    if (dry.counts.manual_confirm) assert.ok(dry.evidence.plan.conflictTypes.includes('invalid_quantity'))
  }
  assert.deepEqual(outcomes, [
    ['ready', 'succeeded', 0, [100, 29], [100, 29]],
    ['manual_confirm_required', 'partial', 1, [100000001], [100000001]],
  ])
}

function threeLevelBom(root, child, leaf) {
  const data = quantityData(root, child)
  data.DN_PDM_PartLibraryInfo.push({ OBJ_ID: 'PART-C', IdentityNo: 'C-001', IdentityName: 'Pin', SysVer: 'V1' })
  data.DN_PDM_BomHeadInfo.push({ part_id: 'PART-B', bom_id: 'BOM-B', SysVer: 'V1', bom_able: true })
  data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-B', part_id: 'PART-C', Bom_ExAttr1: leaf })
  return data
}

async function testWholePathQuantitiesOnPull() {
  const { projectSnapshotChanges } = require('../lib/stock-preparation-snapshot-reads.cjs')
  const { exportStockPreparationPrepLines } = require('../lib/stock-preparation-prep-line-export.cjs')
  const data = threeLevelBom('1.00000001', '1.00000001', '7000000000000000')
  const pull = createPullFixture(data)
  assert.equal((await pull.apply(await pull.preview())).status, 'succeeded')
  async function snapshot(snapshotVersion) {
    const expansionResult = await expandPlmProjectBom({
      projectNo: 'P-001', sourceAdapter: pull.options.sourceAdapter, readConcurrency: 4,
    })
    const batch = { projectId: 'P', projectNo: 'P-001', snapshotBatchId: 'B' + snapshotVersion, snapshotVersion }
    const { snapshotLines } = planBomSnapshotSyncRun({
      ...batch, permission: 'admin', syncRunId: 'R' + snapshotVersion, sourceSystem: 'S', expansionResult,
    })
    return { ...batch, lines: new Map(snapshotLines.map(line => [line.snapshotLineId, line])) }
  }
  const batch = await snapshot(1)
  assert.deepEqual(projectSnapshotChanges(await snapshot(2), batch).details.rows, [])
  assert.equal((await pull.preview()).counts.skip, 3)
  // A version change makes both totals visible without changing the quantities.
  data.DN_PDM_PartLibraryInfo[2].SysVer = 'V2'
  const [comparison] = projectSnapshotChanges(await snapshot(2), batch).details.rows
  assert.deepEqual(comparison.changes, ['versionChanged'])
  const sheet = pull.records.rows.find(row => row.data.componentCode === 'C-001')
  const printed = await exportStockPreparationPrepLines({
    recordsApi: pull.options.recordsApi, target: pull.options.action.target, projectNo: 'P-001', permission: 'admin',
  })
  const received = projectReceivedSnapshot(batch).rows.find(row => row.componentCode === 'C-001')
  const exported = printed.rows.at(-1)[printed.headers.indexOf('总数量')]
  // The stored parent rounds to 1.00000002. Multiplying that rounded value loses one whole unit.
  const expected = 7000000140000001
  assert.equal(sheet.data.totalQuantity, expected)
  assert.equal(received.receivedQuantity, expected)
  assert.deepEqual([comparison.beforeQuantity, comparison.afterQuantity], [expected, expected])
  assert.equal(exported, expected)
}

async function testReparentedWholePathRounding() {
  // The old pull could use binary multiplication or round the decimal product at each parent.
  const binary = 1.00000001 * 1.00000001
  for (const [parent, leaf] of [[binary, binary * 7], [1.00000002, 7.00000014]]) {
    const data = threeLevelBom('1.00000001', '1.00000001', '7')
    const pull = createPullFixture(data)
    await pull.apply(await pull.preview())
    const [, assembly, pin] = pull.records.rows
    assembly.data.totalQuantity = parent
    pin.data.totalQuantity = leaf
    pin.data.leadTimeDays = 4

    data.DN_PDM_PartLibraryInfo.push({ OBJ_ID: 'UP', IdentityNo: 'UP', IdentityName: 'Upper', SysVer: 'V1' })
    data.DN_PDM_OrderDetailInfo[0].part_id = 'UP'
    data.DN_PDM_BomHeadInfo.push({ part_id: 'UP', bom_id: 'BOM-UP', SysVer: 'V1', bom_able: true })
    data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-UP', part_id: 'PART-A', Bom_ExAttr1: '1' })
    const full = await pull.preview()
    assert.equal(full.status, 'ready')
    assert.equal((await pull.apply(full)).status, 'succeeded')
    const successor = pull.records.rows.find(({ data }) => data.active && data.componentSourceId === 'PART-C')
    assert.equal(successor.data.totalQuantity, 7.000000140000001)
    assert.equal(successor.data.leadTimeDays, 4)
  }

  // A standalone order for exactly 1.00000002 is different. The new demand only
  // looks the same at B because its total was rounded. C really changed.
  const data = threeLevelBom('1.00000002', '1.00000001', '7')
  const [order] = data.DN_PDM_OrderDetailInfo
  order.part_id = 'PART-B'
  const pull = createPullFixture(data)
  await pull.apply(await pull.preview())
  const [, pin] = pull.records.rows
  assert.equal(pin.data.totalQuantity, 7.00000014)
  pin.data.leadTimeDays = 4
  Object.assign(order, { part_id: 'PART-A', quantity: '1.00000001' })
  const changed = await pull.preview()
  assert.equal(changed.status, 'manual_confirm_required')
  assert.ok(changed.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
  await pull.apply(changed, { acceptManualConfirmHold: true })
  assert.equal(pin.data.active, true)
  assert.equal(pin.data.leadTimeDays, 4)
}

async function testRoundingWindow() {
  const data = threeLevelBom('3', '0.1', '1')
  const pull = createPullFixture(data)
  await pull.apply(await pull.preview())
  for (const row of pull.records.rows.slice(1)) row.data.totalQuantity = 3 * 0.1
  pull.options.action.target.objectId = PROD_CANONICAL_OBJECT_ID
  const preview = await pull.preview()
  assert.equal(preview.counts.skip, 3)
  const applied = await pull.apply(preview, { sandboxPolicy: undefined, productionPolicy: x6ProductionPolicy(1), now: X6_PROD_NOW })
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.apply.counts.updated, 0)
  pull.records.rows[2].data.parentComponentName = 'old assembly name'
  assert.equal((await pull.preview()).counts.update, 1)
}

async function testLegacyQuantityUpdatesOnce() {
  const pull = createPullFixture(quantityData('100', '0.29'))
  await pull.apply(await pull.preview())
  const child = pull.records.rows[1].data
  child.totalQuantity = 100 * 0.29
  child.leadTimeDays = 4
  const dry = await pull.preview()
  assert.equal(dry.status, 'ready')
  assert.equal(dry.counts.update, 1)
  assert.equal((await pull.apply(dry)).apply.counts.updated, 1)
  const corrected = pull.records.rows[1].data
  assert.equal(corrected.totalQuantity, 29)
  assert.equal(corrected.leadTimeDays, 4)
  assert.equal(JSON.parse(corrected.lastPlmConflictSummary).type, 'plm_system_refresh')
  assert.equal((await pull.preview()).counts.skip, 2)
}

async function testReparentedPullRecognizesOnlyReproducibleRounding() {
  for (const stored of [100 * 0.29, 29.000000000000004]) {
    const fixture = createReparentedPullFixture(undefined, quantityData('100', '0.29'))
    const { bolts } = await fillChildAssembly(fixture)
    bolts.data.totalQuantity = stored
    fixture.pullFromUpperAssembly()
    const dry = await fixture.preview()
    if (stored !== 100 * 0.29) {
      assert.equal(dry.status, 'manual_confirm_required')
      assert.ok(dry.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
      continue
    }
    assert.equal(dry.status, 'ready')
    await fixture.apply(dry)
    const successor = fixture.records.rows.find(row => row.data.active && row.data.componentSourceId === 'PART-B')
    assert.equal(successor.data.totalQuantity, 29)
    assert.equal(successor.data.leadTimeDays, 4)
  }
}

function createReparentedPullFixture(configureUpperBom, data = childBomPlmData()) {
  data.DN_PDM_PartLibraryInfo.push(
    { OBJ_ID: 'PART-C', IdentityNo: 'C-001', IdentityName: 'Nut', Material: 'Iron', SysVer: 'V1' },
    { OBJ_ID: 'PART-D', IdentityNo: 'D-001', IdentityName: 'Washer', Material: 'Iron', SysVer: 'V1' },
    { OBJ_ID: 'PART-UP', IdentityNo: 'UP-001', IdentityName: 'Upper assembly', Material: 'Steel', SysVer: 'V1' },
  )
  data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-A', part_id: 'PART-C', Bom_ExAttr1: '1' })
  return {
    ...createPullFixture(data),
    pullFromUpperAssembly() {
      data.DN_PDM_OrderDetailInfo[0].part_id = 'PART-UP'
      data.DN_PDM_BomHeadInfo.push({ part_id: 'PART-UP', bom_id: 'BOM-UP', SysVer: 'V1', bom_able: true })
      data.DN_PDM_BomDetailsInfo.push(
        { bom_pid: 'BOM-UP', part_id: 'PART-A', Bom_ExAttr1: '1' },
        { bom_pid: 'BOM-UP', part_id: 'PART-D', Bom_ExAttr1: '1' },
      )
      if (configureUpperBom) configureUpperBom(data)
    },
  }
}

async function fillChildAssembly(fixture) {
  assert.equal((await fixture.apply(await fixture.preview())).apply.counts.created, 3)
  const byPart = (componentSourceId) => fixture.records.rows.find((row) => row.data.componentSourceId === componentSourceId)
  const bolts = byPart('PART-B')
  const nuts = byPart('PART-C')
  await fixture.records.recordsApi.patchRecord({
    sheetId: bolts.sheetId,
    recordId: bolts.id,
    changes: {
      materialType: 'synthetic-metal', blankType: 'synthetic-bar', stockPreparationStatus: 'synthetic-ready',
      demandDate: '2028-02-29', leadTimeDays: 4, notes: 'synthetic note',
    },
  })
  await fixture.records.recordsApi.patchRecord({
    sheetId: nuts.sheetId,
    recordId: nuts.id,
    changes: {
      materialType: 'synthetic-metal', blankType: 'synthetic-sheet', stockPreparationStatus: null,
      leadTimeDays: 0, demandDate: null,
    },
  })
  return { bolts, nuts }
}

function reparentedPullFillViewRows(fixture) {
  const view = buildStockPreparationFillViewDescriptor({
    provisioning: { getFieldId: (_projectId, _objectId, fieldId) => fieldId },
    projectId: 'synthetic-project',
    objectId: 'stockPreparationMain',
  })
  const filters = Object.fromEntries(view.filterInfo.conditions.map(({ fieldId, value }) => [fieldId, value]))
  return fixture.records.recordsApi.queryRecords({ sheetId: 'sheet_stock', filters })
}

// Use the same source and target as a full pull. Only the interactive row limit changes.
async function startBoundedPull(options) {
  const { parameters, sourceAdapter, recordsApi } = options
  const action = normalizeStockPreparationActionConfig({ ...options.action, maxRows: 1 })
  assert.equal((await dryRunStockPreparationAction({ ...options, action })).status, 'large_bom_bounded')
  const scope = {
    storage: { ...createMemoryStorage(), durable: true },
    tenantId: 'synthetic-tenant', workspaceId: 'synthetic-workspace', principal: 'synthetic-user',
  }
  const { jobId } = await projectWriteLockHarness.wrapLargeExpansionStart(largeBomJobs.createLargeBomBackgroundExpansionJob)({
    ...scope, action, parameters,
  })
  const job = { ...scope, jobId, actionId: action.actionId }
  const expanded = await largeBomJobs.runLargeBomBackgroundExpansionJob({
    ...job, sourceAdapter, expansionOptions: { ...largeBomBackgroundExpansionCaps(action), readPlan: action.source.readPlan },
  })
  assert.equal(expanded.status, 'completed')
  return {
    async plan() {
      const existingRows = await tableActionInternals.readExistingStockPreparationRows(recordsApi, action.target, parameters.projectNo)
      return projectWriteLockHarness.wrapLargePlan(largeBomJobs.planLargeBomBackgroundExpansionJob)({ ...job, existingRows })
    },
    approve: (extra = {}) => projectWriteLockHarness.wrapLargeApprove(largeBomJobs.createLargeBomCheckpointApplyJob)({
      ...job, permission: 'write', ...extra,
    }),
    chunk: (applyJobId) => projectWriteLockHarness.wrapLargeChunk(largeBomJobs.runLargeBomCheckpointApplyJobChunk)({
      ...job, applyJobId, recordsApi, maxDecisionsPerChunk: 1,
    }),
  }
}

async function assertReparentRefused(pull, records) {
  const before = clone(records.rows)
  const calls = records.calls.length
  await assert.rejects(pull.plan(), (error) => {
    assert.equal(error.status, 409)
    assert.equal(error.code, 'LARGE_BOM_REPARENTED_PREP_FIELDS_REQUIRED')
    assert.deepEqual(error.details, { partial: false })
    assert.doesNotMatch(error.message, /P-001|PART-|synthetic-|2026-12-30/)
    return true
  })
  await assert.rejects(pull.approve({ acceptManualConfirmHold: true }), { code: 'LARGE_BOM_PLAN_ARTIFACT_NOT_AUTHORITATIVE' })
  assert.equal(records.calls.slice(calls).some(([name]) => name === 'createRecord' || name === 'patchRecord'), false)
  assert.deepEqual(records.rows, before)
}

async function testLargeBomReparentStopsBeforeWritingAndFullPullCanContinue() {
  const data = childBomPlmData()
  const order = data.DN_PDM_OrderDetailInfo[0]
  Object.assign(order, { part_id: 'PART-B', quantity: '6' })
  const records = createRecordsApi()
  const options = {
    action: baseAction(), parameters: { projectNo: 'P-001' }, tokenStore: createMemoryStorage(),
    sourceAdapter: createSourceAdapter(data).adapter, recordsApi: records.recordsApi,
  }
  async function fullPull() {
    const preview = await dryRunStockPreparationAction(options)
    assert.equal(preview.status, 'ready')
    await applyStockPreparationAction({ ...options, sandboxPolicy: SANDBOX_POLICY, permission: 'write', dryRunToken: preview.dryRunToken })
  }
  await fullPull()
  const [old] = records.rows
  assert.equal(old.data.totalQuantity, 6)
  const changes = { leadTimeDays: 7, demandDate: '2026-12-30' }
  await records.recordsApi.patchRecord({ sheetId: old.sheetId, recordId: old.id, changes })
  Object.assign(order, { part_id: 'PART-A', quantity: '2' })
  await assertReparentRefused(await startBoundedPull(options), records)
  assert.equal(old.data.active, true)

  await fullPull()
  const visible = await reparentedPullFillViewRows({ records })
  const successor = visible.find(({ data }) => data.componentSourceId === 'PART-B')
  assert.equal(old.data.active, false)
  assert.equal(successor.data.totalQuantity, 6)
  assert.equal(successor.data.leadTimeDays, changes.leadTimeDays)
  assert.equal(successor.data.demandDate, changes.demandDate)
}

async function testPreparedFolderRootBecomesAChild() {
  const data = threeLevelBom('1', '1', '2')
  data.DN_PDM_OrderHeadInfo = []
  data.DN_PDM_OrderDetailInfo = []
  for (const head of data.DN_PDM_BomHeadInfo) head.path_id = 'PATH-1'
  const parent = data.DN_PDM_BomHeadInfo.shift()
  const pull = createPullFixture(data)
  pull.options.action.source.readPlan = {
    ...PLM_STOCK_PREPARATION_BOM_READ_PLAN,
    maxReadCount: 200,
    projectSubtree: { pathInfo: { parentIdField: 'Parent_OBJ_ID' }, bomHead: { pathIdField: 'path_id' } },
  }
  const first = await pull.preview()
  assert.equal(first.status, 'ready')
  assert.equal((await pull.apply(first)).apply.counts.created, 2)
  const [old] = pull.records.rows
  assert.deepEqual(JSON.parse(old.data.path), ['PART-B'])
  const changes = { leadTimeDays: 4, demandDate: '2028-02-29' }
  await pull.records.recordsApi.patchRecord({ sheetId: old.sheetId, recordId: old.id, changes })

  // B is still listed first in the folder, now also reachable under A with unchanged demand.
  data.DN_PDM_BomHeadInfo.push(parent)
  await assertReparentRefused(await startBoundedPull(pull.options), pull.records)
  assert.equal(old.data.active, true)

  const full = await pull.preview()
  assert.equal(full.status, 'ready')
  assert.equal((await pull.apply(full)).status, 'succeeded')
  assert.equal(old.data.active, false)
  const active = pull.records.rows.filter(({ data }) => data.active && data.componentSourceId === 'PART-B')
  assert.equal(active.length, 1)
  const [successor] = active
  assert.deepEqual(JSON.parse(successor.data.path), ['PART-A', 'PART-B'])
  assert.equal(successor.data.leadTimeDays, changes.leadTimeDays)
  assert.equal(successor.data.demandDate, changes.demandDate)
}

async function testPreparedDuplicateFolderBranch() {
  // Two explicit orders reproduce the five positions written by a child-first folder pull.
  const data = threeLevelBom('1', '3', '4')
  data.DN_PDM_OrderDetailInfo.unshift({ order_id: 'ORDER-1', part_id: 'PART-B', quantity: '1' })
  for (const head of data.DN_PDM_BomHeadInfo) head.path_id = 'PATH-1'
  data.DN_PDM_BomHeadInfo.reverse()
  const { options, records, preview, apply } = createPullFixture(data)
  options.action.source.readPlan = {
    ...PLM_STOCK_PREPARATION_BOM_READ_PLAN,
    maxReadCount: 200,
    projectSubtree: { pathInfo: { parentIdField: 'Parent_OBJ_ID' }, bomHead: { pathIdField: 'path_id' } },
  }
  assert.equal((await apply(await preview())).apply.counts.created, 5)
  const [duplicate, kept] = records.rows.filter(({ data }) => data.componentSourceId === 'PART-C')
  assert.deepEqual(JSON.parse(duplicate.data.path), ['PART-B', 'PART-C'])
  assert.deepEqual(JSON.parse(kept.data.path), ['PART-A', 'PART-B', 'PART-C'])
  const setStatus = (row, stockPreparationStatus) => records.recordsApi.patchRecord({
    sheetId: row.sheetId, recordId: row.id, changes: { stockPreparationStatus },
  })

  data.DN_PDM_OrderHeadInfo = []
  const pull = await startBoundedPull(options)
  const clean = await pull.plan()
  assert.equal(clean.planEvidence.counts.inactive, 2)
  await setStatus(duplicate, 'synthetic-ready')
  const before = clone(records.rows)
  const refusal = { code: 'LARGE_BOM_DUPLICATE_PREP_FIELDS_REQUIRED', status: 409, details: { partial: false } }
  const scan = (plan, approved) => tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows(
    options.recordsApi, options.action.target, options.parameters.projectNo,
    { limit: 2, prepCheck: largeBomJobs.largeBomPrepCheck(plan, approved) },
  )
  await assert.rejects(pull.approve(await scan(clean)), refusal)
  await assert.rejects(pull.approve(), { code: 'LARGE_BOM_PLAN_ARTIFACT_NOT_AUTHORITATIVE' })
  await assert.rejects(pull.plan(), refusal)
  assert.deepEqual(records.rows, before)

  await setStatus(kept, duplicate.data.stockPreparationStatus)
  await assert.rejects(pull.plan(), refusal)
  await setStatus(duplicate, null)
  const retry = await startBoundedPull(options)
  const repaired = await retry.plan()
  const approved = await retry.approve(await scan(repaired))
  const firstChunk = await scan(repaired, approved)
  firstChunk.assertPlanFits(approved.plan)
  let result = approved
  for (let i = 0; i < approved.totalDecisions && result.status !== 'succeeded'; i++) result = await retry.chunk(approved.jobId)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.counts.inactive, 2)
  assert.equal(result.counts.created, 0)
  assert.equal(duplicate.data.active, false)
  assert.equal(kept.data.active, true)
  assert.equal(kept.data.stockPreparationStatus, 'synthetic-ready')
  assert.equal(records.rows.filter(({ data }) => data.active).length, 3)
}

function testLargeBomReparentNeedsTheWholeOldPathUnderTheNewOne() {
  const { hasReparentedPrepFields } = require('../lib/stock-preparation-reparented-prep-fields.cjs')
  const row = (path) => ({ projectNo: 'P-001', componentSourceId: path.at(-1), path: JSON.stringify(path), idempotencyKey: path.join('/') })
  const old = { ...row(['PART-A', 'PART-B']), active: true, leadTimeDays: 7 }
  const refused = (path) => hasReparentedPrepFields([old], [row(path)], new Set([old.idempotencyKey]))
  assert.equal(refused(['PART-Z', 'PART-A', 'PART-B']), true)
  // The same part under an unrelated parent is a removal and an addition, as in a full pull.
  assert.equal(refused(['PART-Z', 'PART-Y', 'PART-B']), false)
  assert.equal(refused(['PART-Z', 'PART-A', 'PART-C']), false)
}

async function testLargeBomReparentChecksOnlyFilledFieldsAcrossTheWholeBranch() {
  for (const entry of [
    null,
    { leadTimeDays: 0 },
    { demandDate: '2026-12-30' },
    { materialType: 'metal' },
    { blankType: 'bar' },
    { stockPreparationStatus: 'ready' },
  ]) {
    const { records, options, preview, apply, pullFromUpperAssembly } = createReparentedPullFixture()
    await apply(await preview())
    const child = records.rows.find(({ data }) => data.componentSourceId === 'PART-B')
    const patch = (changes) => records.recordsApi.patchRecord({ sheetId: child.sheetId, recordId: child.id, changes })
    await patch({ materialType: '  ', blankType: null, stockPreparationStatus: '', demandDate: null, notes: 'unrelated' })
    pullFromUpperAssembly()
    const pull = await startBoundedPull(options)
    const planned = await pull.plan()
    assert.equal(planned.planEvidence.counts.add, 5) // Includes an unrelated new sibling.
    if (entry) {
      // Only the grandchild is filled. Refusing a re-plan must invalidate the earlier clean plan.
      await patch(entry)
      await assertReparentRefused(pull, records)
      continue
    }
    const approved = await pull.approve()
    let result = approved
    for (let i = 0; i < approved.totalDecisions; i += 1) result = await pull.chunk(approved.jobId)
    assert.equal(result.status, 'succeeded')
    assert.equal(result.counts.created, 5)
    assert.equal(result.counts.inactive, 3)
    assert.equal(child.data.active, false)
  }
}

async function testRenamedMovedPartWithLegacyRoundingKeepsItsEntries() {
  const fixture = createReparentedPullFixture(undefined, quantityData('100', '0.29'))
  await fixture.apply(await fixture.preview())
  const bolts = fixture.records.rows.find(({ data }) => data.componentSourceId === 'PART-B')
  bolts.data.totalQuantity = 100 * 0.29
  fixture.pullFromUpperAssembly()
  fixture.source.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-B').IdentityName = 'Valve'

  // The renamed child alone is filled after a clean background plan.
  const pull = await startBoundedPull(fixture.options)
  const planned = await pull.plan()
  assert.equal(planned.planEvidence.counts.inactive, 3)
  await fixture.records.recordsApi.patchRecord({
    sheetId: bolts.sheetId, recordId: bolts.id, changes: { leadTimeDays: 4 },
  })
  await assertReparentRefused(pull, fixture.records)

  const preview = await fixture.preview()
  assert.equal(preview.counts.manual_confirm, 2, 'the renamed child and its assembly both wait for review')
  assert.ok(preview.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
  await fixture.apply(preview, { acceptManualConfirmHold: true })
  const visible = (await reparentedPullFillViewRows(fixture)).filter(({ data }) => data.componentSourceId === 'PART-B')
  assert.deepEqual(visible.map(({ id, data }) => [id, data.componentName, data.leadTimeDays]), [[bolts.id, 'Bolt', 4]])
}

async function testReparentedPullPreservesPrepValuesInFillView() {
  const fixture = createReparentedPullFixture()
  const { bolts, nuts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const dryRun = await fixture.preview()
  assert.equal(dryRun.status, 'ready')
  assert.equal(JSON.stringify(dryRun.evidence).includes('synthetic-metal'), false)
  assert.equal(JSON.stringify(dryRun.evidence).includes('2028-02-29'), false)
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.length, 3)
  const result = await fixture.apply(dryRun)
  assert.equal(result.apply.counts.created, 5)
  assert.equal(result.apply.counts.inactive, 3)
  assert.equal(bolts.data.active, false)
  assert.equal(bolts.data.stockPreparationStatus, 'synthetic-ready')
  assert.equal(nuts.data.active, false)
  assert.equal(nuts.data.stockPreparationStatus, null)

  const visible = () => reparentedPullFillViewRows(fixture)
  const activeRows = await visible()
  const newBolts = activeRows.find((row) => row.data.componentSourceId === 'PART-B')
  assert.notEqual(newBolts.id, bolts.id)
  assert.deepEqual(JSON.parse(newBolts.data.path), ['PART-UP', 'PART-A', 'PART-B'])
  assert.equal(newBolts.data.materialType, 'synthetic-metal')
  assert.equal(newBolts.data.blankType, 'synthetic-bar')
  assert.equal(newBolts.data.stockPreparationStatus, 'synthetic-ready')
  assert.equal(newBolts.data.demandDate, '2028-02-29')
  assert.equal(newBolts.data.leadTimeDays, 4)
  assert.equal(newBolts.data.notes, undefined)
  const newNuts = activeRows.find((row) => row.data.componentSourceId === 'PART-C')
  assert.notEqual(newNuts.id, nuts.id)
  assert.equal(newNuts.data.materialType, 'synthetic-metal')
  assert.equal(newNuts.data.blankType, 'synthetic-sheet')
  assert.equal(newNuts.data.stockPreparationStatus ?? null, null)
  assert.equal(newNuts.data.demandDate, undefined)
  assert.equal(newNuts.data.leadTimeDays, 0)
  const newPart = activeRows.find((row) => row.data.componentSourceId === 'PART-D')
  assert.equal(newPart.data.materialType, undefined)

  await fixture.records.recordsApi.patchRecord({
    sheetId: newBolts.sheetId,
    recordId: newBolts.id,
    changes: { materialType: 'synthetic-edited-after-pull', leadTimeDays: 2, demandDate: '2028-03-06' },
  })
  const replay = await fixture.apply(await fixture.preview())
  assert.equal(replay.apply.counts.created, 0)
  assert.equal(replay.apply.counts.inactive, 0)
  const afterReplay = (await visible()).find((row) => row.id === newBolts.id)
  assert.equal(afterReplay.data.materialType, 'synthetic-edited-after-pull')
  assert.equal(afterReplay.data.leadTimeDays, 2)
  assert.equal(afterReplay.data.demandDate, '2028-03-06')
}

async function testReparentedPullHoldsMultipleNewPositions() {
  const fixture = createReparentedPullFixture((data) => {
    data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-UP', part_id: 'PART-B', Bom_ExAttr1: '1' })
  })
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const dryRun = await fixture.preview()
  assert.equal(dryRun.status, 'manual_confirm_required')
  assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_ambiguous_component_source'))
  const result = await fixture.apply(dryRun, { acceptManualConfirmHold: true })
  assert.equal(result.apply.counts.held, 2)
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B').length, 1)
}

async function testReparentedPullChecksStoredDatesAndLeads() {
  for (const demandDate of ['2028-02-29T16:00:00.000Z', '2028-02-29 16:00:00+00', '2028/2/29', '２０２８年２月２９日']) {
    const fixture = createReparentedPullFixture()
    const { bolts } = await fillChildAssembly(fixture)
    await fixture.records.recordsApi.patchRecord({ sheetId: bolts.sheetId, recordId: bolts.id, changes: { demandDate } })
    fixture.pullFromUpperAssembly()
    await fixture.apply(await fixture.preview())
    const successor = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
    assert.equal(successor.data.demandDate, demandDate)
  }

  for (const invalid of [
    { demandDate: '2027-02-29' }, { demandDate: '2028-02-29Z' }, { demandDate: '2028-02-29T25:00:00Z' },
    { demandDate: 123 }, { demandDate: '²⁰²⁸-02-29' }, { leadTimeDays: -1 }, { leadTimeDays: 0.5 }, { leadTimeDays: '4' },
  ]) {
    const fixture = createReparentedPullFixture()
    const { bolts } = await fillChildAssembly(fixture)
    await fixture.records.recordsApi.patchRecord({ sheetId: bolts.sheetId, recordId: bolts.id, changes: invalid })
    fixture.pullFromUpperAssembly()
    const dryRun = await fixture.preview()
    assert.equal(dryRun.status, 'manual_confirm_required')
    assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
    await fixture.apply(dryRun, { acceptManualConfirmHold: true })
    assert.equal(bolts.data.active, true)
    assert.deepEqual(fixture.records.rows.filter((r) => r.data.componentSourceId === 'PART-B').map((r) => r.id), [bolts.id])
  }
}

async function testDirectParentChangeDoesNotGuessDateInputsByPartId() {
  const fixture = createReparentedPullFixture((data) => {
    data.DN_PDM_BomDetailsInfo.find((row) => row.part_id === 'PART-B').bom_pid = 'BOM-D'
    data.DN_PDM_BomHeadInfo.push({ part_id: 'PART-D', bom_id: 'BOM-D', SysVer: 'V1', bom_able: true })
  })
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const dryRun = await fixture.preview()
  await fixture.apply(dryRun, { acceptManualConfirmHold: true })
  const successor = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
  assert.deepEqual(JSON.parse(successor.data.path), ['PART-UP', 'PART-D', 'PART-B'])
  assert.equal(successor.data.leadTimeDays, undefined)
  assert.equal(successor.data.demandDate, undefined)
  assert.equal(bolts.data.demandDate, '2028-02-29')
}

async function testReparentedPullHoldsChangedDrawing() {
  const fixture = createReparentedPullFixture((data) => {
    data.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-B').IdentityNo = 'B-REPLACEMENT'
  })
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const dryRun = await fixture.preview()
  assert.equal(dryRun.status, 'manual_confirm_required')
  assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
  await fixture.apply(dryRun, { acceptManualConfirmHold: true })
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B').length, 1)
}

async function testReparentedPullHoldsChangedBom() {
  for (const change of [
    (data) => { data.DN_PDM_BomDetailsInfo.find((row) => row.part_id === 'PART-B').Bom_ExAttr1 = '99' },
    (data) => {
      data.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-A').SysVer = 'V2'
      data.DN_PDM_BomHeadInfo.find((row) => row.part_id === 'PART-A').SysVer = 'V2'
    },
    (data) => { data.DN_PDM_BomDetailsInfo.find((row) => row.part_id === 'PART-A').Bom_ExAttr1 = '2' },
  ]) {
    const fixture = createReparentedPullFixture(change)
    const { bolts } = await fillChildAssembly(fixture)
    fixture.pullFromUpperAssembly()
    const dryRun = await fixture.preview()
    assert.equal(dryRun.status, 'manual_confirm_required')
    assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'))
    await fixture.apply(dryRun, { acceptManualConfirmHold: true })
    const positions = fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B')
    assert.deepEqual(positions.map((row) => [row.id, row.data.active]), [[bolts.id, true]])
  }
}

async function testReparentedPullHoldsAssemblyWhenChildContentChanges() {
  for (const [label, change] of [
    ['child rename', (data) => {
      data.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-B').IdentityName = 'Valve'
    }],
    ['child quantity', (data) => {
      data.DN_PDM_BomDetailsInfo.find((row) => row.part_id === 'PART-B').Bom_ExAttr1 = '99'
    }],
    ['child material', (data) => {
      data.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-B').Material = 'Synthetic aluminum'
    }],
  ]) {
    const fixture = createReparentedPullFixture(change)
    const { bolts, nuts } = await fillChildAssembly(fixture)
    const assembly = fixture.records.rows.find((row) => row.data.componentSourceId === 'PART-A')
    await fixture.records.recordsApi.patchRecord({
      sheetId: assembly.sheetId,
      recordId: assembly.id,
      changes: { stockPreparationStatus: 'synthetic-assembly-ready' },
    })

    fixture.pullFromUpperAssembly()
    const dryRun = await fixture.preview()
    assert.equal(dryRun.status, 'manual_confirm_required', label)
    assert.equal(dryRun.counts.manual_confirm, 2, label)
    assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'), label)
    await assert.rejects(() => fixture.apply(dryRun), refusedWith('TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'), label)
    await fixture.apply(await fixture.preview(), { acceptManualConfirmHold: true })

    for (const original of [assembly, bolts]) {
      const positions = fixture.records.rows.filter((row) => row.data.componentSourceId === original.data.componentSourceId)
      assert.deepEqual(positions.map((row) => [row.id, row.data.active]), [[original.id, true]], label)
    }
    assert.equal(assembly.data.stockPreparationStatus, 'synthetic-assembly-ready', label)
    assert.equal(bolts.data.stockPreparationStatus, 'synthetic-ready', label)
    assert.equal(bolts.data.demandDate, '2028-02-29', label)
    assert.equal(bolts.data.leadTimeDays, 4, label)
    const successor = fixture.records.rows.find((row) => row.id !== nuts.id && row.data.componentSourceId === 'PART-C')
    assert.equal(nuts.data.active, false, label)
    assert.equal(successor.data.blankType, 'synthetic-sheet', label)
    assert.equal(successor.data.active, true, label)

    const retry = await fixture.preview()
    assert.equal(retry.counts.manual_confirm, 2, label)
    assert.equal(retry.counts.add, 0, label)
  }
}

async function testReparentedPullUsesSameNameRuleAsInPlaceRefresh() {
  for (const [label, before, after, changed] of [
    ['case only', 'Bolt', 'bolt', true],
    ['whitespace in name', 'Bolt', 'Bolt\t', true],
    ['space after name', 'Bolt', 'Bolt ', false],
    ['specification only', 'Bolt M8', 'Bolt M10', false],
    ['rename with same specification', 'Bolt M8', 'Valve M8', true],
    ['empty historical name', '', 'Bolt', true],
    ['missing historical name', undefined, 'Bolt', true],
    ['omitted incoming name', 'Bolt', undefined, false],
    ['explicit null', 'Bolt', null, true],
    ['both names empty', '', '', false],
    ['string template', '2002', 2002, false],
  ]) {
    const fixture = createReparentedPullFixture()
    // Make the renamed part a grandchild so both levels of the subtree check must agree.
    fixture.source.DN_PDM_BomHeadInfo.push({ part_id: 'PART-C', bom_id: 'BOM-C', SysVer: 'V1', bom_able: true })
    fixture.source.DN_PDM_BomDetailsInfo.find((row) => row.part_id === 'PART-B').bom_pid = 'BOM-C'
    const part = fixture.source.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-B')
    part.IdentityName = before
    const { bolts } = await fillChildAssembly(fixture)
    part.IdentityName = after
    const inPlace = await fixture.preview()
    assert.equal(inPlace.evidence.plan.identityChanges?.changedFieldCounts.componentName ?? 0, changed ? 1 : 0, label)

    fixture.pullFromUpperAssembly()
    const moved = await fixture.preview()
    assert.equal(moved.status, changed ? 'manual_confirm_required' : 'ready', label)
    assert.equal(moved.counts.manual_confirm, changed ? 3 : 0, label)
    assert.equal(moved.counts.inactive, changed ? 0 : 3, label)
    if (!changed) {
      await fixture.apply(moved)
      const successor = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
      assert.equal(successor.data.stockPreparationStatus, 'synthetic-ready', label)
      assert.equal(successor.data.demandDate, '2028-02-29', label)
      assert.equal(successor.data.leadTimeDays, 4, label)
    }
  }
}

async function testReparentedPullHoldsAssemblyWhenChildrenAreAddedOrRemoved() {
  for (const addChild of [true, false]) {
    const fixture = createReparentedPullFixture((data) => {
      if (addChild) {
        data.DN_PDM_PartLibraryInfo.push({
          OBJ_ID: 'PART-E', IdentityNo: 'E-001', IdentityName: 'Synthetic spacer', Material: 'Iron', SysVer: 'V1',
        })
        data.DN_PDM_BomDetailsInfo.push({ bom_pid: 'BOM-A', part_id: 'PART-E', Bom_ExAttr1: '1' })
      } else {
        data.DN_PDM_BomDetailsInfo = data.DN_PDM_BomDetailsInfo.filter((row) => row.part_id !== 'PART-B')
      }
    })
    const { bolts } = await fillChildAssembly(fixture)
    const assembly = fixture.records.rows.find((row) => row.data.componentSourceId === 'PART-A')
    await fixture.records.recordsApi.patchRecord({
      sheetId: assembly.sheetId,
      recordId: assembly.id,
      changes: { stockPreparationStatus: 'synthetic-assembly-ready' },
    })
    fixture.pullFromUpperAssembly()
    const dryRun = await fixture.preview()
    assert.equal(dryRun.status, 'manual_confirm_required')
    assert.equal(dryRun.counts.manual_confirm, 1)
    await fixture.apply(dryRun, { acceptManualConfirmHold: true })
    assert.equal(assembly.data.active, true)
    assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-A').length, 1)
    if (!addChild) assert.equal(bolts.data.active, true)
    assert.equal((await fixture.preview()).counts.manual_confirm, 1, 're-preview still sees the structural change')
  }
}

async function testReparentedPullKeepsRemovedPreparedChildWhenAssemblyVersionChanges() {
  const fixture = createReparentedPullFixture((data) => {
    data.DN_PDM_PartLibraryInfo.find((row) => row.OBJ_ID === 'PART-A').SysVer = 'V2'
    data.DN_PDM_BomHeadInfo.find((row) => row.part_id === 'PART-A').SysVer = 'V2'
    data.DN_PDM_BomDetailsInfo = data.DN_PDM_BomDetailsInfo.filter((row) => row.part_id !== 'PART-B')
  })
  const { bolts } = await fillChildAssembly(fixture)
  const assembly = fixture.records.rows.find((row) => row.data.componentSourceId === 'PART-A')
  await fixture.records.recordsApi.patchRecord({
    sheetId: assembly.sheetId,
    recordId: assembly.id,
    changes: { stockPreparationStatus: 'synthetic-assembly-ready' },
  })
  fixture.pullFromUpperAssembly()

  for (const pull of ['first', 'retry']) {
    const dryRun = await fixture.preview()
    assert.equal(dryRun.status, 'manual_confirm_required', pull)
    assert.ok(dryRun.evidence.plan.conflictTypes.includes('carry_conflicting_source_content'), pull)
    const outcome = await fixture.apply(dryRun, { acceptManualConfirmHold: true })
    const visible = await reparentedPullFillViewRows(fixture)
    const visibleAssembly = visible.filter((row) => row.data.componentSourceId === 'PART-A')
    assert.deepEqual(visibleAssembly.map((row) => [row.id, row.data.stockPreparationStatus]), [[assembly.id, 'synthetic-assembly-ready']], pull)
    const visibleChild = visible.filter((row) => row.data.componentSourceId === 'PART-B')
    assert.deepEqual(visibleChild.map((row) => [row.id, row.data.materialType, row.data.blankType, row.data.stockPreparationStatus]),
      [[bolts.id, 'synthetic-metal', 'synthetic-bar', 'synthetic-ready']], pull)
    assert.equal(outcome.apply.counts.inactive, 0, pull)
  }
}

async function testReparentedPullPreservesFirstConcurrentEntry() {
  const fixture = createReparentedPullFixture()
  assert.equal((await fixture.apply(await fixture.preview())).apply.counts.created, 3)
  const bolts = fixture.records.rows.find((row) => row.data.componentSourceId === 'PART-B')
  fixture.pullFromUpperAssembly()
  const patch = fixture.records.recordsApi.patchRecord
  fixture.records.recordsApi.patchRecord = async (input) => {
    if (input.recordId === bolts.id && input.changes.active === false) {
      await patch({ sheetId: bolts.sheetId, recordId: bolts.id, changes: { materialType: 'synthetic-first-entry' } })
    }
    return patch(input)
  }
  await assert.rejects(
    async () => fixture.apply(await fixture.preview()),
    (error) => error.code === 'STOCK_PREP_CHANGE_PLAN_STALE' && error.details.reason === 'prep_predecessor_changed',
  )
  assert.equal(bolts.data.materialType, 'synthetic-first-entry')
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B').length, 1)
}

async function testReparentedPullRollsBackWhenRetirementFails() {
  const fixture = createReparentedPullFixture()
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const patch = fixture.records.recordsApi.patchRecord
  fixture.records.recordsApi.patchRecord = async (input) => {
    if (input.recordId === bolts.id && input.changes.active === false) throw new Error('synthetic retirement failure')
    return patch(input)
  }
  const result = await fixture.apply(await fixture.preview())
  assert.equal(result.status, 'partial')
  const visible = fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B' && row.data.active)
  assert.deepEqual(visible.map((row) => row.id), [bolts.id])
}

async function testReparentedPullRetryAfterFailedCreate() {
  const fixture = createReparentedPullFixture()
  const { bolts, nuts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const createRecord = fixture.records.recordsApi.createRecord
  fixture.records.recordsApi.createRecord = async (input) => {
    if (input.data.componentSourceId === 'PART-B') throw new Error('synthetic create failure')
    return createRecord(input)
  }
  const failed = await fixture.apply(await fixture.preview())
  assert.equal(failed.status, 'partial')
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B').length, 1)
  const newNuts = fixture.records.rows.find((row) => row.id !== nuts.id && row.data.componentSourceId === 'PART-C')
  assert.equal(newNuts.data.blankType, 'synthetic-sheet')

  fixture.records.recordsApi.createRecord = createRecord
  const retry = await fixture.preview()
  assert.equal(retry.status, 'ready')
  const finish = await fixture.apply(retry)
  assert.equal(finish.apply.counts.created, 1)
  assert.equal(bolts.data.active, false)
  assert.equal(nuts.data.active, false)
  const newBolts = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
  assert.equal(newBolts.data.stockPreparationStatus, 'synthetic-ready')
}

async function testReparentedPullHoldsConcurrentPrepEdit() {
  const fixture = createReparentedPullFixture()
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  const patchRecord = fixture.records.recordsApi.patchRecord
  fixture.records.recordsApi.patchRecord = async (input) => {
    if (input.recordId === bolts.id && input.changes.active === false) {
      await patchRecord({ sheetId: bolts.sheetId, recordId: bolts.id, changes: { materialType: 'synthetic-edited-during-pull', demandDate: '2028-03-01', leadTimeDays: 6 } })
    }
    return patchRecord(input)
  }
  await assert.rejects(
    async () => fixture.apply(await fixture.preview()),
    (error) => error.code === 'STOCK_PREP_CHANGE_PLAN_STALE' && error.details.reason === 'prep_predecessor_changed',
  )
  fixture.records.recordsApi.patchRecord = patchRecord
  assert.equal(bolts.data.active, true)
  assert.equal(fixture.records.rows.filter((row) => row.data.componentSourceId === 'PART-B').length, 1)
  assert.equal(bolts.data.materialType, 'synthetic-edited-during-pull')
  const retry = await fixture.preview()
  assert.equal(retry.status, 'ready')
  await fixture.apply(retry)
  assert.equal(bolts.data.active, false)
  const newBolts = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
  assert.equal(newBolts.data.materialType, 'synthetic-edited-during-pull')
  assert.equal(newBolts.data.demandDate, '2028-03-01')
  assert.equal(newBolts.data.leadTimeDays, 6)
}

async function testReparentedPullRechecksDateInputsBeforeReplacement() {
  for (const change of [{ demandDate: '2028-03-01' }, { leadTimeDays: 5 }]) {
    const fixture = createReparentedPullFixture()
    const { bolts } = await fillChildAssembly(fixture)
    fixture.pullFromUpperAssembly()
    const dryRun = await fixture.preview()
    const queryRecords = fixture.records.recordsApi.queryRecords
    fixture.records.recordsApi.queryRecords = async (input) => {
      const result = await queryRecords(input)
      // A host reporting a changed cell with the same version must still be refused.
      if (input.filters?.idempotencyKey === bolts.data.idempotencyKey) Object.assign(result[0].data, change)
      return result
    }
    await assert.rejects(() => fixture.apply(dryRun),
      (e) => e.code === 'STOCK_PREP_CHANGE_PLAN_STALE' && e.details.reason === 'prep_predecessor_changed')
    assert.equal(bolts.data.active, true)
    assert.deepEqual(fixture.records.rows.filter((r) => r.data.componentSourceId === 'PART-B').map((r) => r.id), [bolts.id])
  }
}

async function testExistingInactiveRowsRequireSeparateRepair() {
  const fixture = createReparentedPullFixture()
  const { bolts } = await fillChildAssembly(fixture)
  fixture.pullFromUpperAssembly()
  await fixture.apply(await fixture.preview())
  const live = fixture.records.rows.find((row) => row.id !== bolts.id && row.data.componentSourceId === 'PART-B')
  // Model a successor written by a build from before carry-forward was implemented.
  await fixture.records.recordsApi.patchRecord({
    sheetId: live.sheetId,
    recordId: live.id,
    changes: { materialType: 'synthetic-filled-later', blankType: null, stockPreparationStatus: null },
  })
  const applied = await fixture.apply(await fixture.preview())
  assert.equal(applied.apply.counts.created, 0)
  assert.equal(bolts.data.active, false)
  assert.equal(bolts.data.blankType, 'synthetic-bar')
  assert.equal(live.data.materialType, 'synthetic-filled-later')
  assert.equal(live.data.blankType, null)
  assert.equal(live.data.stockPreparationStatus, null)
}

async function main() {
  await testDecimalQuantitiesOnPull()
  await testWholePathQuantitiesOnPull()
  await testReparentedWholePathRounding()
  await testRoundingWindow()
  await testLegacyQuantityUpdatesOnce()
  await testReparentedPullRecognizesOnlyReproducibleRounding()
  await testLargeBomReparentStopsBeforeWritingAndFullPullCanContinue()
  await testPreparedFolderRootBecomesAChild()
  await testPreparedDuplicateFolderBranch()
  testLargeBomReparentNeedsTheWholeOldPathUnderTheNewOne()
  await testLargeBomReparentChecksOnlyFilledFieldsAcrossTheWholeBranch()
  await testRenamedMovedPartWithLegacyRoundingKeepsItsEntries()
  await testExistingInactiveRowsRequireSeparateRepair()
  await testReparentedPullHoldsAssemblyWhenChildContentChanges()
  await testReparentedPullUsesSameNameRuleAsInPlaceRefresh()
  await testReparentedPullHoldsAssemblyWhenChildrenAreAddedOrRemoved()
  await testReparentedPullKeepsRemovedPreparedChildWhenAssemblyVersionChanges()
  await testReparentedPullHoldsChangedBom()
  await testReparentedPullPreservesFirstConcurrentEntry()
  await testReparentedPullRollsBackWhenRetirementFails()
  await testReparentedPullHoldsMultipleNewPositions()
  await testReparentedPullHoldsChangedDrawing()
  await testReparentedPullChecksStoredDatesAndLeads()
  await testDirectParentChangeDoesNotGuessDateInputsByPartId()
  await testReparentedPullRetryAfterFailedCreate()
  await testReparentedPullHoldsConcurrentPrepEdit()
  await testReparentedPullRechecksDateInputsBeforeReplacement()
  await testReparentedPullPreservesPrepValuesInFillView()
  await testRegistryListsConfiguredMetadataWithoutTargetSecrets()
  await testDryRunRequiresAllowlistedParametersAndStoresToken()
  await testDryRunUsesPhysicalTargetFieldMapForExistingRowFilter()
  await testBridgeSourceKindRequiresExplicitMatchingReadPlanAndCanDryRun()
  await testBridgePageMustBeCompleteBeforePreviewAndApply()
  await testTargetFieldMapIncompleteFailsBeforeReads()
  await testApplyRequiresTokenRecomputesAndScopesTarget()
  await testSavedKeepMultipleRowsPolicyRequiresFreshReviewAndAppliesResolvedRows()
  await testSavedSourceCorrectionPolicyKeepsDuplicateHeldAndWritesNothing()
  await testStoredUnimplementedTableScopePolicyStillDryRunsAndApplies()
  await testStoredDryRunTokenPolicyIsNotRevalidatedAsASelection()
  await testLargeBomBoundedDryRunBlocksApplyToken()
  await testLargeBomCapsDoNotMoveTheInteractiveDryRun()
  await testLargeBomBoundedApplyRejectsMatchingTokenBeforeWrites()
  await testMissingChildBomDryRunBlocksApplyTokenAndWrites()
  await testReadPageLimitBoundedDryRunAndDepthHardFailureStayDistinct()
  await testApplyNormalizesNumericPlmDisplayFieldsBeforeCreate()
  await testApplySurfacesTypedValuesFreeRowFailureDiagnostics()
  await testApplyDetectsDataShiftAndManualConfirmHold()
  await testApplySandboxGateFailsClosed()
  await testTargetScopedApiForwardsTheHostMetadataCacheCapability()
  await testTargetScopedApiForwardsTheHostFilterValueListDeclaration()
  testRevisionCarriesTheRowErrorOverflowFacts()
  testATruncatedRowErrorSampleLeavesTheHash()
  testHardApplyBlockingRowErrorsSurviveTheCap()
  testRowErrorLimitIsAConditionalActionConfigKey()
  testExtensionFieldIdsEnforceNamespaceShapeAndPackMembershipIsOneLayerOut()
  await testRootSelectionIsReachableFromTheActionConfig()
  await testCollapsedSiblingCountReachesDryRunEvidence()
  await testSeparateSiblingSpecsSurvivePullAndRepair()
  await testRetiredParentPackColumnsDoNotReachTheInteractiveChain()
  // X4 — canonical order for the hashed arrays (222/r34 revision churn -> apply 409).
  await testMultiPageNestedRevisionIsAtomic()
  await testMultiPageRevisionLeavesTimeForInteractiveEdits()
  await testDryRunRevisionIsBlindToExpandedRowOrder()
  await testDryRunRevisionIsBlindToExistingRowOrder()
  await testDryRunRevisionStillMovesWhenAnyRowValueMoves()
  await testApplyAcceptsATokenWhenBothRecomputedReadsCameBackReshuffled()
  await testDryRunRevisionIsBlindToTheOrderInsideADuplicateKeyGroup()
  await testDryRunRevisionIsBlindToTheOrderOfSeveralDuplicateGroups()
  await testDryRunRevisionIsBlindToRowErrorOrder()
  // X5 — deterministic SELECTION at the cap (the residual X4 measured and could not close here).
  await testATruncatedRowErrorSamplePlansTheSameWayInEitherSourceOrder()
  await testTheCanonicalHashOrderNeverReordersWhatGetsWritten()
  // X6 — 来料没这个键 ≠ 变更(#5625 M2 探针形状,正向钉住)。
  await testX6DryRunDoesNotCountRowsWhoseIntakeLacksTheExtColumn()
  // 反驳 r1 blocker A1 —— 批级闸门(valid / dryRunStatus / 409)前后钉死。
  await testX6AbsentIdentityKeyDoesNotHoldTheDryRun()
  // 反驳 r2 blocker B2 —— 生产闸 cleanRowCount = add + update 的触发量,前后钉死。
  await testX6ProductionCleanRowBoundCountsOnlyRowsTheIntakeReallyChanged()
  await testARenamedPartIsWrittenOnlyAfterAYes()
  await testARenameThatDropsTheSpecificationSaysSo()
  await testTheYesToARenameIsBoundToWhatWasShown()
  await testARenameNextToAnotherHeldRowStaysHeld()
  await testAcceptedRenamesCountTowardsTheProductionBound()
  // #5860 option A — one sheet = one project: foreign ACTIVE rows refuse dry-run and apply before any write.
  await testForeignActiveRowsRefuseDryRunAndApplyBeforeAnyWrite()
  await testSelectedAppendRefusesLegacyDryRunAndApply()
  await testForeignRowsThatAreAllInactiveDoNotBlockThePull()
  await testSameProjectAndEmptySheetStayAllowed()
  await testForeignScanMirrorsTheExistingRowsTruncationPolicy()
  await testApplyLeavesRoomForAShortFinalPage()
  await testForeignActiveReadsLikeTheFillViewAndProjectNoIsRawEquality()

  console.log('stock-preparation-table-actions.test.cjs OK')
}

// ---------------------------------------------------------------------------------------------
// D-C: `rowErrors` is a BOUNDED SAMPLE now, so the revision and the apply gate must both stop
// treating "what is in the array" as "what happened".
// ---------------------------------------------------------------------------------------------
const ROW_ERROR_REVISION_ACTION = Object.freeze({
  actionId: PLM_STOCK_PREPARATION_ACTION_ID,
  source: { externalSystemId: 'ext_plm', workspaceId: null, readPlan: null },
  target: { sheetId: 'sheet_main', objectId: 'stockPreparationMain', fieldIdMap: {} },
})

function expansionWithRowErrors(retained, truncation) {
  const summary = { status: 'failed', errorTypes: ['missing_component_source_id'] }
  if (truncation) Object.assign(summary, truncation)
  return {
    status: 'failed',
    rows: [],
    errors: [],
    rowErrors: Array.from({ length: retained }, () => ({ type: 'missing_component_source_id', field: 'part_id', depth: 1 })),
    summary,
  }
}

function revisionFor(expansion) {
  return tableActionInternals.buildRevision({
    action: ROW_ERROR_REVISION_ACTION,
    parameters: { projectNo: 'P-001' },
    expansion,
    existingRows: [],
    conflictPolicyReview: null,
    plan: null,
  })
}

function testRevisionCarriesTheRowErrorOverflowFacts() {
  // UNDER THE CAP the projection reads NOTHING from the summary — stated by hashing the same
  // expansion with its summary deleted outright. Equal hashes means the revision is blind to
  // everything the summary carries until an overflow actually happens, which is the byte-identity
  // promise every stored revision and every pending hold depends on.
  const underCap = expansionWithRowErrors(3, null)
  const summaryless = clone(underCap)
  delete summaryless.summary
  assert.equal(
    revisionFor(underCap),
    revisionFor(summaryless),
    'the revision reads nothing from the summary until an overflow happens',
  )

  // …and the stronger half: the under-cap hash equals the PRE-D-C projection written out by hand
  // through the same hasher. Any key added unconditionally to `buildRevision`'s expansion stanza —
  // even one whose value is `undefined`, which stableStringify emits — turns this red, which is the
  // only assertion that keeps "no stored revision moves, no pending hold is superseded" honest.
  assert.equal(
    revisionFor(underCap),
    tableActionInternals.hashJson({
      actionId: ROW_ERROR_REVISION_ACTION.actionId,
      parameters: { projectNo: 'P-001' },
      source: {
        externalSystemId: ROW_ERROR_REVISION_ACTION.source.externalSystemId,
        workspaceId: ROW_ERROR_REVISION_ACTION.source.workspaceId,
        readPlan: ROW_ERROR_REVISION_ACTION.source.readPlan,
      },
      target: ROW_ERROR_REVISION_ACTION.target,
      expansion: {
        status: underCap.status,
        rows: underCap.rows,
        errors: underCap.errors,
        rowErrors: underCap.rowErrors,
      },
      existingRows: [],
      conflictPolicyReview: null,
      plan: null,
    }),
    'an expansion that lost nothing hashes exactly as it did before the cap existed',
  )

  // OVER THE CAP the facts are in the hash — and they have to be, because the retained sample is
  // byte-identical between these two and only the totals differ.
  const smaller = expansionWithRowErrors(5000, {
    rowErrorsTotal: 5001,
    rowErrorsRetained: 5000,
    rowErrorsTruncated: true,
    rowErrorTypeCounts: { missing_component_source_id: 5001 },
  })
  const bigger = expansionWithRowErrors(5000, {
    rowErrorsTotal: 90210,
    rowErrorsRetained: 5000,
    rowErrorsTruncated: true,
    rowErrorTypeCounts: { missing_component_source_id: 90210 },
  })
  assert.deepEqual(smaller.rowErrors, bigger.rowErrors, 'the two samples are indistinguishable…')
  assert.notEqual(revisionFor(smaller), revisionFor(bigger), '…so only the overflow facts can separate their revisions')
  assert.notEqual(revisionFor(smaller), revisionFor(expansionWithRowErrors(5000, null)),
    'and a truncated expansion never collides with an untruncated one carrying the same array')

  // The per-type counts are hashed too: same total, different composition, different revision —
  // otherwise "5001 missing parts" and "5001 unparseable quantities" would share a dry-run token.
  const otherTypes = clone(smaller)
  otherTypes.summary.rowErrorTypeCounts = { invalid_quantity: 5001 }
  assert.notEqual(revisionFor(smaller), revisionFor(otherTypes), 'the per-type composition is hashed as well')

  // …AND EACH OF THE THREE KEYS IS PINNED INDIVIDUALLY, by the same hand-written-projection method
  // the under-cap half uses. The pairwise tests above cannot do this: today every rowError carries a
  // `type`, so `rowErrorsTotal === Σ rowErrorTypeCounts` and the three keys are mutually redundant —
  // deleting `rowErrorsTotal` or `rowErrorsTruncated` from the projection left both suites green.
  // The day someone adds a rowError with no type, total and typeCounts decouple, and this is the
  // assertion that will be standing there.
  //
  // X4-b changed ONE thing here: the truncated projection no longer carries `rowErrors`. Past the
  // cap the retained sample is a subset chosen by read order, so hashing it produced a 409 on an
  // applyable batch (see testATruncatedRowErrorSampleLeavesTheHash). The overflow facts stay.
  const truncatedProjection = {
    actionId: ROW_ERROR_REVISION_ACTION.actionId,
    parameters: { projectNo: 'P-001' },
    source: {
      externalSystemId: ROW_ERROR_REVISION_ACTION.source.externalSystemId,
      workspaceId: ROW_ERROR_REVISION_ACTION.source.workspaceId,
      readPlan: ROW_ERROR_REVISION_ACTION.source.readPlan,
    },
    target: ROW_ERROR_REVISION_ACTION.target,
    expansion: {
      status: smaller.status,
      rows: smaller.rows,
      errors: smaller.errors,
      rowErrorsTruncated: true,
      rowErrorsTotal: 5001,
      rowErrorTypeCounts: { missing_component_source_id: 5001 },
    },
    existingRows: [],
    conflictPolicyReview: null,
    plan: null,
  }
  assert.equal(
    revisionFor(smaller),
    tableActionInternals.hashJson(truncatedProjection),
    'a truncated expansion hashes EXACTLY these three overflow keys, no fourth — and not the sample',
  )
  assert.notEqual(
    revisionFor(smaller),
    tableActionInternals.hashJson({
      ...truncatedProjection,
      expansion: { ...truncatedProjection.expansion, rowErrors: smaller.rowErrors },
    }),
    'the retained sample is genuinely OUT of the truncated projection (adding it back moves the hash)',
  )
  for (const key of ['rowErrorsTruncated', 'rowErrorsTotal', 'rowErrorTypeCounts']) {
    const without = clone(truncatedProjection)
    delete without.expansion[key]
    assert.notEqual(
      revisionFor(smaller),
      tableActionInternals.hashJson(without),
      `${key} is load-bearing in the revision — dropping it must move the hash`,
    )
  }
}

// X4-b. THE SECOND REACHABLE 409, and the one a sort cannot remove: past the cap the rowError array
// is not a permutation of a fixed set, it is a SUBSET picked by production order ("keeps the FIRST
// rowErrorLimit entries", stock-preparation-bom-expansion.cjs), so a reshuffled read RETAINS
// DIFFERENT ENTRIES. Such a batch is still applyable — only `missing_child_bom` is hard blocking —
// so it minted a token and then 409'd on the recompute. Nothing bounded by read order may be hashed:
// the sample leaves, the order-free overflow facts stay.
//
// The cap is deploy-reachable, which is what makes this a live path rather than a thought
// experiment: `rowErrorLimit` is an action-config key (testRowErrorLimitIsAConditionalActionConfigKey).
function testATruncatedRowErrorSampleLeavesTheHash() {
  const truncation = {
    rowErrorsTotal: 9001,
    rowErrorsRetained: 2,
    rowErrorsTruncated: true,
    rowErrorTypeCounts: { missing_component: 9001 },
  }
  // Same type and same totals — a cap that landed on two different pairs of the SAME failure class.
  const retainedHere = [
    { type: 'missing_component', field: 'part_id', depth: 1 },
    { type: 'missing_component', field: 'part_id', depth: 2 },
  ]
  const retainedThere = [
    { type: 'missing_component', field: 'part_id', depth: 5 },
    { type: 'missing_component', field: 'part_id', depth: 8 },
  ]
  assert.notEqual(
    tableActionInternals.hashJson(retainedHere),
    tableActionInternals.hashJson(retainedThere),
    'the two samples really are different subsets — otherwise this test proves nothing',
  )

  const here = { status: 'failed', rows: [], errors: [], rowErrors: retainedHere, summary: { status: 'failed', ...truncation } }
  const there = { status: 'failed', rows: [], errors: [], rowErrors: retainedThere, summary: { status: 'failed', ...truncation } }
  assert.equal(
    revisionFor(here),
    revisionFor(there),
    'which entries survived the cap cannot move the revision — the batch is the same batch',
  )

  // …and the bound in the other direction, twice over, so "stop hashing the sample" cannot quietly
  // become "stop hashing row errors".
  const differentTotals = clone(there)
  differentTotals.summary.rowErrorsTotal = 9002
  differentTotals.summary.rowErrorTypeCounts = { missing_component: 9002 }
  assert.notEqual(revisionFor(here), revisionFor(differentTotals), 'the overflow totals still separate two batches')

  const underCapHere = { status: 'failed', rows: [], errors: [], rowErrors: retainedHere, summary: { status: 'failed' } }
  const underCapThere = { status: 'failed', rows: [], errors: [], rowErrors: retainedThere, summary: { status: 'failed' } }
  assert.notEqual(
    revisionFor(underCapHere),
    revisionFor(underCapThere),
    'UNDER the cap the sample is the whole set and its content is hashed exactly as before',
  )
}

// FAIL-CLOSED. The hard apply-blocking check used to read the array; past the cap the array can
// contain none of the blocking type while the project is full of it.
function testHardApplyBlockingRowErrorsSurviveTheCap() {
  const { hasHardApplyBlockingRowErrors } = tableActionInternals
  assert.equal(hasHardApplyBlockingRowErrors({ rowErrors: [] }), false, 'a clean expansion blocks nothing')
  assert.equal(
    hasHardApplyBlockingRowErrors({ rowErrors: [{ type: 'missing_child_bom' }] }),
    true,
    'the array is still authority when nothing was dropped',
  )
  assert.equal(
    hasHardApplyBlockingRowErrors({
      rowErrors: [{ type: 'missing_component_source_id' }],
      summary: {
        rowErrorsTruncated: true,
        rowErrorsTotal: 5001,
        rowErrorTypeCounts: { missing_component_source_id: 5000, missing_child_bom: 1 },
      },
    }),
    true,
    'a missing_child_bom the cap dropped still blocks apply — the totals are consulted first',
  )
  assert.equal(
    hasHardApplyBlockingRowErrors({
      rowErrors: [{ type: 'missing_component_source_id' }],
      summary: {
        rowErrorsTruncated: true,
        rowErrorsTotal: 5001,
        rowErrorTypeCounts: { missing_component_source_id: 5001 },
      },
    }),
    false,
    '…and a truncated expansion with no blocking type does not become blocked by the truncation itself',
  )
}

// The cap override is deploy config, and CONDITIONAL: an action that never asked for it keeps the
// exact normalized shape it had, because that shape is snapshotted and hashed elsewhere.
function testRowErrorLimitIsAConditionalActionConfigKey() {
  const base = {
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    source: { externalSystemId: 'ext_plm', kind: 'bridge:legacy-sql-readonly' },
    target: { sheetId: 'sheet_main', objectId: 'stockPreparationMain', fieldIdMap: {} },
  }
  const plain = normalizeStockPreparationActionConfig(clone(base))
  assert.equal('rowErrorLimit' in plain, false, 'a config that never set it gains no key')

  const configured = normalizeStockPreparationActionConfig({ ...clone(base), rowErrorLimit: 250 })
  assert.equal(configured.rowErrorLimit, 250, 'a configured cap is carried on the normalized action')
  assert.throws(
    () => normalizeStockPreparationActionConfig({ ...clone(base), rowErrorLimit: -1 }),
    (error) => error instanceof StockPreparationTableActionError && error.code === 'TABLE_ACTION_CONFIG_INVALID',
    'a nonsense cap is refused at config time, not silently defaulted',
  )

  // THE CEILING IS ENFORCED AT CONFIG TIME TOO, and as a REFUSAL. The normalized config is what gets
  // snapshotted and echoed back, so storing 20001 while the expander runs 20000 would make the stored
  // config a lie about what ran — and the operator would get no feedback at all about a knob they
  // demonstrably meant to move.
  const atCeiling = normalizeStockPreparationActionConfig({ ...clone(base), rowErrorLimit: ROW_ERROR_LIMIT_CEILING })
  assert.equal(atCeiling.rowErrorLimit, ROW_ERROR_LIMIT_CEILING, 'the ceiling itself is a legal cap')
  assert.throws(
    () => normalizeStockPreparationActionConfig({ ...clone(base), rowErrorLimit: ROW_ERROR_LIMIT_CEILING + 1 }),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && /must not exceed/.test(error.message),
    'one past the ceiling is a 422, not a silent clamp',
  )

  // TYPE STRICTNESS. `Number()` reads `true` as 1, so a coercing parser would answer a config typo by
  // cutting the operator's whole defect worklist down to one entry while every total stayed truthful.
  for (const nonsense of [true, [3], '7', 5.5]) {
    assert.throws(
      () => normalizeStockPreparationActionConfig({ ...clone(base), rowErrorLimit: nonsense }),
      (error) => error instanceof StockPreparationTableActionError && error.code === 'TABLE_ACTION_CONFIG_INVALID',
      `rowErrorLimit: ${JSON.stringify(nonsense)} is refused rather than coerced`,
    )
  }
}

// ext_ 客户包列写口守卫盘点结清 (beiliao-takeover-status-ledger.md §4, 2026-09-11 全集盘点 ⑥/⑦).
// The write-口 THIS test owns is ⑥: `extensionFieldIds` on the table-action config -- the durable list
// the confirm/apply writer reads to decide which `ext_` columns a write may touch
// (lib/stock-preparation-table-actions.cjs:233 normalizeActionExtensionFieldIds -> :246
// assertExtensionFieldIdValid, reached from :449 normalizeStockPreparationActionConfig, which the
// registry constructor :693 and assertStockPreparationTargetReady :589 both go through).
//
// SCOPE, stated exactly so this test is not read as more than it is: that predicate
// (lib/stock-preparation-extension-namespace.cjs:117-165) checks NAMESPACE SHAPE ONLY -- prefix,
// suffix shape, forbidden content keys, collision with a frozen template field. It has no pack
// catalog and therefore CANNOT refuse "an id no customer pack declared"; the third case below pins
// that boundary as an ACCEPT so nobody re-reads this suite as "non-pack ids are rejected here".
// Pack MEMBERSHIP lives one layer out and is pinned by the last two cases: the mapper's pack
// catalog (lib/stock-preparation-ext-field-mapping.cjs:386/:394 -> :315-317 TARGET_NOT_DECLARED_IN_PACK,
// whose own battery is __tests__/stock-preparation-ext-field-mapping.test.cjs:232) and this module's
// agreement gate (:564 assertExtFieldMappingAgreesWithAction -> :575), which refuses a mapping aimed
// at an `ext_` column the action config never declared -- even one the pack DID declare.
function testExtensionFieldIdsEnforceNamespaceShapeAndPackMembershipIsOneLayerOut() {
  // (1) guard existence: an id with no `ext_` prefix at all cannot enter extensionFieldIds.
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ extensionFieldIds: ['procurementDone'] })),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && error.details && error.details.namespaceReason === 'FIELD_ID_PREFIX_MISSING',
    'a bare non-`ext_` id cannot enter extensionFieldIds -- code/reason must stay stable',
  )

  // (2) a second, independent refusal shape: `ext_` prefix present, but the suffix collides with a
  // frozen template field -- the shape stock-preparation-customer-pack.cjs:312 also rejects at
  // pack-declaration time. Locking it HERE proves this write-口 does not simply trust `ext_*`.
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ extensionFieldIds: ['ext_projectNo'] })),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && error.details && error.details.namespaceReason === 'FIELD_ID_TEMPLATE_COLLISION',
    'an `ext_` id colliding with a frozen template field is refused -- code/reason must stay stable',
  )

  // (3) positive control: a real customer-pack `ext_` id (FACTORY_A_REHEARSAL_PACK declares
  // `ext_stockPrepDate`) is admitted unchanged -- the guard does not block the feature it exists for.
  const action = normalizeStockPreparationActionConfig(baseAction({ extensionFieldIds: ['ext_stockPrepDate'] }))
  assert.deepEqual(action.extensionFieldIds, ['ext_stockPrepDate'], 'a legitimate customer-pack ext_ id is admitted unchanged')

  // (4) THE BOUNDARY, pinned as an accept: a shape-valid id that NO pack declares also passes here.
  // This is not a hole being blessed -- it is the scope line. If someone later teaches this guard
  // pack membership, this assertion goes red and they must update the ledger inventory with it.
  const undeclaredId = PACK_EXTENSION_FIELD_IDS.includes(UNDECLARED_EXT_FIELD_ID)
    ? null
    : UNDECLARED_EXT_FIELD_ID
  assert.ok(undeclaredId, 'fixture must name an ext_ id the rehearsal pack does not declare')
  const shapeOnly = normalizeStockPreparationActionConfig(baseAction({ extensionFieldIds: [undeclaredId] }))
  assert.deepEqual(
    shapeOnly.extensionFieldIds,
    [undeclaredId],
    'namespace guard is shape-only: pack membership is NOT checked at this write-口',
  )

  // (5) where an id no pack declared is actually refused: the mapper's pack catalog.
  assert.throws(
    () => normalizeExtFieldMapping(
      { mappingId: 'closeout-probe', mappingVersion: 1, mappings: [{ sourceColumn: 'A', target: undeclaredId }] },
      { pack: FACTORY_A_REHEARSAL_PACK },
    ),
    (error) => error.reason === 'TARGET_NOT_DECLARED_IN_PACK',
    'an ext_ id no customer pack declared is refused by the mapper pack catalog -- reason must stay stable',
  )

  // (6) and the second half of that wall: even a pack-DECLARED column cannot be written unless this
  // action config declared it too (:564 -> :575).
  const mappingToUndeclaredByAction = normalizeExtFieldMapping(
    { mappingId: 'closeout-probe', mappingVersion: 1, mappings: [{ sourceColumn: 'A', target: 'ext_spec' }] },
    { pack: FACTORY_A_REHEARSAL_PACK },
  )
  assert.throws(
    () => tableActionInternals.assertExtFieldMappingAgreesWithAction(action, mappingToUndeclaredByAction),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TARGET_SCHEMA_INCOMPLETE'
      && Array.isArray(error.details.undeclaredExtensionFields)
      && error.details.undeclaredExtensionFields.includes('ext_spec'),
    'a mapping may not write an ext_ column the action config never declared -- code must stay stable',
  )
}

async function testApplySandboxGateFailsClosed() {
  // FOS-4b-3 P0 gate (assertStockPrepApplySandboxAllowed): fail-closed by default + canonical defense-in-depth.
  const prodTarget = { sheetId: 'sheet_prod', objectId: STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId }
  const sandboxTarget = { sheetId: 'sheet_sandbox', objectId: 'sandbox_stock_prep' }
  const isGate = (e) => e instanceof StockPreparationTableActionError && e.status === 403 && e.code === 'STOCK_PREP_APPLY_SANDBOX_ONLY'

  // (1) no policy → reject (fail-closed default)
  assert.throws(() => assertStockPrepApplySandboxAllowed(sandboxTarget, undefined), isGate,
    'apply with no sandbox policy must fail-closed')
  // (2) policy disabled → reject
  assert.throws(() => assertStockPrepApplySandboxAllowed(sandboxTarget, { enabled: false, allowedTargetObjectIds: ['sandbox_stock_prep'] }), isGate,
    'apply with sandbox disabled must fail-closed')
  // (3) target not in allowlist → reject
  assert.throws(() => assertStockPrepApplySandboxAllowed(sandboxTarget, { enabled: true, allowedTargetObjectIds: ['other'] }), isGate,
    'apply to a non-allowlisted target must fail-closed')
  // (4) prod canonical → reject EVEN IF allowlisted (defense-in-depth)
  assert.throws(
    () => assertStockPrepApplySandboxAllowed(prodTarget, { enabled: true, allowedTargetObjectIds: [STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId] }),
    (e) => isGate(e) && e.details.reason === 'prod_canonical',
    'apply to the prod canonical must fail-closed even if allowlisted')
  // (5) sandbox enabled + allowlisted + not canonical → passes
  assert.doesNotThrow(
    () => assertStockPrepApplySandboxAllowed(sandboxTarget, { enabled: true, allowedTargetObjectIds: ['sandbox_stock_prep'] }),
    'sandbox-enabled allowlisted non-canonical target must pass')
  // (6) values-free: gate error details carry only a coarse reason, never the sheetId/objectId
  try {
    assertStockPrepApplySandboxAllowed(sandboxTarget, undefined)
    assert.fail('expected gate to throw')
  } catch (e) {
    if (!isGate(e)) throw e
    const text = JSON.stringify(e.details || {})
    assert.equal(text.includes('sheet_sandbox'), false, 'gate error must not expose sheetId')
    assert.equal(text.includes('sandbox_stock_prep'), false, 'gate error must not expose objectId')
  }

  // resolveStockPrepApplySandboxPolicy: explicit config wins; env gate; fail-closed default.
  const explicit = { enabled: true, allowedTargetObjectIds: ['x'] }
  assert.deepEqual(resolveStockPrepApplySandboxPolicy({ stockPrepApplySandbox: explicit }, {}), explicit,
    'explicit server config wins')
  assert.equal(resolveStockPrepApplySandboxPolicy({}, {}), undefined,
    'no config + no env → undefined (fail-closed)')
  assert.equal(resolveStockPrepApplySandboxPolicy({}, { STOCK_PREP_SANDBOX_MODE: 'false' }), undefined,
    'mode!==true → undefined (fail-closed)')
  assert.deepEqual(
    resolveStockPrepApplySandboxPolicy({}, { STOCK_PREP_SANDBOX_MODE: 'true', STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS: 'sandbox_a, sandbox_b' }),
    { enabled: true, allowedTargetObjectIds: ['sandbox_a', 'sandbox_b'] },
    'env gate resolves enabled + comma allowlist (trimmed)')
  // end-to-end: env-resolved policy admits an allowlisted target, still rejects the prod canonical.
  const envPolicy = resolveStockPrepApplySandboxPolicy({}, { STOCK_PREP_SANDBOX_MODE: 'true', STOCK_PREP_SANDBOX_TARGET_OBJECT_IDS: 'sandbox_stock_prep' })
  assert.doesNotThrow(() => assertStockPrepApplySandboxAllowed(sandboxTarget, envPolicy), 'env policy admits allowlisted sandbox target')
  assert.throws(() => assertStockPrepApplySandboxAllowed(prodTarget, envPolicy), isGate, 'env policy still rejects prod canonical')
}

// ---------------------------------------------------------------------------------------------
// F1c — 根选择规则是 DEPLOY CONFIG,而且必须**真的接到线上**。
//
// 这条守的是「开关没接线」那一类漏法:`expandPlmProjectBom` 认 `rootSelection`,但交互式 dry-run
// 的入参是一张显式白名单(computeDryRun 里逐键列举),白名单里没有这个键,配置写了也到不了展开器。
// 所以这里不直接调纯函数,而是从 **动作配置** 出发走完整条 dry-run —— 证明的是「部署改得动」,
// 不是「纯函数算得对」(后者由 bom-expansion 那支测试钉住)。
//
// 顺带钉住同一条链上的证据:dry-run 证据里要能看见 `rootsFilteredOut`,否则操作员在 dry-run 里
// 只看到一个变小的行数,分不清「PLM 少了件」和「我们按老系统剔了根」。
// ---------------------------------------------------------------------------------------------
function rootSelectionPlmData() {
  return basePlmData({
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-MAIN', quantity: '1' },
      { order_id: 'ORDER-1', part_id: 'PART-OTHER', quantity: '1' },
    ],
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-MAIN', IdentityNo: 'J100-00', IdentityName: '总图', Material: 'Steel', SysVer: 'V2' },
      { OBJ_ID: 'PART-OTHER', IdentityNo: 'B-001', IdentityName: '别的件', Material: 'Steel', SysVer: 'V1' },
    ],
  })
}

async function dryRunWithRootSelection(rootSelection) {
  const source = createSourceAdapter(rootSelectionPlmData())
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const action = normalizeStockPreparationActionConfig(baseAction(
    rootSelection === undefined ? {} : { rootSelection },
  ))
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: '2026-09-11T09:00:00.000Z',
  })
  return { action, dryRun }
}

async function testRootSelectionIsReachableFromTheActionConfig() {
  // 默认(配置里一个字都没写)= 老系统规则,owner 裁决的那一条:有总图就只要总图。
  const byDefault = await dryRunWithRootSelection(undefined)
  assert.equal('rootSelection' in byDefault.action, false, '没配过的动作不长出这个键(快照/哈希不动)')
  assert.equal(byDefault.dryRun.counts.add, 1, '默认按老系统:只有 J…-00 总图当根,另一条订单行被剔除')
  assert.equal(
    byDefault.dryRun.evidence.expansion.rootsFilteredOut,
    1,
    '被剔掉的根数进 dry-run 证据 —— 行数变少有据可查,不是静默丢行',
  )

  // 关掉 = 回到 F1c 之前的行为。没有这条接线,任何部署都回不去。
  const disabled = await dryRunWithRootSelection({ enabled: false })
  assert.equal(disabled.action.rootSelection.enabled, false, '配置被归一化后留在动作上')
  assert.equal(disabled.dryRun.counts.add, 2, '关掉规则 => 订单行全部当根,与改前同量')
  assert.equal(
    'rootsFilteredOut' in disabled.dryRun.evidence.expansion,
    false,
    '一个根都没剔就不长这个键 —— 证据对象与改前逐字节相同',
  )

  // 换一家工厂的编码约定:规则是配置,不是写死的字典。
  const retuned = await dryRunWithRootSelection({ mainDrawingPrefix: 'B', mainDrawingSuffix: '-001' })
  assert.equal(retuned.dryRun.counts.add, 1, '换了前后缀,当根的就换成了另一条订单行')
  assert.equal(
    retuned.dryRun.evidence.expansion.rootsFilteredOut,
    1,
    '换规则之后被剔除的根同样计数',
  )

  // 配置本身 fail-closed,而且是在**配置时**就拒(存进快照的配置不能是对实际行为的谎言)。
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ rootSelection: { mainDrawingSuffix: '' } })),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && error.details.field === 'rootSelection.mainDrawingSuffix',
    '空后缀会让每个图号都成为总图 => 422,而不是悄悄当成「没配」',
  )
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ rootSelection: 'legacy' })),
    (error) => error instanceof StockPreparationTableActionError && error.code === 'TABLE_ACTION_CONFIG_INVALID',
    '不是对象的 rootSelection 直接拒',
  )

  // #5862 — 新键(钣金匹配方式 / 前缀可选)走同一根线:配置时校验、归一化后留在动作上、到达展开器。
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ rootSelection: { sheetMetalMatchMode: 'contains' } })),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && error.details.field === 'rootSelection.sheetMetalMatchMode',
    '拼错的键在配置时就拒(不是静默忽略)',
  )
  assert.throws(
    () => normalizeStockPreparationActionConfig(baseAction({ rootSelection: { sheetMetalMatch: 'regex' } })),
    (error) => error instanceof StockPreparationTableActionError
      && error.code === 'TABLE_ACTION_CONFIG_INVALID'
      && error.details.field === 'rootSelection.sheetMetalMatch',
    '非法匹配模式 => 422',
  )
  const customer = { mainDrawingPrefix: 'J', mainDrawingSuffix: '-00', sheetMetalSuffixes: ['-A', '-B', '-C', '-D'], sheetMetalMatch: 'contains' }
  const normalized = normalizeStockPreparationActionConfig(baseAction({ rootSelection: customer }))
  assert.equal(normalized.rootSelection.sheetMetalMatch, 'contains')
  assert.equal(normalized.rootSelection.sheetMetalRequiresMainPrefix, true, '没写的键落到老系统默认')
  // 报告出现在 dry-run 证据里,而且是 values-free 的。
  const withReport = await dryRunWithRootSelection(customer)
  assert.deepEqual(withReport.dryRun.evidence.expansion.rootSelectionReport, {
    mode: 'main_drawing',
    mainDrawingCandidates: 1,
    sheetMetalRoots: 0,
    otherCandidatesDropped: 1,
    dashDescendantsDropped: 0,
    flags: ['sheetMetalRootMissing'],
  })
  const disabledReport = await dryRunWithRootSelection({ enabled: false })
  assert.equal(disabledReport.dryRun.evidence.expansion.rootSelectionReport.mode, 'disabled')
}

// F1c — 同父去重的条数也必须走到 dry-run 证据里,理由同上:`summarizeBomExpansionForEvidence`
// 是一张白名单投影,summary 上的键不写进去就永远到不了操作员眼前,而这个数是「重拉之后行数
// 变少」的唯一解释。两条 active bomHead 指着同一条明细,正是差异A(展开器 banner 自承的重复
// 来源)的形状。
async function testCollapsedSiblingCountReachesDryRunEvidence() {
  const source = createSourceAdapter(childBomPlmData({
    DN_PDM_BomHeadInfo: [
      { part_id: 'PART-A', bom_id: 'BOM-A', SysVer: 'V1', bom_able: true },
      { part_id: 'PART-A', bom_id: 'BOM-A2', SysVer: 'V1', bom_able: true },
    ],
    DN_PDM_BomDetailsInfo: [
      { bom_pid: 'BOM-A', part_id: 'PART-B', Bom_ExAttr1: '3' },
      { bom_pid: 'BOM-A2', part_id: 'PART-B', Bom_ExAttr1: '3' },
    ],
  }))
  const records = createRecordsApi()
  const dryRun = await dryRunStockPreparationAction({
    action: normalizeStockPreparationActionConfig(baseAction()),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: createMemoryStorage(),
    plannedAt: '2026-09-11T09:00:00.000Z',
  })
  assert.equal(dryRun.status, 'ready')
  assert.equal(dryRun.counts.add, 2, '根 + 一个子件:第二条 bomHead 的同键子件被同父去重吃掉')
  assert.equal(
    dryRun.evidence.expansion.duplicateSiblingsCollapsed,
    1,
    '合并条数进 dry-run 证据 —— 操作员分得清「PLM 少了件」和「我们按老系统合并了」',
  )
  const evidenceJson = JSON.stringify(dryRun.evidence)
  assert.equal(evidenceJson.includes('B-001'), false, '证据里只有计数,没有图号')
  assert.equal(evidenceJson.includes('Bolt'), false, '证据里只有计数,没有名称')

  // 反向:没合并过的那次 dry-run 证据不长这个键(与改前逐字节相同)。
  const clean = await dryRunStockPreparationAction({
    action: normalizeStockPreparationActionConfig(baseAction()),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(childBomPlmData()).adapter,
    recordsApi: createRecordsApi().recordsApi,
    tokenStore: createMemoryStorage(),
    plannedAt: '2026-09-11T09:00:00.000Z',
  })
  assert.equal('duplicateSiblingsCollapsed' in clean.evidence.expansion, false)
}

async function testSeparateSiblingSpecsSurvivePullAndRepair() {
  const action = baseAction()
  const plan = PLM_STOCK_PREPARATION_BOM_READ_PLAN
  action.source.readPlan = { ...plan, part: { ...plan.part, specField: 'Specification' } }
  const data = childBomPlmData()
  const bolt = data.DN_PDM_PartLibraryInfo[1]
  bolt.Specification = 'M8'
  data.DN_PDM_PartLibraryInfo.push(
    { ...bolt, OBJ_ID: 'PART-D', Specification: 'M10' },
    { OBJ_ID: 'PART-C', IdentityNo: 'C-001', IdentityName: 'Nut', SysVer: 'V1' },
  )
  data.DN_PDM_BomHeadInfo.push({ part_id: 'PART-B', bom_id: 'BOM-B', SysVer: 'V1', bom_able: true })
  const details = data.DN_PDM_BomDetailsInfo
  details.unshift({ ...details[0], part_id: 'PART-D' })
  details.push({ bom_pid: 'BOM-B', part_id: 'PART-C', Bom_ExAttr1: '4' })

  async function pull(existing) {
    const records = createRecordsApi({ existing })
    const input = {
      action, parameters: { projectNo: 'P-001' }, sourceAdapter: createSourceAdapter(data).adapter,
      recordsApi: records.recordsApi, tokenStore: createMemoryStorage(),
    }
    const preview = await dryRunStockPreparationAction(input)
    assert.equal(preview.status, 'ready')
    assert.equal(preview.counts.add, 4 - existing.length)
    assert.equal(preview.counts.skip, existing.length)
    assert.equal(preview.counts.manual_confirm, 0)
    const result = await applyStockPreparationAction({
      ...input, dryRunToken: preview.dryRunToken, sandboxPolicy: SANDBOX_POLICY, permission: 'write',
    })
    assert.equal(result.status, 'succeeded')
    assert.equal(result.apply.counts.created, preview.counts.add)
    assert.equal(result.apply.counts.held, 0)
    const rows = records.rows.map((record) => record.data)
    assert.equal(rows.length, 4)
    assert.equal(new Set(rows.map((row) => row.idempotencyKey)).size, 4)
    for (const [id, spec] of [[bolt.OBJ_ID, 'M8'], ['PART-D', 'M10']]) {
      const row = rows.find((entry) => entry.componentSourceId === id)
      assert.ok(row && row.componentSpec === spec && row.rawQuantity === 3 && row.totalQuantity === 6)
    }
    assert.ok(rows.some((row) => row.parentSourceId === bolt.OBJ_ID && row.rawQuantity === 4 && row.totalQuantity === 24))
    return records
  }

  for (const previousSize of [2, 3]) {
    const fresh = await pull([])
    // The old walk kept only the first sibling and its descendants.
    const previous = fresh.rows.filter(({ data: row }) => previousSize === 2
      ? !row.parentSourceId || row.componentSpec === 'M10'
      : row.componentSpec !== 'M10')
    assert.equal(previous.length, previousSize)
    const repaired = await pull(previous)
    const again = await x4DryRun({ action, plmData: data, recordsApi: repaired.recordsApi })
    assert.equal(again.counts.skip, 4)
    assert.equal(again.counts.add, 0)
    assert.equal(again.counts.manual_confirm, 0)
    details.reverse()
  }
}

// ---------------------------------------------------------------------------------------------
// 规格 P(owner 2026-09-15)— 已撤的客户包 父组件图号 / 父组件名称 副本在**交互链**上不再落地。
//
// 与 large-bom-jobs 那条(后台链)同形:两条真实调用链经过同一个规划器,但各自从不同的 seam 取
// 「动作声明的扩展列」——交互链是 computeDryRun 里的 `extensionFieldIds: action.extensionFieldIds`,
// 后台链是 `job.actionSnapshot.extensionFieldIds`。F1c-b 曾在这里证「声明了就写进包列」;裁决之后
// 从**动作配置**出发一路走到写进目标表的那条记录上,钉的是:动作仍声明那两列、表上仍装着包
// (222 的既有形状)⇒ 记录上一个键都没有,模板对照旧有值;不声明的负控原样保留。
// ---------------------------------------------------------------------------------------------
const PARENT_PACK_COLUMN_IDS = ['ext_parentDrawingNo', 'ext_parentName']

function installedParentPackColumns() {
  return PARENT_PACK_COLUMN_IDS.map((fieldId) => ({
    logicalId: fieldId,
    name: fieldId,
    type: 'string',
    property: {
      stockPreparation: {
        ownership: 'plm_system',
        preserveOnRefresh: false,
        required: false,
        key: false,
        extension: true,
        packId: 'factory-a-rehearsal',
        packVersion: '1.0.0',
      },
    },
  }))
}

// 父件的 IdentityName 带空格:F1c 把**当前组件**那一侧切成 名称 + 规格,父件这一侧老系统从不切。
// 所以 父组件名称 应当是全串 'Assembly DN1200',这条也顺带钉住包列没有偷偷去拿切过的首段。
function parentPackPlmData() {
  return childBomPlmData({
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly DN1200', Material: 'Steel', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'B-001', IdentityName: 'Bolt', Material: 'Iron', SysVer: 'V1' },
    ],
  })
}

async function pullParentPackRowsWith(action) {
  const source = createSourceAdapter(parentPackPlmData())
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const installedFieldProperties = installedParentPackColumns()
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    plannedAt: '2026-09-12T09:00:00.000Z',
  })
  assert.equal(dryRun.status, 'ready')
  assert.equal(dryRun.counts.add, 2, '根 + 一个子件')
  const applied = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: source.adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    permission: 'write',
  })
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.apply.counts.created, 2)
  return records.calls.filter((call) => call[0] === 'createRecord').map((call) => call[1].data)
}

async function testRetiredParentPackColumnsDoNotReachTheInteractiveChain() {
  const declared = await pullParentPackRowsWith(normalizeStockPreparationActionConfig(
    baseAction({ extensionFieldIds: PARENT_PACK_COLUMN_IDS }),
  ))
  const child = declared.find((data) => data.componentSourceId === 'PART-B')
  const root = declared.find((data) => data.componentSourceId === 'PART-A')
  assert.ok(child && root, '这批写进目标表的是一根一子')
  // 正本:模板对照旧。
  assert.equal(child.parentComponentCode, 'A-001', '交互链把 父组件图号 写进模板列 parentComponentCode')
  assert.equal(child.parentComponentName, 'Assembly DN1200', '父组件名称 是父件**未切分**的全串(老系统 754-755 口径)')
  // 已撤的那一对:动作声明了、表上装着包,写进目标表的记录上仍然一个键都没有。
  for (const data of declared) {
    for (const fieldId of PARENT_PACK_COLUMN_IDS) {
      assert.equal(Object.prototype.hasOwnProperty.call(data, fieldId), false, data.componentSourceId + ': 已撤的 ' + fieldId + ' 不再写进目标表')
    }
    assert.deepEqual(Object.keys(data).filter((key) => key.startsWith('ext_')), [], data.componentSourceId + ': 只声明那两列 ⇒ 没有任何 ext_ 键')
  }
  for (const fieldId of ['parentComponentCode', 'parentComponentName']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(root, fieldId),
      false,
      '根行无父 ⇒ ' + fieldId + ' 连键都没有,不写空串',
    )
  }

  // 负控原样保留:动作没声明这两列(表上照样装着包)⇒ 交互链一个 ext_ 键都不写,模板对照旧。
  // 声明与不声明在这两列上如今同判 —— 都不写。
  const undeclared = await pullParentPackRowsWith(normalizeStockPreparationActionConfig(baseAction()))
  for (const data of undeclared) {
    assert.deepEqual(
      Object.keys(data).filter((key) => key.startsWith('ext_')),
      [],
      '没声明扩展列的动作写不出任何 ext_ 列',
    )
  }
  assert.equal(
    undeclared.find((data) => data.componentSourceId === 'PART-B').parentComponentCode,
    'A-001',
    '模板列照旧 —— 不声明与声明在这两列上同判',
  )
}

// ---------------------------------------------------------------------------------------------
// X4 (222/r34): the dry-run revision is a function of WHAT the batch contains, never of the order
// two incidental reads handed it back in.
//
// THE FIELD SHAPE THESE CASES REPRODUCE: a project with 581 existing rows answered four consecutive
// READ-ONLY dry-runs with identical counts (update 579 / skip 2) and 1490 byte-identical leaf keys,
// and four DIFFERENT revisions that then began repeating — a permutation of a finite set, not a
// clock. Apply re-expands and re-reads before comparing, so every `--apply` 409'd
// TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH on a batch nobody had touched.
// ---------------------------------------------------------------------------------------------
const X4_PLANNED_AT = '2026-06-04T09:00:00.000Z'
// ONE pull stamps every row it touched with the SAME 最近刷新时间 — which is precisely why a refresh
// stamp cannot order rows: it does not tell them apart. It rides in as CONTENT (R-c asserts it).
const X4_EXISTING_REFRESH_STAMP = '2026-09-10T22:10:00.000Z'
const X4_ROOT_SEEDS = [
  { componentSourceId: 'PART-A', componentCode: 'A-001', componentName: 'Assembly', material: 'Steel', quantity: '2' },
  { componentSourceId: 'PART-B', componentCode: 'B-001', componentName: 'Bolt', material: 'Iron', quantity: '3' },
  { componentSourceId: 'PART-C', componentCode: 'C-001', componentName: 'Cover', material: 'Alu', quantity: '4' },
]

// Three order roots, so the read order is something the fixture can actually vary.
function multiRootPlmData(overrides = {}) {
  return basePlmData({
    DN_PDM_OrderDetailInfo: X4_ROOT_SEEDS.map((seed) => ({
      order_id: 'ORDER-1',
      part_id: seed.componentSourceId,
      quantity: seed.quantity,
    })),
    DN_PDM_PartLibraryInfo: X4_ROOT_SEEDS.map((seed) => ({
      OBJ_ID: seed.componentSourceId,
      IdentityNo: seed.componentCode,
      IdentityName: seed.componentName,
      Material: seed.material,
      SysVer: 'V1',
    })),
    ...overrides,
  })
}

// The SAME batch, handed back in the opposite order — the one thing an MSSQL read with no total
// order over equal sort numbers is free to do between two calls.
function reshuffledPlmData(data) {
  const out = clone(data)
  for (const key of Object.keys(out)) if (Array.isArray(out[key])) out[key].reverse()
  return out
}

function x4ExistingRowData(seed, overrides = {}) {
  return {
    projectNo: 'P-001',
    idempotencyKey: JSON.stringify({
      projectNo: 'P-001',
      componentSourceId: seed.componentSourceId,
      parentSourceId: null,
      path: [seed.componentSourceId],
    }),
    componentSourceId: seed.componentSourceId,
    parentSourceId: null,
    path: JSON.stringify([seed.componentSourceId]),
    depth: 0,
    componentCode: seed.componentCode,
    componentName: seed.componentName,
    material: seed.material,
    sourceVersion: 'V1',
    rawQuantity: Number(seed.quantity),
    totalQuantity: Number(seed.quantity),
    active: true,
    lastPlmRefreshAt: X4_EXISTING_REFRESH_STAMP,
    lastPlmRefreshRunId: 'run-r33',
    notes: 'operator note ' + seed.componentSourceId,
    ...overrides,
  }
}

// Host row shape #1 — what the multitable records service actually returns: the payload lives under
// `data`, so `unmapRecordFields` projects the record down to its columns and the record id never
// reaches the revision. Identity there is the idempotencyKey.
function x4ExistingRecords(overridesByComponent = {}) {
  return X4_ROOT_SEEDS.map((seed, index) => ({
    id: 'rec_' + (index + 1),
    sheetId: 'sheet_stock',
    version: 1,
    data: x4ExistingRowData(seed, overridesByComponent[seed.componentSourceId] || {}),
  }))
}

// Host row shape #2 — a records API that answers with FLAT rows. `unmapRecordFields` passes those
// through whole, so `id` IS part of the hashed row here, and it is the identity the canonical order
// uses. Both shapes have to be order-blind; only this one exercises the id branch.
function createFlatRecordsApi(rows) {
  return {
    async queryRecords(input = {}) {
      return rows
        .filter((row) => Object.entries(input.filters || {}).every(([field, value]) => row[field] === value))
        .map(clone)
    },
    async createRecord() {
      throw new Error('X4 read-only fixture: createRecord must not be reached')
    },
    async patchRecord() {
      throw new Error('X4 read-only fixture: patchRecord must not be reached')
    },
  }
}

async function x4DryRun({ plmData = multiRootPlmData(), recordsApi, action = baseAction() } = {}) {
  return dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(plmData).adapter,
    recordsApi,
    tokenStore: createMemoryStorage(),
    plannedAt: X4_PLANNED_AT,
  })
}

async function testMultiPageNestedRevisionIsAtomic() {
  const existing = Array.from({ length: 1001 }, (_, i) => foreignProjectRow('P-001', 'old-' + i, { active: false }))
  async function preview(value, turn) {
    const shared = { value }
    const { recordsApi } = createRecordsApi({ existing })
    const query = recordsApi.queryRecords
    recordsApi.queryRecords = async (input) => {
      const page = await query(input)
      if (input.filters.projectNo) {
        for (const row of page) row.data.extra = shared
      } else if (turn && page.length < input.limit) {
        const mutate = () => { shared.value += 1 }
        setImmediate(turn === 1 ? mutate : () => setImmediate(mutate))
      }
      return page
    }
    return (await x4DryRun({ recordsApi })).revision
  }
  const before = await preview(0)
  assert.notEqual(await preview(1), before)
  for (const turn of [1, 2]) assert.equal(await preview(0, turn), before)
}

async function testMultiPageRevisionLeavesTimeForInteractiveEdits() {
  const existing = [
    x4ExistingRowData(X4_ROOT_SEEDS[0], { totalQuantity: 1 }),
    ...Array.from({ length: 1000 }, (_, i) => foreignProjectRow('P-001', 'old-' + i, { active: false })),
  ]
  const records = createRecordsApi({ existing })
  const query = records.recordsApi.queryRecords
  // A nested value can alias the reader. Hash it once, before yielding.
  const visits = []
  records.recordsApi.queryRecords = async (input) => {
    const page = await query(input)
    if (input.filters.projectNo && input.offset === 0) {
      let turns = 0
      setImmediate(() => {
        turns += 1
        setImmediate(() => { turns += 1 })
      })
      page[0].data.extra = {
        get value() {
          visits.push(turns)
          return 1
        },
      }
    }
    return page
  }
  const input = {
    action: baseAction(), parameters: { projectNo: 'P-001' }, sourceAdapter: createSourceAdapter().adapter,
    recordsApi: records.recordsApi, tokenStore: createMemoryStorage(), plannedAt: X4_PLANNED_AT,
  }
  const apply = (preview) => applyStockPreparationAction({
    ...input, dryRunToken: preview.dryRunToken, permission: 'write', sandboxPolicy: SANDBOX_POLICY,
  })
  const before = await dryRunStockPreparationAction(input)
  assert.deepEqual(before.counts, { add: 0, update: 1, skip: 1000, inactive: 0, manual_confirm: 0 })
  assert.deepEqual(visits, [0], 'preview hashes the unique nested row once before yielding')
  records.rows[0].data.notes = 'concurrent edit'
  records.rows[0].version += 1
  await assert.rejects(() => apply(before), { status: 409, code: 'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH' })
  assertNoWrites(records, 'a stale preview must not write')
  assert.deepEqual(visits, [0, 0], 'apply independently rereads and hashes the changed row')
  const fresh = await dryRunStockPreparationAction(input)
  assert.notEqual(fresh.revision, before.revision)
  assert.equal((await apply(fresh)).apply.counts.updated, 1)
  assert.equal(records.rows[0].data.notes, 'concurrent edit')
  assert.equal(records.rows[0].version, 3)

  // Scalar pages yield after the source digest and plan, then between each
  // pair of 128-row blocks (1,001 existing rows, seven further turns).
  for (const turn of [1, 2, 3, 9]) {
    const controller = new AbortController()
    records.recordsApi.queryRecords = async (request) => {
      const page = await query(request)
      if (!request.filters.projectNo && page.length < request.limit) {
        let remaining = turn
        const tick = () => {
          if (--remaining) setImmediate(tick)
          else controller.abort()
        }
        setImmediate(tick)
      }
      return page
    }
    const tokenStore = createMemoryStorage()
    await assert.rejects(() => dryRunStockPreparationAction({ ...input, signal: controller.signal, tokenStore }),
      { code: 'GOVERNED_ENTRY_ABORTED', failureStage: 'plan', errorClass: 'aborted' })
    assert.equal(tokenStore.map.size, 0)
  }
}

// R-a. Same expanded batch, two source orders => one revision.
async function testDryRunRevisionIsBlindToExpandedRowOrder() {
  const forward = await x4DryRun({ recordsApi: createRecordsApi().recordsApi })
  const reshuffled = await x4DryRun({
    plmData: reshuffledPlmData(multiRootPlmData()),
    recordsApi: createRecordsApi().recordsApi,
  })

  assert.equal(forward.status, 'ready')
  assert.equal(forward.counts.add, 3, 'three order roots expand to three rows')
  assert.deepEqual(reshuffled.counts, forward.counts, 'a reshuffled read plans the same batch')
  assert.equal(
    reshuffled.revision,
    forward.revision,
    'the same expanded batch in two source orders hashes to ONE revision',
  )

  // …and the permutation is REAL rather than a fixture that never varied, stated through the same
  // hasher: the two orders hashed AS THEY ARRIVE (what buildRevision used to do) are two digests.
  const asRead = X4_ROOT_SEEDS.map((seed) => x4ExistingRowData(seed))
  assert.notEqual(
    tableActionInternals.hashJson(asRead),
    tableActionInternals.hashJson(asRead.slice().reverse()),
    'hashing an array as-read is order-sensitive — that is the bug this test would miss otherwise',
  )
}

// R-b. Same existing rows, two records-read orders => one revision. Both host row shapes.
async function testDryRunRevisionIsBlindToExistingRowOrder() {
  const forwardRecords = createRecordsApi({ existing: x4ExistingRecords() })
  const reshuffledRecords = createRecordsApi({ existing: x4ExistingRecords().reverse() })
  assert.notDeepEqual(
    forwardRecords.rows.map((record) => record.id),
    reshuffledRecords.rows.map((record) => record.id),
    'the fixture really does hand the existing rows back in two different orders',
  )

  const forward = await x4DryRun({ recordsApi: forwardRecords.recordsApi })
  const reshuffled = await x4DryRun({ recordsApi: reshuffledRecords.recordsApi })
  assert.equal(forward.status, 'ready')
  assert.deepEqual(reshuffled.counts, forward.counts, 'a reshuffled existing-row read plans the same batch')
  assert.equal(
    reshuffled.revision,
    forward.revision,
    'existing rows returned in two page orders hash to ONE revision',
  )

  // The flat-row host: `id` is part of the row here and is the identity the order is built on.
  const flatRows = X4_ROOT_SEEDS.map((seed, index) => ({ id: 'rec_' + (index + 1), ...x4ExistingRowData(seed) }))
  const flatForward = await x4DryRun({ recordsApi: createFlatRecordsApi(flatRows) })
  const flatReshuffled = await x4DryRun({ recordsApi: createFlatRecordsApi(flatRows.slice().reverse()) })
  assert.equal(flatForward.status, 'ready')
  assert.equal(
    flatReshuffled.revision,
    flatForward.revision,
    'a host that answers with flat rows is order-blind too (record id is the identity there)',
  )
}

// R-c. The pre-existing promise, unweakened: any row value that moves moves the revision. Order was
// removed from the hash; CONTENT was not reduced, deduped or rounded away.
async function testDryRunRevisionStillMovesWhenAnyRowValueMoves() {
  const baseline = await x4DryRun({ recordsApi: createRecordsApi({ existing: x4ExistingRecords() }).recordsApi })

  // (1) one EXPANDED row's value changes (PLM quantity 4 -> 9 on PART-C).
  const shiftedSource = multiRootPlmData()
  shiftedSource.DN_PDM_OrderDetailInfo = shiftedSource.DN_PDM_OrderDetailInfo.map((detail) => (
    detail.part_id === 'PART-C' ? { ...detail, quantity: '9' } : detail
  ))
  const expandedShift = await x4DryRun({
    plmData: shiftedSource,
    recordsApi: createRecordsApi({ existing: x4ExistingRecords() }).recordsApi,
  })
  assert.notEqual(expandedShift.revision, baseline.revision, 'one expanded row value moves the revision')

  // (2) one EXISTING row's value changes — and deliberately a column the PLAN cannot see: the run
  // band (最近刷新时间) is excluded from the refresh comparison, so the counts are identical and the
  // ONLY thing that could move the revision is the row content itself.
  const stampShift = await x4DryRun({
    recordsApi: createRecordsApi({
      existing: x4ExistingRecords({ 'PART-B': { lastPlmRefreshAt: '2026-09-11T01:02:03.000Z' } }),
    }).recordsApi,
  })
  assert.deepEqual(stampShift.counts, baseline.counts, 'the run band does not change what will be written')
  assert.notEqual(stampShift.revision, baseline.revision, 'one existing row value moves the revision anyway')

  // (3) same, on a HUMAN column the refresh never writes.
  const noteShift = await x4DryRun({
    recordsApi: createRecordsApi({
      existing: x4ExistingRecords({ 'PART-A': { notes: 'operator changed the note' } }),
    }).recordsApi,
  })
  assert.deepEqual(noteShift.counts, baseline.counts)
  assert.notEqual(noteShift.revision, baseline.revision, 'a human column edit moves the revision too')
}

// R-d. End to end, the 222 failure itself: dry-run on order A, apply re-expands and re-reads in
// order B. Before X4 this was a 409 on a batch nobody touched.
async function testApplyAcceptsATokenWhenBothRecomputedReadsCameBackReshuffled() {
  const storage = createMemoryStorage()
  const records = createRecordsApi({ existing: x4ExistingRecords() })
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(multiRootPlmData()).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.status, 'ready')
  assert.equal(dryRun.canApply, true)

  // BOTH reads come back in the other order for the apply-side recompute. Same rows, same store —
  // only the order of the array the reads produce.
  records.rows.reverse()
  const result = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(reshuffledPlmData(multiRootPlmData())).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'write',
  })

  assert.equal(result.status, 'succeeded', 'a reshuffled recompute applies instead of 409ing')
  assert.equal(Number(result.apply.counts.failed || 0), 0, 'and nothing failed on the way in')
  assert.equal(
    JSON.stringify(result.evidence).includes('P-001'),
    false,
    'apply evidence stays values-free',
  )
}

// R-e. The tie-breaker, made load-bearing. Two expanded rows can legitimately share ONE
// idempotencyKey — duplicate_expanded_key is a planned-for shape here, not a corruption — and
// identity alone leaves them TIED. A tied sort keeps INPUT order, i.e. exactly the nondeterminism
// X4 removes, so the canonical order breaks ties on the row's own content.
//
// SCOPE, stated: one duplicate GROUP, i.e. the tie-breaker INSIDE a group. Several groups reorder
// the planner's own diagnostics arrays as well, which is a different seam with its own case —
// testDryRunRevisionIsBlindToTheOrderOfSeveralDuplicateGroups.
async function testDryRunRevisionIsBlindToTheOrderInsideADuplicateKeyGroup() {
  const forward = await x4DryRun({
    plmData: duplicateRootPlmData(),
    recordsApi: createRecordsApi().recordsApi,
  })
  const reshuffled = await x4DryRun({
    plmData: reshuffledPlmData(duplicateRootPlmData()),
    recordsApi: createRecordsApi().recordsApi,
  })

  assert.equal(forward.status, 'manual_confirm_required', 'two order lines on one part are HELD, not written')
  assert.deepEqual(reshuffled.counts, forward.counts, 'the hold is the same hold in either order')
  assert.equal(
    reshuffled.revision,
    forward.revision,
    'two rows sharing one idempotencyKey hash to ONE revision whichever came back first',
  )
}

// R-e2 (X4-c). SEVERAL duplicate groups — the seam the three-array fix did NOT reach. The review's
// `selectedPolicies` is `groups.map(...)` over the duplicate diagnostics and the planner's
// `resolvedPolicies` / `heldPolicies` are pushed as it walks the same map, so both arrays inherit
// the expansion order and both are hashed whole. Two groups, two source orders, and the revision
// moved — on a batch that is `ready`, needs no operator action, and 409'd on apply.
//
// BOTH shapes are asserted because they are reached differently: HELD needs nothing but the
// duplicate (`manual_confirm_required`, still applyable with acceptManualConfirmHold), RESOLVED is
// the plain `ready` batch a saved table-scope keep_multiple_rows policy produces.
function twoDuplicateGroupsPlmData(overrides = {}) {
  return basePlmData({
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2', sort_id: '10' },
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '3', sort_id: '20' },
      { order_id: 'ORDER-1', part_id: 'PART-B', quantity: '4', sort_id: '30' },
      { order_id: 'ORDER-1', part_id: 'PART-B', quantity: '5', sort_id: '40' },
    ],
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'B-001', IdentityName: 'Bolt', Material: 'Iron', SysVer: 'V1' },
    ],
    ...overrides,
  })
}

async function keepMultipleRowsPolicyStoreForBothGroups() {
  const storage = createMemoryStorage()
  await saveTableScopeConflictPolicies({
    action: normalizeStockPreparationActionConfig(baseAction()),
    policyStore: storage,
    approver: 'admin-user',
    request: {
      conflictType: 'duplicate_expanded_key',
      policies: [
        { fingerprint: rootPartFingerprint('P-001', 'PART-A'), policy: 'keep_multiple_rows' },
        { fingerprint: rootPartFingerprint('P-001', 'PART-B'), policy: 'keep_multiple_rows' },
      ],
    },
  })
  return storage
}

async function twoGroupDryRun({ plmData, policyStore, tokenStore, recordsApi }) {
  return dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(plmData).adapter,
    recordsApi,
    tokenStore: tokenStore || createMemoryStorage(),
    policyStore,
    plannedAt: X4_PLANNED_AT,
  })
}

async function testDryRunRevisionIsBlindToTheOrderOfSeveralDuplicateGroups() {
  // (1) HELD: two groups, no policy at all. Applyable (acceptManualConfirmHold), so a moving
  // revision is a 409 an operator can actually hit.
  const heldForward = await twoGroupDryRun({
    plmData: twoDuplicateGroupsPlmData(),
    recordsApi: createRecordsApi().recordsApi,
  })
  const heldReshuffled = await twoGroupDryRun({
    plmData: reshuffledPlmData(twoDuplicateGroupsPlmData()),
    recordsApi: createRecordsApi().recordsApi,
  })
  assert.equal(heldForward.status, 'manual_confirm_required')
  assert.equal(heldForward.canApply, true, 'a held duplicate batch still mints a token')
  assert.equal(
    heldForward.evidence.plan.duplicateExpandedKeyResolution.heldGroupCount,
    2,
    'the fixture really does produce TWO held groups (one group would not exercise this)',
  )
  assert.deepEqual(heldReshuffled.counts, heldForward.counts)
  assert.equal(
    heldReshuffled.revision,
    heldForward.revision,
    'two HELD duplicate groups hash to ONE revision in either source order',
  )

  // (2) RESOLVED: the same two groups with a saved table-scope keep_multiple_rows policy. Plain
  // `ready`, nothing for an operator to accept — and this is the shape that 409'd before X4-c.
  const resolvedForward = await twoGroupDryRun({
    plmData: twoDuplicateGroupsPlmData(),
    policyStore: await keepMultipleRowsPolicyStoreForBothGroups(),
    recordsApi: createRecordsApi().recordsApi,
  })
  const resolvedReshuffled = await twoGroupDryRun({
    plmData: reshuffledPlmData(twoDuplicateGroupsPlmData()),
    policyStore: await keepMultipleRowsPolicyStoreForBothGroups(),
    recordsApi: createRecordsApi().recordsApi,
  })
  assert.equal(resolvedForward.status, 'ready')
  assert.equal(resolvedForward.counts.add, 4)
  assert.equal(
    resolvedForward.evidence.plan.duplicateExpandedKeyResolution.resolvedGroupCount,
    2,
    'both groups are auto-resolved — no operator action is involved in this path',
  )
  assert.deepEqual(resolvedReshuffled.counts, resolvedForward.counts)
  assert.equal(
    resolvedReshuffled.revision,
    resolvedForward.revision,
    'two RESOLVED duplicate groups hash to ONE revision in either source order',
  )

  // …and the permutation is real: the two orders put the groups' fingerprints on the wire in
  // opposite order, which is exactly what used to reach the hash.
  const forwardFingerprints = resolvedForward.evidence.plan.duplicateExpandedKeyResolution
    .resolvedPolicies.map((row) => row.fingerprint)
  const reshuffledFingerprints = resolvedReshuffled.evidence.plan.duplicateExpandedKeyResolution
    .resolvedPolicies.map((row) => row.fingerprint)
  assert.notDeepEqual(
    forwardFingerprints,
    reshuffledFingerprints,
    'the planner summary the CALLER sees keeps its expansion order — only the hash copy is sorted',
  )
  assert.deepEqual(
    forwardFingerprints.slice().sort(),
    reshuffledFingerprints.slice().sort(),
    '…and it is the same two groups either way',
  )

  // (3) END TO END, the 222 failure on this shape: dry-run on order A, apply re-expands in order B.
  const storage = await keepMultipleRowsPolicyStoreForBothGroups()
  const records = createRecordsApi()
  const action = baseAction()
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(twoDuplicateGroupsPlmData()).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.status, 'ready')
  const result = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(reshuffledPlmData(twoDuplicateGroupsPlmData())).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    policyStore: storage,
    permission: 'write',
    acceptDuplicateResolution: true,
  })
  assert.equal(result.status, 'succeeded', 'a reshuffled recompute of a two-group batch applies instead of 409ing')
  assert.equal(Number(result.apply.counts.created || 0), 4)
}

// R-f. The third hashed array. `rowErrors` is a BOUNDED SAMPLE taken in production order, so two
// reads of the same broken batch can retain the same entries in a different order. It carries no
// row identity at all (the entries are values-free {type, field, depth, relation} stanzas), so its
// canonical order is its content — and the two entries below are DIFFERENT stanzas, which is what
// makes the ordering observable rather than a no-op on identical objects.
async function testDryRunRevisionIsBlindToRowErrorOrder() {
  const brokenBatch = () => basePlmData({
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'B-001', IdentityName: 'Bolt', Material: 'Iron', SysVer: 'V1' },
    ],
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2' },
      { order_id: 'ORDER-1', part_id: 'PART-B', quantity: 'not-a-number' },
      { order_id: 'ORDER-1', part_id: 'PART-MISSING', quantity: '1' },
    ],
  })

  const forward = await x4DryRun({ plmData: brokenBatch(), recordsApi: createRecordsApi().recordsApi })
  const reshuffled = await x4DryRun({
    plmData: reshuffledPlmData(brokenBatch()),
    recordsApi: createRecordsApi().recordsApi,
  })

  assert.equal(forward.status, 'manual_confirm_required')
  assert.equal(forward.counts.manual_confirm, 2, 'two DIFFERENT row errors — a bad quantity and a missing part')
  assert.deepEqual(reshuffled.counts, forward.counts)
  assert.equal(
    reshuffled.revision,
    forward.revision,
    'the same retained row-error sample in two orders hashes to ONE revision',
  )
}

// X5. THE RESIDUAL R-f NAMED, and the 409 a canonical hash order could not remove.
//
// Past the cap the rowError array is a SAMPLE, and until X5 it was the sample the source happened
// to produce first. With one slot, a batch holding one bad quantity and one missing part kept the
// bad quantity read one way and the missing part read the other — and the planner emits one
// manual_confirm decision per RETAINED entry, so the two dry-runs previewed genuinely different
// plans (`conflictTypes` [add_missing, invalid_quantity] vs [add_missing, missing_component]).
// Different plans MUST hash differently; the fix had to be in the expander's SELECTION, which now
// keeps the N entries that sort first by row identity (stock-preparation-bom-expansion.cjs,
// ROW_ERROR_IDENTITY_FIELDS). This is the end-to-end statement of that: same batch, two source
// orders, one revision, one conflictTypes, and an apply that goes through.
//
// `rowErrorLimit: 1` is a REAL action-config key (testRowErrorLimitIsAConditionalActionConfigKey),
// not a test hook — it is how a two-row fixture stands in for a 40k-position project past 5000.
function x5BrokenBatchPlmData() {
  return basePlmData({
    DN_PDM_PartLibraryInfo: [
      { OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' },
      { OBJ_ID: 'PART-B', IdentityNo: 'B-001', IdentityName: 'Bolt', Material: 'Iron', SysVer: 'V1' },
    ],
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2' },
      { order_id: 'ORDER-1', part_id: 'PART-B', quantity: 'not-a-number' },
      { order_id: 'ORDER-1', part_id: 'PART-MISSING', quantity: '1' },
    ],
  })
}

async function testATruncatedRowErrorSamplePlansTheSameWayInEitherSourceOrder() {
  const action = baseAction({ rowErrorLimit: 1 })
  const forward = await x4DryRun({
    action,
    plmData: x5BrokenBatchPlmData(),
    recordsApi: createRecordsApi().recordsApi,
  })
  const reshuffled = await x4DryRun({
    action,
    plmData: reshuffledPlmData(x5BrokenBatchPlmData()),
    recordsApi: createRecordsApi().recordsApi,
  })

  // The cap fired, and the overflow facts are the TRUE totals on both sides — the sample lost an
  // entry, the counts lost nothing.
  assert.equal(forward.evidence.expansion.rowErrorsTruncated, true, 'one slot for two defects: the cap really fired')
  assert.equal(forward.evidence.expansion.rowErrorsRetained, 1)
  assert.deepEqual(
    forward.evidence.expansion.rowErrorTypeCounts,
    { invalid_quantity: 1, missing_component: 1 },
    'both defects are counted however few were retained',
  )
  // The overflow stanza and the type vocabulary, key by key. NOT the whole expansion stanza: the
  // read trace (`readDiagnostics`) records the per-object row counts IN READ ORDER and legitimately
  // differs between the two orders — it is a trace of the reads, not a projection of the batch, and
  // the revision does not hash it.
  for (const key of ['rowErrorsTruncated', 'rowErrorsTotal', 'rowErrorsRetained', 'rowErrorTypeCounts', 'errorTypes']) {
    assert.deepEqual(
      reshuffled.evidence.expansion[key],
      forward.evidence.expansion[key],
      `the overflow stanza is order-blind: ${key}`,
    )
  }

  // THE PLAN — the thing X4 could not make agree, because the two plans really were different.
  assert.deepEqual(
    forward.evidence.plan.conflictTypes,
    ['add_missing', 'invalid_quantity'],
    'the retained entry is the identity-first one, so the plan is the same plan in either order',
  )
  assert.deepEqual(reshuffled.evidence.plan.conflictTypes, forward.evidence.plan.conflictTypes)
  assert.deepEqual(reshuffled.counts, forward.counts)
  assert.equal(reshuffled.revision, forward.revision, 'one batch, two source orders, ONE revision')

  // End to end: dry-run reads order A, apply re-expands in order B and must still recognise its own
  // token. Before X5 this was `does not match the current dry-run revision` — a 409 on a batch
  // nobody had touched.
  const storage = createMemoryStorage()
  const records = createRecordsApi()
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(x5BrokenBatchPlmData()).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.status, 'manual_confirm_required')
  assert.equal(dryRun.revision, forward.revision)

  const result = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(reshuffledPlmData(x5BrokenBatchPlmData())).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'write',
    // The hold is REAL and stays a hold — this test is about the token surviving the reshuffle, not
    // about waving the manual-confirm gate through.
    acceptManualConfirmHold: true,
  })
  assert.equal(result.status, 'partial', 'the apply runs instead of 409ing on a batch nobody touched')
  assert.equal(Number(result.apply.counts.created || 0), 1, 'the add row is written')
  assert.equal(Number(result.apply.counts.held || 0), 1, 'and the manual-confirm row is still held')
  assert.equal(Number(result.apply.counts.failed || 0), 0)
}

// R-g. The other half of the bound: the canonical order is for the HASH ONLY. `computeDryRun`
// hands `expansion` and `existingRows` back BY REFERENCE, and the row order the planner sees is the
// order the apply writer creates rows in — i.e. the order the operator will read the 备料表 in. A
// sort that leaked out of the hash would silently re-order the customer's sheet.
//
// The fixture is chosen so the two orders CANNOT be confused: the source hands the batch back
// C, B, A, while the canonical (idempotencyKey) order is A, B, C.
async function testTheCanonicalHashOrderNeverReordersWhatGetsWritten() {
  const storage = createMemoryStorage()
  const records = createRecordsApi()
  const action = baseAction()
  const plmData = reshuffledPlmData(multiRootPlmData())

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(plmData).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.counts.add, 3)

  const result = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(plmData).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'write',
  })
  assert.equal(result.status, 'succeeded')

  const written = records.calls
    .filter((call) => call[0] === 'createRecord')
    .map((call) => call[1].data.componentSourceId)
  assert.deepEqual(
    written,
    ['PART-C', 'PART-B', 'PART-A'],
    'rows are written in SOURCE order — the hash sort never reaches the writer',
  )

  // …and the copy stated DIRECTLY on the seam that sorts, because the end-to-end half above
  // cannot prove it: this module plans BEFORE it hashes, so an in-place sort would not move
  // ITS writes. The consumer that would move is the one reading `expansion.rows` AFTER the
  // revision exists — `prepareStockPreparationMvpSnapshot` returns that very array as
  // `expansionResult`, i.e. the snapshot line order, and the large-BOM boundedPreview slices it.
  const hashedRows = ['PART-C', 'PART-B', 'PART-A'].map((componentSourceId) => x4ExistingRowData({
    componentSourceId,
    componentCode: componentSourceId + '-CODE',
    componentName: componentSourceId + ' name',
    material: 'Steel',
    quantity: '2',
  }))
  const hashedExisting = hashedRows.slice().reverse()
  const beforeHashing = clone({ rows: hashedRows, existingRows: hashedExisting })
  tableActionInternals.buildRevision({
    action: ROW_ERROR_REVISION_ACTION,
    parameters: { projectNo: 'P-001' },
    expansion: { status: 'ready', rows: hashedRows, errors: [], rowErrors: [] },
    existingRows: hashedExisting,
    conflictPolicyReview: null,
    plan: null,
  })
  assert.deepEqual(
    { rows: hashedRows, existingRows: hashedExisting },
    beforeHashing,
    'buildRevision hashes a COPY — the arrays it was handed keep their production order',
  )
}

// ---------------------------------------------------------------------------------------------
// X6 — 来料没这个键 ≠ 变更。#5625(大 BOM 接带)的 M2 探针形状,从动作配置一路走到 dry-run 计数与
// apply 的 patch:一批存量带 `ext_` 值(包列已装、在 plm_system 可写 band 里)、来料上**没有**这个
// 键 ⇒ counts.update 不含这些行。X6 之前每一行都是一条 update —— 默认部署真的对每行发一次
// patchRecord,并在 lastPlmConflictSummary 写下点名 ext_ 列、而 patch 里没有它的理由;配了生产策略
// 的部署则被 maxCleanRows 拦成 403。M1(把收窄去掉)⇒ 本用例红。
// ---------------------------------------------------------------------------------------------
const X6_EXT_FIELD_ID = 'ext_designer'

function installedX6ExtColumn() {
  return [{
    logicalId: X6_EXT_FIELD_ID,
    name: X6_EXT_FIELD_ID,
    type: 'string',
    property: {
      stockPreparation: {
        ownership: 'plm_system',
        preserveOnRefresh: false,
        required: false,
        key: false,
        extension: true,
        packId: 'factory-a-rehearsal',
        packVersion: '1.0.0',
      },
    },
  }]
}

async function testX6DryRunDoesNotCountRowsWhoseIntakeLacksTheExtColumn() {
  // 三条存量根行,ext_ 列上三种真实形状:有值 / 有值 / 空串(F1c-b 终审 r2 的根行)。来料(multiRoot
  // 展开)上没有任何 ext_ 键 —— 没有映射、也没有派生这一列的规则。
  const existingShapes = {
    'PART-A': { [X6_EXT_FIELD_ID]: '设计员甲' },
    'PART-B': { [X6_EXT_FIELD_ID]: '设计员乙' },
    'PART-C': { [X6_EXT_FIELD_ID]: '' },
  }
  const installedFieldProperties = installedX6ExtColumn()
  const action = baseAction()

  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(multiRootPlmData()).adapter,
    recordsApi: createRecordsApi({ existing: x4ExistingRecords(existingShapes) }).recordsApi,
    tokenStore: createMemoryStorage(),
    installedFieldProperties,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.status, 'ready')
  // 这一列**确实在**比较 band 里 —— 不然下面的 update:0 是空话。
  assert.ok(dryRun.evidence.plan.plmSystemFields.includes(X6_EXT_FIELD_ID), '包列在 plm_system 可写/比较 band 里')
  assert.deepEqual(
    dryRun.counts,
    { add: 0, update: 0, skip: 3, inactive: 0, manual_confirm: 0 },
    '来料不带 ext_ 键 ⇒ 三条存量都是 SKIP(X6 之前 update:3,每条都是空 update)',
  )
  assert.equal(JSON.stringify(dryRun.evidence).includes('设计员'), false, 'dry-run 证据不带 ext_ 列的值')

  // 对照:同一批里一条行的 PLM 数量变了 ⇒ 那一行照常 update,另外两行仍 SKIP;apply 发出的 patch 里
  // 没有来料没给的 ext_ 列,理由也不点名它(#5625 代价 (b))。
  const shiftedSource = multiRootPlmData()
  shiftedSource.DN_PDM_OrderDetailInfo = shiftedSource.DN_PDM_OrderDetailInfo.map((detail) => (
    detail.part_id === 'PART-C' ? { ...detail, quantity: '9' } : detail
  ))
  const storage = createMemoryStorage()
  const records = createRecordsApi({ existing: x4ExistingRecords(existingShapes) })
  const shiftedDryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(shiftedSource).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(shiftedDryRun.status, 'ready')
  assert.deepEqual(
    shiftedDryRun.counts,
    { add: 0, update: 1, skip: 2, inactive: 0, manual_confirm: 0 },
    '真变了的那一行才 update;来料缺 ext_ 键的其余两行仍 SKIP',
  )
  const applied = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: shiftedDryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(shiftedSource).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    permission: 'write',
  })
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.apply.counts.updated, 1, 'apply 只对真变了的那一行发 patchRecord')
  const patchCalls = records.calls.filter((call) => call[0] === 'patchRecord')
  assert.equal(patchCalls.length, 1)
  const changes = patchCalls[0][1].changes
  assert.equal(Object.prototype.hasOwnProperty.call(changes, X6_EXT_FIELD_ID), false, 'patch 里没有来料没给的 ext_ 列')
  assert.equal(changes.lastPlmRefreshDecision, DECISIONS.UPDATE)
  const reason = JSON.parse(changes.lastPlmConflictSummary)
  assert.equal(reason.type, 'plm_system_refresh')
  assert.equal(reason.changedFields.includes(X6_EXT_FIELD_ID), false, 'lastPlmConflictSummary 不点名 patch 里没有的列')
  assert.ok(reason.changedFields.includes('rawQuantity'), '理由列的是真变了的列')
  // 存量的 ext_ 值原样留在表上,一个字没动。
  const untouched = records.rows.filter((record) => record.data.componentSourceId !== 'PART-C')
  assert.deepEqual(
    untouched.map((record) => record.data[X6_EXT_FIELD_ID]).sort(),
    ['设计员乙', '设计员甲'].sort(),
    '没被写的两行的 ext_ 值还是原来的',
  )
  assert.equal(records.rows.find((record) => record.data.componentSourceId === 'PART-C').data[X6_EXT_FIELD_ID], '', '被 update 的那一行的 ext_ 空串也没被动')

  // 反驳 r1 blocker A2 / B1、反驳 r2 blocker A1 / B1 —— 「没有任何一格取值改变」**不成立**;r1 的
  // 有界表述「除四列刷新戳外没有任何业务列的取值改变」仍偏宽(行级是表示层不实、批级是绝对句),r2
  // 收成带主语与边界的形式:
  //   **在 X6 之前就会被写的既有行上**,除 runPatch 的四列刷新戳(lastPlmRefreshRunId / lastPlmRefreshAt /
  //   lastPlmRefreshDecision / lastPlmConflictSummary)外,没有任何业务列的**语义**取值改变。
  //   边界一(表示层):comparator(valuesEqualForTemplateField)判等但存量落盘表示与来料不同的格
  //   (number 列存着数字串 ↔ 来料数字;string/date/select 列存着数字/布尔 ↔ 来料字符串),此前会随那次
  //   空 update 被 apply-writer 归一化重写 —— 那次 patch 是 pickFields 的**全部**已给值 plm 列 + 四列戳,
  //   不只 changed 列;X6 之后该行 SKIP,保持存量表示。这是表示层差异,不是取值差异。可达前提:存量经
  //   unmapRecordFields 只换键名、不做类型归一化,人工 / 导入 / 早期写入留下的表示可与来料不同。
  //   边界二(批级):lineage / identity 调用点收窄后 plan.valid(planner :1687 `counts[MANUAL_CONFIRM] === 0`)
  //   可由 false 翻 true;放开的是**三类**写,不止 add:
  //     (1) add —— 新建行的业务列由「整批 409 不落表」变成「落表」,见 testX6AbsentIdentityKeyDoesNotHoldTheDryRun;
  //     (2) mark_inactive —— 存量里不在本批的 active 既有行,`active` 由 true 翻成 false(planner :1437-1440
  //         makeInactiveDecision 的 patch = { active:false } + 四列刷新戳);
  //     (3) 同批其余 update —— 既有行的完整 pickFields 补丁(全部已给值 plm 列,不只 changed 列)。
  //     三类一起由 planner 侧 testX6AbsentIdentityKeyAlsoReleasesInactiveAndSameBatchUpdates 钉住。
  //     生产闸 cleanRowCount = add + update(stock-preparation-table-actions.cjs:2191)**不数 inactive**:
  //     「X6 让闸的触发量变小」只约束 (1)(3),**不约束 (2)** —— mark_inactive 的写本来就在 maxCleanRows
  //     覆盖面之外,X6 之前唯一拦住它的就是整批 409。
  //   边界三(确认账本,首次部署一次性):凡 plan.counts 移动的项目,其 dry-run revision 随之变
  //     (stock-preparation-table-actions.cjs:1285-1287 把 plan.counts / valid / conflictTypes 折进 revision;
  //     :1705-1711 同一 buildRevision 结果作为 sourceRevision 进确认账本)⇒ 账本 inputFingerprint 变
  //     (stock-preparation-confirmation-decisions.cjs:693-698 折入 sourceRevision)⇒ 该项目里
  //     duplicate_expanded_key / carry 的既有 pending / confirmed 行被 supersede 并重开为 pending(:1000-1007),
  //     确认读回按 decisionId + inputFingerprint 双绑不再命中(:1613-1615)⇒ 重复组当轮回到 hold、apply 409,
  //     需要重新确认一次(旧的人工决定按设计不带过来)。方向与 (1)(3) 的「409 → 落表」相反,是一次性部署
  //     效应、不是数据回归;222 一次性部署说明与账本查询口径见
  //     docs/development/takeover-beiliao-20260821/autonomous-24h-run-20260910.md:251。
  // 四列戳本身:X6 之前这两行每轮都被写成本次 run 的值(runId / plannedAt / 'update' / 点名 ext_ 列的
  // 理由);X6 之后 SKIP 决策没有 patch,四列停在**上一次真变更**留下的值(X4 fixture 里的 run-r33 /
  // X4_EXISTING_REFRESH_STAMP)——这正是 project-board 对 `lastChangedFromPlmAt`(取 lastPlmRefreshAt
  // 的最大值)声明的「最近变更、不是最近同步」语义,也是 suggestion-operators 按 lastPlmRefreshAt 排
  // 新近度时拿到的值。被 update 的那一行照常盖本次戳。
  for (const record of untouched) {
    assert.equal(record.data.lastPlmRefreshRunId, 'run-r33', '没被写的行:lastPlmRefreshRunId 停在上一次真变更(X6 之前每轮盖成本次 runId)')
    assert.equal(record.data.lastPlmRefreshAt, X4_EXISTING_REFRESH_STAMP, '没被写的行:lastPlmRefreshAt 停在上一次真变更(X6 之前每轮盖成本次 plannedAt)')
    assert.equal(Object.prototype.hasOwnProperty.call(record.data, 'lastPlmRefreshDecision'), false, '没被写的行:本轮没盖 decision')
    assert.equal(Object.prototype.hasOwnProperty.call(record.data, 'lastPlmConflictSummary'), false, '没被写的行:本轮没写理由')
  }
  const written = records.rows.find((record) => record.data.componentSourceId === 'PART-C')
  assert.notEqual(written.data.lastPlmRefreshRunId, 'run-r33', '被 update 的行盖本次 runId')
  assert.notEqual(written.data.lastPlmRefreshAt, X4_EXISTING_REFRESH_STAMP, '被 update 的行盖本次 plannedAt')
  assert.equal(written.data.lastPlmRefreshDecision, DECISIONS.UPDATE)
}

// ---------------------------------------------------------------------------------------------
// 反驳 r1 blocker A1 —— **批级**闸门,dry-run → apply 层。真实配置可达:readPlan.part.materialField 是
// 可选项(bom-expansion normalizeReadPlan 的 part 可选列表);不配时 rowFromPart 照样把 `material` 键放
// 到展开行上、值 undefined。X6 之前这三条存量(material 有值)每轮都是 component_identity_conflict ⇒
// counts.manual_confirm=3、plan.valid=false ⇒ dry-run 状态 manual_confirm_required(`dryRunStatus`)、
// apply 不带 acceptManualConfirmHold ⇒ 409 TABLE_ACTION_MANUAL_CONFIRM_REQUIRED —— 同批那条 add 也被整批
// 拦住。X6 之后:三条 SKIP、状态 ready、add 直接写、零 patchRecord。对照组(默认 readPlan 带 materialField、
// 存量 material 与来料不同)证明闸门本身没丢。M1(去掉收窄)⇒ 本用例红。
// ---------------------------------------------------------------------------------------------
async function testX6AbsentIdentityKeyDoesNotHoldTheDryRun() {
  const { materialField, ...partWithoutMaterial } = PLM_STOCK_PREPARATION_BOM_READ_PLAN.part
  assert.equal(materialField, 'Material', '前提:默认读计划配了 materialField,这里显式拿掉')
  const action = baseAction({
    source: {
      ...baseAction().source,
      readPlan: { ...PLM_STOCK_PREPARATION_BOM_READ_PLAN, part: partWithoutMaterial },
    },
  })
  // 同批一条 add:第四个根行不在存量里。
  const source = multiRootPlmData()
  source.DN_PDM_OrderDetailInfo.push({ order_id: 'ORDER-1', part_id: 'PART-D', quantity: '1' })
  source.DN_PDM_PartLibraryInfo.push({ OBJ_ID: 'PART-D', IdentityNo: 'D-001', IdentityName: 'Duct', Material: 'Copper', SysVer: 'V1' })

  const storage = createMemoryStorage()
  const records = createRecordsApi({ existing: x4ExistingRecords() })
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(source).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(dryRun.status, 'ready', 'X6:来料缺身份键不再把整批挂起(X6 之前 manual_confirm_required)')
  assert.equal(dryRun.evidence.plan.valid, true, 'X6:plan.valid 由 false 翻成 true')
  assert.deepEqual(
    dryRun.counts,
    { add: 1, update: 0, skip: 3, inactive: 0, manual_confirm: 0 },
    '三条存量 SKIP、同批一条 add(X6 之前 {add:1, manual_confirm:3})',
  )
  // 不带 acceptManualConfirmHold —— X6 之前这里是 409 TABLE_ACTION_MANUAL_CONFIRM_REQUIRED。
  const applied = await applyStockPreparationAction({
    sandboxPolicy: SANDBOX_POLICY,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(source).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    permission: 'write',
  })
  assert.equal(applied.status, 'succeeded', 'X6:同批那条 add 直接写(X6 之前整批 409)')
  assert.equal(applied.apply.counts.created, 1)
  assert.equal(applied.apply.counts.updated, 0)
  assert.equal(applied.apply.counts.held, 0)
  assert.equal(records.calls.filter((call) => call[0] === 'patchRecord').length, 0, '三条 SKIP 行零 patchRecord')
  // 存量的 material 一个字没动;新行不带来料没给的 material 键(pickFields 同判据)。
  for (const seed of X4_ROOT_SEEDS) {
    const kept = records.rows.find((record) => record.data.componentSourceId === seed.componentSourceId)
    assert.equal(kept.data.material, seed.material, '存量 material 原样')
    assert.equal(kept.data.lastPlmRefreshRunId, 'run-r33', 'SKIP 行的刷新戳停在上一次真变更')
  }
  const created = records.calls.find((call) => call[0] === 'createRecord')[1]
  assert.equal(Object.prototype.hasOwnProperty.call(created.data, 'material'), false, 'add 记录里也没有来料没给的列')

  // 对照:默认读计划(带 materialField),存量 PART-A 的 material 与来料不同 ⇒ 闸门原样。
  const heldStorage = createMemoryStorage()
  const heldRecords = createRecordsApi({ existing: x4ExistingRecords({ 'PART-A': { material: 'Bronze' } }) })
  const held = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(source).adapter,
    recordsApi: heldRecords.recordsApi,
    tokenStore: heldStorage,
    plannedAt: X4_PLANNED_AT,
  })
  assert.equal(held.status, 'manual_confirm_required', '键在值变 ⇒ 整批仍挂起(闸门本身没丢)')
  assert.deepEqual(held.counts, { add: 1, update: 0, skip: 2, inactive: 0, manual_confirm: 1 })
  await assert.rejects(
    () => applyStockPreparationAction({
      sandboxPolicy: SANDBOX_POLICY,
      action: baseAction(),
      parameters: { projectNo: 'P-001' },
      dryRunToken: held.dryRunToken,
      sourceAdapter: createSourceAdapter(source).adapter,
      recordsApi: heldRecords.recordsApi,
      tokenStore: heldStorage,
      permission: 'write',
    }),
    (err) => err instanceof StockPreparationTableActionError && err.status === 409 && err.code === 'TABLE_ACTION_MANUAL_CONFIRM_REQUIRED',
    '键在值变 ⇒ 不带 acceptManualConfirmHold 的 apply 仍是 409',
  )
  assert.equal(heldRecords.calls.some((call) => call[0] === 'createRecord'), false, '闸门后面那条 add 没被写')
}

// ---------------------------------------------------------------------------------------------
// 反驳 r2 blocker B2 —— 生产闸 `cleanRowCount = add + update`(applyStockPreparationAction 里
// assertProductionCleanRowsWithinBound 前一行)的**触发量**被 X6 改小,此前零绑定用例:既有 prod-gate
// 用例只对闸函数喂字面量计数,对 plan 推导出来的计数是瞎的。这里把两者接起来。同一批「存量带 ext_ 值、
// 来料不带 ext_ 键、其中一行真变了」:X6 之前 update:3 ⇒ cleanRowCount=3;X6 之后 update:1 ⇒ 1。
// maxCleanRows=2 取在两个计数之间 ⇒ X6 之后走生产分支通过、只写真变了的那一行;M1(去掉收窄)⇒
// 3 > 2 ⇒ 403 STOCK_PREP_PRODUCTION_APPLY_DENIED / max_clean_rows_exceeded,本用例红在 apply 那一步。
// 对照(键在值变的真 delta 批:三行数量都变)⇒ 同一策略仍 403、零写入 —— 闸本身没松,是计数变了。
// 不传 sandboxPolicy:闸按「有无生产策略」分支,通过本身即证明走的是生产分支(沙箱分支无策略必 403)。
// ---------------------------------------------------------------------------------------------
const X6_PROD_NOW = Date.parse(X4_PLANNED_AT)

function x6ProductionPolicy(maxCleanRows) {
  return {
    enabled: true,
    authorizedTargetObjectId: PROD_CANONICAL_OBJECT_ID,
    authorizationId: 'auth-x6-window',
    allowedActionId: PLM_STOCK_PREPARATION_ACTION_ID,
    allowedRoute: 'small',
    maxCleanRows,
    expiresAt: new Date(X6_PROD_NOW + 60 * 60 * 1000).toISOString(),
    requireFreshDryRun: true,
  }
}

async function x6ProductionDryRunThenApply({ source, existingShapes, maxCleanRows }) {
  const installedFieldProperties = installedX6ExtColumn()
  const action = baseAction({ target: { sheetId: 'sheet_stock', objectId: PROD_CANONICAL_OBJECT_ID } })
  const storage = createMemoryStorage()
  const records = createRecordsApi({ existing: x4ExistingRecords(existingShapes) })
  const dryRun = await dryRunStockPreparationAction({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter(source).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    plannedAt: X4_PLANNED_AT,
  })
  const apply = () => applyStockPreparationAction({
    productionPolicy: x6ProductionPolicy(maxCleanRows),
    now: X6_PROD_NOW,
    action,
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter(source).adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
    installedFieldProperties,
    permission: 'write',
  })
  return { dryRun, records, apply }
}

async function testX6ProductionCleanRowBoundCountsOnlyRowsTheIntakeReallyChanged() {
  const existingShapes = {
    'PART-A': { [X6_EXT_FIELD_ID]: '设计员甲' },
    'PART-B': { [X6_EXT_FIELD_ID]: '设计员乙' },
    'PART-C': { [X6_EXT_FIELD_ID]: '设计员丙' },
  }
  // 一行真变了(PART-C 的数量),其余两行来料只是没带 ext_ 键。
  const oneRealDelta = multiRootPlmData()
  oneRealDelta.DN_PDM_OrderDetailInfo = oneRealDelta.DN_PDM_OrderDetailInfo.map((detail) => (
    detail.part_id === 'PART-C' ? { ...detail, quantity: '9' } : detail
  ))
  const banded = await x6ProductionDryRunThenApply({ source: oneRealDelta, existingShapes, maxCleanRows: 2 })
  assert.equal(banded.dryRun.status, 'ready')
  assert.ok(banded.dryRun.evidence.plan.plmSystemFields.includes(X6_EXT_FIELD_ID), '包列在 plm_system 可写/比较 band 里')
  let applied
  try {
    applied = await banded.apply()
  } catch (err) {
    assert.fail(
      'X6:生产闸 cleanRowCount 只数真变了的行,1 ≤ maxCleanRows=2 应通过(X6 之前 update:3 ⇒ 3 > 2 ⇒ 403 '
      + 'max_clean_rows_exceeded);实际 ' + String(err && err.code) + ' / ' + String(err && err.details && err.details.reason),
    )
  }
  assert.equal(applied.status, 'succeeded')
  assert.deepEqual(
    banded.dryRun.counts,
    { add: 0, update: 1, skip: 2, inactive: 0, manual_confirm: 0 },
    'X6:cleanRowCount = add 0 + update 1(X6 之前 update:3)',
  )
  assert.equal(applied.apply.counts.updated, 1, '只写真变了的那一行')
  assert.equal(applied.apply.counts.skipped, 2)
  const patchCalls = banded.records.calls.filter((call) => call[0] === 'patchRecord')
  assert.equal(patchCalls.length, 1, '生产分支通过后恰好一次 patchRecord')
  assert.equal(Object.prototype.hasOwnProperty.call(patchCalls[0][1].changes, X6_EXT_FIELD_ID), false, 'patch 里没有来料没给的 ext_ 列')
  for (const record of banded.records.rows.filter((entry) => entry.data.componentSourceId !== 'PART-C')) {
    assert.equal(record.data.lastPlmRefreshRunId, 'run-r33', '没被写的行停在上一次真变更')
  }

  // 对照:三行数量都变(键在、值不同的真 delta)⇒ update:3 > maxCleanRows=2 ⇒ 同一策略仍 403、零写入。
  const threeRealDeltas = multiRootPlmData()
  threeRealDeltas.DN_PDM_OrderDetailInfo = threeRealDeltas.DN_PDM_OrderDetailInfo.map((detail) => ({ ...detail, quantity: '9' }))
  const control = await x6ProductionDryRunThenApply({ source: threeRealDeltas, existingShapes, maxCleanRows: 2 })
  assert.equal(control.dryRun.status, 'ready')
  assert.deepEqual(control.dryRun.counts, { add: 0, update: 3, skip: 0, inactive: 0, manual_confirm: 0 })
  await assert.rejects(
    control.apply,
    (err) => err instanceof StockPreparationTableActionError && err.status === 403
      && err.code === 'STOCK_PREP_PRODUCTION_APPLY_DENIED' && err.details && err.details.reason === 'max_clean_rows_exceeded',
    '真 delta 批仍被同一上限拦住(闸本身没松,是计数变了)',
  )
  assert.equal(
    control.records.calls.some((call) => call[0] === 'patchRecord' || call[0] === 'createRecord'),
    false,
    '403 在任何写入之前',
  )
}

// ---------------------------------------------------------------------------------------------
// A part renamed in PLM: the preview stays held, and the person's yes in the apply
// (acceptIdentityUpdates) writes exactly what was shown. PART-A has a new name and version,
// PART-B a new quantity, PART-C left the project; every row carries a note a person typed.
// ---------------------------------------------------------------------------------------------
function renamedPlmData({ orders = [], parts = [], name = 'AssemblyNEW' } = {}) {
  const data = multiRootPlmData()
  return {
    ...data,
    DN_PDM_OrderDetailInfo: data.DN_PDM_OrderDetailInfo
      .filter((detail) => detail.part_id !== 'PART-C')
      .map((detail) => (detail.part_id === 'PART-B' ? { ...detail, quantity: '9' } : detail))
      .concat(orders),
    DN_PDM_PartLibraryInfo: data.DN_PDM_PartLibraryInfo
      .map((part) => (part.OBJ_ID === 'PART-A' ? { ...part, IdentityName: name, SysVer: 'V2' } : part))
      .concat(parts),
  }
}

async function renamedPull({ source = renamedPlmData(), target, readPlan, conflictPolicyReview } = {}) {
  const records = createRecordsApi({ existing: x4ExistingRecords() })
  const storage = createMemoryStorage()
  const action = baseAction({ ...(target ? { target } : {}), ...(readPlan ? { source: { ...baseAction().source, readPlan } } : {}) })
  const base = { action, parameters: { projectNo: 'P-001' }, recordsApi: records.recordsApi, tokenStore: storage }
  const dryRun = async (data = source) => {
    const read = createSourceAdapter(data)
    const answer = await dryRunStockPreparationAction({ ...base, sourceAdapter: read.adapter, plannedAt: X4_PLANNED_AT, conflictPolicyReview })
    return { ...answer, reads: read.calls.length }
  }
  const apply = async (preview, extra = {}, data = source) => {
    const read = createSourceAdapter(data)
    const answer = await applyStockPreparationAction({
      ...base, sandboxPolicy: SANDBOX_POLICY, sourceAdapter: read.adapter, dryRunToken: preview.dryRunToken, permission: 'write', ...extra,
    })
    return { ...answer, reads: read.calls.length }
  }
  const writes = () => records.calls.filter((call) => call[0] === 'patchRecord' || call[0] === 'createRecord')
  return { records, dryRun, apply, writes }
}

const refusedWith = (code) => (err) => err instanceof StockPreparationTableActionError && err.code === code

async function testARenamedPartIsWrittenOnlyAfterAYes() {
  const pull = await renamedPull()
  const preview = await pull.dryRun()
  assert.equal(preview.status, 'manual_confirm_required')
  assert.deepEqual(preview.counts, { add: 0, update: 1, skip: 0, inactive: 1, manual_confirm: 1 })
  assert.deepEqual(preview.evidence.plan.identityChanges, {
    rowCount: 1, changedFieldCounts: { componentName: 1, sourceVersion: 1 }, onlyHolds: true,
  })
  for (const extra of [{}, { acceptIdentityUpdates: 'true' }, { acceptIdentityUpdates: false }, { acceptDuplicateResolution: true }]) {
    const token = await pull.dryRun()
    assert.equal(token.evidence.dryRunRevision, preview.evidence.dryRunRevision)
    await assert.rejects(() => pull.apply(token, extra), refusedWith('TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'), JSON.stringify(extra))
  }
  assert.equal(pull.writes().length, 0, 'without the yes nothing is written, the quantity and the removed part included')

  const accepted = await pull.dryRun()
  const applied = await pull.apply(accepted, { acceptIdentityUpdates: true })
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.reads, accepted.reads, 'the source is read once, as in the preview')
  assert.equal(applied.dryRunRevision, accepted.evidence.dryRunRevision, 'the revision is the one the person was shown')
  assert.deepEqual([applied.apply.counts.updated, applied.apply.counts.inactive, applied.apply.counts.held], [2, 1, 0])
  const evidence = applied.evidence.dryRun.plan
  assert.deepEqual(evidence.counts, { add: 0, update: 2, skip: 0, inactive: 1, manual_confirm: 0 })
  assert.equal(evidence.acceptedIdentityUpdates, 1)
  assert.equal(JSON.stringify(applied).includes('Assembly'), false, 'values-free')

  const [a, b, c] = pull.records.rows.map((record) => record.data)
  assert.deepEqual([a.componentName, a.sourceVersion, a.totalQuantity, a.notes], ['AssemblyNEW', 'V2', 2, 'operator note PART-A'])
  assert.deepEqual(JSON.parse(a.lastPlmConflictSummary), { type: 'confirmed_identity_update', changedFields: ['componentName', 'sourceVersion'] })
  assert.deepEqual([b.totalQuantity, b.notes, JSON.parse(b.lastPlmConflictSummary).type], [9, 'operator note PART-B', 'plm_system_refresh'])
  assert.deepEqual([c.active, c.notes], [false, 'operator note PART-C'])
  for (const [, call] of pull.writes()) assert.equal('notes' in call.changes, false, 'no column a person fills in is written')

  const next = await pull.dryRun()
  assert.deepEqual([next.status, next.counts.skip, next.counts.manual_confirm], ['ready', 3, 0], 'the next pull is clean')
}

async function testARenameThatDropsTheSpecificationSaysSo() {
  // The sheet has "Assembly M8", split into the name and M8. The new name has nothing after a space.
  const declared = clone(PLM_STOCK_PREPARATION_BOM_READ_PLAN)
  declared.part.specField = 'Spec'
  // The column with the unsplit name is a customer's own: most sheets do not have it.
  for (const [readPlan, clearedSpecCount, spec, column] of [
    [undefined, 1, null, { ext_nameAndSpec: 'Assembly M8' }], [undefined, 1, null, {}],
    [declared, undefined, 'M8', { ext_nameAndSpec: 'Assembly M8' }], [declared, undefined, 'M8', {}],
  ]) {
    const pull = await renamedPull({ readPlan })
    Object.assign(pull.records.rows[0].data, { componentSpec: 'M8', ...column })
    const preview = await pull.dryRun()
    assert.equal(preview.evidence.plan.identityChanges.clearedSpecCount, clearedSpecCount)
    for (const other of [undefined, 1, 2, '1'].filter((count) => count !== clearedSpecCount)) {
      const shown = await pull.dryRun()
      await assert.rejects(() => pull.apply(shown, { acceptIdentityUpdates: true, clearedSpecCount: other }), refusedWith('TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'))
    }
    assert.equal(pull.writes().length, 0, 'a yes to another number of emptied specifications writes nothing')
    assert.equal((await pull.apply(await pull.dryRun(), { acceptIdentityUpdates: true, clearedSpecCount })).status, 'succeeded')
    const [{ data }] = pull.records.rows
    assert.deepEqual([data.componentName, data.componentSpec], ['AssemblyNEW', spec])
  }
}

async function testTheYesToARenameIsBoundToWhatWasShown() {
  // The source moved after the question: another name, or only another quantity.
  for (const later of [
    renamedPlmData({ name: 'AssemblyNEWER' }),
    renamedPlmData({ orders: [{ order_id: 'ORDER-1', part_id: 'PART-A', quantity: '1' }] }),
    multiRootPlmData(),
  ]) {
    const pull = await renamedPull()
    const preview = await pull.dryRun()
    await assert.rejects(() => pull.apply(preview, { acceptIdentityUpdates: true }, later), refusedWith('TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH'))
    assert.equal(pull.writes().length, 0)
  }
  // The sheet moved: the row's own name, or a cell of another row.
  for (const [index, changes] of [[0, { componentName: 'typed over' }], [1, { totalQuantity: 4 }]]) {
    const pull = await renamedPull()
    const preview = await pull.dryRun()
    Object.assign(pull.records.rows[index].data, changes)
    await assert.rejects(() => pull.apply(preview, { acceptIdentityUpdates: true }), refusedWith('TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH'))
    assert.equal(pull.writes().length, 0)
  }
}

async function testARenameNextToAnotherHeldRowStaysHeld() {
  // The same part twice in one place: a duplicate nobody decided.
  const duplicate = [{ order_id: 'ORDER-1', part_id: 'PART-D', quantity: '1', sort_id: '10' }, { order_id: 'ORDER-1', part_id: 'PART-D', quantity: '2', sort_id: '20' }]
  const source = renamedPlmData({ orders: duplicate, parts: [{ OBJ_ID: 'PART-D', IdentityNo: 'D-001', IdentityName: 'Duct', Material: 'Copper', SysVer: 'V1' }] })
  const mixed = await renamedPull({ source })
  const preview = await mixed.dryRun()
  assert.deepEqual([preview.counts.manual_confirm, preview.evidence.plan.identityChanges.onlyHolds], [2, false])
  await assert.rejects(() => mixed.apply(preview, { acceptIdentityUpdates: true }), refusedWith('TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'))
  assert.equal(mixed.writes().length, 0)
  // Also for a caller that writes the clean rows and leaves the held ones (`acceptManualConfirmHold`): the rename stays held.
  const partly = await mixed.apply(await mixed.dryRun(), { acceptIdentityUpdates: true, acceptManualConfirmHold: true })
  assert.deepEqual([partly.apply.counts.updated, partly.apply.counts.held], [1, 2])

  // Once 「几条都留着」 releases the duplicate, the rename is the only hold left: each question needs its own yes.
  const kept = await renamedPull({
    source,
    conflictPolicyReview: { conflictType: 'duplicate_expanded_key', scope: 'run_only', policies: [{ fingerprint: rootPartFingerprint('P-001', 'PART-D'), policy: 'keep_multiple_rows' }] },
  })
  const both = await kept.dryRun()
  assert.deepEqual([both.counts.add, both.counts.manual_confirm, both.evidence.plan.identityChanges.onlyHolds], [2, 1, true])
  await assert.rejects(() => kept.apply(both, { acceptIdentityUpdates: true }), refusedWith('TABLE_ACTION_DUPLICATE_RESOLUTION_REVIEW_REQUIRED'))
  await assert.rejects(async () => kept.apply(await kept.dryRun(), { acceptDuplicateResolution: true }), refusedWith('TABLE_ACTION_MANUAL_CONFIRM_REQUIRED'))
  assert.equal(kept.writes().length, 0)
  const applied = await kept.apply(await kept.dryRun(), { acceptIdentityUpdates: true, acceptDuplicateResolution: true })
  assert.deepEqual([applied.apply.counts.created, applied.apply.counts.updated], [2, 2])
}

async function testAcceptedRenamesCountTowardsTheProductionBound() {
  for (const [maxCleanRows, passes] of [[1, false], [2, true]]) {
    const pull = await renamedPull({ target: { sheetId: 'sheet_stock', objectId: PROD_CANONICAL_OBJECT_ID } })
    const preview = await pull.dryRun()
    const run = () => pull.apply(preview, { acceptIdentityUpdates: true, sandboxPolicy: undefined, productionPolicy: x6ProductionPolicy(maxCleanRows), now: X6_PROD_NOW })
    if (passes) {
      assert.equal((await run()).apply.counts.updated, 2)
      continue
    }
    await assert.rejects(run, (err) => err.code === 'STOCK_PREP_PRODUCTION_APPLY_DENIED' && err.details.reason === 'max_clean_rows_exceeded')
    assert.equal(pull.writes().length, 0)
  }
}

// ---------------------------------------------------------------------------------------------
// #5860 option A — one sheet = one project. The project-scoped existing-row read cannot see another
// project's rows, so mark_inactive never sweeps them; the table-level guard refuses the pull instead.
// ---------------------------------------------------------------------------------------------
function foreignProjectRow(projectNo, componentSourceId, overrides = {}) {
  return {
    projectNo,
    idempotencyKey: JSON.stringify({ projectNo, componentSourceId, parentSourceId: null, path: [componentSourceId] }),
    componentSourceId,
    parentSourceId: null,
    path: JSON.stringify([componentSourceId]),
    depth: 0,
    componentCode: 'X-' + componentSourceId,
    componentName: 'foreign ' + componentSourceId,
    material: 'Steel',
    sourceVersion: 'V1',
    rawQuantity: 1,
    totalQuantity: 1,
    active: true,
    lastPlmRefreshAt: '2026-09-01T00:00:00.000Z',
    lastPlmRefreshRunId: 'run-foreign',
    ...overrides,
  }
}

function assertNoWrites(records, label) {
  assert.equal(
    records.calls.some((call) => call[0] === 'createRecord' || call[0] === 'patchRecord'),
    false,
    label,
  )
}

function isForeignProjectRefusal(err) {
  return err instanceof StockPreparationTableActionError
    && err.status === 409
    && err.code === 'TARGET_SHEET_FOREIGN_PROJECT'
    && /目标表已包含其他项目的有效行/.test(err.message)
}

async function testForeignActiveRowsRefuseDryRunAndApplyBeforeAnyWrite() {
  // (1) sheet holds ACTIVE rows of two other projects -> 409, zero writes, values-free details.
  const records = createRecordsApi({
    existing: [
      foreignProjectRow('P-777', 'PART-F1'),
      foreignProjectRow('P-777', 'PART-F2'),
      foreignProjectRow('P-888', 'PART-F3'),
    ],
  })
  const storage = createMemoryStorage()
  let caught = null
  await assert.rejects(
    () => dryRunStockPreparationAction({
      action: baseAction(),
      parameters: { projectNo: 'P-001' },
      sourceAdapter: createSourceAdapter().adapter,
      recordsApi: records.recordsApi,
      tokenStore: storage,
    }),
    (err) => { caught = err; return isForeignProjectRefusal(err) },
    '#5860: dry-run into a sheet holding another project\'s active rows is refused with 409 TARGET_SHEET_FOREIGN_PROJECT',
  )
  assert.deepEqual(caught.details, { foreignProjectCount: 2, foreignActiveRowCount: 3 }, 'details are two integers, nothing else')
  const serialized = JSON.stringify({ message: caught.message, details: caught.details })
  assert.equal(serialized.includes('P-777') || serialized.includes('P-888') || serialized.includes('PART-F'), false, 'refusal is values-free')
  assertNoWrites(records, '#5860: refusal happens before any write')
  assert.equal(storage.map.size, 0, 'no dry-run token is minted on a refused dry-run')
  const foreignScan = records.calls.find((call) => call[0] === 'queryRecords' && Object.keys(call[1].filters || {}).length === 0)
  assert.ok(foreignScan, 'the foreign scan reads the sheet unfiltered (no active=true text-equality pushdown)')
  assert.equal(foreignScan[1].sheetId, 'sheet_stock', 'the foreign scan stays on the configured target sheet')

  // Apply path: a token minted on a clean sheet, then a foreign active row lands before apply.
  const late = createRecordsApi()
  const lateStorage = createMemoryStorage()
  const dryRun = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: late.recordsApi,
    tokenStore: lateStorage,
  })
  assert.equal(dryRun.status, 'ready')
  late.rows.push({ id: 'rec_foreign', sheetId: 'sheet_stock', version: 1, data: foreignProjectRow('P-777', 'PART-F1') })
  const writesBefore = late.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length
  await assert.rejects(
    () => applyStockPreparationAction({
      action: baseAction(),
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: createSourceAdapter().adapter,
      recordsApi: late.recordsApi,
      tokenStore: lateStorage,
      permission: 'write',
      sandboxPolicy: SANDBOX_POLICY,
    }),
    isForeignProjectRefusal,
    '#5860: apply recomputes the dry-run and is refused by the same guard',
  )
  assert.equal(
    late.calls.filter((call) => call[0] === 'createRecord' || call[0] === 'patchRecord').length,
    writesBefore,
    '#5860: apply refusal happens before any write',
  )
  assert.equal(writesBefore, 0)
  // The refusal sits BEFORE the token consume: the same token still reaches the guard on a retry
  // (409 TARGET_SHEET_FOREIGN_PROJECT again, not TABLE_ACTION_DRY_RUN_TOKEN_INVALID)...
  await assert.rejects(
    () => applyStockPreparationAction({
      action: baseAction(),
      parameters: { projectNo: 'P-001' },
      dryRunToken: dryRun.dryRunToken,
      sourceAdapter: createSourceAdapter().adapter,
      recordsApi: late.recordsApi,
      tokenStore: lateStorage,
      permission: 'write',
      sandboxPolicy: SANDBOX_POLICY,
    }),
    isForeignProjectRefusal,
    '#5860: the single-use token is not burned by the refusal',
  )
  // ...and once the foreign row is gone the very same token applies.
  late.rows.splice(late.rows.findIndex((row) => row.id === 'rec_foreign'), 1)
  const applied = await applyStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    dryRunToken: dryRun.dryRunToken,
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: late.recordsApi,
    tokenStore: lateStorage,
    permission: 'write',
    sandboxPolicy: SANDBOX_POLICY,
  })
  assert.equal(applied.status, 'succeeded', 'the token the refusal spared still applies the proven plan')
}

async function testSelectedAppendRefusesLegacyDryRunAndApply() {
  const records = createRecordsApi()
  const storage = createMemoryStorage()
  const request = {
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: records.recordsApi,
    tokenStore: storage,
  }
  const preview = await dryRunStockPreparationAction(request)
  assert.equal(preview.status, 'ready')
  const splitKey = `split:v1:${'a'.repeat(64)}`
  records.rows.push({
    id: 'rec_dispatched_split', sheetId: 'sheet_stock', version: 1,
    data: { idempotencyKey: splitKey, projectNo: 'P-001', active: true, quantity: 3 },
  })
  const before = JSON.stringify(records.rows)
  const refuse = (error) => {
    assert.equal(error.status, 409)
    assert.equal(error.code, 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED')
    assert.deepEqual(error.details, { reason: 'selected_append_review_required', partial: false })
    assert.ok(!error.message.includes(splitKey))
    return true
  }
  const apply = () => applyStockPreparationAction({
    ...request, dryRunToken: preview.dryRunToken, permission: 'write', sandboxPolicy: SANDBOX_POLICY,
  })
  await assert.rejects(() => dryRunStockPreparationAction(request), refuse)
  await assert.rejects(apply, refuse)
  await assert.rejects(apply, refuse)
  assertNoWrites(records, 'a legacy refresh cannot rewrite a dispatched split')
  assert.equal(JSON.stringify(records.rows), before)

  records.rows.pop()
  assert.equal((await apply()).status, 'succeeded', 'the refused apply did not consume the token')

  const fieldIdMap = { idempotencyKey: 'fld_stock_key' }
  const mixedAliases = createRecordsApi({ existing: [
    { projectNo: 'P-001', active: false, fld_stock_key: splitKey, idempotencyKey: 'old-alias' },
  ] })
  await assert.rejects(() => tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows(
    mixedAliases.recordsApi, { ...request.action.target, fieldIdMap }, 'P-001', { protectSelectedAppends: true },
  ), refuse, 'a conflicting logical alias or an inactive flag cannot mask the physical marker')
}

async function testForeignActiveReadsLikeTheFillViewAndProjectNoIsRawEquality() {
  const target = { sheetId: 'sheet_stock', objectId: 'stockPreparationMain', fieldIdMap: {} }
  const guard = tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows
  // Fill-view truthy shapes (toComparableBoolean): numeric 1, "yes", "y", "TRUE", "1", any other
  // non-empty string -> active -> 409. These are exactly what an `active = 'true'` filter would miss.
  for (const active of [1, 'yes', 'y', 'TRUE', '1', 'whatever']) {
    const api = createRecordsApi({ existing: [foreignProjectRow('P-777', 'PART-F1', { active })] })
    await assert.rejects(
      () => guard(api.recordsApi, target, 'P-001'),
      (err) => isForeignProjectRefusal(err) && err.details.foreignActiveRowCount === 1,
      'active=' + JSON.stringify(active) + ' is active to the fill view, so it is active here',
    )
  }
  // Falsy / absent shapes -> not active -> allowed.
  for (const active of [false, 'false', 0, '0', 'no', 'n', '', null, undefined]) {
    const api = createRecordsApi({ existing: [foreignProjectRow('P-777', 'PART-F1', { active })] })
    await guard(api.recordsApi, target, 'P-001')
  }
  // projectNo is RAW exact equality (what the project-scoped SQL read matches): a stored "P-001 "
  // is never swept by mark_inactive for "P-001", so it is foreign here too.
  const padded = createRecordsApi({ existing: [foreignProjectRow('P-001 ', 'PART-F1')] })
  await assert.rejects(
    () => guard(padded.recordsApi, target, 'P-001'),
    (err) => isForeignProjectRefusal(err) && err.details.foreignProjectCount === 1 && err.details.foreignActiveRowCount === 1,
    'trimmed-equal but not exact counts as foreign (fail-closed)',
  )
  const exact = createRecordsApi({ existing: [foreignProjectRow('P-001', 'PART-F1')] })
  await guard(exact.recordsApi, target, 'P-001')
  const rule = tableActionInternals.stockPreparationRowIsActive
  assert.deepEqual([1, 'yes', 'y', 'TRUE', '1', 'x', true].map(rule), [true, true, true, true, true, true, true])
  assert.deepEqual([false, 'false', 0, '0', 'no', 'n', '', ' ', null, undefined].map(rule), [false, false, false, false, false, false, false, false, false, false])
}

async function testForeignRowsThatAreAllInactiveDoNotBlockThePull() {
  // (2) the other project's rows are all inactive -> allowed (the customer already swept them).
  const records = createRecordsApi({
    existing: [
      foreignProjectRow('P-777', 'PART-F1', { active: false }),
      foreignProjectRow('P-888', 'PART-F2', { active: false }),
    ],
  })
  const dryRun = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: records.recordsApi,
    tokenStore: createMemoryStorage(),
  })
  assert.equal(dryRun.status, 'ready', 'inactive foreign rows do not block')
  assert.equal(dryRun.evidence.plan.existingRows, 0, 'the project-scoped read still ignores them')
}

async function testSameProjectAndEmptySheetStayAllowed() {
  // (3) same project only -> allowed (and the row is planned as before).
  const same = createRecordsApi({ existing: x4ExistingRecords().slice(0, 1) })
  const sameDryRun = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: same.recordsApi,
    tokenStore: createMemoryStorage(),
  })
  assert.equal(sameDryRun.status, 'ready', 'same-project rows are not foreign')
  assert.equal(sameDryRun.evidence.plan.existingRows, 1)

  // (4) empty sheet -> allowed.
  const empty = createRecordsApi()
  const emptyDryRun = await dryRunStockPreparationAction({
    action: baseAction(),
    parameters: { projectNo: 'P-001' },
    sourceAdapter: createSourceAdapter().adapter,
    recordsApi: empty.recordsApi,
    tokenStore: createMemoryStorage(),
  })
  assert.equal(emptyDryRun.status, 'ready', 'an empty sheet is not foreign')
  assert.equal(emptyDryRun.evidence.plan.existingRows, 0)

  // Physical field map: the scan filters by the PHYSICAL active id, and reads projectNo back through
  // the inverse map — a foreign row under physical ids is still caught.
  const physical = createRecordsApi({
    existing: [{ fld_projectNo: 'P-777', fld_active: true, fld_componentSourceId: 'PART-F1' }],
  })
  await assert.rejects(
    () => dryRunStockPreparationAction({
      action: baseAction({ target: { sheetId: 'sheet_stock', objectId: 'stockPreparationMain', fieldIdMap: PHYSICAL_FIELD_ID_MAP } }),
      parameters: { projectNo: 'P-001' },
      sourceAdapter: createSourceAdapter().adapter,
      recordsApi: physical.recordsApi,
      tokenStore: createMemoryStorage(),
    }),
    isForeignProjectRefusal,
    'physical-id targets are guarded too',
  )
  const physicalScan = physical.calls.find((call) => call[0] === 'queryRecords' && Object.keys(call[1].filters || {}).length === 0)
  assert.ok(physicalScan, 'the unfiltered scan runs under physical ids too and reads active/projectNo back through the inverse map')
}

async function testForeignScanMirrorsTheExistingRowsTruncationPolicy() {
  const guard = tableActionInternals.assertTargetSheetHoldsNoForeignActiveRows
  const target = { sheetId: 'sheet_stock', objectId: 'stockPreparationMain', fieldIdMap: {} }
  // Bound hit with >= 1 foreign row seen -> still refused, and the refusal says the scan was partial.
  const partial = createRecordsApi({
    existing: [foreignProjectRow('P-777', 'PART-F1'), foreignProjectRow('P-777', 'PART-F2'), foreignProjectRow('P-888', 'PART-F3')],
  })
  await assert.rejects(
    () => guard(partial.recordsApi, target, 'P-001', { limit: 1, maxPages: 1 }),
    (err) => isForeignProjectRefusal(err)
      && err.details.scanTruncated === true
      && err.details.foreignActiveRowCount === 1
      && err.details.foreignProjectCount === 1,
    'a partial scan that saw one foreign active row refuses with scanTruncated: true',
  )
  // Bound hit with 0 foreign rows seen -> the SAME fail-closed code the project-scoped read raises at
  // its bound (readExistingStockPreparationRows never tolerates truncation; neither does this scan).
  const own = createRecordsApi({ existing: x4ExistingRecords() })
  await assert.rejects(
    () => guard(own.recordsApi, target, 'P-001', { limit: 1, maxPages: 1 }),
    (err) => err instanceof StockPreparationTableActionError
      && err.status === 422
      && err.code === 'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE'
      && err.details.maxPages === 1
      && err.details.scan === 'foreign_project',
    'a truncated scan with no foreign row seen fails closed like the project-scoped read',
  )
  await assert.rejects(
    () => tableActionInternals.readExistingStockPreparationRows(own.recordsApi, target, 'P-001', { limit: 1, maxPages: 1 }),
    (err) => err.code === 'TABLE_ACTION_EXISTING_ROWS_TOO_LARGE',
    'control: the project-scoped read raises the same code at the same bound',
  )
  // Complete scan of the same rows -> no throw.
  await guard(own.recordsApi, target, 'P-001')
}

async function testApplyLeavesRoomForAShortFinalPage() {
  // Inactive history from another project appears only in the unfiltered read.
  // It arrives after preview without changing the project revision.
  async function prepare(total, existing) {
    const records = createRecordsApi({ existing })
    const request = {
      action: baseAction(), parameters: { projectNo: 'P-001' }, sourceAdapter: createSourceAdapter().adapter,
      recordsApi: records.recordsApi, tokenStore: createMemoryStorage(),
    }
    const preview = await dryRunStockPreparationAction(request)
    assert.equal(preview.status, 'ready')
    const history = Array(total - existing.length).fill({ data: { projectNo: 'P-777', active: false } })
    const sheet = records.rows.concat(history)
    const query = records.recordsApi.queryRecords
    records.recordsApi.queryRecords = async input => Object.keys(input.filters || {}).length
      ? query(input)
      : sheet.slice(input.offset, input.offset + input.limit)
    const apply = () => applyStockPreparationAction({
      ...request, dryRunToken: preview.dryRunToken, permission: 'write', sandboxPolicy: SANDBOX_POLICY,
    })
    return { records, apply, counts: preview.counts }
  }

  const full = await prepare(99_999, x4ExistingRecords().slice(1, 2))
  assert.equal(full.counts.add, 1)
  assert.equal(full.counts.inactive, 1, 'retiring a row does not free space')
  await assert.rejects(full.apply, { status: 422, code: 'TABLE_ACTION_CAPACITY_EXCEEDED', details: { partial: false } })
  assertNoWrites(full.records, 'refuse before either the create or the retirement')

  const fits = await prepare(99_998, [])
  assert.equal((await fits.apply()).apply.counts.created, 1)
  const update = await prepare(99_999, x4ExistingRecords({ 'PART-A': { totalQuantity: 1 } }).slice(0, 1))
  assert.equal(update.counts.add, 0)
  assert.equal((await update.apply()).apply.counts.updated, 1, 'an update needs no new row')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-table-actions.test.cjs', main)
