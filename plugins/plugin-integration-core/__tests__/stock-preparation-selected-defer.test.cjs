'use strict'

// Intended integration: refresh-decisions verifies every hold page for the same actor,
// registration and scope, then passes all { id, fingerprint } pairs to confirmChangePlan.
// Run checkSelectedDefer after lockDecisionState using the locked rowToState and rowToHold
// projections. Recheck before resolving anything. Keep the generation, access, audit and
// unfinished-execution guards. This result cannot authorize the writer or waive suspension.
//
// The hold set hashes business fingerprints, not hold lifetimes. The receipt must bind
// the exact ids too. The full proposal fingerprint covers the project, source digest and
// all changed records. Ordinary human edits do not invalidate it. A later computation with
// different source content requires a fresh proposal, even for an unchanged open hold.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const F = require('./support/stock-preparation-continuation-fixtures.cjs')
const kit = require('./support/stock-preparation-refresh-store-kit.cjs')
const pairing = require('../lib/stock-preparation-continuation-pairing.cjs')
const { createReadReceiptStore, __internals: { proposalOf } } = require('../lib/stock-preparation-refresh-decisions.cjs')
const {
  createStockPreparationContinuationStore, REFRESH_STORE_ERROR_CODES: codes, REFRESH_STORE_TABLES: tables,
} = require('../lib/stock-preparation-continuation-store.cjs')
const { checkSelectedDefer, freezeSelectedDefer, recheckSelectedDefer, linkedSelectedHoldIds } = require('../lib/stock-preparation-selected-defer.cjs')
const { planBomSnapshotSyncRun } = require('../lib/stock-preparation-sync-run-plan.cjs')
const { assertPullNotSuspended, isCompleteComputation, pickPersistedHold } = require('../lib/stock-preparation-refresh-lanes.cjs')
const { applyStockPreparationPlan } = require('../lib/stock-preparation-apply-writer.cjs')
const {
  stockPreparationSourceContentDigest, __internals: { buildSourceContentRevision },
} = require('../lib/stock-preparation-table-actions.cjs')

const scope = { tenantId: 'synthetic-tenant', sheetId: 'synthetic-sheet', projectNo: F.PROJECT_NO }
const receiptScope = { ...scope, registrationId: 'synthetic-registration' }
const actorId = 'synthetic-puller'

function sourceDigest(expansion) {
  return stockPreparationSourceContentDigest(buildSourceContentRevision({
    action: { actionId: 'synthetic-action', source: { readPlan: {} } }, parameters: { projectNo: scope.projectNo }, expansion,
  }))
}

function idsUnder(holds, root) {
  return holds.filter(hold => JSON.parse(hold.detail.key).path[0] === root).map(hold => hold.id).sort()
}

async function fixture({ shared = false, nextQty = 10, changed = ['S-001', 'PART-C', 'N-001'] } = {}) {
  const clock = kit.createClock()
  const db = kit.createFakeRefreshDb({ clock })
  let sequence = 0
  const store = createStockPreparationContinuationStore({ db, now: clock.now, idGenerator: kind => kind + '_' + (++sequence) })
  const receipts = createReadReceiptStore({ storage: new Map(), now: clock.now })
  const orders = [{ part: 'S-001', qty: 10 }, { part: 'N-001', qty: 3 }]
  const boms = shared ? { ...F.S_BOMS, 'N-001': [{ part: 'PART-A', usage: 2 }] } : F.S_BOMS
  const first = await F.expand(F.project({ orders, parts: F.PARTS, boms }))
  const sheet = F.applyToSheet(F.plan(first, []))
  const parts = F.PARTS.map(part => changed.includes(part.OBJ_ID) ? { ...part, Material: 'synthetic-new' } : part)
  const next = await F.expand(F.project({ orders: [{ part: 'S-001', qty: nextQty }, orders[1]], parts, boms }))
  const planned = F.plan(next, sheet, { continuation: F.continuationInput({ demandEvidence: next.demandEvidence }) })
  assert.equal(planned.suspended, true)
  assert.ok(planned.holds.every(hold => hold.kind === 'content_change'))

  async function reconcile(holds = planned.holds, sourceContentDigest = sourceDigest(next)) {
    return store.reconcileHolds({
      ...scope, decisionVersionObserved: 0, holds,
      computation: { lane: 'small_preview', suspended: holds.length > 0, generationToken: 'g_test', sourceContentDigest },
    })
  }
  async function current() {
    const consult = await store.readGovernanceRows(scope)
    const { holds, states: [state] } = consult
    const { holdSetFingerprint, planFingerprint, sourceContentDigest } = proposalOf({ scope, consult: { ...consult, state } })
    return {
      scope, state, holds, decisionVersion: state.decisionVersion, echo: { holdSetFingerprint, planFingerprint, sourceContentDigest },
      deferredHoldIds: idsUnder(holds, 'N-001'),
    }
  }
  async function read(holds) {
    return receipts.record({
      scope: receiptScope, actorId,
      pages: holds.map(hold => ({
        holdId: hold.id, fingerprint: hold.fingerprint, comparisonFingerprint: null,
        evidenceFingerprint: null, pairPageIndex: 0, pairPageCount: 1,
      })),
    })
  }
  async function verified(holds, receipt, extra = {}) {
    const named = new Map()
    for (const hold of holds) {
      const check = await receipts.verify({ scope: receiptScope, actorId, receiptId: receipt.id, hold, ...extra })
      if (check.ok) named.set(hold.id, hold.fingerprint)
    }
    return named
  }

  await reconcile()
  const snapshot = await current()
  const receipt = await read(snapshot.holds)
  const input = { ...snapshot, named: await verified(snapshot.holds, receipt) }
  return { input, receipt, db, store, current, read, verified, reconcile, raw: planned.holds, next, sheet }
}

function refuses(input, reason, code = codes.CHANGE_PLAN_NOT_ALLOWED) {
  assert.deepEqual(checkSelectedDefer(input), { ok: false, code, reason })
}

test('independent roots partition deterministically without changing the holds or granting a partial write', async () => {
  const { input, db, store } = await fixture()
  const before = structuredClone(input)
  const selectedHoldIds = idsUnder(input.holds, 'S-001')
  assert.equal(selectedHoldIds.length, 2)
  assert.equal(input.deferredHoldIds.length, 1)
  const expected = { ok: true, selectedHoldIds, deferredHoldIds: input.deferredHoldIds }
  assert.deepEqual(checkSelectedDefer(input), expected)
  assert.deepEqual(checkSelectedDefer({ ...input, holds: input.holds.toReversed() }), expected)
  assert.deepEqual(checkSelectedDefer({ ...input, deferredHoldIds: selectedHoldIds.toReversed() }), {
    ok: true, selectedHoldIds: input.deferredHoldIds, deferredHoldIds: selectedHoldIds,
  })
  assert.deepEqual(input, before)

  const bump = kit.createFakeBumpWithin()
  await assert.rejects(store.confirmChangePlan({
    ...scope, confirmedBy: actorId, echo: input.echo, sourceIdentity: F.SOURCE_IDENTITY,
    holds: selectedHoldIds.map(id => ({ id, fingerprint: input.named.get(id) })),
  }, { bumpWithin: bump.bumpWithin }), {
    code: codes.CHANGE_PLAN_STALE,
    details: { reason: 'hold_set_incomplete', openContentHolds: 3, named: 2, partial: false },
  })
  assert.equal(db.rows(tables.hold).filter(row => row.status === 'open').length, 3)
  assert.deepEqual(db.rows(tables.changePlan), [])
  assert.equal(db.rows(tables.state)[0].decision_version, 0)
})

test('siblings with a common unchanged parent can be separated within a single root', async () => {
  const { input } = await fixture({ changed: ['PART-A', 'PART-B'] })
  assert.equal(input.holds.length, 2)
  assert.equal(idsUnder(input.holds, 'S-001').length, 2)
  const [first, second] = input.holds
  for (const holds of [input.holds, input.holds.toReversed()]) {
    assert.deepEqual(checkSelectedDefer({ ...input, holds, deferredHoldIds: [second.id] }), {
      ok: true, selectedHoldIds: [first.id], deferredHoldIds: [second.id],
    })
  }
})

test('a changed ancestor and its descendant stay together in either order, even across an unchanged level', async () => {
  const { input } = await fixture()
  for (const id of idsUnder(input.holds, 'S-001')) {
    for (const holds of [input.holds, input.holds.toReversed()]) {
      refuses({ ...input, holds, deferredHoldIds: [id] }, 'dependent_holds')
    }
  }
})

test('a changed component shared by two paths cannot be split across roots', async () => {
  const { input } = await fixture({ shared: true })
  assert.equal(input.deferredHoldIds.length, 2)
  refuses(input, 'dependent_holds')
  refuses({ ...input, holds: input.holds.toReversed() }, 'dependent_holds')
})

test('a changed order quantity keeps all derived quantities on the same side', async () => {
  const { input } = await fixture({ nextQty: 12, changed: ['N-001'] })
  const tree = idsUnder(input.holds, 'S-001')
  const quantities = input.holds.filter(hold => tree.includes(hold.id))
  assert.equal(quantities.length, 4)
  assert.ok(quantities.every(hold => hold.detail.reason === 'plm_system_refresh' && hold.detail.fields.totalQuantity))
  assert.deepEqual(checkSelectedDefer(input).selectedHoldIds, tree)
  for (const id of tree) refuses({ ...input, deferredHoldIds: [id] }, 'dependent_holds')
})

test('linked advice matches every single-row split of the full verified proposal', async () => {
  for (const options of [{}, { shared: true }, { changed: ['PART-A', 'PART-B'] }, { nextQty: 12, changed: ['N-001'] }]) {
    const { input } = await fixture(options)
    const linked = linkedSelectedHoldIds(input.holds, scope.projectNo)
    for (const { id } of input.holds) {
      const deferredHoldIds = input.holds.map(hold => hold.id).filter(other => other !== id)
      const result = checkSelectedDefer({ ...input, deferredHoldIds })
      if (!result.ok) assert.equal(result.reason, 'dependent_holds')
      assert.equal(linked.has(id), !result.ok)
    }
  }
})

test('a keep remains advisory, and a completed decision invalidates every retry from the old version', async () => {
  const { input, store, current } = await fixture()
  const holdId = input.deferredHoldIds[0]
  const audits = []
  const auditWithin = async (_trx, event) => { audits.push(event.operation) }
  await store.recordKeptHold({ ...scope, holdId, holdFingerprint: input.named.get(holdId) }, { auditWithin })
  const kept = await current()
  assert.deepEqual(kept.state, input.state)
  refuses({ ...input, deferredHoldIds: [] }, 'defer_selection')
  const bump = kit.createFakeBumpWithin()
  await store.confirmChangePlan({
    ...scope, confirmedBy: actorId, echo: input.echo, sourceIdentity: F.SOURCE_IDENTITY,
    holds: input.holds.map(({ id, fingerprint }) => ({ id, fingerprint })),
  }, { bumpWithin: bump.bumpWithin, auditWithin })
  assert.deepEqual(audits, ['continuation_hold_kept', 'change_plan_confirmed'])
  const after = await current()
  assert.equal(after.state.decisionVersion, input.decisionVersion + 1)
  refuses({ ...input, holds: after.holds, state: after.state }, 'decision_version', codes.STATE_MOVED)
})

test('a partial or foreign receipt cannot supply the named set, including the deferred item', async () => {
  const { input, verified, receipt, read } = await fixture()
  const partial = await read(input.holds.filter(hold => !input.deferredHoldIds.includes(hold.id)))
  for (const named of [
    await verified(input.holds, partial),
    await verified(input.holds, receipt, { actorId: 'other' }),
    await verified(input.holds, receipt, { scope: { ...receiptScope, registrationId: 'other' } }),
    await verified(input.holds, receipt, { scope: { ...receiptScope, sheetId: 'other' } }),
  ]) refuses({ ...input, named }, 'hold_set_incomplete', codes.CHANGE_PLAN_STALE)
  const [id] = input.deferredHoldIds
  refuses({ ...input, named: new Map(input.named).set(id, 'moved') }, 'hold_fingerprint', codes.CHANGE_PLAN_STALE)
  refuses({ ...input, deferredHoldIds: ['other'] }, 'deferred_hold_moved', codes.CHANGE_PLAN_STALE)
  for (const deferredHoldIds of [null, [], [id, id]]) refuses({ ...input, deferredHoldIds }, 'defer_selection')
  refuses({ ...input, deferredHoldIds: [...input.named.keys()] }, 'no_selected_hold')
})

test('a retry against a changed decision, full plan, source or hold set must reload', async () => {
  const { input, current, reconcile } = await fixture()
  for (const decisionVersion of [undefined, -1, '0', 1]) {
    refuses({ ...input, decisionVersion }, 'decision_version', codes.STATE_MOVED)
  }
  for (const [field, reason] of [
    ['holdSetFingerprint', 'hold_set_moved'], ['planFingerprint', 'plan_fingerprint'], ['sourceContentDigest', 'source_moved'],
  ]) refuses({ ...input, echo: { ...input.echo, [field]: 'stale' } }, reason, codes.CHANGE_PLAN_STALE)
  await reconcile(undefined, 'source-2')
  const next = await current()
  assert.equal(next.echo.holdSetFingerprint, input.echo.holdSetFingerprint)
  assert.notEqual(next.echo.planFingerprint, input.echo.planFingerprint)
  refuses({ ...input, state: next.state, holds: next.holds }, 'source_moved', codes.CHANGE_PLAN_STALE)
})

test('a clean gap and reappearance reuse business fingerprints but require fresh hold ids and receipts', async () => {
  const { input, receipt, verified, reconcile, current, read } = await fixture()
  await reconcile([])
  await reconcile()
  const next = await current()
  assert.deepEqual(next.echo, input.echo)
  assert.notDeepEqual(next.deferredHoldIds, input.deferredHoldIds)
  refuses({ ...next, named: input.named }, 'deferred_hold_moved', codes.CHANGE_PLAN_STALE)
  refuses({ ...next, named: await verified(next.holds, receipt) }, 'hold_set_incomplete', codes.CHANGE_PLAN_STALE)
  const named = await verified(next.holds, await read(next.holds))
  assert.equal(checkSelectedDefer({ ...next, named }).ok, true)
})

test('an ordinary human edit retains the hold while changed deferred content gets a fresh lifetime', async () => {
  const { input, receipt, raw, current, reconcile, verified, db } = await fixture()
  const changed = structuredClone(raw)
  const item = changed.find(hold => F.componentOf(hold.detail.key) === 'N-001')
  item.detail.recordVersion++
  item.detail.humanColumnsPresent.notes = true
  await reconcile(changed)
  const refreshed = await current()
  assert.deepEqual(refreshed.echo, input.echo)
  assert.deepEqual(checkSelectedDefer({ ...refreshed, named: input.named }), checkSelectedDefer(input))
  item.detail.fields.material.after = 'synthetic-revision'
  item.fingerprint = pairing.holdFingerprint(item)
  await reconcile(changed, 'source-2')
  const next = await current()
  const [previousId] = input.deferredHoldIds
  assert.equal(db.rows(tables.hold).find(row => row.id === previousId).status, 'superseded')
  assert.notEqual(next.deferredHoldIds[0], previousId)
  const named = await verified(next.holds, receipt)
  assert.equal(named.size, next.holds.length - 1)
  refuses({ ...next, named }, 'hold_set_incomplete', codes.CHANGE_PLAN_STALE)
})

test('ambiguous keys, special relationships, unsupported fields and unbound rows cannot split', async () => {
  const { input } = await fixture()
  for (const edit of [
    hold => { hold.kind = 'candidate_content_differs' },
    hold => { hold.kind = 'relationship_content_change' },
    hold => { hold.continuationId = 'synthetic-relationship' },
    hold => { hold.detail.key += '::duplicate:sortLine:sha16:0123456789abcdef' },
    hold => { hold.detail.key = JSON.stringify({ ...JSON.parse(hold.detail.key), relationshipConfigs: ['custom'] }) },
    hold => { hold.detail.key = JSON.stringify({ ...JSON.parse(hold.detail.key), parentSourceId: 'foreign-parent' }) },
    hold => { hold.detail.key = JSON.stringify({ ...JSON.parse(hold.detail.key), projectNo: 'foreign-project' }) },
    hold => { hold.detail.key = 'malformed' },
    hold => { hold.detail.recordVersion = null },
    hold => { hold.detail.recordId = null },
    hold => { hold.detail.reason = 'reviewed_content_moved' },
    hold => { hold.detail.fields = { notes: { before: 'private', after: 'private-change' } } },
    hold => { hold.detail.fields = { material: {} } },
  ]) {
    const altered = structuredClone(input)
    edit(altered.holds[0])
    refuses(altered, 'whole_plan_required')
  }
})

test('a foreign, closed, duplicated, tampered, runbook or structural hold keeps the plan blocked', async () => {
  const { input } = await fixture()
  const first = input.holds[0]
  const replace = change => ({ ...input, holds: [{ ...first, ...change }, ...input.holds.slice(1)] })
  for (const change of [{ tenantId: 'other' }, { sheetId: 'other' }, { projectNo: 'other' }, { status: 'resolved' }, input.holds[1]]) {
    refuses(replace(change), 'hold_set_incomplete', codes.CHANGE_PLAN_STALE)
  }
  refuses(replace({ runbookOnly: true }), 'runbook_only_hold_open')
  refuses(replace({ kind: 'structure_change' }), 'structure_change_present', codes.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT)
  const tampered = structuredClone(input)
  tampered.holds[0].detail.fields.material.after = 'private-unconfirmed'
  refuses(tampered, 'hold_fingerprint', codes.CHANGE_PLAN_STALE)
})

test('two different holds cannot claim the same record id or position, even with valid fingerprints', async () => {
  const { input } = await fixture()
  for (const field of ['recordId', 'key']) {
    const repeated = structuredClone(input)
    const [first, second] = repeated.holds
    second.detail[field] = first.detail[field]
    second.subject.recordId = second.detail.recordId
    second.fingerprint = pairing.holdFingerprint(second)
    repeated.named.set(second.id, second.fingerprint)
    refuses(repeated, 'record_conflict')
  }
})

// The receipt and the locked store have hold ids. A fresh planner observation has
// no lifetime ids, so it has to match the same holds by fingerprint AND version.
async function partialFixture() {
  const f = await fixture()
  const { snapshotBatch } = planBomSnapshotSyncRun({
    permission: 'admin', projectId: 'synthetic-project', syncRunId: 'synthetic-sync',
    snapshotBatchId: 'synthetic-batch', snapshotVersion: 2, expansionResult: f.next,
  })
  function observe(sheet = f.sheet, expansion = f.next) {
    const plan = F.plan(expansion, sheet, {
      continuation: F.continuationInput({
        demandEvidence: expansion.demandEvidence,
        persistedHolds: f.input.holds.map(hold => pickPersistedHold(hold, [])),
      }),
    })
    return { plan, sourceContentDigest: sourceDigest(expansion), generationToken: 'g_test', complete: isCompleteComputation(expansion) }
  }
  const input = {
    ...f.input, actorId, registrationId: receiptScope.registrationId,
    snapshotBatchId: snapshotBatch.snapshotBatchId, snapshotVersion: snapshotBatch.snapshotVersion,
    selectedHoldIds: idsUnder(f.input.holds, 'S-001'),
  }
  const fresh = await f.current()
  const current = { ...input, ...fresh, named: await f.verified(fresh.holds, f.receipt), observed: observe() }
  return { ...f, input, current, observe, reread: f.current }
}

test('a frozen partition requires two explicit, disjoint and complete sets even for a verified proposal', async () => {
  const { input, current, db } = await partialFixture()
  const [first, second] = input.selectedHoldIds
  const [third] = input.deferredHoldIds
  for (const selectedHoldIds of [
    undefined, [], [first], [first, first], [first, third], [first, 'unknown'], [first, { toString: null }], [first, second, third],
  ]) {
    assert.deepEqual(freezeSelectedDefer({ ...input, selectedHoldIds }), {
      ok: false, code: codes.CHANGE_PLAN_NOT_ALLOWED, reason: 'selected_set',
    })
  }
  const { ok, binding } = freezeSelectedDefer(input)
  assert.equal(ok, true)
  assert.deepEqual(binding.selectedHoldIds, [first, second])
  assert.deepEqual(binding.deferredHoldIds, [third])
  assert.deepEqual(binding.holds.map(h => h.id), [first, second, third].sort())
  for (const { id, fingerprint, recordId, recordVersion } of binding.holds) {
    const hold = input.holds.find(h => h.id === id)
    assert.equal(fingerprint, hold.fingerprint)
    assert.equal(recordId, hold.detail.recordId)
    assert.equal(recordVersion, hold.detail.recordVersion)
  }
  assert.doesNotMatch(JSON.stringify(binding), /synthetic-new|M-STEEL|humanColumnsPresent|componentSourceId/)
  for (const value of [binding, binding.selectedHoldIds, binding.deferredHoldIds, binding.holds, ...binding.holds]) {
    assert.equal(Object.isFrozen(value), true)
  }
  current.selectedHoldIds = current.selectedHoldIds.toReversed()
  current.holds.reverse()
  current.observed.plan = { ...current.observed.plan, holds: current.observed.plan.holds.toReversed() }
  assert.deepEqual(recheckSelectedDefer(JSON.parse(JSON.stringify(binding)), current), { ok: true, binding })
  input.named.clear()
  input.selectedHoldIds.pop()
  input.holds[0].detail.recordVersion++
  assert.deepEqual(recheckSelectedDefer(binding, current), { ok: true, binding })
  assert.equal(db.rows(tables.hold).filter(row => row.status === 'open').length, 3)
  assert.deepEqual(db.rows(tables.changePlan), [])
})

test('same proposal and reads cannot substitute another partition, registration, actor, snapshot or state', async () => {
  const { input, current, reconcile, reread } = await partialFixture()
  const { binding } = freezeSelectedDefer(input)
  for (const change of [
    { selectedHoldIds: input.deferredHoldIds, deferredHoldIds: input.selectedHoldIds },
    { registrationId: 'new-registration' }, { actorId: 'other-reader' },
    { snapshotBatchId: 'replaced-batch' }, { snapshotVersion: 3 },
    { state: { ...current.state, id: 'replaced-state' } },
    { named: new Map() }, { decisionVersion: input.decisionVersion + 1 },
  ]) assert.equal(recheckSelectedDefer(binding, { ...current, ...change }).ok, false)
  for (const change of [
    { registrationId: null }, { actorId: '' }, { snapshotBatchId: ' ' },
    { state: { ...input.state, lastComputationGenerationToken: null } },
    { state: { ...input.state, version: null } },
    ...[undefined, -1, 0, '02', 1.2, Number.MAX_SAFE_INTEGER + 1].map(snapshotVersion => ({ snapshotVersion })),
  ]) assert.equal(freezeSelectedDefer({ ...input, ...change }).ok, false)
  assert.equal(recheckSelectedDefer(undefined, current).ok, false)
  assert.equal(recheckSelectedDefer(binding, { ...current, snapshotVersion: '2' }).ok, true)
  await reconcile()
  const next = await reread()
  assert.equal(next.state.version, input.state.version + 1)
  assert.deepEqual(next.echo, input.echo)
  assert.equal(recheckSelectedDefer(binding, { ...current, ...next }).ok, false)
})

test('a fresh computation must match every selected and deferred hold before reconciliation, including record versions', async () => {
  const { input, current, next, observe } = await partialFixture()
  const { binding } = freezeSelectedDefer(input)
  const changed = structuredClone(next)
  changed.rows.find(row => row.componentSourceId === 'N-001').material = 'synthetic-revision'
  const moved = observe(undefined, changed)
  assert.notEqual(moved.sourceContentDigest, current.observed.sourceContentDigest)
  const { plan } = current.observed
  for (const observed of [
    undefined, moved, { ...current.observed, complete: false }, { ...current.observed, generationToken: 'g_other' },
    { ...current.observed, sourceContentDigest: moved.sourceContentDigest },
    { ...current.observed, plan: { ...plan, suspended: false } },
    { ...current.observed, plan: { ...plan, holds: [] } },
    { ...current.observed, plan: { ...plan, continuation: null } },
    { ...current.observed, plan: { ...plan, continuation: { ...plan.continuation, changePlan: { verdict: 'matches' } } } },
    { ...current.observed, plan: { ...plan, continuation: { ...plan.continuation, holds: { count: 2 } } } },
  ]) assert.equal(recheckSelectedDefer(binding, { ...current, observed }).ok, false)
  for (const id of [...input.selectedHoldIds, ...input.deferredHoldIds]) {
    for (const edit of [
      hold => { hold.detail.recordVersion++ },
      hold => { hold.detail.recordId = 'replaced-record' },
      hold => { hold.confirmable = null },
      hold => { hold.detail.fields.material.after = 'tampered' },
      hold => { hold.runbookOnly = true },
      hold => { hold.fingerprint = 'unrelated' },
      (hold, holds) => { Object.assign(hold, holds.find(other => other !== hold)) },
    ]) {
      const observed = structuredClone(current.observed)
      const holds = observed.plan.holds
      edit(holds.find(h => h.fingerprint === input.named.get(id)), holds)
      assert.equal(recheckSelectedDefer(binding, { ...current, observed }).ok, false)
    }
  }
})

test('new lifetime ids or refreshed record versions invalidate an old partition even if business fingerprints agree', async () => {
  const { input, current } = await partialFixture()
  const { binding } = freezeSelectedDefer(input)
  for (const group of ['selectedHoldIds', 'deferredHoldIds']) {
    const fresh = structuredClone(current)
    const old = fresh[group][0]
    const hold = fresh.holds.find(h => h.id === old)
    hold.id = fresh[group][0] = 'new-lifetime'
    fresh.named.delete(old)
    fresh.named.set(hold.id, hold.fingerprint)
    assert.equal(freezeSelectedDefer(fresh).ok, true)
    assert.equal(recheckSelectedDefer(binding, fresh).ok, false)
    const edited = structuredClone(current)
    edited.holds.find(h => h.id === old).detail.recordVersion++
    edited.observed.plan.holds.find(h => h.fingerprint === hold.fingerprint).detail.recordVersion++
    assert.equal(freezeSelectedDefer(edited).ok, true)
    assert.equal(recheckSelectedDefer(binding, edited).ok, false)
  }
})

test('the next real pull over synthetic selected effects retains the deferred lifetime and refuses the ordinary writer', async () => {
  const { input, current, sheet, observe, reconcile, reread, db } = await partialFixture()
  const { binding } = freezeSelectedDefer(input)
  assert.equal(recheckSelectedDefer(binding, current).ok, true)
  // Simulate the observed sheet only. No writer, authorization or resolution is produced here.
  const selected = new Set(binding.selectedHoldIds)
  const projected = sheet.map(row => {
    const hold = input.holds.find(h => selected.has(h.id) && h.detail.key === row.idempotencyKey)
    if (!hold) return row
    const { fields, recordId, recordVersion } = hold.detail
    return F.withRecordRef({ ...row, material: fields.material.after }, recordId, recordVersion + 1)
  })
  const observed = observe(projected)
  assert.equal(observed.plan.suspended, true)
  assert.equal(observed.plan.holds.length, 1)
  assert.equal(observed.plan.holds[0].fingerprint, input.named.get(binding.deferredHoldIds[0]))
  assert.equal(recheckSelectedDefer(binding, { ...current, observed }).ok, false)
  const result = await reconcile(observed.plan.holds, observed.sourceContentDigest)
  assert.deepEqual(result.holds, { opened: 0, kept: 1, superseded: 2, open: 1 })
  assert.equal(result.settled, false)
  const remaining = await reread()
  assert.deepEqual(remaining.holds.map(h => h.id), binding.deferredHoldIds)
  assert.equal(remaining.state.lastComputationSuspended, true)
  assert.equal(remaining.state.settledAt, null)
  assert.deepEqual(db.rows(tables.changePlan), [])
  assert.equal(recheckSelectedDefer(binding, { ...current, ...remaining, observed }).ok, false)
  let io = 0
  const recordIo = async () => { io++ }
  for (const plan of [current.observed.plan, observed.plan]) {
    assert.throws(() => assertPullNotSuspended({ plan }, { result, suspended: true }), { status: 409 })
    await assert.rejects(applyStockPreparationPlan({
      plan, permission: 'write', target: { sheetId: scope.sheetId }, writeFenceRequired: true,
      recordsApi: { queryRecords: recordIo, createRecord: recordIo, patchRecord: recordIo },
    }), { details: { code: 'plan_suspended', field: 'plan.suspended' } })
  }
  assert.equal(io, 0)
})
