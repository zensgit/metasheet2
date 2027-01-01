'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { __internals: { READ_MAX_PAGES } } = require('../lib/stock-preparation-snapshot-reads.cjs')
const { createSelectedRuntimeSource } = require('../lib/stock-preparation-selected-runtime-source.cjs')
const { holdSetFingerprintOf, REFRESH_STORE_TABLES, createStockPreparationContinuationStore,
  __internals: { rowToHold, rowToState } } = require('../lib/stock-preparation-continuation-store.cjs')
const { keepHold } = require('../lib/stock-preparation-refresh-decisions.cjs')
const { readSelectedSnapshotDeferralsWithin, readStandaloneSnapshotDeferralsWithin } = require('../lib/stock-preparation-snapshot-deferrals.cjs')
const { sheetWriteScopeKey } = require('../lib/stock-preparation-project-write-lock.cjs')
const { holdFingerprint, changePlanRecordsFromHolds, changePlanFingerprintOf, plannedContentDigestOf } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { readProtectedSnapshotSpecReviewsWithin, readAppliedSnapshotSpecChangesWithin,
  readAppliedSnapshotChangesWithin } = require('../lib/stock-preparation-protected-snapshot-spec-reviews.cjs')
const { buildExecutionIntent } = require('../lib/stock-preparation-execution-intent.cjs')
const { createSourceAdapter } = require('./support/stock-preparation-demand-evidence-golden-harness.cjs')
const { fingerprintOfDemandEvidence } = require('../lib/stock-preparation-demand-evidence.cjs')
const { __internals: { makeIdempotencyKey }, PLM_STOCK_PREPARATION_BOM_READ_PLAN, expandPlmProjectBom } = require('../lib/stock-preparation-bom-expansion.cjs')
const { stockPreparationSourceContentDigest, __internals: { buildSourceContentRevision } } = require('../lib/stock-preparation-table-actions.cjs')
const { BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID, PROJECT_OBJECT_ID, __internals: { MVP_OBJECT_ID_SET } } = require('../lib/stock-preparation-sync-run-persist.cjs')
const { makeFakeProvisioning, makeStrictRecordsApi, physicalFieldId } = require('./fixtures/stock-preparation-multitable-fakes.cjs')

function fixture({ named = false, permission = 'admin', atomic = true } = {}) {
  const scope = { tenantId: 'tenant_x', projectNo: 'SYN-1', registrationId: 'reg', sheetId: 'target' }
  const { projectNo, tenantId, sheetId } = scope
  const action = { actionId: 'test', target: { sheetId }, projectTarget: { status: 'active', projectNo },
    source: { externalSystemId: 'fixture', kind: 'fixture', readPlan: PLM_STOCK_PREPARATION_BOM_READ_PLAN } }
  const root = { projectNo, componentSourceId: 'r', parentSourceId: null, active: true, depth: 0,
    componentCode: 'ROOT', path: '["r"]', rawQuantity: 1, totalQuantity: 1, designUnit: 'pc',
    idempotencyKey: makeIdempotencyKey(projectNo, 'r', null, ['r']) }
  const key = makeIdempotencyKey(projectNo, 'c', 'r', ['r', 'c'], named ? ['pos'] : undefined)
  const part = { projectNo, active: true, componentSourceId: 'c', parentSourceId: 'r', componentCode: 'PART',
    path: '["r","c"]', depth: 1, idempotencyKey: key, sourceVersion: 'v1', material: 'Test', spec: 'M1',
    rawQuantity: 5, totalQuantity: 5, designUnit: 'pc',
    ...(named ? { parentOccurrenceKey: root.idempotencyKey, sourceRelationship: { id: 'edge', config: 'pos' } } : {}) }
  const expansion = { valid: true, status: 'expanded', rows: [root, part], summary: { rowsExpanded: 2 }, errors: [], rowErrors: [] }
  const parameters = { projectNo }
  const sourceContentDigest = stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion }))
  const generationToken = 'generation'
  const fingerprint = 'f'.repeat(64)
  const holdSetFingerprint = holdSetFingerprintOf([fingerprint])
  const target = { tenant_id: tenantId, sheet_id: sheetId, project_no: projectNo }
  const registry = { ...target, id: scope.registrationId, status: 'active' }
  const state = { ...target, id: 'state', version: 3, decision_version: 0, last_computation_lane: 'small_preview', last_computation_suspended: true,
    last_computation_generation_token: generationToken, last_computation_source_content_digest: sourceContentDigest,
    hold_set_fingerprint: holdSetFingerprint }
  const hold = { ...target, id: 'hold', status: 'open', kind: 'content_change', fingerprint,
    detail: { recordId: 'original', recordVersion: 3, key } }
  const input = { scope, actorId: 'actor', action, generationToken, sourceContentDigest, holdSetFingerprint, parameters, expansion, holds: [hold] }
  const rows = [], members = [], links = [], holdRows = [hold], plans = []
  const records = table => table === REFRESH_STORE_TABLES.hold ? holdRows
    : table === REFRESH_STORE_TABLES.changePlan ? plans
    : table === 'integration_stock_prep_selected_source_member' ? members : rows
  const trx = {
    async setLocalLockTimeout() {},
    async selectOneForUpdate(table) { return table === REFRESH_STORE_TABLES.state ? state : registry },
    async select(table, { where, limit, offset = 0, orderBy, range }) {
      const matching = records(table).filter(row => Object.entries(where).every(([k, v]) => row[k] === v)
        && (!range || row.source_version <= range.source_version.lte))
      if (orderBy?.[0] === 'source_version') matching.sort((a, b) => b.source_version - a.source_version)
      return matching.slice(offset, offset + limit)
    },
    async selectOne(table, filter) { return records(table).find(row => Object.entries(filter).every(([k,v]) => row[k] === v)) },
    async insertOne(table, row) { records(table).push(structuredClone(row)) },
    async updateRow(table, patch, filter) {
      assert.equal(inArchive, true)
      assert.equal(table, 'integration_stock_prep_selected_source')
      assert.deepEqual(Object.keys(patch), ['verified_preview_state_version'])
      const row = await trx.selectOne(table, filter)
      return { rows: row ? [Object.assign(row, patch)] : [] }
    },
  }
  const db = { transaction: cb => cb(trx) }
  const stagingProjectId = tenantId + ':integration-core'
  const sheetIdByObjectId = Object.fromEntries([...MVP_OBJECT_ID_SET].map(id => [id, 'sheet_' + id]))
  const objectIdBySheetId = Object.fromEntries(Object.entries(sheetIdByObjectId).map(([k,v]) => [v,k]))
  const recordsApi = makeStrictRecordsApi({ objectIdBySheetId, stagingProjectId })
  const provisioning = makeFakeProvisioning({ sheetIdByObjectId, stagingProjectId })
  let inArchive = false
  const runArchiveWithin = async (tx, received, work) => {
    assert.equal(tx, trx)
    assert.deepEqual(received, { ...scope, actorId: 'actor', actionId: action.actionId, generationToken: input.generationToken })
    inArchive = true
    try { return await work(recordsApi) } finally { inArchive = false }
  }
  async function readScopes(tx, received) {
    assert.equal(inArchive, false)
    assert.equal(tx, trx)
    assert.deepEqual(received, { ...scope, actorId: 'actor' })
    return { links }
  }
  const runtime = createSelectedRuntimeSource({ db, recordsApi, provisioning, permission, readScopes,
    runArchiveWithin: atomic ? runArchiveWithin : undefined })
  const binding = { ...scope, actorId: 'actor', stateId: 'state', stateVersion: 3, sourceContentDigest, generationToken, holdSetFingerprint }
  const read = (changes = {}) => runtime.readWithin(trx, { ...binding, ...changes }, action)
  const stored = id => recordsApi.store.get(sheetIdByObjectId[id])
  const field = (id, k) => physicalFieldId(stagingProjectId, id, k)
  return { runtime, input, capture: () => runtime.capture(input), read, stored, field, binding, rows, members, links, holdRows, plans, trx, scope, action, key, state, registry, hold }
}

for (const named of [false, true]) test(`standard MVP draft, repeat preview, history and changed hold lifetime (named=${named})`, async () => {
  const f = fixture({ named })
  const first = await f.capture()
  assert.ok(first)
  assert.equal(first.snapshotBatch.snapshotVersion, 1)
  assert.equal(first.snapshotBatch.snapshotStatus, 'draft')
  assert.equal(first.sourcesByKey.get(f.key).registrationId, 'reg')
  assert.equal(first.sourcesByKey.get(f.key).occurrence?.sourceLineId, named ? 'edge' : undefined)
  assert.equal(f.stored(PROJECT_OBJECT_ID).length, 1)
  assert.equal(f.stored(LINE_OBJECT_ID).length, 2)
  assert.equal(f.stored(RUN_OBJECT_ID).length, 1)
  assert.deepEqual((await f.read()).snapshotBatch, first.snapshotBatch)
  assert.deepEqual((await f.capture()).snapshotBatch, first.snapshotBatch)
  assert.equal(f.rows.length, 1)
  f.hold.id = 'reopened'
  assert.equal(await f.read(), null)
  const second = await f.capture()
  assert.equal(second.snapshotBatch.snapshotVersion, 2)
  assert.notEqual(second.snapshotBatch.snapshotBatchId, first.snapshotBatch.snapshotBatchId)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 2)
  const receipt = { sourceBatchId: first.snapshotBatch.snapshotBatchId, sourceVersion: 1, sourceLineId: first.sourcesByKey.get(f.key).snapshotLineId }
  const history = await f.runtime.readHistoryWithin(f.trx, f.scope, receipt, f.action)
  assert.deepEqual(history.snapshotBatch, first.snapshotBatch)
  assert.equal(await f.runtime.readHistoryWithin(f.trx, f.scope, { ...receipt, sourceLineId: 'other' }, f.action), null)
  assert.equal(await f.read({ snapshotBatchId: receipt.sourceBatchId }), null)
})

test('receipt rules follow the physical intake and exact scope, including across retries and later rule edits', async () => {
  const f = fixture()
  const active = { preset: 'custom', name: 'private intake', overrides: {}, actions: { added: 'append' }, manual: { owner: 'reassign' } }
  const registry = { material_change_rules_version: 4, material_change_rules: { active, saved: [] } }
  Object.assign(f.registry, registry)
  const first = await f.capture()
  assert.ok(first)
  assert.equal(first.materialRulesAtReceipt, undefined)
  const read = (extra = {}) => f.runtime.readWithin(f.trx, { ...f.binding, ...extra }, f.action, { includeReceiptRules: true })
  assert.deepEqual((await read()).materialRulesAtReceipt, { version: 4, active })
  const runtime = require('../lib/stock-preparation-selected-runtime-dispatch.cjs').createSelectedRuntimeDispatch({
    db: { transaction: work => work(f.trx) }, currentArchive: f.runtime, originalArchive: { readWithin: assert.fail },
    host: { resolveWriteFence: assert.fail, readProjectWithin: assert.fail, readScopes: assert.fail },
  })
  const ctx = { scope: f.scope, registrationId: f.scope.registrationId, actorId: 'actor', action: f.action,
    consult: { state: rowToState(f.state), holds: [f.hold] } }
  const proposal = { blocked: null, sourceContentDigest: f.binding.sourceContentDigest, holdSetFingerprint: f.binding.holdSetFingerprint, holdIds: [f.hold.id] }
  const page = { proposal, current: {}, refresh: { decisionVersion: 0 } }
  assert.deepEqual(await runtime.readReceiptRules(ctx, page), { version: 4, active })
  for (const moved of [{ holdIds: ['other'] }, { sourceContentDigest: 'other' }, { holdSetFingerprint: 'other' }, { blocked: 'stale' }]) {
    assert.equal(await runtime.readReceiptRules(ctx, { ...page, proposal: { ...proposal, ...moved } }), null)
  }
  assert.equal((await f.read()).materialRulesAtReceipt, undefined)
  assert.doesNotMatch(f.rows[0].payload, /private intake|reassign/)
  const immutable = structuredClone(f.rows[0])
  Object.assign(f.registry, { material_change_rules_version: 5, material_change_rules: { active: { ...active, name: 'next rules' }, saved: [] } })
  assert.ok(await f.capture())
  assert.deepEqual(f.rows[0], immutable)
  for (const change of [{ registrationId: 'other' }, { tenantId: 'other' }, { projectNo: 'OTHER' }, { sheetId: 'other' }]) {
    assert.equal(await read(change), null)
  }
  for (const damage of [null, { ...immutable.material_rules_at_receipt, saved: [] }, { version: 0, active }]) {
    f.rows[0].material_rules_at_receipt = damage
    assert.equal((await read()).materialRulesAtReceipt, null)
  }
  f.hold.id = 'next-intake'
  assert.equal((await f.capture()).snapshotBatch.snapshotVersion, 2)
  assert.deepEqual((await read()).materialRulesAtReceipt, { version: 5, active: f.registry.material_change_rules.active })
})

test('verifying a suspended empty computation requires the exact current registration, state and idle generation', async () => {
  const f = fixture()
  f.holdRows.length = 0
  const scopeKey = sheetWriteScopeKey(f.scope.sheetId)
  Object.assign(f.state, { write_scope_key: scopeKey, hold_set_fingerprint: null, decision_version: 1 })
  Object.assign(f.binding, { holdSetFingerprint: null, decisionVersion: 1 })
  f.registry.material_change_rules_version = 0
  const generation = { scope_key: scopeKey, lease_id: null, generation_token: f.binding.generationToken }
  const tx = { ...f.trx, selectOne: () => generation }
  const observed = rowToState(f.state)
  const verify = binding => f.runtime.verifyEmptyPreviewWithin(tx, { ...f.binding, ...binding }, f.action, observed, 0)
  assert.equal(await verify(), true)
  for (const damage of [{ registrationId: 'other' }, { stateId: 'other' }, { decisionVersion: 0 },
    { stateVersion: 4 }, { generationToken: 'stale' }, { sourceContentDigest: 'b'.repeat(32) }, { holdSetFingerprint: 'stale' }]) {
    assert.equal(await verify(damage), false)
  }
  for (const [record, key, value] of [[f.registry, 'material_change_rules_version', 1], [f.state, 'settled_at', new Date()],
    [generation, 'lease_id', 'writer'], [generation, 'generation_token', 'newer'], [f.state, 'write_scope_key', 'wrong']]) {
    const prior = record[key]
    record[key] = value
    assert.equal(await verify(), false, key)
    record[key] = prior
  }
  f.holdRows.push(f.hold)
  assert.equal(await verify(), false)
  assert.equal(f.rows.length, 0)
  assert.equal(f.members.length, 0)
})

test('invalid authority, incomplete source, moved registration or state do not write a draft', async () => {
  for (const mutate of [f => { delete f.input.actorId }, f => { f.registry.id = 'replacement' }, f => { f.state.last_computation_suspended = false },
    f => { f.input.expansion.rowErrors.push({ type: 'missing_child_bom' }) }, f => { f.input.expansion.rows[1].totalQuantity++ },
    f => { f.input.expansion.summary.duplicateSiblingsCollapsed = 1 }, f => { f.input.action.target.sheetId = 'other' }]) {
    const f = fixture()
    mutate(f)
    assert.equal(await f.capture(), null)
    assert.equal(f.rows.length, 0)
    assert.equal(f.stored(BATCH_OBJECT_ID)?.length ?? 0, 0)
  }
  assert.equal(await fixture({ permission: 'reader' }).capture(), null)
  assert.equal(await fixture({ atomic: false }).capture(), null)
})

test('the entire saved BOM and its source identity are checked on each read', async () => {
  for (const mutate of [f => { f.rows[0].payload += ' ' }, f => { f.action.source.externalSystemId = 'other' },
    f => { f.stored(LINE_OBJECT_ID).pop() }, f => { f.stored(BATCH_OBJECT_ID).push(f.stored(BATCH_OBJECT_ID)[0]) },
    f => { f.stored(LINE_OBJECT_ID)[0].data[f.field(LINE_OBJECT_ID, 'totalQuantity')]++ },
    f => { f.stored(RUN_OBJECT_ID)[0].data[f.field(RUN_OBJECT_ID, 'status')] = 'partial' }]) {
    const f = fixture()
    assert.ok(await f.capture())
    mutate(f)
    assert.equal(await f.read(), null)
  }
})

test('private demand evidence survives capture and reload without aliasing the server preview', async () => {
  const f = fixture()
  const evidence = { roots: [{ componentSourceId: 'r', quantity: 1 }] }
  f.input.expansion.demandEvidence = structuredClone(evidence)
  const first = await f.capture()
  assert.deepEqual(first.expansionResult.demandEvidence, evidence)
  f.input.expansion.demandEvidence.roots[0].quantity++
  first.expansionResult.demandEvidence.roots[0].quantity++
  assert.deepEqual((await f.read()).expansionResult.demandEvidence, evidence)
  assert.deepEqual((await f.capture()).expansionResult.demandEvidence, evidence)
})

function updateOpen(f) {
  const open = f.holdRows.filter(h => h.status === 'open')
  const fingerprint = holdSetFingerprintOf(open.map(h => h.fingerprint))
  f.input.holds = open
  f.input.holdSetFingerprint = f.binding.holdSetFingerprint = f.state.hold_set_fingerprint = fingerprint
  f.binding.stateVersion = f.state.version
}

function setSpecIntake(f, hold, nextSpec, before = 'M1') {
  Object.assign(f.input.expansion.rows[1], { componentSpec: nextSpec, spec: nextSpec })
  setContentIntake(f, hold, { componentSpec: { before, after: nextSpec } })
}

function setContentIntake(f, hold, fields, reason = 'plm_system_refresh') {
  const { expansion, action, parameters } = f.input
  const digest = stockPreparationSourceContentDigest(buildSourceContentRevision({ action, parameters, expansion }))
  f.binding.sourceContentDigest = f.input.sourceContentDigest = f.state.last_computation_source_content_digest = digest
  hold.subject = { recordId: hold.detail.recordId }
  hold.not_confirmable_reason = 'needs_step5'
  hold.detail = { ...hold.detail, reason, inContinuation: null, fields }
  hold.fingerprint = holdFingerprint({ ...hold, notConfirmableReason: hold.not_confirmable_reason })
  updateOpen(f)
}

function bindPreview(f, openedCount) {
  Object.assign(f.input, { stateId: f.state.id, stateVersion: f.state.version, decisionVersion: f.state.decision_version, openedCount })
}

function advancePreview(f, steps = 1) {
  f.state.version += steps
  f.state.last_computation_at = new Date(f.state.last_computation_at.getTime() + 1000 * steps)
  for (const row of f.holdRows) if (row.status === 'open') row.last_seen_at = f.state.last_computation_at
  updateOpen(f)
  bindPreview(f, 0)
  f.ctx.consult.state = rowToState(f.state)
}

async function standaloneKeepFixture(beforeCapture) {
  const f = fixture()
  const { registrationId, ...scope } = f.scope
  const at = new Date('2026-12-19T00:00:00.000Z')
  const writeScope = sheetWriteScopeKey(scope.sheetId)
  setSpecIntake(f, f.hold, 'M2')
  Object.assign(f.state, { write_scope_key: writeScope, last_computation_at: at })
  Object.assign(f.hold, { write_scope_key: writeScope, opened_at: at, last_seen_at: at,
    opened_lane: 'small_preview', opened_generation_token: f.input.generationToken })
  bindPreview(f, 1)
  beforeCapture?.(f)
  assert.ok(await f.capture())
  const events = [], audits = []
  const trx = {
    ...f.trx, updateRow: assert.fail, insertOne: assert.fail,
    async setTransactionIsolationLevel(mode) { assert.equal(mode, 'read committed') },
    async selectOneForUpdate(table) {
      assert.equal(table, REFRESH_STORE_TABLES.state)
      events.push('state')
      return f.state
    },
    async select(table, query) {
      assert.equal(table, 'integration_stock_prep_selected_source_member')
      assert.equal(query.limit, 2)
      events.push('membership')
      return f.trx.select(table, query)
    },
  }
  const ctx = {
    scope, registrationId, actorId: 'operator', action: f.action, standaloneKeepArchive: true,
    consult: { ok: true, state: rowToState(f.state) },
    store: createStockPreparationContinuationStore({ db: { ...trx, transaction: work => work(trx) } }),
    async lockDecisionRegistrationWithin(handle) { assert.equal(handle, trx); events.push('registration') },
    audit: { append: assert.fail, async appendWithin(handle, event) {
      assert.equal(handle, trx)
      events.push('audit')
      audits.push(event)
    } },
  }
  const keep = (body = { holdFingerprint: f.hold.fingerprint }) =>
    keepHold(ctx, f.hold.id, body, async () => { events.push('access'); return true })
  return { ...f, ctx, keep, events, audits }
}

async function returnIntakeFixture(setPredecessor = f => setSpecIntake(f, f.hold, 'M3')) {
  const f = await standaloneKeepFixture()
  const { state, hold, scope, input, action } = f
  const expansion = structuredClone(input.expansion)
  Object.assign(expansion.rows[1], { spec: 'M1', componentSpec: 'M1' })
  Object.assign(hold, { id: 'last-held', opened_at: new Date('2026-12-19T00:01:00Z') })
  Object.assign(state, { decision_version: 1 })
  advancePreview(f, 60)
  setPredecessor(f)
  bindPreview(f, 1)
  const prior = await f.capture()
  assert.equal(prior.snapshotBatch.snapshotVersion, 2)
  const previous = { state: rowToState(state), holds: [rowToHold(hold)] }
  Object.assign(hold, { status: 'superseded', resolution: 'superseded_by_computation',
    resolved_at: new Date('2026-12-19T00:01:01Z') })
  state.last_computation_source_content_digest = stockPreparationSourceContentDigest(
    buildSourceContentRevision({ action, parameters: input.parameters, expansion }))
  advancePreview(f)
  const args = {
    scope: { ...scope, actorId: input.actorId }, action, state: rowToState(state), previous, expansion,
    result: { stateId: state.id, version: state.version, decisionVersion: 1, settled: false, holdSetFingerprint: null,
      holds: { open: 0, opened: 0, kept: 0, superseded: 1 } },
    link: { sourceVersion: 1, priorRecordId: hold.detail.recordId, priorRecordVersion: hold.detail.recordVersion },
    review: { componentCode: 'PART', model: 'M1', receivedQuantity: 5, designUnit: 'pc' },
    onArchiveAttempt: () => {},
  }
  function repeat(steps = 1) {
    args.previous = { state: args.state, holds: [] }
    advancePreview(f, steps)
    args.state = rowToState(state)
    args.result.version = state.version
    args.result.holds.superseded = 0
  }
  return { ...f, args, repeat, captureReturn: () => f.runtime.captureReturnWithin(f.trx, args) }
}

test('a holdless return uses a separate immutable archive, never a dispatch source or hold lifetime', async () => {
  const f = await returnIntakeFixture()
  Object.assign(f.registry, { material_change_rules_version: 0, material_change_rules: null })
  const saved = structuredClone(f.members)
  const first = await f.captureReturn()
  assert.equal(first?.snapshotBatch.snapshotVersion, 3)
  const received = structuredClone(f.rows[2])
  assert.deepEqual(received.material_rules_at_receipt, { version: 0, active: { preset: 'std', name: '标准设备', overrides: {} } })
  assert.equal(received.verified_preview_state_version, f.state.version)
  assert.deepEqual(f.members, saved)
  assert.equal(await f.runtime.readHistoryWithin(f.trx, f.scope, {
    sourceBatchId: received.source_batch_id, sourceVersion: 3, sourceLineId: first.snapshotLines[1].snapshotLineId,
  }, f.action), null)
  f.repeat()
  f.registry.material_change_rules_version = 7
  assert.deepEqual((await f.captureReturn())?.snapshotBatch, first.snapshotBatch)
  assert.deepEqual(f.rows[2], { ...received, verified_preview_state_version: f.state.version })
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 3)
  assert.deepEqual(f.members, saved)
  f.repeat(2)
  assert.equal(await f.captureReturn(), null)
  assert.equal(f.rows.length, 3)
})

test('a real hold for the same BOM can follow a complete memberless return, never a damaged one', async () => {
  const hash = value => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex')
  for (const damage of ['none', 'unexpected member', 'empty lines', 'wrong project', 'invalid payload']) {
    const f = await returnIntakeFixture()
    await f.captureReturn()
    const receipt = f.rows[2]
    if (damage === 'unexpected member') f.members.push({ ...receipt, hold_id: 'spurious' })
    if (damage === 'invalid payload') receipt.payload_digest = 'a'.repeat(64)
    if (damage === 'empty lines' || damage === 'wrong project') {
      const data = JSON.parse(receipt.payload)
      if (damage === 'empty lines') data.expansion.rows = []
      else data.expansion.rows[1].projectNo = 'OTHER'
      receipt.payload = JSON.stringify(data)
      const { tenant_id, project_no, sheet_id, registration_id, state_id, occurrence_digest, source_content_digest,
        source_binding, payload, source_version, source_batch_id } = receipt
      const keys = { tenant_id, project_no, sheet_id, registration_id }
      receipt.payload_digest = hash(['restored-quantity/v1',
        hash([keys, source_version, state_id, occurrence_digest, source_content_digest, source_binding, payload]), source_batch_id])
    }
    Object.assign(f.hold, { id: 'new-hold', status: 'open', resolution: null, resolved_at: null })
    advancePreview(f)
    setSpecIntake(f, f.hold, 'M1', 'M3')
    bindPreview(f, 1)
    assert.equal(f.input.sourceContentDigest, receipt.source_content_digest)
    assert.equal(Boolean(await f.capture()), damage === 'none', damage)
    assert.equal(f.rows.length, damage === 'none' ? 4 : 3)
  }
})

test('only the next identical preview can retry an uncommitted return with the same identity', async () => {
  const f = await returnIntakeFixture()
  const initial = await f.captureReturn()
  const retry = await returnIntakeFixture()
  retry.repeat()
  assert.deepEqual((await retry.captureReturn())?.snapshotBatch, initial.snapshotBatch)
  assert.equal(retry.rows[2].payload_digest, f.rows[2].payload_digest)
  for (const damage of [
    f => { f.repeat(); f.repeat() },
    f => { f.repeat(); f.args.previous.state.lastComputationSourceContentDigest = 'a'.repeat(32) },
    f => { f.args.scope.registrationId = 'recreated' },
    f => { f.args.state.lastComputationGenerationToken = 'moved' },
    f => { f.args.result.holds.superseded = 0 },
    f => { f.args.link.priorRecordVersion++ },
    f => { f.args.expansion.rows[1].totalQuantity++ },
    f => { f.hold.resolved_at = new Date('2026-12-19T00:01:02Z') },
    f => { f.rows[1].verified_preview_state_version = 0 },
    f => { f.members.pop() },
    f => { f.members.push({ ...f.members.at(-1), hold_id: 'unrelated' }) },
    f => { f.rows[1].payload_digest = '0'.repeat(64) },
    f => { f.action.source.readPlan = { ...f.action.source.readPlan, batchIdentity: { mode: 'material_create_hour' } } },
  ]) {
    const damaged = await returnIntakeFixture()
    damage(damaged)
    assert.equal(await damaged.captureReturn(), null, String(damage))
    assert.equal(damaged.stored(BATCH_OBJECT_ID).length, 2)
  }
})

test('standalone keep binds only the numeric version and registration on the decision checkout', async () => {
  const f = await standaloneKeepFixture()
  f.rows[0].source_version = '1' // PostgreSQL bigint text must not reach the audit as a string.
  assert.deepEqual(await f.keep(), { kept: true, holdId: f.hold.id })
  assert.deepEqual(f.events, ['access', 'state', 'registration', 'membership', 'audit', 'access'])
  assert.deepEqual(f.audits.map(event => event.detail), [{
    operation: 'continuation_hold_kept', kind: 'content_change', confirmable: false, runbookOnly: false,
    registrationId: f.scope.registrationId, snapshotVersion: 1, tenantClaimVerified: false,
  }])
})

function revisionIntake(f, fields) {
  Object.assign(f.input.expansion.rows[1], { componentName: 'Revised', sourceVersion: 'v2' })
  setContentIntake(f, f.hold, fields ?? {
    componentName: { before: 'First', after: 'Revised' }, sourceVersion: { before: 'v1', after: 'v2' },
  }, 'component_identity_conflict')
}

test('a witnessed name and version preview cannot serve as the predecessor for a holdless quantity intake', async () => {
  const f = await returnIntakeFixture(revisionIntake)
  assert.equal(f.rows[1].verified_preview_state_version, f.args.previous.state.version)
  f.args.onArchiveAttempt = assert.fail
  assert.equal(await f.captureReturn(), null)
  f.repeat()
  assert.equal(await f.captureReturn(), null)
  assert.equal(f.rows.length, 2)
})

test('a standalone name or version keep binds the exact first or repeated preview and stays on its own archived line', async () => {
  for (const fields of [undefined, { componentName: { before: 'First', after: 'Revised' } },
    { sourceVersion: { before: 'v1', after: 'v2' } }]) {
    const f = await standaloneKeepFixture(value => revisionIntake(value, fields))
    const first = await f.read()
    const original = structuredClone(f.rows[0])
    const { snapshotBatchId, snapshotVersion, snapshotLineId } = first.sourcesByKey.get(f.key)
    const scope = { ...f.scope, snapshotBatchId, snapshotVersion }
    const lines = new Map(first.snapshotLines.map(line => [line.snapshotLineId, line]))
    const batch = { ...first.snapshotBatch, projectNo: scope.projectNo, lines }
    const deferredAt = '2026-12-19T01:00:00.000Z'
    const history = () => readStandaloneSnapshotDeferralsWithin({
      readStandaloneDeferralEvidence: async () => [{ source: f.rows[0], events: [{ held: f.hold, deferred_at: deferredAt }] }],
    }, scope, batch, { action: f.action, rows: first.snapshotLines })
    for (let round = 0; round < 3; round++) {
      if (round) {
        advancePreview(f)
        assert.ok(await f.capture())
      }
      assert.deepEqual(f.rows, [{ ...original, verified_preview_state_version: f.state.version }])
      assert.deepEqual(await f.keep(), { kept: true, holdId: f.hold.id })
      assert.deepEqual(f.audits.at(-1).detail, {
        operation: 'continuation_hold_kept', kind: 'content_change', confirmable: false, runbookOnly: false,
        registrationId: f.scope.registrationId, snapshotVersion, tenantClaimVerified: false,
      })
      assert.deepEqual(await history(), [{ snapshotLineId, deferredAt }])
    }
    assert.equal(f.members.length, 1)
    f.hold.status = 'superseded'
    f.hold.resolution = 'superseded_by_computation'
    assert.deepEqual(await history(), [{ snapshotLineId, deferredAt }])
    const line = lines.get(snapshotLineId)
    lines.set(snapshotLineId, { ...line, childVersion: 'v3' })
    assert.deepEqual(await history(), [])
    lines.set(snapshotLineId, line)
    f.rows[0].verified_preview_state_version = null
    assert.deepEqual(await history(), [])
  }
})

test('an unrelated, missing or unverified revision stays queue-only, even with an exact hold echo', async () => {
  const version = { before: 'v1', after: 'v2' }
  for (const fields of [{}, { sourceVersion: { ...version, after: 'v3' } }, { componentName: { before: '', after: 'Revised' } },
    { sourceVersion: version, totalQuantity: { before: 4, after: 5 } },
    { sourceVersion: version, componentCode: { before: 'OLD', after: 'PART' } }]) {
    const f = await standaloneKeepFixture(value => revisionIntake(value, fields))
    assert.equal(f.rows[0].verified_preview_state_version, 0)
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined)
  }
  for (const damage of [
    f => { f.rows[0].verified_preview_state_version = null },
    f => { f.hold.detail.recordVersion++ },
    f => { f.members.push({ ...f.members[0], source_content_digest: 'a'.repeat(32) }) },
    f => { advancePreview(f, 2) },
    f => { f.body = {} },
  ]) {
    const f = await standaloneKeepFixture(revisionIntake)
    damage(f)
    if (f.state.version > 3) assert.ok(await f.capture())
    assert.equal((await f.keep(f.body)).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined, String(damage))
  }
})

test('an uninterrupted series of identical verified previews keeps one immutable intake and one standalone keep audit', async () => {
  const f = await standaloneKeepFixture()
  const [source] = f.rows
  assert.equal(source.verified_preview_state_version, 3)
  const original = structuredClone(source)
  for (let round = 0; round < 12; round++) {
    source.verified_preview_state_version = String(f.state.version) // PostgreSQL bigint
    advancePreview(f)
    assert.equal((await f.capture()).snapshotBatch.snapshotVersion, 1)
    assert.deepEqual(f.rows, [{ ...original, verified_preview_state_version: f.state.version }])
    assert.ok(await f.capture()) // Retry of this exact callback does not advance the witness.
    assert.equal(source.verified_preview_state_version, f.state.version)
  }
  assert.equal(f.members.length, 1)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
  source.verified_preview_state_version = String(f.state.version)
  assert.deepEqual(await f.keep(), { kept: true, holdId: f.hold.id })
  assert.deepEqual(f.audits.map(event => event.detail), [{
    operation: 'continuation_hold_kept', kind: 'content_change', confirmable: false, runbookOnly: false,
    registrationId: f.scope.registrationId, snapshotVersion: 1, tenantClaimVerified: false,
  }])
})

test('legacy receipts can only attest the original observation and never seed a later keep', async () => {
  for (const legacy of [null, undefined]) {
    const f = await standaloneKeepFixture()
    f.rows[0].verified_preview_state_version = legacy
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, 1)
    advancePreview(f)
    assert.ok(await f.capture())
    assert.equal(f.rows[0].verified_preview_state_version, legacy)
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[1].detail.snapshotVersion, undefined)
  }
})

test('existing holds and incomplete initial observations explicitly remain unverified, even within one clock tick', async () => {
  for (const beforeCapture of [
    f => { delete f.input.stateVersion }, f => { delete f.input.decisionVersion }, f => { delete f.input.stateId },
    f => { delete f.input.openedCount }, f => { f.input.openedCount = 0 },
    f => { f.hold.opened_at = new Date('2026-12-18T23:59:00.000Z') },
    f => { f.hold.last_seen_at = new Date('2026-12-18T23:59:00.000Z') },
    f => { f.hold.opened_lane = 'small_apply' }, f => { f.hold.opened_generation_token = 'old' },
    f => { f.input.holds = structuredClone(f.input.holds); f.input.holds[0].detail.recordVersion++ },
  ]) {
    const f = await standaloneKeepFixture(beforeCapture)
    assert.equal(f.rows[0].verified_preview_state_version, 0, String(beforeCapture))
    f.rows[0].verified_preview_state_version = '0'
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined)
    advancePreview(f)
    assert.ok(await f.capture())
    assert.equal(f.rows[0].verified_preview_state_version, '0')
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[1].detail.snapshotVersion, undefined)
  }
})

test('a missing capture, different private evidence or changed physical member breaks continuity permanently', async () => {
  for (const interrupt of [
    f => { advancePreview(f) }, // No capture of the intervening computation, even if it was A -> unseen B -> A.
    f => { f.input.expansion.demandEvidence = { roots: [] } },
    f => { f.hold.detail.recordVersion++ },
    f => { delete f.input.stateVersion }, f => { delete f.input.decisionVersion }, f => { delete f.input.stateId },
    f => { f.input.openedCount = 1 },
    f => { f.hold.last_seen_at = f.hold.opened_at },
  ]) {
    const f = await standaloneKeepFixture()
    advancePreview(f)
    interrupt(f)
    assert.ok(await f.capture(), String(interrupt)) // The ordinary receipt remains readable.
    delete f.input.expansion.demandEvidence
    f.hold.detail.recordVersion = 3
    advancePreview(f)
    assert.ok(await f.capture())
    assert.equal(f.rows[0].verified_preview_state_version, 3, String(interrupt))
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined)
  }
})

test('a stale callback, broken physical archive or missing pointer cannot advance a keep witness', async () => {
  for (const damage of [
    f => { f.input.stateId = 'other' }, f => { f.input.stateVersion-- }, f => { f.input.decisionVersion++ },
    f => { f.registry.id = 'other' }, f => { f.members.length = 0 },
    f => { f.stored(LINE_OBJECT_ID)[0].data[f.field(LINE_OBJECT_ID, 'totalQuantity')]++ },
    f => { f.stored(RUN_OBJECT_ID)[0].data[f.field(RUN_OBJECT_ID, 'status')] = 'partial' },
  ]) {
    const f = await standaloneKeepFixture()
    advancePreview(f)
    damage(f)
    assert.equal(await f.capture(), null, String(damage))
    assert.equal(f.rows[0].verified_preview_state_version, 3)
    assert.equal(f.rows.length, 1)
  }
  const f = await standaloneKeepFixture()
  advancePreview(f)
  f.trx.updateRow = async () => ({ rows: [] })
  await assert.rejects(f.capture(), /STOCK_PREP_SELECTED_ARCHIVE_CONFLICT/)
  assert.equal(f.rows[0].verified_preview_state_version, 3)
})

function addPreviewSibling(f) {
  const other = structuredClone(f.hold)
  other.id = 'sibling'
  other.subject.recordId = other.detail.recordId = 'second-source'
  other.detail.key = f.input.expansion.rows[0].idempotencyKey
  other.fingerprint = holdFingerprint({ ...other, notConfirmableReason: other.not_confirmable_reason })
  f.holdRows.push(other)
  updateOpen(f)
  bindPreview(f, 2)
}

function addRevisionSiblings(f, change = 'revision') {
  addPreviewSibling(f)
  const { expansion } = f.input
  const key = makeIdempotencyKey(f.scope.projectNo, 'd', 'r', ['r', 'd'])
  expansion.rows.push({ ...expansion.rows[1], componentSourceId: 'd', componentCode: 'SECOND', componentName: 'Second',
    sourceVersion: 'v3', path: '["r","d"]', idempotencyKey: key })
  expansion.summary.rowsExpanded++
  revisionIntake(f)
  const sibling = f.holdRows[1]
  sibling.detail.key = key
  if (change === 'quantity') setContentIntake(f, sibling, { rawQuantity: { before: 4, after: 5 }, totalQuantity: { before: 4, after: 5 } })
  else if (change === 'spec') setContentIntake(f, sibling, { componentSpec: { before: 'M0', after: 'M2' } })
  else setContentIntake(f, sibling, { sourceVersion: { before: 'v2', after: 'v3' } }, 'component_identity_conflict')
  return sibling
}

test('separate revision keeps on sibling lines require the complete witnessed intake and project only their own events', async () => {
  for (const change of ['revision', 'quantity', 'spec']) {
    const f = await standaloneKeepFixture(input => addRevisionSiblings(input, change))
    const first = await f.read()
    const { snapshotBatchId, snapshotVersion } = first.snapshotBatch
    const scope = { ...f.scope, snapshotBatchId, snapshotVersion }
    const batch = { ...first.snapshotBatch, projectNo: scope.projectNo, lines: new Map(first.snapshotLines.map(line => [line.snapshotLineId, line])) }
    const events = []
    const history = () => readStandaloneSnapshotDeferralsWithin({
      readStandaloneDeferralEvidence: async () => [{ source: f.rows[0], events }],
    }, scope, batch, { action: f.action, rows: first.snapshotLines })
    const expected = []
    for (const [i, held] of f.holdRows.entries()) {
      if (i && change === 'quantity') {
        advancePreview(f)
        assert.ok(await f.capture())
      }
      assert.equal(f.rows[0].verified_preview_state_version, f.state.version)
      const before = structuredClone(f.state)
      assert.equal((await keepHold(f.ctx, held.id, { holdFingerprint: held.fingerprint }, async () => true)).kept, true)
      assert.deepEqual(f.state, before)
      assert.equal(f.audits[i].subjectId, held.id)
      assert.equal(f.audits[i].detail.registrationId, f.scope.registrationId)
      assert.equal(f.audits[i].detail.snapshotVersion, snapshotVersion)
      const deferredAt = `2026-12-19T01:00:0${i}.000Z`
      events.unshift({ held: structuredClone(held), deferred_at: deferredAt })
      expected.push({ snapshotLineId: first.sourcesByKey.get(held.detail.key).snapshotLineId, deferredAt })
      assert.deepEqual(await history(), expected)
    }
    events[1].held.detail.recordId = events[0].held.detail.recordId
    assert.deepEqual(await history(), expected.slice(1))
    advancePreview(f)
    f.holdRows[1].detail.recordVersion++
    assert.ok(await f.capture())
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits.at(-1).detail.snapshotVersion, undefined)
  }
})

test('a carried, linked, ambiguous or unsupported sibling cannot certify a fresh revision keep', async () => {
  for (const damage of [
    (f, other) => { other.opened_at = new Date(other.last_seen_at.getTime() - 1000) },
    f => { f.input.openedCount = 1 },
    (f, other) => { other.detail.recordId = f.hold.detail.recordId },
    (f, other) => { other.detail.inContinuation = 'linked' },
    (f, other) => { other.detail.fields.sourceVersion.after = 'v2' },
    (f, other) => { other.detail.fields.componentCode = { before: 'Old', after: 'SECOND' } },
    (f, other) => {
      other.detail.key = f.input.expansion.rows[0].idempotencyKey
      f.input.expansion.rows[0].sourceVersion = 'v3'
    },
    (f, other) => {
      other.detail.reason = 'plm_system_refresh'
      other.detail.fields = { totalQuantity: { before: 4, after: 6 } }
    },
  ]) {
    const f = await standaloneKeepFixture(input => {
      const other = addRevisionSiblings(input)
      damage(input, other)
      other.fingerprint = holdFingerprint({ ...other, notConfirmableReason: other.not_confirmable_reason })
      revisionIntake(input)
    })
    assert.equal(f.rows[0].verified_preview_state_version, 0, String(damage))
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined)
  }
})

test('all members of a repeated preview must still match, even for a keep of an unchanged sibling', async () => {
  for (const moved of [false, true]) {
    const f = await standaloneKeepFixture(addPreviewSibling)
    assert.equal(f.rows[0].verified_preview_state_version, 3)
    advancePreview(f)
    if (moved) f.holdRows[1].detail.recordVersion++
    // The planner has no persisted hold IDs and may emit the same rows in another order.
    f.input.holds = f.input.holds.map(({ id: _id, ...hold }) => hold).reverse()
    assert.ok(await f.capture())
    assert.equal(f.rows[0].verified_preview_state_version, moved ? 3 : 4)
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, moved ? undefined : 1)
  }
})

test('co-deferred name and version require the exact archived line and no unrelated identity changes', async () => {
  for (const mode of ['match', 'version only', 'wrong name', 'wrong version', 'code']) {
    const f = await standaloneKeepFixture(input => {
      addPreviewSibling(input)
      Object.assign(input.input.expansion.rows[0], { componentName: 'Updated', sourceVersion: 'v2' })
      const fields = { sourceVersion: { before: 'v1', after: mode === 'wrong version' ? 'v3' : 'v2' } }
      if (mode !== 'version only') fields.componentName = { before: 'Old', after: mode === 'wrong name' ? 'Other' : 'Updated' }
      if (mode === 'code') fields.componentCode = { before: 'Old', after: 'ROOT' }
      setContentIntake(input, input.holdRows[1], fields, 'component_identity_conflict')
    })
    const first = await f.read()
    const link = appendFirstMember(f, first)
    const held = f.holdRows[1]
    const deferredAt = '2026-12-19T01:00:00.000Z'
    const snapshotLineId = first.sourcesByKey.get(held.detail.key).snapshotLineId
    const trx = { ...f.trx, readSelectedDeferralEvidence: async () => [{
      id: held.id, held, deferred_at: deferredAt, operation_id: link.operationId, source_line_id: link.sourceLineId,
      selected_id: link.holdId, generation_token: link.generationToken, hold_fingerprint: link.holdFingerprint,
      prior_record_id: link.priorRecordId, prior_record_version: link.priorRecordVersion,
    }] }
    const scope = { ...f.scope, snapshotBatchId: link.sourceBatchId, snapshotVersion: link.sourceVersion }
    const batch = { ...first.snapshotBatch, projectNo: scope.projectNo, lines: new Map(first.snapshotLines.map(line => [line.snapshotLineId, line])) }
    const result = await readSelectedSnapshotDeferralsWithin(trx, scope, batch, { action: f.action, rows: [{ snapshotLineId }], receipts: [link] })
    assert.deepEqual(result, mode === 'match' || mode === 'version only' ? [{ snapshotLineId, deferredAt }] : [], mode)
  }
})

test('a partial dispatch preserves normal replay but cannot extend a standalone keep witness', async () => {
  const f = await standaloneKeepFixture(addPreviewSibling)
  const first = await f.read()
  appendFirstMember(f, first)
  bindPreview(f, 0)
  assert.deepEqual((await f.capture()).snapshotBatch, first.snapshotBatch)
  assert.equal(f.rows[0].verified_preview_state_version, 3)
  advancePreview(f)
  assert.deepEqual((await f.capture()).snapshotBatch, first.snapshotBatch)
  assert.equal(f.rows[0].verified_preview_state_version, 3)
})

test('a repeated-preview witness cannot replace a current, unique and exact hold binding', async () => {
  for (const damage of [
    f => { f.members.push({ ...f.members[0], source_content_digest: 'a'.repeat(32) }) },
    f => { f.members.length = 0 }, f => { f.hold.detail.recordVersion++ },
    f => { f.hold.last_seen_at = f.hold.opened_at }, f => { f.hold.opened_generation_token = 'other' },
    f => { f.rows[0].verified_preview_state_version = '04' }, f => { f.rows[0].verified_preview_state_version++ },
    f => { f.state.decision_version++ }, f => { f.state.last_computation_generation_token = 'other' },
  ]) {
    const f = await standaloneKeepFixture()
    advancePreview(f)
    assert.ok(await f.capture())
    damage(f)
    f.ctx.consult.state = rowToState(f.state)
    assert.equal((await f.keep()).kept, true)
    assert.equal(f.audits[0].detail.snapshotVersion, undefined, String(damage))
  }
})

test('ambiguous, stale and legacy standalone keeps stay queue-only', async () => {
  for (const mutate of [
    f => { f.members.push({ ...f.members[0], source_content_digest: 'a'.repeat(32) }) },
    f => { f.members.length = 0 },
    f => { f.hold.opened_at = new Date('2026-12-18T23:59:00.000Z') },
    f => { f.hold.detail.recordVersion++ },
    f => { f.rows[0].payload += ' ' },
    f => { f.ctx.consult.state.version-- },
    f => { f.state.version++; f.ctx.consult.state.version++ },
    f => { f.ctx.standaloneKeepArchive = false },
    f => { f.body = {} },
  ]) {
    const f = await standaloneKeepFixture()
    mutate(f)
    assert.deepEqual(await f.keep(f.body), { kept: true, holdId: f.hold.id })
    assert.deepEqual(f.audits.map(event => event.detail), [{
      operation: 'continuation_hold_kept', kind: 'content_change', confirmable: false, runbookOnly: false, tenantClaimVerified: false,
    }], String(mutate))
    if (f.body || !f.ctx.standaloneKeepArchive) assert.equal(f.events.includes('membership'), false)
  }
})

async function protectedReopen({ missing = false, sameDrawing = false, before = 'M1' } = {}) {
  const f = fixture()
  if (sameDrawing) {
    const { expansion } = f.input
    expansion.rows.push({ ...expansion.rows[1], componentSourceId: 'sibling', path: '["r","sibling"]', spec: 'M2',
      componentSpec: 'M2', idempotencyKey: makeIdempotencyKey(f.scope.projectNo, 'sibling', 'r', ['r', 'sibling']) })
    expansion.summary.rowsExpanded++
  }
  const old = f.hold
  setSpecIntake(f, old, 'M2', before)
  const previous = missing ? null : await f.capture()
  const confirmed = '2026-12-19T01:00:00.000Z'
  const opened = '2026-12-19T02:00:00.000Z'
  const next = { ...structuredClone(old), id: 'reopened', opened_at: opened }
  next.detail.recordVersion++
  Object.assign(old, { status: 'resolved', resolution: 'change_plan_confirmed', resolved_at: confirmed, resolved_by: 'actor' })
  f.plans.push({ tenant_id: old.tenant_id, sheet_id: old.sheet_id, project_no: old.project_no, id: 'confirmed',
    status: 'invalidated', invalidated_reason: 'protected_spec_change', invalidated_at: opened,
    hold_set_fingerprint: f.input.holdSetFingerprint, hold_ids: [old.id], continuation_ids: [],
    confirmed_at: confirmed, confirmed_by: 'actor', source_content_digest: f.input.sourceContentDigest })
  f.holdRows.push(next)
  f.state.version += 2
  f.state.decision_version++
  f.input.generationToken = f.binding.generationToken = f.state.last_computation_generation_token = 'after-confirmation'
  updateOpen(f)
  return { ...f, previous, next }
}

function historyEvidence(f, { snapshotBatch, snapshotLines, sourcesByKey }, confirmedAt, holds = [f.hold]) {
  const { snapshotBatchId, snapshotVersion, projectId } = snapshotBatch
  const scope = { ...f.scope, snapshotBatchId, snapshotVersion }
  const batch = { snapshotBatchId, snapshotVersion, projectId, projectNo: scope.projectNo,
    lines: new Map(snapshotLines.slice().reverse().map(line => [line.snapshotLineId, structuredClone(line)])) }
  const records = changePlanRecordsFromHolds(holds)
  const recordSet = structuredClone(records)
  for (const record of recordSet) for (const cell of Object.values(record.fields)) cell.afterCanonical = cell.after
  const row = { ...f.rows[0], original_hold: f.hold, original_holds: holds.slice(), hold_ids: holds.map(hold => hold.id).sort(),
    confirmed_by: f.hold.resolved_by, record_set: recordSet,
    plan_fingerprint: changePlanFingerprintOf({ projectNo: scope.projectNo, sourceContentDigest: f.input.sourceContentDigest, records }),
    hold_set_fingerprint: holdSetFingerprintOf(holds.map(hold => hold.fingerprint)), planned_content_digest: plannedContentDigestOf(recordSet),
    confirmed_at: new Date(confirmedAt) }
  const snapshotLineId = sourcesByKey.get(f.key).snapshotLineId
  const target = batch.lines.get(snapshotLineId)
  const same = snapshotLines.filter(line => line.childDrawingNo === 'PART' && line.spec === target.spec && line.childName === target.childName)
  assert.equal(same.length, 2)
  const other = same.find(line => line.snapshotLineId !== snapshotLineId).snapshotLineId
  return { row, scope, batch, snapshotLineId, other, action: f.action }
}

async function specHistoryFixture(before = 'M1') {
  const f = await protectedReopen({ sameDrawing: true, before })
  const [plan] = f.plans
  const { row, scope, batch, snapshotLineId, other } = historyEvidence(f, f.previous, plan.confirmed_at)
  Object.assign(row, { invalidated_at: new Date(plan.invalidated_at),
    reopened_holds: [{ originalHoldId: f.hold.id, hold: f.next, deferredAt: null }] })
  const read = (ids = [snapshotLineId], evidence = [row]) =>
    readProtectedSnapshotSpecReviewsWithin({ async readProtectedSnapshotSpecEvidence(input) {
      assert.deepEqual(input, scope)
      return evidence
    } }, scope, batch, { action: f.action, rows: ids.map(snapshotLineId => ({ snapshotLineId })) })
  return { read, row, scope, batch, action: f.action, other,
    expected: { snapshotLineId, confirmedAt: plan.confirmed_at, invalidatedAt: plan.invalidated_at, deferredAt: null } }
}

test('received history binds the physical line on the requested page, even with matching drawing and specification', async () => {
  const { read, row, expected, other } = await specHistoryFixture()
  assert.deepEqual(await read(), [expected])
  assert.deepEqual(await read([other]), [])
  assert.deepEqual(await read([other, expected.snapshotLineId]), [expected])
  assert.deepEqual(await read([expected.snapshotLineId, expected.snapshotLineId]), [])
  row.reopened_holds[0].deferredAt = new Date('2026-12-19T03:00:00.000Z')
  Object.assign(row.reopened_holds[0].hold, { status: 'superseded', resolution: 'superseded_by_computation', resolved_at: '2026-12-19T04:00:00.000Z' })
  assert.deepEqual(await read(), [{ ...expected, deferredAt: row.reopened_holds[0].deferredAt.toISOString() }])
  assert.deepEqual(await read(undefined, [row, row]), [])
  assert.deepEqual(await read(undefined, []), [])
})

test('received history omits broken provenance and never substitutes a different row, project or receipt', async () => {
  for (const damage of [
    ({ row }) => { row.source_version++ },
    ({ row }) => { row.registration_id = 'other' },
    ({ row }) => { row.payload += ' ' },
    ({ row }) => { row.hold_set_fingerprint = 'moved' },
    ({ row }) => { row.record_set[0].fields.componentSpec.after = 'M4' },
    ({ row }) => { row.reopened_holds[0].hold.detail.key = 'other' },
    ({ row }) => { row.original_hold.detail.recordId = 'unrelated' },
    ({ row }) => { row.original_hold.resolution = 'selected_append_applied' },
    ({ row }) => { row.reopened_holds[0].deferredAt = new Date('2026-12-19T01:30:00Z') },
    ({ row }) => { row.reopened_holds[0].deferredAt = new Date('2026-12-19T05:00:00Z'); row.reopened_holds[0].hold.resolved_at = '2026-12-19T04:00:00Z' },
    ({ batch, other }) => { batch.lines.get(other).totalQuantity++ },
    ({ batch }) => { batch.projectId = 'other' },
    ({ action }) => { action.source.externalSystemId = 'moved' },
  ]) {
    const f = await specHistoryFixture()
    damage(f)
    assert.deepEqual(await f.read(), [], String(damage))
  }
})

function appliedSpecFixture(before = 'M1') {
  return appliedWriteFixture({ componentSpec: { before, after: 'M2' } })
}

function appliedNameFixture(before = 'Original part', archived = {}) {
  return appliedWriteFixture({ componentName: { before, after: 'Updated part' } }, archived)
}

// Deliberately use the opposite key order from the sorted writer fieldset.
function pairedChanges() {
  return { componentSpec: { before: 'M1', after: 'M2' }, componentName: { before: 'Original part', after: 'Updated part' } }
}

async function appliedWriteFixture(fields, archived = {}, reason = fields.componentName ? 'component_identity_conflict' : 'plm_system_refresh', siblingFields) {
  const f = fixture()
  const { expansion } = f.input
  const spec = fields.componentSpec?.after ?? 'M1'
  Object.assign(expansion.rows[1], { componentSpec: spec, spec,
    componentName: fields.componentName?.after ?? 'Original part', ...archived })
  expansion.rows.push({ ...expansion.rows[1], componentSourceId: 'sibling', path: '["r","sibling"]',
    idempotencyKey: makeIdempotencyKey(f.scope.projectNo, 'sibling', 'r', ['r', 'sibling']) })
  expansion.summary.rowsExpanded++
  setContentIntake(f, f.hold, fields, reason)
  if (siblingFields) {
    const sibling = { ...structuredClone(f.hold), id: 'second-hold',
      detail: { key: expansion.rows[2].idempotencyKey, recordId: 'another-original', recordVersion: 5 } }
    f.holdRows.push(sibling)
    setContentIntake(f, sibling, siblingFields, siblingFields.componentName ? 'component_identity_conflict' : 'plm_system_refresh')
  }
  const receipt = await f.capture()
  const confirmedAt = '2026-12-19T01:00:00.000Z'
  for (const hold of f.holdRows) Object.assign(hold, {
    status: 'resolved', resolution: 'change_plan_confirmed', resolved_at: confirmedAt, resolved_by: 'actor',
  })
  const count = f.holdRows.length
  const { row, scope, action, batch, other, snapshotLineId } = historyEvidence(f, receipt, confirmedAt, f.holdRows)
  const [field] = Object.keys(fields)
  const cell = fields[field]
  const { key, recordId, recordVersion } = row.original_hold.detail
  const writtenAt = '2026-12-19T02:00:00.000Z'
  Object.assign(row, {
    original_holds: f.holdRows.slice(), hold_ids: f.holdRows.map(hold => hold.id).sort(),
    plan_id: 'confirmed', execution_id: 'writer', plan_status: 'written', confirmed_by: 'actor', plan_created_at: row.confirmed_at,
    recovered_from_change_plan_id: null, record_count: count, write_record_count: count, written_content_digest: row.planned_content_digest,
    written_at: new Date(writtenAt), reviewed_at: null, reviewed_content_digest: null, review_subject: null,
    run_id: 'writer', refresh_binding: { changePlanId: 'confirmed', continuations: [], holdSetFingerprint: null },
    lane: 'small_apply', run_status: 'succeeded', settlement_subject: true, started_at: new Date('2026-12-19T01:30:00Z'),
    finished_at: new Date(writtenAt), written: count, attempted_writes: count, closed_mode: null, pre_close_status: null,
    verified_result: null, verified_at: null, verified_by: null, verify_summary: null, verify_lease_run_id: null,
    verify_fencing_epoch: null, runbook_ref: null, plan_digest: 'synthetic-plan',
  })
  const writeJournal = updates => {
    const intent = buildExecutionIntent({ planDigest: row.plan_digest, plan: { decisions: updates.map(update =>
      ({ decision: 'update', idempotencyKey: update.target, patch: update.patch,
        conflictSummary: { type: 'change_plan_update', changePlanId: row.plan_id } })) },
    expectedRecords: new Map(updates.map(update => [update.target, { id: update.id, version: update.version, row: update.prior }])) })
    Object.assign(row, { intent_digest: intent.digest, intent_version: intent.version, intent_entry_count: intent.entryCount,
      intent_chunks: structuredClone(intent.chunks) })
  }
  const journal = ({ id = recordId, version = recordVersion + 1, before = cell.before, after = cell.after,
    target = key, column = field, extra = {}, prior = { [column]: before }, patch = { [column]: after, ...extra } } = {}) =>
    writeJournal([{ target, id, version, prior, patch }])
  const updates = f.holdRows.map(({ detail }) => {
    const band = side => Object.fromEntries(Object.entries(detail.fields).map(([id, change]) => [id, change[side]]))
    return { target: detail.key, id: detail.recordId, version: detail.recordVersion + 1, prior: band('before'), patch: band('after') }
  })
  writeJournal(updates)
  const review = () => Object.assign(row, { plan_status: 'reviewed', review_subject: row.plan_id,
    reviewed_at: new Date('2026-12-19T03:00:00Z'), reviewed_content_digest: row.written_content_digest })
  const reads = []
  const reader = project => (ids = [snapshotLineId], evidence = [row]) =>
    project({ async readAppliedSnapshotSpecEvidence(input) {
      assert.deepEqual(input, scope)
      reads.push(input)
      return evidence
    } }, scope, batch, { action, rows: ids.map(snapshotLineId => ({ snapshotLineId })) })
  const expected = field === 'componentName' ? { beforeName: cell.before, afterName: cell.after }
    : { beforeSpecification: cell.before, afterSpecification: cell.after }
  return { read: reader(readAppliedSnapshotSpecChangesWithin), readBoth: reader(readAppliedSnapshotChangesWithin),
    reads, row, journal, review, other, batch, scope, action, updates, writeJournal,
    expected: { snapshotLineId, ...expected, confirmedAt, writtenAt, reviewedAt: null } }
}

function twoAppliedRows() {
  return appliedWriteFixture(pairedChanges(), {}, undefined, { componentSpec: { before: 'M0', after: 'M2' } })
}

test('one ordinary plan authenticates sibling updates across pages and different field bands, before and after review', async () => {
  const { readBoth, row, review, expected, other, updates, writeJournal } = await twoAppliedRows()
  const { snapshotLineId, confirmedAt, writtenAt } = expected
  const first = { snapshotLineId, beforeSpecification: 'M1', afterSpecification: 'M2', confirmedAt, writtenAt, reviewedAt: null }
  const second = { ...first, snapshotLineId: other, beforeSpecification: 'M0' }
  const name = { snapshotLineId, beforeName: 'Original part', afterName: 'Updated part', confirmedAt, writtenAt, reviewedAt: null }
  assert.deepEqual(await readBoth([snapshotLineId, other]), { appliedSpecChanges: [first, second], appliedNameChanges: [name] })
  row.original_holds.reverse()
  writeJournal(updates.slice().reverse())
  assert.deepEqual(await readBoth([other]), { appliedSpecChanges: [second], appliedNameChanges: [] })
  review()
  const reviewedAt = row.reviewed_at.toISOString()
  assert.deepEqual(await readBoth(), { appliedSpecChanges: [{ ...first, reviewedAt }], appliedNameChanges: [{ ...name, reviewedAt }] })
})

test('a corrupt or missing off-page sibling invalidates every change, even with a freshly digested intent', async () => {
  for (const damage of [
    ({ row }) => row.original_holds.pop(),
    ({ row }) => { row.original_holds[1].resolved_by = 'other' },
    ({ row }) => { row.hold_ids[1] = 'other' },
    ({ row }) => { row.record_set[0].fields.componentSpec.reviewOnly = true },
    ({ row }) => { row.original_holds[1].detail.recordVersion += 2 },
    ({ batch, other }) => { batch.lines.get(other).spec = 'M3' },
    ({ updates }) => { updates[1].patch.componentSpec = 'M3' },
    ({ updates }) => { updates[1].prior.componentSpec = 'wrong' },
    ({ updates }) => { updates[1].id = updates[0].id },
    ({ updates }) => { updates[1].target = 'unknown' },
    ({ updates }) => { updates[1].patch.componentName = 'extra' },
    ({ updates }) => updates.pop(),
    ({ updates }) => updates.push({ ...updates[1], id: 'extra', target: 'extra' }),
  ]) {
    const f = await twoAppliedRows()
    damage(f)
    f.writeJournal(f.updates)
    const empty = { appliedSpecChanges: [], appliedNameChanges: [] }
    assert.deepEqual(await f.readBoth(), empty, String(damage))
    assert.deepEqual(await f.readBoth([f.expected.snapshotLineId, f.other]), empty, String(damage))
  }
})

test('ordinary write history binds one signed physical line and the same plan before and after review', async () => {
  const { read, readBoth, row, review, other, expected } = await appliedSpecFixture()
  assert.deepEqual(await readBoth(), { appliedSpecChanges: [expected], appliedNameChanges: [] })
  assert.deepEqual(await read(), [expected])
  assert.deepEqual(await read([other]), [])
  assert.deepEqual(await read(undefined, [row, row]), [])
  assert.deepEqual(await read(undefined, []), [])
  review()
  assert.deepEqual(await read([other, expected.snapshotLineId]), [{ ...expected, reviewedAt: row.reviewed_at.toISOString() }])
})

test('a unit on the same patch preserves verified name and specification history', async () => {
  const { readBoth, updates, writeJournal } = await appliedWriteFixture(pairedChanges())
  const original = await readBoth()
  assert.equal(original.appliedSpecChanges.length, 1)
  assert.equal(original.appliedNameChanges.length, 1)
  const [update] = updates
  update.prior.designUnit = 'box'
  update.patch.designUnit = 'pc'
  writeJournal(updates)
  assert.deepEqual(await readBoth(), original)
  for (const damaged of [
    { prior: { ...update.prior, componentName: 'Other' } },
    { patch: { ...update.patch, designUnit: 'box' } },
    { patch: { ...update.patch, componentSpec: 'M3' } },
    { patch: { ...update.patch, material: 'extra' } },
  ]) {
    writeJournal([{ ...update, ...damaged }])
    assert.deepEqual(await readBoth(), { appliedSpecChanges: [], appliedNameChanges: [] })
  }
})

test('a direct name-only write binds the archived line before and after review in one evidence read', async () => {
  const { read, readBoth, reads, row, review, other, expected, batch } = await appliedNameFixture()
  assert.equal(batch.lines.get(other).childName, 'Updated part')
  assert.equal(batch.lines.get(expected.snapshotLineId).childName, 'Updated part')
  const empty = { appliedSpecChanges: [], appliedNameChanges: [] }
  assert.deepEqual(await readBoth(), { appliedSpecChanges: [], appliedNameChanges: [expected] })
  assert.equal(reads.length, 1)
  assert.deepEqual(await read(), [])
  assert.deepEqual(await readBoth([other]), empty)
  assert.deepEqual(await readBoth(undefined, [row, row]), empty)
  assert.deepEqual(await readBoth(undefined, []), empty)
  review()
  assert.deepEqual(await readBoth([other, expected.snapshotLineId]), { appliedSpecChanges: [],
    appliedNameChanges: [{ ...expected, reviewedAt: row.reviewed_at.toISOString() }] })
})

test('an empty original name needs an empty pre-write band and a real archived replacement', async () => {
  const { readBoth, expected, journal } = await appliedNameFixture(null)
  assert.equal(expected.beforeName, null)
  assert.deepEqual(await readBoth(), { appliedSpecChanges: [], appliedNameChanges: [expected] })
  journal({ before: 'unrelated' })
  assert.deepEqual(await readBoth(), { appliedSpecChanges: [], appliedNameChanges: [] })
})

test('signed plans for another reason, value or unrelated field never become name or specification history', async () => {
  const name = { componentName: { before: 'Original part', after: 'Updated part' } }
  const spec = { componentSpec: { before: 'M1', after: 'M2' } }
  for (const make of [
    () => appliedWriteFixture(name, {}, 'plm_system_refresh'),
    () => appliedWriteFixture(spec, {}, 'component_identity_conflict'),
    () => appliedWriteFixture({ componentCode: { before: 'OLD', after: 'PART' } }, {}, 'component_identity_conflict'),
    () => appliedWriteFixture({ ...name, sourceVersion: { before: 'v0', after: 'v1' } }),
    () => appliedWriteFixture({ ...spec, material: { before: 'Original', after: 'Test' } }),
    () => appliedWriteFixture({ ...name, ...spec, totalQuantity: { before: 3, after: 5 } }),
    () => appliedNameFixture('Updated part'),
    () => appliedNameFixture('Original part', { componentName: 'Archived other name' }),
  ]) {
    const { readBoth } = await make()
    assert.deepEqual(await readBoth(), { appliedSpecChanges: [], appliedNameChanges: [] }, String(make))
  }
})

test('one verified name and specification update yields both histories for the same line and review', async () => {
  const { readBoth, reads, read, row, expected, other, review } = await appliedWriteFixture(pairedChanges())
  const { snapshotLineId, confirmedAt, writtenAt } = expected
  const both = reviewedAt => ({
    appliedNameChanges: [{ snapshotLineId, beforeName: 'Original part', afterName: 'Updated part', confirmedAt, writtenAt, reviewedAt }],
    appliedSpecChanges: [{ snapshotLineId, beforeSpecification: 'M1', afterSpecification: 'M2', confirmedAt, writtenAt, reviewedAt }],
  })
  assert.deepEqual(row.intent_chunks[0].fieldsets, [['componentName', 'componentSpec']])
  assert.deepEqual(await readBoth(), both(null))
  assert.equal(reads.length, 1)
  assert.deepEqual(await read(), both(null).appliedSpecChanges)
  assert.deepEqual(await readBoth([other]), { appliedNameChanges: [], appliedSpecChanges: [] })
  review()
  assert.deepEqual(await readBoth([other, snapshotLineId]), both(row.reviewed_at.toISOString()))
})

test('an incomplete or inconsistent joint write never leaves a partial name or specification history', async () => {
  const prior = { componentName: 'Original part', componentSpec: 'M1' }
  const patch = { componentName: 'Updated part', componentSpec: 'M2' }
  for (const damage of [
    ({ journal }) => journal(), // Only the specification is in this intent.
    ({ journal }) => journal({ prior, patch: { componentName: patch.componentName } }),
    ({ journal }) => journal({ prior: { ...prior, componentName: 'Wrong' }, patch }),
    ({ journal }) => journal({ prior: { ...prior, componentSpec: 'M0' }, patch }),
    ({ journal }) => journal({ prior, patch: { ...patch, componentName: 'Wrong' } }),
    ({ journal }) => journal({ prior, patch: { ...patch, componentSpec: 'M3' } }),
    ({ journal }) => journal({ prior, patch: { ...patch, sourceVersion: 'v1' } }),
    ({ row }) => { delete row.record_set[0].fields.componentName },
    ({ row }) => { row.record_set[0].fields.componentSpec.reviewOnly = true },
    ({ row }) => { row.original_hold.detail.fields.componentSpec.before = 'M0' },
    ({ row }) => { row.record_set[0].fields.componentName.afterCanonical = 'Wrong' },
    ({ batch, expected }) => { batch.lines.get(expected.snapshotLineId).childName = 'Wrong' },
    ({ batch, expected }) => { batch.lines.get(expected.snapshotLineId).spec = 'M3' },
    ({ review }) => { review().review_subject = 'other' },
  ]) {
    const f = await appliedWriteFixture(pairedChanges())
    damage(f)
    assert.deepEqual(await f.readBoth(), { appliedNameChanges: [], appliedSpecChanges: [] }, String(damage))
  }
})

test('the joint change requires the identity reason, two actual changes and the exact two archived values', async () => {
  for (const make of [
    () => appliedWriteFixture(pairedChanges(), {}, 'plm_system_refresh'),
    () => appliedWriteFixture(pairedChanges(), {}, 'reviewed_content_moved'),
    () => appliedWriteFixture(pairedChanges(), { componentName: 'Different name' }),
    () => appliedWriteFixture(pairedChanges(), { componentSpec: 'M3', spec: 'M3' }),
    () => appliedWriteFixture({ ...pairedChanges(), componentName: { before: 'Updated part', after: 'Updated part' } }),
    () => appliedWriteFixture({ ...pairedChanges(), componentSpec: { before: 'M2', after: 'M2' } }),
  ]) {
    const f = await make()
    assert.deepEqual(await f.readBoth(), { appliedNameChanges: [], appliedSpecChanges: [] }, String(make))
  }
})

test('a name-only history needs one exact member, physical line, write journal and matching review', async () => {
  for (const damage of [
    ({ row }) => { row.record_set.push(row.record_set[0]) },
    ({ row }) => { row.source_version++ },
    ({ row }) => { row.original_hold.detail.recordId = 'other' },
    ({ row }) => { row.record_set[0].fields.componentName.reviewOnly = true },
    ({ row }) => { row.record_set[0].fields.componentName.afterCanonical = 'other' },
    ({ row }) => { row.run_status = 'partial' },
    ({ row }) => { row.intent_chunks[0].entries[0].post = 'a'.repeat(32) },
    ({ batch, expected }) => { batch.lines.get(expected.snapshotLineId).childName = 'other' },
    ({ batch, other }) => { batch.lines.get(other).childName = 'other' },
    ({ journal }) => journal({ column: 'componentSpec' }),
    ({ journal }) => journal({ extra: { componentSpec: 'M2' } }),
    ({ journal }) => journal({ version: 1 }),
    ({ journal }) => journal({ before: 'another name' }),
    ({ journal }) => journal({ after: 'another name' }),
    ({ review }) => { review().review_subject = 'other' },
    ({ review }) => { review().reviewed_content_digest = 'other' },
  ]) {
    const f = await appliedNameFixture()
    damage(f)
    assert.deepEqual(await f.readBoth(), { appliedSpecChanges: [], appliedNameChanges: [] }, String(damage))
  }
})

test('a name-only change or the wrong paired reason cannot attest a protected specification reopening', async () => {
  for (const make of [
    () => appliedNameFixture(),
    () => appliedWriteFixture(pairedChanges(), {}, 'plm_system_refresh'),
  ]) {
    const { scope, batch, action, row, expected } = await make()
    row.invalidated_at = row.written_at
    row.reopened_holds = [{ originalHoldId: row.original_hold.id, deferredAt: null,
      hold: { ...row.original_hold, id: 'reopened', opened_at: row.invalidated_at, status: 'open' } }]
    const trx = { async readProtectedSnapshotSpecEvidence() { return [row] } }
    assert.deepEqual(await readProtectedSnapshotSpecReviewsWithin(trx, scope, batch, { action, rows: [expected] }), [])
  }
})

test('a protected paired reopening remains a single unwritten event on the original received line', async () => {
  const { scope, batch, action, row, expected, other } = await appliedWriteFixture(pairedChanges())
  const invalidatedAt = '2026-12-19T02:00:00.000Z'
  const deferredAt = '2026-12-19T02:30:00.000Z'
  const reopened = structuredClone(row.original_hold)
  Object.assign(reopened, { id: 'reopened', opened_at: invalidatedAt, resolved_at: null, status: 'open' })
  const evidence = { ...row, invalidated_at: new Date(invalidatedAt),
    reopened_holds: [{ originalHoldId: row.original_hold.id, hold: reopened, deferredAt }],
    execution_id: null, written_at: null, plan_status: 'invalidated' }
  const trx = { async readProtectedSnapshotSpecEvidence() { return [evidence] } }
  const page = { action, rows: [expected] }
  assert.deepEqual(await readProtectedSnapshotSpecReviewsWithin(trx, scope, batch, page), [{
    snapshotLineId: expected.snapshotLineId, confirmedAt: expected.confirmedAt, invalidatedAt, deferredAt,
  }])
  assert.deepEqual(await readProtectedSnapshotSpecReviewsWithin(trx, scope, batch, { action, rows: [{ snapshotLineId: other }] }), [])
  reopened.detail.fields.componentName.after = 'Unrelated name'
  assert.deepEqual(await readProtectedSnapshotSpecReviewsWithin(trx, scope, batch, page), [])
})

test('protected two-row confirmation history verifies both reopened holds before filtering by receipt page', async () => {
  const fields = { componentSpec: { before: 'M1', after: 'M2' } }
  const { scope, batch, action, row, expected, other } = await appliedWriteFixture(fields, {}, undefined, fields)
  const invalidatedAt = '2026-12-19T02:00:00.000Z'
  const deferredAt = '2026-12-19T02:30:00.000Z'
  const holdRows = row.original_holds.map((original, index) => ({
    originalHoldId: original.id,
    hold: { ...structuredClone(original), id: `reopened-${index}`, opened_at: invalidatedAt, resolved_at: null, status: 'open' },
    deferredAt: index === 0 ? deferredAt : null,
  }))
  const evidence = { ...row, invalidated_at: new Date(invalidatedAt), reopened_holds: holdRows }
  const first = { snapshotLineId: expected.snapshotLineId, confirmedAt: expected.confirmedAt, invalidatedAt, deferredAt, planRecordCount: 2 }
  const second = { ...first, snapshotLineId: other, deferredAt: null }
  const read = (source, ids = [first.snapshotLineId]) => readProtectedSnapshotSpecReviewsWithin({
    async readProtectedSnapshotSpecEvidence() { return [source] },
  }, scope, batch, { action, rows: ids.map(snapshotLineId => ({ snapshotLineId })) })
  assert.deepEqual(await read(evidence, [other, first.snapshotLineId]), [first, second])
  assert.deepEqual(await read(evidence, [other]), [second])
  for (const damage of [
    candidate => candidate.reopened_holds.pop(),
    candidate => { candidate.reopened_holds[1].originalHoldId = candidate.reopened_holds[0].originalHoldId },
    candidate => { candidate.reopened_holds[1].hold.id = candidate.reopened_holds[0].hold.id },
    candidate => { candidate.reopened_holds[1].hold.detail.recordId = 'unrelated' },
    candidate => { candidate.reopened_holds[1].hold.opened_at = '2026-12-19T02:10:00.000Z' },
    candidate => { candidate.reopened_holds[1].deferredAt = '2026-12-19T01:50:00.000Z' },
    candidate => { candidate.hold_ids[1] = 'unrelated' },
  ]) {
    const candidate = structuredClone(evidence)
    damage(candidate)
    assert.deepEqual(await read(candidate), [], String(damage))
  }
})

test('a missing original specification remains null and requires an empty pre-write band', async () => {
  const { read, expected, journal } = await appliedSpecFixture(null)
  assert.deepEqual(await read(), [expected])
  journal({ before: 'M1' })
  assert.deepEqual(await read(), [])
})

test('write history requires exact old membership, direct success and a complete, matching update journal', async () => {
  for (const damage of [
    ({ row }) => { row.registration_id = 'other' },
    ({ row }) => { row.payload += ' ' },
    ({ row }) => { row.source_content_digest = 'other' },
    ({ row }) => { row.original_hold.detail.key = 'other' },
    ({ row }) => { row.record_set[0].fields.componentSpec.reviewOnly = true },
    ({ row }) => { row.written_content_digest = 'other' },
    ({ row }) => { row.planned_content_digest = 'other' },
    ({ row }) => { row.recovered_from_change_plan_id = 'previous' },
    ({ row }) => { row.refresh_binding.changePlanId = 'other' },
    ({ row }) => { row.execution_id = 'other' },
    ({ row }) => { row.run_status = 'partial' },
    ({ row }) => { row.verified_result = 'landed' },
    ({ row }) => { row.written = 0 },
    ({ row }) => { row.finished_at = row.started_at },
    ({ row }) => { row.intent_chunks[0].entries[0].post = 'a'.repeat(32) },
    ({ row }) => { row.plan_digest = 'unrelated' },
    ({ journal }) => journal({ id: 'other' }),
    ({ journal }) => journal({ target: 'other' }),
    ({ journal }) => journal({ before: 'different' }),
    ({ journal }) => journal({ after: 'different' }),
    ({ journal }) => journal({ extra: { componentCode: 'different' } }),
    ({ row }) => { row.review_subject = row.plan_id },
    ({ review }) => { review().reviewed_content_digest = 'other' },
    ({ row, review }) => { review().reviewed_at = row.started_at },
    ({ review }) => { review().review_subject = null },
  ]) {
    const f = await appliedSpecFixture()
    damage(f)
    assert.deepEqual(await f.read(), [], String(damage))
  }
})

test('a failed history lookup has a closed, values-free error and no partial result', async () => {
  const { scope, batch, action, expected } = await specHistoryFixture()
  const page = { action, rows: [expected] }
  assert.deepEqual(await readProtectedSnapshotSpecReviewsWithin({}, scope, batch, page), [])
  assert.deepEqual(await readAppliedSnapshotSpecChangesWithin({}, scope, batch, page), [])
  assert.deepEqual(await readAppliedSnapshotChangesWithin({}, scope, batch, page), { appliedSpecChanges: [], appliedNameChanges: [] })
  await assert.rejects(readAppliedSnapshotSpecChangesWithin({
    readAppliedSnapshotSpecEvidence() { throw new Error('private test detail') },
  }, scope, batch, page), error => error.status === 503 && error.code === 'STOCK_PREP_PROTECTED_SPEC_HISTORY_UNAVAILABLE'
    && !String(error).includes('private test detail'))
  await assert.rejects(readProtectedSnapshotSpecReviewsWithin({
    readProtectedSnapshotSpecEvidence() { throw new Error('private test detail') },
  }, scope, batch, page), error => error.status === 503 && error.code === 'STOCK_PREP_PROTECTED_SPEC_HISTORY_UNAVAILABLE'
    && !String(error).includes('private test detail'))
})

test('an atomic protected reopening reuses the verified draft without giving the new hold an append receipt', async () => {
  const f = await protectedReopen()
  const original = structuredClone([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(RUN_OBJECT_ID), f.stored(LINE_OBJECT_ID)])
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await f.capture()).snapshotBatch, f.previous.snapshotBatch)
    assert.equal(await f.read(), null)
    assert.deepEqual([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(RUN_OBJECT_ID), f.stored(LINE_OBJECT_ID)], original)
    f.state.version++
    f.next.detail.recordVersion++
    updateOpen(f)
  }
  const missing = await protectedReopen({ missing: true })
  const writeScope = sheetWriteScopeKey(missing.scope.sheetId)
  Object.assign(missing.state, { write_scope_key: writeScope, last_computation_at: missing.next.opened_at })
  Object.assign(missing.next, { write_scope_key: writeScope, last_seen_at: missing.next.opened_at,
    opened_lane: 'small_preview', opened_generation_token: missing.input.generationToken })
  bindPreview(missing, 1)
  assert.equal((await missing.capture()).snapshotBatch.snapshotVersion, 1)
  assert.equal(missing.members[0].hold_id, missing.next.id)
  assert.equal(missing.rows[0].verified_preview_state_version, 0)
})

test('a real subsequent specification and recurrence each have a new intake even if a protected reopen exists', async () => {
  const f = await protectedReopen()
  assert.equal((await f.capture()).snapshotBatch.snapshotVersion, 1)
  for (const [spec, version] of [['M3', 2], ['M2', 3]]) {
    f.next.id = 'new-' + version
    f.next.opened_at = '2026-12-19T0' + (version + 1) + ':00:00.000Z'
    f.state.version++
    setSpecIntake(f, f.next, spec)
    assert.equal((await f.capture()).snapshotBatch.snapshotVersion, version)
    assert.equal((await f.read()).snapshotBatch.snapshotVersion, version)
  }
  assert.equal(f.stored(RUN_OBJECT_ID).length, 3)
})

test('ambiguous confirmation, moved physical record, lost membership or corrupt physical draft never authorizes reuse or a duplicate', async () => {
  for (const breakEvidence of [
    f => f.plans.push({ ...f.plans[0], id: 'duplicate' }),
    f => { f.plans[0].hold_ids.push('other') },
    f => { f.hold.resolution = 'selected_append_applied' },
    f => { f.hold.detail.recordId = 'replacement' },
    f => { f.hold.detail.key = 'another' },
    f => { f.hold.resolved_at = f.next.opened_at },
    f => { f.members.length = 0 },
    f => { f.stored(LINE_OBJECT_ID).pop() },
    f => { f.action.source.externalSystemId = 'other' },
  ]) {
    const f = await protectedReopen()
    breakEvidence(f)
    assert.equal(await f.capture(), null)
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
    assert.equal(f.stored(RUN_OBJECT_ID).length, 1)
    assert.equal(await f.read(), null)
  }
})

async function confirmedSpecPair() {
  const f = fixture()
  const writeScope = sheetWriteScopeKey(f.scope.sheetId)
  const opened = '2026-12-19T00:00:00.000Z'
  const confirmed = '2026-12-19T01:00:00.000Z'
  const invalidated = '2026-12-19T02:00:00.000Z'
  const select = f.trx.selectOne
  f.trx.selectOne = async (table, filter) => table === REFRESH_STORE_TABLES.state ? f.state
    : table === 'integration_stock_prep_project_target' ? f.registry : select(table, filter)
  f.registry.created_at = new Date('2026-12-18T00:00:00Z')
  Object.assign(f.state, { write_scope_key: writeScope, last_computation_at: opened })
  Object.assign(f.hold, { write_scope_key: writeScope, opened_at: opened, last_seen_at: opened,
    opened_lane: 'small_preview', opened_generation_token: f.input.generationToken })
  const key = makeIdempotencyKey(f.scope.projectNo, 'sibling', 'r', ['r', 'sibling'])
  const { expansion } = f.input
  expansion.rows.push({ ...expansion.rows[1], componentSourceId: 'sibling', path: '["r","sibling"]',
    spec: 'M3', componentSpec: 'M3', idempotencyKey: key })
  expansion.summary.rowsExpanded++
  const sibling = { ...f.hold, id: 'sibling', detail: { key, recordId: 'other-record', recordVersion: 1 } }
  f.holdRows.push(sibling)
  setSpecIntake(f, f.hold, 'M2')
  setContentIntake(f, sibling, { componentSpec: { before: 'M0', after: 'M3' } })
  bindPreview(f, 2)
  const previous = await f.capture()
  assert.ok(previous)
  const records = changePlanRecordsFromHolds(f.holdRows)
  const recordSet = structuredClone(records)
  for (const { fields } of recordSet) fields.componentSpec.afterCanonical = fields.componentSpec.after
  const { sourceContentDigest } = f.input
  const plan = { tenant_id: f.hold.tenant_id, sheet_id: f.hold.sheet_id, project_no: f.hold.project_no, write_scope_key: writeScope,
    id: 'two-spec', status: 'confirmed', confirmed_at: confirmed, created_at: confirmed, confirmed_by: 'actor',
    record_count: 2, write_record_count: 2, record_set: recordSet, planned_content_digest: plannedContentDigestOf(recordSet),
    plan_fingerprint: changePlanFingerprintOf({ projectNo: f.scope.projectNo, records, sourceContentDigest }),
    hold_set_fingerprint: f.input.holdSetFingerprint, hold_ids: [f.hold.id, sibling.id],
    continuation_ids: [], absorbed_change_plan_ids: [], source_content_digest: sourceContentDigest }
  f.plans.push(plan)
  const proof = { sourceContentDigest, planId: plan.id, stateId: f.state.id, holdIds: plan.hold_ids.slice() }
  const next = f.holdRows.map(old => {
    const live = { ...structuredClone(old), id: 'new-' + old.id, opened_at: invalidated,
      last_seen_at: invalidated, opened_generation_token: 'post-confirmation' }
    if (old === sibling) live.detail.recordVersion++
    records.find(record => record.recordId === old.detail.recordId).recordVersion = live.detail.recordVersion
    Object.assign(old, { status: 'resolved', resolution: 'change_plan_confirmed', resolved_at: confirmed, resolved_by: 'actor' })
    return live
  })
  f.state.version++
  f.state.decision_version++
  updateOpen(f)
  const check = () => f.runtime.verifyProtectedSpecArchiveWithin(f.trx, { scope: f.scope, action: f.action, records, proof })
  function reopen() {
    Object.assign(plan, { status: 'invalidated', invalidated_at: invalidated, invalidated_reason: 'protected_spec_change' })
    f.state.version++
    f.state.last_computation_at = invalidated
    f.input.generationToken = f.binding.generationToken = f.state.last_computation_generation_token = 'post-confirmation'
    f.holdRows.push(...next.slice().reverse())
    updateOpen(f)
    bindPreview(f, 2)
  }
  return { ...f, records, plan, proof, sibling, previous, next, check, reopen }
}

test('a protected specification pair proves both original lines and reuses the whole batch without transferring append access', async () => {
  const f = await confirmedSpecPair()
  const snapshot = () => structuredClone([f.rows, f.members, f.stored(PROJECT_OBJECT_ID), f.stored(BATCH_OBJECT_ID),
    f.stored(RUN_OBJECT_ID), f.stored(LINE_OBJECT_ID)])
  const before = snapshot()
  assert.equal(await f.check(), true)
  f.reopen()
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await f.capture()).snapshotBatch, f.previous.snapshotBatch)
    assert.equal(await f.read(), null)
    assert.deepEqual(snapshot(), before)
    f.state.version++
    f.next[0].detail.recordVersion++
    updateOpen(f)
    bindPreview(f, 0)
  }
})

test('the locked two-spec proof and subsequent capture both refuse incomplete, substituted or ambiguous archives', async () => {
  for (const damage of [
    f => { f.rows.length = 0 },
    f => { f.members.pop() },
    f => { f.members.push({ ...f.members[0], hold_id: 'unrelated' }) },
    f => { f.members[0].occurrence_digest = 'other' },
    f => { f.rows[0].state_id = 'other' },
    f => { f.rows[0].registration_id = 'other' },
    f => { f.registry.restored_at = f.plan.confirmed_at },
    f => { f.registry.restored_at = new Date(Date.parse(f.hold.opened_at) + 1) },
    f => { f.registry.created_at = null },
    f => { f.sibling.resolved_at = f.hold.opened_at },
    f => { f.sibling.resolved_by = 'other' },
    f => { f.sibling.detail.recordId = f.hold.detail.recordId },
    f => { f.sibling.detail.fields.componentSpec.before = 'other' },
    f => { f.plan.record_set[0].fields.componentSpec.afterCanonical = 'other' },
    f => { f.plan.hold_ids[1] = 'other' },
    f => { f.plan.hold_set_fingerprint = 'other' },
    f => { f.plan.source_content_digest = 'a'.repeat(32) },
    f => { f.rows[0].payload += ' ' },
    f => { f.stored(LINE_OBJECT_ID)[1].data[f.field(LINE_OBJECT_ID, 'spec')] = 'M3' },
    f => { f.stored(LINE_OBJECT_ID)[2].data[f.field(LINE_OBJECT_ID, 'lineStatus')] = 'inactive' },
    f => { f.stored(LINE_OBJECT_ID).shift() },
  ]) {
    const f = await confirmedSpecPair()
    damage(f)
    assert.equal(await f.check(), false, String(damage))
    f.reopen()
    assert.equal(await f.capture(), null, String(damage))
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
    assert.equal(f.stored(RUN_OBJECT_ID).length, 1)
    assert.equal(await f.read(), null)
  }
})

test('two-spec reuse requires one invalidation and both distinct current lifetimes', async () => {
  for (const damage of [
    f => { f.next[0].opened_at = f.plan.confirmed_at },
    f => { f.next[1].opened_at = '2026-12-19T03:00:00.000Z' },
    f => { f.next[1].opened_lane = 'small_apply' },
    f => { f.next[0].detail.recordVersion-- },
    f => { f.next[1].detail.fields.componentSpec.after = 'M4' },
    f => { f.holdRows.pop() },
    f => { f.plans.push({ ...f.plan, id: 'duplicate' }) },
  ]) {
    const f = await confirmedSpecPair()
    f.reopen()
    damage(f)
    updateOpen(f)
    assert.equal(await f.capture(), null, String(damage))
    assert.equal(f.rows.length, 1)
    assert.equal(f.members.length, 2)
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
  }
})

async function restoredSpecIntake({ lane = 'small_preview', change = () => {} } = {}) {
  const f = await confirmedSpecPair()
  f.reopen()
  const [retained, withdrawn] = f.next
  for (const hold of f.next) hold.opened_lane = lane
  assert.deepEqual((await f.capture()).snapshotBatch, f.previous.snapshotBatch)
  const later = '2026-12-19T03:00:00.000Z'
  Object.assign(withdrawn, { status: 'superseded', resolution: 'superseded_by_computation', resolved_at: later })
  f.state.version++
  f.state.last_computation_at = retained.last_seen_at = later
  Object.assign(f.input.expansion.rows[2], { spec: 'M0', componentSpec: 'M0' })
  change(f.input.expansion.rows)
  setContentIntake(f, retained, retained.detail.fields)
  bindPreview(f, 0)
  f.input.supersededCount = 1
  return { ...f, retained, withdrawn }
}

for (const lane of ['small_preview', 'small_apply']) test(`only the retained sibling owns the review-only receipt after the other specification returns to its original value (${lane})`, async () => {
  const f = await restoredSpecIntake({ lane })
  const previous = structuredClone([f.rows[0], f.members])
  const captured = await f.capture()
  assert.equal(captured.snapshotBatch.snapshotVersion, 2)
  assert.equal(captured.sourcesByKey.get(f.retained.detail.key).line.spec, 'M2')
  assert.equal(captured.sourcesByKey.get(f.withdrawn.detail.key).line.spec, 'M0')
  assert.deepEqual([f.rows[0], f.members.slice(0, 2)], previous)
  assert.deepEqual(f.members.slice(2).map(m => m.hold_id), [f.retained.id])
  const { anchor } = JSON.parse(f.rows[1].payload)
  assert.equal(anchor.reviewOnly, true)
  assert.deepEqual(anchor.members.map(m => m.id), [f.retained.id])
  assert.equal(f.rows[1].verified_preview_state_version, 0)
  const unchanged = structuredClone([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)])
  for (const i of [0, 1]) {
    f.state.version += i
    f.retained.detail.recordVersion += i
    updateOpen(f)
    bindPreview(f, 0)
    assert.deepEqual((await f.capture()).snapshotBatch, captured.snapshotBatch)
    assert.equal(await f.read(), null)
    for (const hold of f.next) {
      assert.equal(await f.runtime.readHistoryWithin(f.trx, f.scope, {
        sourceBatchId: captured.snapshotBatch.snapshotBatchId, sourceVersion: 2,
        sourceLineId: captured.sourcesByKey.get(hold.detail.key).snapshotLineId,
      }, f.action), null)
    }
    assert.deepEqual([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)], unchanged)
  }
  f.input.expansion.rows[0].totalQuantity++
  assert.equal(await f.capture(), null)
  assert.equal(f.rows.length, 2)
})

async function restorationRetry(options) {
  const f = await restoredSpecIntake(options)
  const { retained, withdrawn, state, input } = f
  const { key, recordId, recordVersion } = retained.detail
  input.previousPreview = {
    stateId: state.id, stateVersion: state.version, decisionVersion: state.decision_version,
    lastComputationAt: state.last_computation_at, generationToken: input.generationToken,
    sourceContentDigest: input.sourceContentDigest, holdSetFingerprint: input.holdSetFingerprint,
    member: { id: retained.id, fingerprint: retained.fingerprint, key, recordId, recordVersion },
  }
  input.restorationTargets = [retained, withdrawn].map(h => ({
    key: h.detail.key, recordId: h.detail.recordId, recordVersion: h.detail.recordVersion,
    projectNo: f.scope.projectNo, active: true, ambiguous: false, parentSourceId: 'r',
    componentSpec: h.detail.fields.componentSpec.before, procurementDone: h === withdrawn, warehouseDone: false,
  }))
  state.version++
  state.last_computation_at = retained.last_seen_at = '2026-12-19T04:00:00.000Z'
  updateOpen(f)
  bindPreview(f, 0)
  input.supersededCount = 0
  return f
}

test('an identical next preview can recover the missing withdrawal receipt with review-only access', async () => {
  for (const department of ['procurementDone', 'warehouseDone']) {
    const f = await restorationRetry()
    Object.assign(f.input.restorationTargets[1], { procurementDone: false, [department]: true })
    const previous = structuredClone([f.rows[0], f.members])
    const recovered = await f.capture()
    assert.equal(recovered.snapshotBatch.snapshotVersion, 2)
    assert.deepEqual([f.rows[0], f.members.slice(0, 2)], previous)
    assert.deepEqual(f.members.slice(2).map(m => m.hold_id), [f.retained.id])
    const { anchor } = JSON.parse(f.rows[1].payload)
    assert.equal(anchor.reviewOnly, true)
    assert.equal(anchor.stateVersion, f.state.version)
    assert.deepEqual(anchor.members, [f.input.previousPreview.member])
    assert.equal(f.rows[1].verified_preview_state_version, 0)
    delete f.input.previousPreview
    delete f.input.restorationTargets
    assert.deepEqual((await f.capture()).snapshotBatch, recovered.snapshotBatch)
    assert.equal(await f.read(), null)
    assert.equal(f.rows.length, 2)
    assert.equal(f.rows[1].verified_preview_state_version, 0)
  }
})

test('a missing withdrawal receipt cannot be recreated from older, ambiguous or conflicting observations', async () => {
  for (const damage of [
    (_, __, f) => { delete f.input.previousPreview },
    (_, __, f) => { delete f.input.restorationTargets },
    (_, __, f) => { f.input.supersededCount = 1 },
    (p, _, f) => { f.state.last_computation_at = f.retained.last_seen_at = p.lastComputationAt },
    (p, _, f) => {
      f.state.last_computation_at = f.retained.last_seen_at = p.lastComputationAt
      delete f.input.previousPreview
      delete f.input.restorationTargets
    },
    p => { p.stateId = 'other' },
    p => { p.stateVersion-- },
    p => { p.decisionVersion++ },
    p => { p.generationToken = 'other' },
    p => { p.sourceContentDigest = 'a'.repeat(32) },
    p => { p.holdSetFingerprint = 'a'.repeat(64) },
    p => { p.member.id = 'other' },
    p => { p.member.recordVersion++ },
    p => { p.member.fingerprint = 'a'.repeat(64) },
    (p, _, f) => { p.lastComputationAt = f.withdrawn.resolved_at = f.plan.invalidated_at },
    (p, _, f) => {
      // A later identical preview observes the failed retry, not the withdrawal.
      p.stateVersion = f.state.version++
      p.lastComputationAt = f.state.last_computation_at
      f.state.last_computation_at = f.retained.last_seen_at = '2026-12-19T05:00:00.000Z'
      bindPreview(f, 0)
    },
    (_, rows) => { rows.pop() },
    (_, rows) => { rows.push({ ...rows[0], recordId: 'other' }) },
    (_, rows) => { rows.push({ ...rows[1], key: 'other' }) },
    (_, rows) => { rows[1].ambiguous = true },
    (_, rows) => { rows[1].active = false },
    (_, rows) => { rows[1].projectNo = 'other' },
    (_, rows) => { rows[1].parentSourceId = 'other' },
    (_, rows) => { rows[1].recordId = 'other' },
    (_, rows) => { rows[0].key = 'other' },
    (_, rows) => { rows[1].recordVersion++ },
    (_, rows) => { rows[0].recordVersion++ },
    (_, rows) => { rows[1].componentSpec = 'M4' },
    (_, rows) => { rows[0].componentSpec = 'M4' },
    (_, rows) => { rows[1].procurementDone = false },
    (_, rows) => { rows[0].warehouseDone = true },
    (_, __, f) => { f.registry.id = 'new' },
    (_, __, f) => { f.members.pop() },
    (_, __, f) => { f.stored(LINE_OBJECT_ID).pop() },
  ]) {
    const f = await restorationRetry()
    damage(f.input.previousPreview, f.input.restorationTargets, f)
    const unchanged = structuredClone([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)])
    assert.equal(await f.capture(), null, String(damage))
    assert.deepEqual([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)], unchanged)
  }
  const f = await restorationRetry({ change: rows => { rows[0].totalQuantity++ } })
  assert.equal(await f.capture(), null)
  assert.equal(f.rows.length, 1)
})

test('a shortened protected pair cannot create a receipt for any other raw source change', async () => {
  for (const change of [
    rows => { Object.assign(rows[2], { spec: 'M3', componentSpec: 'M3' }) },
    rows => { Object.assign(rows[2], { spec: 'M4', componentSpec: 'M4' }) },
    rows => { rows[2].componentSpec = 'M4' },
    rows => { rows[2].totalQuantity++ },
    rows => { rows[1].material = 'other' },
    rows => { rows[0].componentCode = 'CHANGED-ROOT' },
  ]) {
    const f = await restoredSpecIntake({ change })
    assert.equal(await f.capture(), null, String(change))
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
    assert.equal(f.members.length, 2)
  }
})

test('a returned specification needs both exact prior lifetimes, physical lines and the current withdrawal computation', async () => {
  for (const damage of [
    f => { f.input.openedCount = 1 },
    f => { delete f.input.supersededCount },
    f => { f.input.supersededCount = 0 },
    f => { f.input.supersededCount = 2 },
    f => { delete f.input.stateVersion },
    f => { f.state.decision_version++; f.input.decisionVersion++ },
    f => { f.withdrawn.resolved_at = f.plan.invalidated_at },
    f => { f.withdrawn.resolution = 'other' },
    f => { f.withdrawn.opened_at = f.plan.confirmed_at },
    f => { f.withdrawn.opened_generation_token = 'other' },
    f => { f.withdrawn.detail.recordVersion = 0 },
    f => { f.holdRows.push({ ...f.withdrawn, id: 'duplicate' }) },
    f => { f.sibling.detail.recordId = 'other' },
    f => { f.plan.record_set[0].fields.componentSpec.afterCanonical = 'other' },
    f => { f.registry.restored_at = f.plan.confirmed_at },
    f => { f.action.source.externalSystemId = 'other' },
    f => { f.rows[0].payload += ' ' },
    f => { f.members.pop() },
    f => { f.members.push({ ...f.members[0], hold_id: f.withdrawn.id, source_content_digest: 'f'.repeat(32) }) },
    f => { f.stored(LINE_OBJECT_ID)[1].data[f.field(LINE_OBJECT_ID, 'spec')] = 'other' },
    f => { f.stored(LINE_OBJECT_ID).pop() },
    f => { f.rows.push({ ...f.rows[0], source_batch_id: 'other', source_version: 2 }) },
  ]) {
    const f = await restoredSpecIntake()
    damage(f)
    const unchanged = structuredClone([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)])
    assert.equal(await f.capture(), null, String(damage))
    assert.deepEqual([f.rows, f.members, f.stored(BATCH_OBJECT_ID), f.stored(LINE_OBJECT_ID), f.stored(RUN_OBJECT_ID)], unchanged)
  }
})

async function laterSpecPair(changeExpansion = () => {}) {
  const f = await confirmedSpecPair()
  f.reopen()
  assert.deepEqual((await f.capture()).snapshotBatch, f.previous.snapshotBatch)
  const [retained, moved] = f.next
  const later = '2026-12-19T03:00:00.000Z'
  const replacement = { ...structuredClone(moved), id: 'later', opened_at: later, last_seen_at: later }
  Object.assign(moved, { status: 'superseded', resolution: 'superseded_by_computation', resolved_at: later })
  f.holdRows.push(replacement)
  f.state.version++
  f.state.last_computation_at = retained.last_seen_at = later
  Object.assign(f.input.expansion.rows[2], { spec: 'M4', componentSpec: 'M4' })
  changeExpansion(f.input.expansion.rows)
  setContentIntake(f, replacement, { componentSpec: { before: 'M0', after: 'M4' } })
  bindPreview(f, 1)
  const next = await f.capture()
  return { f, next, retained, moved, replacement }
}

test('a later source changing one reopened sibling receives a new batch while the other lifetime is retained', async () => {
  const { f, next } = await laterSpecPair()
  assert.equal(next.snapshotBatch.snapshotVersion, 2)
  assert.deepEqual((await f.read()).snapshotBatch, next.snapshotBatch)
  assert.deepEqual((await f.capture()).snapshotBatch, next.snapshotBatch)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 2)
})

test('only the changed successor of the deferred row receives a verified two-spec review hint', async () => {
  const { f, moved, retained, replacement } = await laterSpecPair()
  const { createDb } = require('../lib/db.cjs')
  const scope = { ...f.scope, action: f.action, holdIds: [replacement.id, retained.id] }
  const pair = { priorId: moved.id, plan: f.plan, registry: f.registry, state: f.state, holds: f.holdRows,
    original: f.rows[0], current: f.rows[1], pointers: f.members }
  const read = (evidence, input = scope, current_id = replacement.id) => createDb({
    database: { async query(_sql, params) {
      assert.deepEqual(params, [scope.tenantId, scope.sheetId, scope.projectNo, scope.registrationId, ...scope.holdIds])
      return [{ current_id, pair: evidence }]
    } },
  }).listReviewAfterDeferralIds(input)
  assert.deepEqual(await read(pair), [replacement.id])
  assert.deepEqual(await read(pair, scope, retained.id), [])
  assert.deepEqual(await read(pair, { ...scope, action: undefined }), [])
  const changed = structuredClone(scope)
  changed.action.source.externalSystemId = 'other'
  assert.deepEqual(await read(pair, changed), [])
  for (const damage of [
    p => { p.original.payload += ' ' },
    p => { p.current.payload_digest = '0'.repeat(64) },
    p => { p.current.source_binding = 'other' },
    p => { p.state.last_computation_source_content_digest = p.original.source_content_digest },
    p => { p.plan.record_set[0].fields.componentSpec.afterCanonical = 'other' },
    p => { p.plan.hold_ids[0] = 'unrelated' },
    p => { p.registry.restored_at = p.plan.confirmed_at },
    p => { p.holds.find(h => h.id === moved.id).resolution = 'other' },
    p => { p.holds.find(h => h.id === retained.id).fingerprint = 'other' },
    p => { p.holds.find(h => h.id === retained.id).opened_at = moved.resolved_at },
    p => { p.holds.find(h => h.id === moved.id).detail.fields.componentSpec.after = 'M4' },
    p => { p.holds.find(h => h.id === replacement.id).detail.key = f.key },
    p => { p.priorId = retained.id },
    p => { p.pointers.shift() },
    p => { p.pointers.pop() },
    p => { p.pointers.push({ ...p.pointers[2], hold_id: moved.id }) },
    p => { p.pointers[2].occurrence_digest = p.pointers[0].occurrence_digest },
  ]) {
    const broken = structuredClone(pair)
    damage(broken)
    assert.deepEqual(await read(broken), [], String(damage))
  }
})

test('another changed BOM line prevents the isolated two-spec deferral hint even with valid archives', async () => {
  const { f, moved, replacement } = await laterSpecPair(rows => { rows[0].componentCode = 'CHANGED-ROOT' })
  const { verifiedDualSpecDeferral } = require('../lib/stock-preparation-selected-runtime-source.cjs')
  assert.equal(f.rows.length, 2)
  assert.equal(verifiedDualSpecDeferral({ ...f.scope, action: f.action }, replacement.id,
    { priorId: moved.id, plan: f.plan, registry: f.registry, state: f.state, holds: f.holdRows,
      original: f.rows[0], current: f.rows[1], pointers: f.members }), false)
})

async function partial({ reobserved = false, f = fixture() } = {}) {
  const other = { ...f.hold, id: 'sibling', fingerprint: 'b'.repeat(64),
    detail: { key: f.input.expansion.rows[0].idempotencyKey, recordId: 'sibling-source', recordVersion: 1 } }
  f.holdRows.push(other)
  updateOpen(f)
  const first = await f.capture()
  assert.ok(first)
  if (reobserved) {
    f.hold.detail.recordVersion++
    f.state.version++
    updateOpen(f)
  }
  const link = appendFirstMember(f, first)
  return { ...f, link, other, first }
}

function appendFirstMember(f, first) {
  const source = first.sourcesByKey.get(f.key)
  const link = { ...f.scope, holdId: f.hold.id, holdFingerprint: f.hold.fingerprint,
    priorRecordId: f.hold.detail.recordId, priorRecordVersion: f.hold.detail.recordVersion,
    stateId: f.state.id, stateVersion: f.state.version, decisionVersion: f.state.decision_version,
    generationToken: f.input.generationToken, sourceContentDigest: f.input.sourceContentDigest,
    sourceBatchId: source.snapshotBatchId, sourceVersion: source.snapshotVersion, sourceLineId: source.snapshotLineId,
    holdSetFingerprint: f.input.holdSetFingerprint, operationId: 'append', recordId: 'new', recordVersion: 1 }
  f.hold.status = 'resolved'
  f.hold.resolution = 'selected_append_applied'
  f.state.version++
  f.state.decision_version++
  updateOpen(f)
  f.links.push(link)
  return link
}

// Use the real private source archive and physical MVP reader for each batch.
// Only the host's original write and the committed 2 + 3 ledger are fixtures.
async function coveredHistory() {
  const { createHash } = require('node:crypto')
  const { holdFingerprint } = require('../lib/stock-preparation-continuation-pairing.cjs')
  const { EXISTING_ROW_RECORD_REF: REF } = require('../lib/stock-preparation-conflict-planner.cjs')
  const { resolveSelectedRuntimeProof } = require('../lib/stock-preparation-selected-runtime-proof.cjs')
  const f = fixture()
  const { tenantId, projectNo, sheetId, registrationId } = f.scope
  const { rows, summary } = f.input.expansion
  const part = rows[1]
  const sibling = { ...part, componentCode: 'OTHER', componentSourceId: 'd', path: '["r","d"]',
    idempotencyKey: makeIdempotencyKey(projectNo, 'd', 'r', ['r', 'd']) }
  rows.push(sibling)
  summary.rowsExpanded++
  const advance = () => {
    f.binding.sourceContentDigest = f.input.sourceContentDigest = f.state.last_computation_source_content_digest =
      stockPreparationSourceContentDigest(buildSourceContentRevision(f.input))
    f.state.version++
    updateOpen(f)
  }
  part.rawQuantity = part.totalQuantity = 2
  advance()
  const originalSource = (await f.capture()).sourcesByKey.get(f.key)
  const original = { ...part, componentSpec: part.spec, lastPlmRefreshRunId: 'first-write',
    [REF]: { id: f.hold.detail.recordId, version: f.hold.detail.recordVersion } }
  part.rawQuantity = part.totalQuantity = 5
  Object.assign(f.hold, { id: 'dispatched', subject: { recordId: 'original' }, confirmable: false, notConfirmableReason: 'needs_step5' })
  f.hold.detail.fields = { rawQuantity: { before: 2, after: 5 }, totalQuantity: { before: 2, after: 5 } }
  f.hold.fingerprint = holdFingerprint(f.hold)
  advance()
  const { link } = await partial({ f })
  link.operationId = '00000000-0000-0000-0000-000000000012'
  const suffix = createHash('sha256').update(JSON.stringify([
    tenantId, projectNo, sheetId, registrationId, link.sourceBatchId, link.sourceLineId,
  ])).digest('hex')
  const receipt = { ...link, mode: 'supplement', designUnit: 'pc', demandId: 'original-group', priorDemandId: 'original-group',
    quantity: 3, sourceQuantity: 5, currentVersion: 1, recordKey: 'split:v1:' + suffix }
  const split = { ...original, totalQuantity: 3, idempotencyKey: receipt.recordKey, lastPlmRefreshRunId: link.operationId,
    [REF]: { id: receipt.recordId, version: 1 } }
  const hold = { ...f.hold, id: 'reopened', status: 'open', resolution: null, detail: structuredClone(f.hold.detail) }
  f.holdRows.push(hold)
  async function next() {
    sibling.rawQuantity = ++sibling.totalQuantity
    advance()
    const batch = await f.capture()
    assert.ok(batch)
    return batch.snapshotBatch.snapshotVersion
  }
  async function covered() {
    const captured = await f.read()
    assert.ok(captured)
    const proof = await resolveSelectedRuntimeProof({ trx: f.trx, captured, hold, existingRows: [original, split],
      ledger: { links: f.links, receipts: [receipt] }, currentArchive: f.runtime,
      ctx: { scope: f.scope, registrationId, action: f.action, store: { readSelectedOriginalExecutionWithin: () => ({ id: 'first' }) } },
      originalArchive: { readWithin: () => ({ ok: true, originalSource }) } })
    assert.ok(proof)
    assert.equal(proof.preview.selected.effect, 'no_change')
    return proof.coveredByPreviousSupplement
  }
  return { ...f, hold, link, next, part, covered }
}

test('a covered hold stays covered on the fourth and fifth physical batches while only a sibling changes', async () => {
  const f = await coveredHistory()
  for (const version of [3, 4, 5]) {
    assert.equal(await f.next(), version)
    assert.equal(await f.covered(), true)
    assert.equal(f.hold.status, 'open')
    assert.equal(f.links.length, 1)
  }
  // Do not carry a successful read into the next transaction.
  const membership = f.members.find(m => m.hold_id === f.hold.id && m.source_content_digest === f.rows[2].source_content_digest)
  membership.occurrence_digest = '0'.repeat(64)
  assert.equal(await f.covered(), false)
})

test('continuity reads the complete bounded window or declines coverage before starting a longer scan', async () => {
  const f = await coveredHistory()
  for (let n = 0; n <= READ_MAX_PAGES; n++) await f.next()
  let reads = 0
  const select = f.trx.select
  f.trx.select = async (table, input) => {
    if (table === 'integration_stock_prep_selected_source' && input.where.source_version !== undefined) reads++
    return select(table, input)
  }
  assert.equal(await f.covered(), true)
  assert.equal(reads, READ_MAX_PAGES)
  await f.next()
  reads = 0
  assert.equal(await f.covered(), false)
  assert.equal(reads, 0)
})

test('equal endpoints cannot bridge a changed middle line, lifetime or record version', async () => {
  for (const [field, value] of [['spec', 'M2'], ['rawQuantity', 7], ['designUnit', 'box'], ['totalQuantity', 8],
    ['id', 'another-lifetime'], ['recordVersion', 2], ['fingerprint', 'd'.repeat(64)]]) {
    const f = await coveredHistory()
    const target = field === 'recordVersion' ? f.hold.detail : Object.hasOwn(f.hold, field) ? f.hold : f.part
    const original = target[field]
    target[field] = value
    assert.equal(await f.next(), 3)
    target[field] = original
    assert.equal(await f.next(), 4)
    assert.equal(await f.covered(), false, field)
  }
})

test('a gap, ambiguous receipt, wrong scope or corrupt intermediate physical archive defeats coverage', async () => {
  for (const mutate of [
    f => { f.rows.splice(2, 1) },
    f => { f.rows.push(structuredClone(f.rows[2])) },
    f => { f.rows[2].payload += ' ' },
    f => { f.rows[2].registration_id = 'other' },
    f => { f.rows[2].state_id = 'other' },
    f => { f.rows[2].source_binding = 'other' },
    f => { f.link.generationToken = 'other' },
    f => { f.link.stateVersion += 3 },
    f => { f.link.decisionVersion++ },
    f => {
      const lines = f.stored(LINE_OBJECT_ID)
      lines.splice(lines.findIndex(item =>
        item.data[f.field(LINE_OBJECT_ID, 'snapshotBatchId')] === f.rows[2].source_batch_id), 1)
    },
    f => {
      const line = f.stored(LINE_OBJECT_ID).find(item =>
        item.data[f.field(LINE_OBJECT_ID, 'snapshotBatchId')] === f.rows[2].source_batch_id
        && item.data[f.field(LINE_OBJECT_ID, 'childDrawingNo')] === 'PART')
      line.data[f.field(LINE_OBJECT_ID, 'totalQuantity')]++
    },
  ]) {
    const f = await coveredHistory()
    await f.next()
    await f.next()
    mutate(f)
    assert.equal(await f.covered(), false, String(mutate))
  }
})

test('a verified sibling append preserves the exact original batch on locked read and recapture', async () => {
  const f = await partial()
  assert.deepEqual((await f.read()).snapshotBatch, f.first.snapshotBatch)
  assert.deepEqual((await f.capture()).snapshotBatch, f.first.snapshotBatch)
  f.state.version++ // A subsequent observation can advance version without changing decisions.
  updateOpen(f)
  assert.deepEqual((await f.read()).snapshotBatch, f.first.snapshotBatch)
  assert.equal(await f.read({ snapshotVersion: 2 }), null)
  assert.equal(await f.read({ actorId: undefined }), null)
  assert.equal(f.rows.length, 1)
  assert.equal(f.members.length, 2)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

test('a new observation after a note edit reuses the same archive and rejects the old state binding', async () => {
  const F = require('./support/stock-preparation-continuation-fixtures.cjs')
  const { recordRefOf } = require('../lib/stock-preparation-continuation-pairing.cjs')
  const f = fixture()
  const { projectNo } = f.scope
  const plan = f.action.source.readPlan
  const readPlan = { ...plan, part: { ...plan.part, specField: 'spec', designUnitField: 'designUnit' } }
  f.action.source.readPlan = readPlan
  const expand = (b, c) => expandPlmProjectBom({ projectNo, readPlan, demandEvidence: true,
    sourceAdapter: createSourceAdapter(F.project({ projectNo, orders: [{ part: 'S-001', qty: 1 }],
      parts: F.PARTS.map(part => ({ ...part, spec: 'M1', designUnit: 'pc' })),
      boms: { 'S-001': [{ part: 'PART-B', usage: b }, { part: 'PART-C', usage: c }] },
    })) })
  const sheet = F.applyToSheet(F.plan(await expand(2, 4), []))
  const expansion = await expand(5, 6)
  f.input.expansion = expansion
  f.binding.sourceContentDigest = f.state.last_computation_source_content_digest = f.input.sourceContentDigest =
    stockPreparationSourceContentDigest(buildSourceContentRevision(f.input))
  function observe() {
    const { holds } = F.plan(expansion, sheet, { continuation: F.continuationInput({ projectNo, demandEvidence: expansion.demandEvidence }) })
    assert.equal(holds.length, 2)
    assert.ok(holds.every(h => h.kind === 'content_change' && h.detail.fields.rawQuantity && h.detail.fields.totalQuantity))
    f.holdRows.splice(0, f.holdRows.length, ...holds.map(h => ({ ...f.hold, ...h, id: 'hold-' + h.detail.recordId })))
    updateOpen(f)
    return f.holdRows.find(h => F.componentOf(h.detail.key) === 'PART-C')
  }
  const before = observe()
  const first = await f.capture()
  assert.ok(first)
  const saved = structuredClone([f.rows, f.members])
  const previous = { ...f.binding }
  const index = sheet.findIndex(row => row.componentSourceId === 'PART-C')
  const ref = recordRefOf(sheet[index])
  sheet[index] = F.withRecordRef({ ...sheet[index], notes: 'synthetic note' }, ref.id, ref.version + 1)
  f.state.version++
  const after = observe()
  assert.equal(after.fingerprint, before.fingerprint)
  assert.equal(after.detail.recordVersion, before.detail.recordVersion + 1)
  assert.equal(await f.read(previous), null)
  assert.deepEqual((await f.capture())?.snapshotBatch, first.snapshotBatch)
  assert.deepEqual((await f.read())?.snapshotBatch, first.snapshotBatch)
  assert.deepEqual([f.rows, f.members], saved)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
  assert.equal(f.links.length, 0)
})

test('a deferred version change needs a recomputation beyond the sibling decision', async () => {
  const f = await partial()
  f.other.detail.recordVersion++
  assert.equal(await f.read(), null)
  assert.equal(await f.capture(), null)
  f.state.version++
  updateOpen(f)
  assert.deepEqual((await f.read())?.snapshotBatch, f.first.snapshotBatch)
  assert.deepEqual((await f.capture())?.snapshotBatch, f.first.snapshotBatch)
  assert.equal(f.rows.length, 1)
})

test('a resolved member must match the exact version observed at its append, never a later re-preview', async () => {
  const f = await partial({ reobserved: true })
  assert.deepEqual((await f.read())?.snapshotBatch, f.first.snapshotBatch)
  assert.deepEqual((await f.capture())?.snapshotBatch, f.first.snapshotBatch)
  f.link.priorRecordVersion--
  assert.equal(await f.read(), null)
  f.link.priorRecordVersion++
  f.hold.detail.recordVersion++
  assert.equal(await f.read(), null)
  f.hold.detail.recordVersion--
  const observedVersion = f.hold.detail.recordVersion
  f.link.priorRecordVersion = f.hold.detail.recordVersion = observedVersion - 2
  assert.equal(await f.read(), null) // Even a matching link cannot precede the archive.
  f.link.priorRecordVersion = f.hold.detail.recordVersion = observedVersion
  // Move the extra observation from before to after the decision.
  f.link.stateVersion--
  assert.equal(await f.read(), null)
  assert.equal(await f.capture(), null)
  assert.equal(f.rows.length, 1)
})

test('a re-observation cannot move a physical member, reverse its version or change the source or generation', async () => {
  for (const edit of [
    f => { f.hold.detail.recordVersion = 2 },
    f => { f.hold.detail.recordId = 'different' },
    f => { f.hold.detail.key = f.input.expansion.rows[0].idempotencyKey },
    f => { f.hold.fingerprint = 'b'.repeat(64) },
    f => { f.action.source.externalSystemId = 'other' },
    f => { f.state.last_computation_generation_token = f.binding.generationToken = 'different' },
    f => { f.state.last_computation_source_content_digest = 'c'.repeat(32) },
  ]) {
    const f = fixture()
    assert.ok(await f.capture())
    f.hold.detail.recordVersion++
    f.state.version++
    edit(f)
    updateOpen(f)
    assert.equal(await f.read(), null, String(edit))
    assert.equal(await f.capture(), null, String(edit))
    assert.equal(f.rows.length, 1)
  }
})

test('a missing or invalid archived record version is never a baseline for a newer observation', async () => {
  const { createHash } = require('node:crypto')
  for (const version of [undefined, null, 0, -1, 1.5, '3', Number.MAX_SAFE_INTEGER + 1]) {
    const f = fixture()
    assert.ok(await f.capture())
    const [row] = f.rows
    const original = row.payload
    const payload = JSON.parse(original)
    payload.anchor.members[0].recordVersion = version
    row.payload = JSON.stringify(payload)
    // Model a correctly checksummed legacy payload so the version check itself is exercised.
    const { tenant_id, project_no, sheet_id, registration_id } = row
    const checksum = body => createHash('sha256').update(JSON.stringify([
      { tenant_id, project_no, sheet_id, registration_id }, row.source_version, row.state_id, row.occurrence_digest,
      row.source_content_digest, row.source_binding, body,
    ])).digest('hex')
    assert.equal(checksum(original), row.payload_digest)
    row.payload_digest = checksum(row.payload)
    f.hold.detail.recordVersion++
    f.state.version++
    updateOpen(f)
    assert.equal(await f.read(), null, String(version))
    assert.equal(await f.capture(), null, String(version))
    assert.equal(f.rows.length, 1)
  }
})

test('partial replay refuses wrong provenance, decision sequence, mutable replacements and broken partitions', async () => {
  for (const mutate of [f => { f.links.length = 0 }, f => { f.links.push(f.link) },
    f => { f.hold.resolution = 'change_plan_confirmed' }, f => { f.hold.detail.recordVersion++ },
    f => { f.state.decision_version++ }, f => { f.other.detail.recordId = 'moved' },
    f => { f.other.fingerprint = 'e'.repeat(64) }, f => { f.members[1].occurrence_digest = 'c'.repeat(64) },
    f => { f.holdRows.push({ ...f.other, id: 'extra', fingerprint: 'd'.repeat(64) }) },
    ...['registrationId', 'tenantId', 'sheetId', 'projectNo', 'stateId', 'stateVersion', 'decisionVersion',
      'generationToken', 'sourceContentDigest', 'holdSetFingerprint', 'holdFingerprint', 'priorRecordId',
      'priorRecordVersion', 'sourceBatchId', 'sourceVersion', 'sourceLineId'].map(key => f => { f.link[key] = 'mismatch' })]) {
    const f = await partial()
    mutate(f)
    updateOpen(f)
    assert.equal(await f.read(), null, String(mutate))
    assert.equal(await f.capture(), null, String(mutate))
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
  }
})

test('a missing last pending pointer after partial dispatch cannot mint a replacement draft', async () => {
  for (const purgeAll of [false, true]) {
    const f = await partial()
    f.members.splice(f.members.findIndex(pointer => pointer.hold_id === f.other.id), 1)
    if (purgeAll) {
      f.members.length = 0
      f.action.source.externalSystemId = 'replacement'
    }
    assert.equal(await f.read(), null)
    assert.equal(Boolean(await f.capture()), false, 'a shortened partition cannot be received again')
    assert.equal(f.rows.length, 1)
    assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
    assert.equal(f.stored(RUN_OBJECT_ID).length, 1)
  }
})

test('a missing resolved sibling pointer invalidates both partial replay and historical line lookup', async () => {
  const f = await partial()
  f.members.splice(f.members.findIndex(pointer => pointer.hold_id === f.hold.id), 1)
  assert.equal(Boolean(await f.read()), false)
  assert.equal(Boolean(await f.capture()), false)
  assert.equal(Boolean(await f.runtime.readHistoryWithin(f.trx, f.scope, f.link, f.action)), false)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

test('a historical receipt cannot claim an unheld sibling from the same intact batch', async () => {
  const f = fixture()
  const first = await f.capture()
  const line = first.sourcesByKey.get(f.input.expansion.rows[0].idempotencyKey)
  const receipt = { sourceBatchId: first.snapshotBatch.snapshotBatchId, sourceVersion: 1, sourceLineId: line.snapshotLineId }
  assert.equal(Boolean(await f.runtime.readHistoryWithin(f.trx, f.scope, receipt, f.action)), false)
})

test('the historical selection reader binds its archived member, exact resolved hold and decision', async () => {
  const f = fixture()
  setContentIntake(f, f.hold, { totalQuantity: { before: 2, after: 5 }, rawQuantity: { before: 2, after: 5 } })
  const { link } = await partial({ f })
  const history = await f.runtime.readHistoryWithin(f.trx, f.scope, link, f.action)
  const hold = await history.readSelectedHold(link)
  assert.equal(hold.id, link.holdId)
  assert.equal(hold.resolution, 'selected_append_applied')
  assert.equal(holdFingerprint(hold), link.holdFingerprint)
  for (const [key, value] of Object.entries({
    registrationId: 'retired', holdId: 'sibling', holdFingerprint: 'wrong', priorRecordId: 'other', priorRecordVersion: 4,
    stateId: 'old', stateVersion: 2, decisionVersion: -1, generationToken: 'other-generation',
    sourceBatchId: 'other-batch', sourceVersion: 42, sourceLineId: 'other-line', sourceContentDigest: 'replaced',
  })) assert.equal(await history.readSelectedHold({ ...link, [key]: value }), null, key)
  f.hold.resolution = 'change_plan_confirmed'
  assert.equal(await history.readSelectedHold(link), null)
  f.hold.resolution = 'selected_append_applied'
  f.hold.detail.fields.totalQuantity.after = 10
  assert.equal(await history.readSelectedHold(link), null)
  f.hold.detail.fields.totalQuantity.after = 5
  f.members.splice(f.members.findIndex(m => m.hold_id === link.holdId), 1)
  assert.equal(await history.readSelectedHold(link), null)
})

test('the actual pilot recorder survives a held capture, retry and exact later historical read', async () => {
  const f = fixture()
  const projectNo = f.scope.projectNo
  const plan = PLM_STOCK_PREPARATION_BOM_READ_PLAN
  const readPlan = { ...plan, part: { ...plan.part, specField: 'spec', designUnitField: 'designUnit' } }
  const data = {
    DN_PDM_PathExAttrInfo: [{ FileCode: projectNo, Parent_OBJ_ID: 'P' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'P' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'O', path_id: 'P' }],
    DN_PDM_OrderDetailInfo: [{ order_id: 'O', part_id: 'r', quantity: 1, sort_id: '1' }],
    DN_PDM_PartLibraryInfo: ['r', 'c'].map(id => ({ OBJ_ID: id, IdentityNo: id === 'r' ? 'ROOT' : 'PART',
      IdentityName: 'part ' + id, Material: 'steel', SysVer: 'v1', spec: 'M1', designUnit: 'pc' })),
    DN_PDM_BomHeadInfo: [{ part_id: 'r', bom_id: 'B', SysVer: 'v1', bom_able: true }],
    DN_PDM_BomDetailsInfo: [{ bom_pid: 'B', part_id: 'c', Bom_ExAttr1: 5, sort_id: '1' }],
  }
  const sourceAdapter = createSourceAdapter(data)
  const expansion = await expandPlmProjectBom({ sourceAdapter, projectNo, readPlan, demandEvidence: true })
  assert.equal(expansion.valid, true)
  const evidence = structuredClone(expansion.demandEvidence)
  assert.equal(evidence.completeness.status, 'complete')
  assert.equal(evidence.observations.length, 1)
  assert.equal(evidence.fingerprint, fingerprintOfDemandEvidence(evidence, projectNo))
  f.action.source.readPlan = readPlan
  f.input.expansion = expansion
  f.binding.sourceContentDigest = f.state.last_computation_source_content_digest = f.input.sourceContentDigest =
    stockPreparationSourceContentDigest(buildSourceContentRevision(f.input))
  const first = await f.capture()
  assert.deepEqual(first.expansionResult.demandEvidence, evidence)
  assert.deepEqual((await f.capture()).expansionResult.demandEvidence, evidence)
  assert.deepEqual((await f.read()).expansionResult.demandEvidence, evidence)
  assert.equal(f.rows.length, 1)
  const source = first.sourcesByKey.get(f.key)
  const receipt = { sourceBatchId: source.snapshotBatchId, sourceVersion: source.snapshotVersion, sourceLineId: source.snapshotLineId }
  f.state.last_computation_source_content_digest = '0'.repeat(32)
  assert.equal(await f.read(), null)
  const history = await f.runtime.readHistoryWithin(f.trx, f.scope, receipt, f.action)
  assert.deepEqual(history.expansionResult.demandEvidence, evidence)
  assert.equal(fingerprintOfDemandEvidence(history.expansionResult.demandEvidence, projectNo), evidence.fingerprint)
  for (const id of [BATCH_OBJECT_ID, LINE_OBJECT_ID, RUN_OBJECT_ID, PROJECT_OBJECT_ID]) {
    assert.equal(JSON.stringify(f.stored(id)).includes(evidence.fingerprint), false)
  }
})

test('history cache revalidates the hold member for every archived line', async () => {
  const { readSelectedHistorySources } = require('../lib/stock-preparation-selected-runtime-proof.cjs')
  const f = await partial()
  const receipts = [f.hold, f.other].map(hold => {
    const source = f.first.sourcesByKey.get(hold.detail.key)
    return { sourceBatchId: source.snapshotBatchId, sourceVersion: source.snapshotVersion, sourceLineId: source.snapshotLineId }
  })
  const captured = await f.read()
  assert.ok(captured)
  const input = { trx: f.trx, scope: f.scope, action: f.action, ledger: { receipts }, currentArchive: f.runtime }
  assert.equal((await readSelectedHistorySources(input)).length, 2)
  assert.equal((await readSelectedHistorySources({ ...input, captured })).length, 2)

  f.members.splice(f.members.findIndex(m => m.hold_id === f.other.id), 1)
  assert.equal(await readSelectedHistorySources(input), null)
  assert.equal(await readSelectedHistorySources({ ...input, captured }), null)
})

for (const edited of [false, true]) test(`completed projection requires exact members and generation (last member edited=${edited})`, async () => {
  const f = await partial()
  if (edited) {
    f.other.detail.recordVersion++
    f.state.version++
    updateOpen(f)
  }
  const source = f.first.sourcesByKey.get(f.other.detail.key)
  f.links.push({ ...f.link, holdId: f.other.id, holdFingerprint: f.other.fingerprint,
    priorRecordId: f.other.detail.recordId, priorRecordVersion: f.other.detail.recordVersion,
    stateVersion: f.state.version, decisionVersion: f.state.decision_version, sourceLineId: source.snapshotLineId,
    holdSetFingerprint: f.input.holdSetFingerprint, operationId: 'append-other', recordId: 'other-record' })
  f.other.status = 'resolved'
  f.other.resolution = 'selected_append_applied'
  f.state.version++
  f.state.decision_version++
  updateOpen(f)
  const read = () => f.runtime.readWithin(f.trx, f.binding, f.action, { allowCompleted: true })
  assert.equal(await f.read(), null)
  assert.equal(await f.capture(), null)
  assert.deepEqual((await read()).snapshotBatch, f.first.snapshotBatch)
  if (edited) {
    f.links[1].stateVersion-- // A decision alone cannot prove a new version, even after all holds resolve.
    assert.equal(await read(), null)
    f.links[1].stateVersion++
  }
  f.state.last_computation_generation_token = 'next-generation'
  assert.equal(await read(), null)
  f.state.last_computation_generation_token = f.binding.generationToken
  f.members.splice(f.members.findIndex(m => m.hold_id === f.other.id), 1)
  assert.equal(await read(), null)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

test('reopened lifetimes are distinct, but damaged partitions and duplicate or nonexistent source keys refuse', async () => {
  const f = fixture()
  for (const id of ['first', 'second', 'third']) {
    f.hold.id = id
    assert.ok(await f.capture())
  }
  assert.equal(f.rows.length, 3)
  f.hold.id = 'fourth'
  f.rows[0].payload += ' '
  assert.equal(await f.capture(), null)
  assert.equal(f.rows.length, 3)
  const invalid = fixture()
  invalid.hold.detail.key = 'unrelated'
  assert.equal(await invalid.capture(), null)
  const duplicate = fixture()
  duplicate.holdRows.push({ ...duplicate.hold, id: 'other', fingerprint: 'c'.repeat(64) })
  updateOpen(duplicate)
  assert.equal(await duplicate.capture(), null)
  assert.equal(duplicate.rows.length, 0)
})

test('a genuine recurring occurrence can be received beyond eight lifetimes and under a new source binding', async () => {
  const f = fixture()
  for (let i = 1; i <= 10; i++) {
    f.hold.id = 'episode-' + i
    assert.equal((await f.capture()).snapshotBatch.snapshotVersion, i)
  }
  f.action.source.externalSystemId = 'new-source'
  assert.equal(await f.read(), null)
  f.hold.id = 'episode-new-source'
  const selected = f.trx.select
  f.trx.select = async (table, input) => {
    if (table === 'integration_stock_prep_selected_source') {
      assert.equal(Object.hasOwn(input.where, 'source_binding'), false)
      assert.equal(input.limit, 1)
    }
    return selected(table, input)
  }
  assert.equal((await f.capture()).snapshotBatch.snapshotVersion, 11)
  assert.equal((await f.read()).snapshotBatch.snapshotVersion, 11)
})

test('truncated prior archive lookup refuses a new receipt without blocking exact member retries', async () => {
  const f = fixture()
  for (let i = 1; i <= READ_MAX_PAGES + 1; i++) {
    f.hold.id = 'recurrent-' + i
    assert.equal((await f.capture()).snapshotBatch.snapshotVersion, i)
  }
  const lastId = f.hold.id
  const count = f.rows.length
  f.hold.id = 'beyond-window'
  assert.equal(await f.capture(), null)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, count)
  assert.equal(f.rows.length, count)
  f.hold.id = lastId
  assert.equal((await f.capture()).snapshotBatch.snapshotVersion, count)
})

test('a missing pointer plus a moved external system cannot enter physical persistence for the same partition', async () => {
  const f = fixture()
  assert.ok(await f.capture())
  f.members.length = 0
  f.action.source.externalSystemId = 'replacement'
  const select = f.trx.select
  f.trx.select = async (table, options) => {
    assert.notEqual(table, 'integration_stock_prep_selected_source', 'the exact partition must be checked before scanning')
    return select(table, options)
  }
  assert.equal(await f.capture(), null)
  assert.equal(f.stored(BATCH_OBJECT_ID).length, 1)
})

test('only a verified original-domain payload may share the same content without any hold members', async () => {
  const { createHash } = require('node:crypto')
  for (const valid of [true, false]) {
    const f = fixture()
    const key = { tenant_id: f.scope.tenantId, sheet_id: f.scope.sheetId, project_no: f.scope.projectNo,
      registration_id: f.scope.registrationId, state_id: f.state.id, occurrence_digest: 'd'.repeat(64),
      source_content_digest: f.input.sourceContentDigest }
    const payload = JSON.stringify({ archiveRevision: 'a'.repeat(64), expansion: f.input.expansion })
    const binding = 'b'.repeat(64)
    const checksum = createHash('sha256').update(JSON.stringify([
      'selected/original-mvp/v1', key, binding, 'prior', 1, payload,
    ])).digest('hex')
    f.rows.push({ ...key, source_binding: binding, source_batch_id: 'prior', source_version: 1,
      payload, payload_digest: valid ? checksum : '0'.repeat(64) })
    assert.equal(Boolean(await f.capture()), valid)
    assert.equal(f.stored(BATCH_OBJECT_ID)?.length ?? 0, valid ? 1 : 0)
  }
})
