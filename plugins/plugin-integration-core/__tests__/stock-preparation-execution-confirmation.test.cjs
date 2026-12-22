'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const {
  world, DEFAULT_SCOPE: scope, DEFAULT_CONFIRMED_AT: confirmedAt, SOURCE_CONTENT_DIGEST: sourceContentDigest,
} = require('./support/stock-preparation-execution-confirmation-kit.cjs')
const pairing = require('../lib/stock-preparation-continuation-pairing.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE } = require('../lib/stock-preparation-templates.cjs')
const {
  REFRESH_STORE_TABLES: T, READ_CEILINGS, createStockPreparationContinuationStore, __internals: { rowToHold },
} = require('../lib/stock-preparation-continuation-store.cjs')
const kit = require('./support/stock-preparation-refresh-store-kit.cjs')
const { plannerSlice } = require('../lib/stock-preparation-refresh-governance.cjs')
const { StockPreparationRefreshDecisionError } = require('../lib/stock-preparation-refresh-decisions.cjs')
const { readExecutionConfirmation } = require('../lib/stock-preparation-execution-confirmation.cjs')

const quantity = { totalQuantity: { before: 2, after: 5 } }
const row = (index, fields = quantity) => ({ recordId: 'r_' + String(index).padStart(5, '0'), key: 'location-' + index, fields })
const fingerprint = (records) => pairing.changePlanFingerprintOf({ projectNo: scope.projectNo, records, sourceContentDigest })

function expectError(promise, status = 404) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof StockPreparationRefreshDecisionError)
    assert.equal(error.status, status)
    if (status === 404) {
      assert.equal(error.code, 'STOCK_PREP_REFRESH_EXECUTION_NOT_FOUND')
      assert.deepEqual(error.details, { partial: false })
      assert.equal(error.message, 'no confirmation is available for this execution')
    }
    if (status === 400) assert.deepEqual(error.details, { field: 'recordCursor' })
    assert.doesNotMatch(JSON.stringify([error.message, error.details]), /private-|location-|order_a|r_00001/)
    return true
  })
}

const directEvidence = (count) => ({
  firstOpenedAt: confirmedAt, lastOpenedAt: confirmedAt,
  holdCount: count, directCount: count, candidateCount: 0, relationshipCount: 0,
})

test('one pinned snapshot reads the exact execution and plan, then a single bounded query for its resolved queue', async () => {
  const w = world()
  const executionId = await w.execute([row(1)])
  const plan = w.db.rows(T.changePlan)[0]
  w.db.log.length = 0
  assert.deepEqual(await readExecutionConfirmation(w.ctx, { executionId }), {
    executionId, confirmedAt, planFingerprint: fingerprint([row(1)]), recordCount: 1, queueEvidence: directEvidence(1),
    recordCursor: 0, nextCursor: null, records: [{ key: 'location-1', fields: quantity }],
  })
  assert.deepEqual(w.db.log.map(([op]) => op), ['transaction', 'trx.setTransactionIsolationLevel', 'trx.selectOne', 'trx.selectOne', 'trx.select', 'commit'])
  const where = { tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo }
  assert.deepEqual(w.db.log[1][1], { level: 'repeatable read' })
  assert.deepEqual(w.db.log[2][1], { table: T.execution, where: { ...where, id: executionId } })
  assert.deepEqual(w.db.log[3][1], { table: T.changePlan, where: { ...where, id: plan.id, execution_id: executionId } })
  assert.deepEqual(w.db.log[4][1], {
    table: T.hold, limit: 2,
    where: {
      ...where, write_scope_key: plan.write_scope_key, status: 'resolved', resolution: 'change_plan_confirmed',
      resolved_by: plan.confirmed_by, resolved_at: plan.confirmed_at,
    },
  })
})

async function pairedExecution(relationship, reconfirm = false) {
  const { hold, sheet, fixtures: F, sourceIdentity } = await kit.candidateHoldFixture()
  const project = { ...scope, projectNo: F.PROJECT_NO }
  const w = world({ scope: project })
  const hooks = { bumpWithin: kit.createFakeBumpWithin().bumpWithin, pilotWithin: kit.seedPilotWithin }
  const basis = { kind: 'puller_confirmed_same_demand' }
  const confirmedBy = 'private-confirming-user'
  const reconcile = (holds) => w.store.reconcileHolds({
    ...project, holds, decisionVersionObserved: w.db.rows(T.state)[0]?.decision_version || 0,
    computation: { lane: 'small_preview', suspended: true, sourceContentDigest },
  })
  let bindings = {}
  if (relationship) {
    await reconcile([hold])
    await w.store.confirmContinuation({
      ...project, holdId: w.db.rows(T.hold)[0].id, echo: kit.echoOf(hold), basis, confirmedBy, sourceIdentity,
    }, hooks)
    if (reconfirm) {
      await w.db.updateRow(T.continuation, { status: 'needs_reconfirmation', status_reason: 'evidence_changed' },
        { id: w.db.rows(T.continuation)[0].id })
    }
    const { continuations, members } = await w.store.readGovernanceRows(project)
    bindings = plannerSlice({ ok: true, continuations: [{ ...continuations[0], memberCount: members.length }], members })
  }
  const expansion = await F.expand(F.secondPullSource({ edge: 3 }))
  const continuation = F.continuationInput({ ...bindings, pilot: true, demandEvidence: expansion.demandEvidence })
  const { holds } = F.plan(expansion, sheet, { continuation })
  assert.deepEqual(holds.map(h => h.kind), [reconfirm ? 'relationship_reconfirm'
    : relationship ? 'relationship_content_change' : 'candidate_content_differs'])
  await reconcile(holds)
  const [pending] = w.db.rows(T.hold).filter(h => h.status === 'open')
  const records = pairing.changePlanRecordsFromHolds(holds)
  const { changePlanId } = await w.store.confirmChangePlan({
    ...project, confirmedBy, sourceIdentity, holds: [{ id: pending.id, fingerprint: pending.fingerprint }],
    candidates: relationship ? [] : [{ holdId: pending.id, candidateId: pending.pairing_fingerprint, basis }],
    echo: {
      sourceContentDigest, holdSetFingerprint: w.db.rows(T.state)[0].hold_set_fingerprint,
      planFingerprint: pairing.changePlanFingerprintOf({ projectNo: project.projectNo, records, sourceContentDigest }),
    },
  }, hooks)
  const execution = await w.begin(changePlanId)
  await w.finish(execution)
  return readExecutionConfirmation(w.ctx, { executionId: execution.id })
}

test('one candidate or continued relationship can account for four confirmed records, even with different confirming and executing users', async () => {
  for (const relationship of [false, true]) {
    const answer = await pairedExecution(relationship)
    assert.equal(answer.recordCount, 4)
    assert.deepEqual(answer.queueEvidence, {
      ...directEvidence(1), directCount: 0, candidateCount: relationship ? 0 : 1, relationshipCount: relationship ? 1 : 0,
    })
    assert.doesNotMatch(JSON.stringify(answer), /private-|hold_|continuationId|recordId|evidenceFingerprint|resolved_by|sourceContentDigest/)
  }
})

test('a continued relationship re-confirmed for content is counted only through the original change-plan path', async () => {
  const answer = await pairedExecution(true, true)
  assert.equal(answer.recordCount, 4)
  assert.deepEqual(answer.queueEvidence, { ...directEvidence(1), directCount: 0, relationshipCount: 1 })
})

test('the range uses first openings, never recomputations, and ignores other scopes, actors and times', async () => {
  const w = world()
  const executionId = await w.execute([row(1), row(2), row(3)])
  const plan = [...w.db.tables.get(T.changePlan).values()][0]
  const holds = w.db.tables.get(T.hold)
  const [first, second, third] = [...holds.values()]
  const firstOpenedAt = '2026-12-16T14:00:00.123Z'
  const lastOpenedAt = '2026-12-18T09:58:00.456Z'
  first.opened_at = new Date(lastOpenedAt)
  second.opened_at = firstOpenedAt
  third.opened_at = new Date('2026-12-18T06:00:00.000Z')
  second.detail.recordVersion = 5
  second.detail.humanColumnsPresent = { 'private-note': true }
  second.detail = JSON.stringify(second.detail)
  first.subject = JSON.stringify(first.subject)
  plan.hold_ids = JSON.stringify(plan.hold_ids.slice().reverse())
  for (const [key, value] of Object.entries({
    tenant_id: 'private-tenant', project_no: 'private-project', sheet_id: 'private-sheet',
    resolved_by: 'private-another', resolved_at: new Date(Date.parse(confirmedAt) - 1),
  })) {
    const id = 'private-unrelated-' + key
    holds.set(id, { ...first, [key]: value, id })
  }
  w.db.log.length = 0
  const answer = await readExecutionConfirmation(w.ctx, { executionId })
  assert.deepEqual(answer.queueEvidence, { ...directEvidence(3), firstOpenedAt, lastOpenedAt })
  assert.doesNotMatch(JSON.stringify(answer), /private-|recordVersion|recordId|subject|opened_at|hold_id|last_seen/)
  assert.deepEqual(w.db.log.filter(([op]) => op === 'trx.select').map(([, query]) => query.limit), [4])
})

test('missing, repeated, substituted, corrupt or excessive hold ids hide only the queue evidence', async () => {
  const w = world()
  const executionId = await w.execute([row(1), row(2)])
  const plan = [...w.db.tables.get(T.changePlan).values()][0]
  const read = () => readExecutionConfirmation(w.ctx, { executionId })
  const { queueEvidence, ...base } = await read()
  assert.deepEqual(queueEvidence, directEvidence(2))
  const [a, b] = plan.hold_ids
  for (const ids of [undefined, null, [], 'not-json', {}, [a, a], [a, null], [a, ' ' + b],
    Array.from({ length: READ_CEILINGS.hold + 1 }, (_, i) => 'hold_' + i)]) {
    w.db.log.length = 0
    plan.hold_ids = ids
    assert.deepEqual(await read(), base)
    assert.equal(w.db.log.some(([op]) => op === 'trx.select'), false)
  }
  for (const ids of [[a], [a, 'private-unknown'], [a, b, 'private-unknown']]) {
    plan.hold_ids = ids
    assert.deepEqual(await read(), base)
  }
  plan.hold_ids = [a, b]
  const holds = w.db.tables.get(T.hold)
  const second = holds.get(b)
  holds.delete(b)
  assert.deepEqual(await read(), base)
  holds.set(b, { ...second, id: a })
  assert.deepEqual(await read(), base)
  holds.set(b, second)
  holds.set('extra', { ...second, id: 'extra' })
  assert.deepEqual(await read(), base, 'a collision even on the same actor and millisecond is ambiguous')
})

test('every hold must match its scope, resolution, time order, body fingerprint and the original plan', async () => {
  const w = world()
  const executionId = await w.execute([row(1), row(2)])
  const read = () => readExecutionConfirmation(w.ctx, { executionId })
  const { queueEvidence, ...base } = await read()
  assert.deepEqual(queueEvidence, directEvidence(2))
  const holds = w.db.tables.get(T.hold)
  const [original] = [...holds.values()]
  const later = new Date(Date.parse(confirmedAt) + 1)
  const earlier = new Date(Date.parse(confirmedAt) - 1)
  for (const patch of [
    { tenant_id: 'private-tenant' }, { sheet_id: 'private-sheet' }, { project_no: 'private-project' },
    { write_scope_key: 'private-scope' }, { status: 'open' }, { resolution: 'continuation_confirmed' },
    { resolved_by: 'private-another' }, { resolved_at: later }, { runbook_only: true },
    { opened_at: later }, { opened_at: null }, { opened_at: new Date(NaN) }, { opened_at: '2026-02-30T10:00:00.000Z' },
    { opened_at: '2026-12-18' }, { opened_at: 0 }, { last_seen_at: earlier }, { last_seen_at: later },
    { fingerprint: '0'.repeat(64) }, { detail: 'invalid-json' }, { subject: null },
  ]) {
    holds.set(original.id, { ...original, ...patch })
    assert.deepEqual(await read(), base, Object.keys(patch)[0])
  }
  // A valid individual hold fingerprint cannot vouch for a different confirmed change.
  for (const patch of [
    { kind: 'relationship_reconfirm' },
    { detail: { ...original.detail, fields: null } },
    { detail: { ...original.detail, fields: { totalQuantity: { before: 2, after: 99 } } } },
    { detail: { ...original.detail, fields: {} } },
  ]) {
    const changed = { ...original, ...patch }
    changed.fingerprint = pairing.holdFingerprint(rowToHold(changed))
    holds.set(original.id, changed)
    assert.deepEqual(await read(), base)
  }
})

test('superseded original remains readable, absorbed fields, whole review rows and earlier baselines never appear', async () => {
  const clock = kit.createClock(confirmedAt)
  const db = kit.createFakeRefreshDb({ clock })
  const w = world({ db, store: createStockPreparationContinuationStore({ db, now: clock.now }) })
  const material = { material: { before: 'private-older', after: 'private-absorbed' } }
  const original = await w.execute([row(1, { ...material, ...quantity }), row(2, material)])
  clock.advance(1000)
  const later = { totalQuantity: { before: 5, after: 6 } }
  const executionId = await w.execute([row(1, later)])
  const [oldPlan, newPlan] = w.db.rows(T.changePlan)
  assert.equal(oldPlan.status, 'superseded')
  assert.equal(newPlan.record_count, 2)
  assert.equal(newPlan.record_set[0].fields.totalQuantity.baseline, 2)
  assert.equal(newPlan.record_set[0].fields.material.reviewOnly, true)
  const answer = await readExecutionConfirmation(w.ctx, { executionId })
  assert.equal(answer.recordCount, 1)
  assert.deepEqual(answer.queueEvidence, { ...directEvidence(1), firstOpenedAt: clock.iso(), lastOpenedAt: clock.iso() })
  assert.deepEqual(answer.records, [{ key: 'location-1', fields: later }])
  assert.doesNotMatch(JSON.stringify(answer), /private-|baseline|afterCanonical|reviewOnly|recordId|location-2/)
  const previous = await readExecutionConfirmation(w.ctx, { executionId: original })
  assert.equal(previous.recordCount, 2)
  assert.deepEqual(previous.queueEvidence, directEvidence(2))
})

test('later review does not change the original confirmation or disclose its reviewer or notes', async () => {
  const w = world()
  const executionId = await w.execute([row(1)])
  const answer = await readExecutionConfirmation(w.ctx, { executionId })
  const plan = w.db.rows(T.changePlan)[0]
  await w.store.completeChangeReview({
    ...scope, changePlanId: plan.id, reviewedBy: 'private-reviewer', conclusion: 'handled_with_notes', notes: 'private-notes',
    echoDigest: plan.written_content_digest, currentContentDigest: plan.written_content_digest,
  })
  assert.equal(w.db.rows(T.changePlan)[0].status, 'reviewed')
  assert.deepEqual(await readExecutionConfirmation(w.ctx, { executionId }), answer)
})

test('failed execution and its mixed recovery show the two originally confirmed records, never the recovered subset', async () => {
  const w = world()
  const execution = await w.begin(await w.confirm([row(1), row(2)]))
  const executionId = execution.id
  await w.finish(execution, 'partial')
  const original = await readExecutionConfirmation(w.ctx, { executionId })
  assert.equal(original.recordCount, 2)
  assert.deepEqual(original.queueEvidence, directEvidence(2))
  await w.store.closeExecution({
    ...scope, executionId, mode: 'puller_verified', closedBy: 'private-recovery',
    lease: { leaseId: 'new-lease', leaseRunId: 'new-run', fencingEpoch: 2 },
    classification: {
      result: 'mixed', intentDigest: execution.intentDigest, landedRecordIds: [row(1).recordId],
      counts: { intended: 2, landed: 1 }, landedAddCount: 0, verifiedCreatedRows: 0,
    },
  }, { holderWithin: async () => {}, auditWithin: async () => {} })
  const [cp, recovered] = w.db.rows(T.changePlan)
  assert.equal(recovered.recovered_from_change_plan_id, cp.id)
  assert.equal(recovered.write_record_count, 1)
  assert.deepEqual(await readExecutionConfirmation(w.ctx, { executionId }), original)
  // Even a damaged binding pointing at a recovered plan with a forged original-style fingerprint must not work.
  w.db.tables.get(T.execution).get(executionId).refresh_binding.changePlanId = recovered.id
  w.db.tables.get(T.changePlan).get(recovered.id).plan_fingerprint = fingerprint(recovered.record_set)
  await expectError(readExecutionConfirmation(w.ctx, { executionId }))
})

test('a running or self-verified zero-write attempt cannot borrow the reverse binding of a later reuse', async () => {
  const w = world()
  const planId = await w.confirm([row(1)])
  const run = await w.begin(planId)
  const readFirst = () => readExecutionConfirmation(w.ctx, { executionId: run.id })
  await expectError(readFirst())
  await w.finish(run, 'aborted', 0)
  await expectError(readFirst())
  const retry = await w.begin(planId)
  await w.finish(retry)
  await expectError(readFirst())
  assert.equal((await readExecutionConfirmation(w.ctx, { executionId: retry.id })).recordCount, 1)
})

test('wrong scopes, absent ids, missing/malformed bindings, wrong reverse links and derived rows are indistinguishable', async () => {
  const w = world()
  const executionId = await w.execute([row(1)])
  for (const field of Object.keys(scope)) {
    await expectError(readExecutionConfirmation({ ...w.ctx, scope: { ...scope, [field]: 'private-other' } }, { executionId }))
  }
  for (const id of ['not_here', undefined, [executionId], ' ' + executionId, 'x'.repeat(129)]) {
    await expectError(readExecutionConfirmation(w.ctx, { executionId: id }))
  }
  const execution = w.db.tables.get(T.execution).get(executionId)
  const plan = w.db.tables.get(T.changePlan).get(execution.refresh_binding.changePlanId)
  const read = () => readExecutionConfirmation(w.ctx, { executionId })
  const originalBinding = execution.refresh_binding
  for (const binding of [null, {}, 'not json', [], { changePlanId: 'unknown' }, { changePlanId: ' ' + plan.id }]) {
    execution.refresh_binding = binding
    await expectError(read())
  }
  execution.refresh_binding = JSON.stringify(originalBinding)
  plan.record_set = JSON.stringify(plan.record_set)
  assert.equal((await read()).recordCount, 1)
  for (const [key, value] of Object.entries({
    tenant_id: 'private-other', sheet_id: 'private-other', project_no: 'private-other', id: 'wrong',
    execution_id: 'some-other-run', recovered_from_change_plan_id: 'private-parent', status: 'confirmed',
    confirmed_at: 'invalid', source_content_digest: 'private-substitution', record_set: 'malformed',
    write_record_count: 2, record_count: 2, plan_fingerprint: '0'.repeat(64),
  })) {
    const saved = plan[key]
    plan[key] = value
    await expectError(read())
    plan[key] = saved
  }
})

test('isolation, select and commit failures yield sanitized decision errors and never a partial answer', async () => {
  const w = world()
  const executionId = await w.execute([row(1)])
  for (const method of ['setTransactionIsolationLevel', 'selectOne', 'select', 'commit']) {
    w.db.faults[method] = new Error('private-db-failure')
    await expectError(readExecutionConfirmation(w.ctx, { executionId }), 503)
  }
  await expectError(readExecutionConfirmation({ scope, store: {} }, { executionId }), 501)
})

// Direct service fixtures for malformed payloads and the 5000-record boundary, without manufacturing thousands of holds.
function readRows(recordSet, { override, recordCursor, installedFieldProperties, action } = {}) {
  const executionId = 'exec_1'
  const plan = {
    executionId, confirmedAt, recordSet, recordCount: recordSet.length, writeRecordCount: recordSet.length,
    sourceContentDigest, planFingerprint: fingerprint(recordSet), ...override,
  }
  return readExecutionConfirmation({
    scope, installedFieldProperties, action, store: { readExecutionConfirmation: async () => plan },
  }, { executionId, recordCursor })
}

test('the private service projects only six queue facts and omits inconsistent or noncanonical summaries', async () => {
  const rows = [row(1)]
  const read = (queueEvidence) => readRows(rows, { override: { queueEvidence } })
  const base = await read(undefined)
  const valid = directEvidence(1)
  assert.deepEqual(await read({ ...valid, detail: 'private-note', holdIds: ['private-handle'], actor: 'private-user' }),
    { ...base, queueEvidence: valid })
  for (const extra of [
    { firstOpenedAt: '2026-12-18T09:00:00Z' }, { firstOpenedAt: '2026-02-30T09:00:00.000Z' },
    { firstOpenedAt: '2026-12-18T09:00:00.000Z' },
    { lastOpenedAt: '2026-12-18T09:59:59.999Z' }, { lastOpenedAt: '2026-12-18T10:00:00.001Z' },
    { holdCount: READ_CEILINGS.hold + 1, directCount: READ_CEILINGS.hold + 1 }, { directCount: 0 },
    { holdCount: 0, directCount: 0 }, { candidateCount: -1, relationshipCount: 1 },
    { directCount: '1' }, { relationshipCount: null }, { directCount: 0.5, candidateCount: 0.5 },
  ]) assert.deepEqual(await read({ ...valid, ...extra }), base)
  assert.deepEqual((await read(directEvidence(READ_CEILINGS.hold))).queueEvidence, directEvidence(READ_CEILINGS.hold))
})

test('20-row offsets, stable record-id order, strict cursors and the 5000-record ceiling', async () => {
  const rows = Array.from({ length: 41 }, (_, index) => row(index)).reverse()
  const pages = await Promise.all([undefined, '20', 40].map((recordCursor) => readRows(rows, { recordCursor })))
  assert.deepEqual(pages.map((p) => [p.recordCursor, p.nextCursor, p.records.length, p.records[0].key]), [
    [0, 20, 20, 'location-0'], [20, 40, 20, 'location-20'], [40, null, 1, 'location-40'],
  ])
  for (const recordCursor of [null, '', ' 0', '01', '020', '1e2', '20.0', 1, 1.5, -20, 60, 5000, Infinity, false, ['0'], {}]) {
    await expectError(readRows(rows, { recordCursor }), 400)
  }
  const full = Array.from({ length: 5000 }, (_, index) => row(index))
  const last = await readRows(full, { recordCursor: '4980' })
  assert.deepEqual([last.recordCount, last.records.length, last.nextCursor], [5000, 20, null])
  await expectError(readRows([...full, row(5000)]))
})

test('off-page tampering and duplicate positions or ids refuse the entire plan, including page zero', async () => {
  const rows = Array.from({ length: 21 }, (_, index) => row(index))
  const override = { planFingerprint: fingerprint(rows) }
  rows[20].fields = { material: { before: 'private-substitution', after: null } }
  await expectError(readRows(rows, { override }))
  await expectError(readRows([row(1), { ...row(2), key: row(1).key }]))
  await expectError(readRows([row(1), { ...row(2), recordId: row(1).recordId }]))
  await expectError(readRows([row(1)], { override: { executionId: 'exec_other' } }))
  await expectError(readRows([]))
})

test('only scalar system trigger pairs and explicitly installed PLM extensions survive, including null and numeric text', async () => {
  const valid = {
    componentName: { before: '件甲', after: '件乙' }, componentCode: { before: '01', after: '02' },
    componentSpec: { before: null, after: '' }, rawQuantity: { before: '2', after: 3.5 },
    material: { before: '合成', after: '合成新值' }, sourceVersion: { before: 'A', after: 'B' }, ...quantity,
    ext_nameAndSpec: { before: null, after: '件乙' },
  }
  const installed = (id, extra = {}) => [{ id, property: { stockPreparation: { extension: true, ownership: 'plm_system', ...extra } } }]
  const answer = await readRows([row(1, valid)], { installedFieldProperties: installed('ext_nameAndSpec') })
  assert.deepEqual(answer.records[0].fields, valid)
  for (const metadata of [undefined, { ownership: 'human_preserved' }, { extension: false }, { preserveOnRefresh: true }]) {
    await expectError(readRows([row(1, valid)], { installedFieldProperties: metadata && installed('ext_nameAndSpec', metadata) }))
  }
  await expectError(readRows([row(1, valid)], {
    installedFieldProperties: [...installed('ext_nameAndSpec'), ...installed('ext_nameAndSpec', { ownership: 'human_preserved' })],
  }))
  for (const id of ['__proto__', 'constructor', 'prototype', 'note', 'path', 'active', 'lastPlmRefreshAt', 'raw', 'ext_payload', 'ext_rawSql', 'ext_totalQuantity', 'ext_componentSortNo', 'ext_bad.key']) {
    await expectError(readRows([row(1, { [id]: { before: null, after: 'private-field' } })], { installedFieldProperties: installed(id) }))
  }
})

test('a narrower project template removes eligibility, and arbitrary custom columns cannot widen it', async () => {
  const base = STOCK_PREPARATION_MAIN_TABLE_TEMPLATE
  const template = { ...base, fields: base.fields.filter((field) => field.id !== 'componentSpec') }
  const records = [row(1, { componentSpec: { before: 'A', after: 'B' } })]
  await expectError(readRows(records, { action: { template } }))
  const answer = await readRows([row(1)], { action: { template } })
  assert.deepEqual(answer.records[0].fields, quantity)
  template.fields.push({ id: 'unexpected', type: 'string', ownership: 'plm_system', label: 'Custom' })
  await expectError(readRows([row(1, { unexpected: { before: 1, after: 2 } })], { action: { template } }))
})

test('malformed cells, non-scalar values, unsafe keys and empty records cannot be echoed', async () => {
  for (const cell of [null, {}, { before: 1 }, { after: 2 }, { before: undefined, after: 2 }, { before: 1, after: 2, reviewOnly: 'false' },
    { before: 1, after: ['private-content'] }, { before: { raw: true }, after: 2 }, { before: Infinity, after: 2 }]) {
    await expectError(readRows([row(1, { totalQuantity: cell })]))
  }
  for (const key of [' ', 'constructor', '__proto__', 'prototype', 'private-key\n', null, []]) {
    await expectError(readRows([{ ...row(1), key }]))
  }
  await expectError(readRows([row(1, {})]))
})
