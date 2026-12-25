'use strict'

// Batch-refresh phase 0 step 1 — the small-lane APPLY under the project write guard.
//
//   T1  the single-use dry-run token is claimed ATOMICALLY (one `consume`, no get+delete), and a store
//       without `consume` is refused 501 rather than claimed non-atomically.
//   G   BYTE IDENTITY: the revision / source-content / archive digests, the dry-run evidence and the
//       response key set are the literals captured on a clean origin/main (4c78e75a0) before this change.
//   T2  the binding is three keys stored ALONGSIDE the token record — not in the response, not in the
//       evidence, not in any revision (generation 3 and generation 99 plan byte-identically).
//   T3  E03: token A (generation 1) after token B (generation 2) -> A is PLAN_SUPERSEDED with zero
//       writes, B applies.
//   T4  an unbound token (minted without the lock) is refused token_unbound.
//   T5  no guard -> 501, a guard for another scope -> 500; neither burns the token nor writes.
//   T6  E04 / E08: a preview while a write is in flight is refused and moves nothing; after a lapse
//       (>= TTL + GRACE) the preview supersedes and the stalled writer's in-flight write is REFUSED by
//       the host fence (nothing lands; LEASE_LOST, partial false). T6-takeover is Codex's P1-a repro:
//       B takes over and applies while A sits inside a create; A's create is refused, no duplicate key,
//       A reports LEASE_LOST and B succeeded. T6-final: a loss after the last write is LEASE_LOST, not
//       "succeeded" (the final re-assert).
//   T7  a lock store failure mid-run stops the writer: 503 with the partial counts.
//   T9  E02 / R-52: the scope is the SHEET. Another project on the same sheet is excluded (the race in
//       which two projects both pass the foreign-row guard of one empty sheet); the same project on
//       another sheet proceeds; one sheet under two tenant strings is ONE scope.
//
// Every value here is synthetic (support/stock-preparation-project-write-lock-kit.cjs).

const assert = require('node:assert/strict')
const path = require('node:path')

const {
  applyStockPreparationAction,
  dryRunStockPreparationAction,
  prepareStockPreparationMvpSnapshot,
  stockPreparationSourceContentDigest,
  __internals: tableActionInternals,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-table-actions.cjs'))
const {
  PROJECT_WRITE_ERROR_CODES,
  PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS,
  PROJECT_WRITE_LEASE_TTL_MS,
  PROJECT_WRITE_LOCK_TABLE,
  sheetWriteScopeKey,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-project-write-lock.cjs'))
const { withoutReadPhaseClock } = require('./support/dry-run-read-phase-clock.cjs')
const kit = require(path.join(__dirname, 'support', 'stock-preparation-project-write-lock-kit.cjs'))

const tests = []
const test = (name, fn) => tests.push([name, fn])

// Captured on a CLEAN origin/main (4c78e75a0, lib untouched) with the same synthetic fixture and the
// same calls, before any line of this change existed. Asserted as literals: a generation (or anything
// else of this change) leaking into a revision, a digest or the evidence turns these red.
// RECAPTURED, R-71 ⑦.4 PR-4: ONLY the three evidence hashes (`dryRunEvidenceHash`, `applyEvidenceHash`,
// `secondDryRunEvidenceHash`) — the evidence carries the template's field list, which gained `issueConfirmDate`
// and `projectSpecModel`. With the two `field(...)` lines removed on the PR-4 branch every literal reproduced;
// both revisions, the token subset, the source-content revision / digest, the archive revision and the written
// rows did not move.
const GOLDEN = Object.freeze({
  dryRunRevision: '3585797fa18bb8817ba3079f4936c61393f2b0d8a62ab87d34bd24430e32aa7d',
  dryRunEvidenceHash: '5b954e0b548c425a10f49e60553b602688fdc683016868c1aa54cceda04986a4',
  dryRunResponseKeys: ['action', 'boundedPreview', 'canApply', 'counts', 'dryRunToken', 'evidence', 'largeBom', 'plmReadPhase', 'revision', 'status'],
  tokenRecordKeys: ['actionId', 'conflictPolicyReview', 'createdAt', 'expiresAt', 'parametersHash', 'revision'],
  tokenComparedHash: 'a6670f18d015b7f0f7eb1bfbba63fe17b7bc012dc596f653efbb7949c1f3748b',
  applySourceContentRevision: '3cbd8b9d7ac44bb4e3098e68a0910acec01ab1101c5d69869535031acc5c8096',
  applySourceContentDigest: '0926db3aef05c123f3606f6a5a4d3385',
  applyEvidenceHash: '78a8e3f097bf1d335473c5de3a576b57c73b3e01e467208d1d0aec058a9bbe0a',
  secondDryRunRevision: '602bc968860dfe321b22af2bd4f5631fdb91f00e214413d4c4d04bcfa9acfd91',
  secondDryRunEvidenceHash: 'abc2434c92ac03e799f599d0cb44da7d23611067edddd0531efe10fc7f05adfe',
  archiveRevision: '602bc968860dfe321b22af2bd4f5631fdb91f00e214413d4c4d04bcfa9acfd91',
})

// One synthetic project on one sheet, driven the way the routes drive the lib: the dry-run through the
// generation binder, the apply inside the lease with the guard (kit.createLibWriteLockHarness).
function scenario({ harness, sheetId = kit.GOLDEN_SHEET_ID, projectNo = kit.GOLDEN_PROJECT_NO, records, storage, tenantId } = {}) {
  const action = kit.goldenAction({ target: { sheetId, objectId: 'stockPreparationMain' } })
  const parameters = { projectNo }
  const source = kit.createSourceAdapter(kit.goldenPlmData(projectNo))
  const rec = records || kit.createRecordsApi()
  const store = storage || kit.createConsumableStorage()
  const common = { action, parameters, sourceAdapter: source.adapter, recordsApi: rec.recordsApi, plannedAt: kit.GOLDEN_PLANNED_AT, runId: kit.GOLDEN_RUN_ID, ...(tenantId ? { tenantId } : {}) }
  return {
    action,
    parameters,
    source,
    records: rec,
    storage: store,
    scope: sheetWriteScopeKey(sheetId),
    dryRun: (extra = {}) => harness.wrapDryRun(dryRunStockPreparationAction)({ ...common, tokenStore: store, ...extra }),
    apply: (token, extra = {}) => harness.wrapApply(applyStockPreparationAction)({
      ...common, dryRunToken: token, permission: 'write', tokenStore: store, sandboxPolicy: kit.SANDBOX_POLICY, ...extra,
    }),
  }
}

function tokenRecordOf(storage) {
  const records = Array.from(storage.map.values())
  assert.equal(records.length, 1, 'exactly one token is stored')
  return records[0]
}

function expectCode(code, status) {
  return (error) => {
    assert.equal(error.code, code, `${error.code}: ${error.message}`)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  }
}

async function mintToken(storage, record = {}) {
  return tableActionInternals.createDryRunToken(storage, {
    actionId: 'swl-action',
    parametersHash: 'swl-parameters-hash',
    revision: 'swl-revision',
    conflictPolicyReview: null,
    ...record,
  })
}

// ── T1 ────────────────────────────────────────────────────────────────────────────────────────────
test('T1 eight concurrent claims of ONE token: exactly one gets the record, the other seven are TOKEN_INVALID', async () => {
  const storage = kit.createConsumableStorage()
  const token = await mintToken(storage)
  const expected = { actionId: 'swl-action', parametersHash: 'swl-parameters-hash' }
  const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () =>
    tableActionInternals.consumeDryRunToken(storage, token, expected)))
  const won = outcomes.filter((outcome) => outcome.status === 'fulfilled')
  const lost = outcomes.filter((outcome) => outcome.status === 'rejected')
  assert.equal(won.length, 1, 'exactly one claimant gets the token')
  assert.equal(won[0].value.revision, 'swl-revision')
  assert.equal(lost.length, 7)
  for (const outcome of lost) {
    assert.equal(outcome.reason.status, 409)
    assert.equal(outcome.reason.code, 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID')
  }
  assert.equal(storage.map.size, 0, 'the token is gone')
  // The claim is ONE operation: no get, no delete.
  const claimOps = storage.calls.filter(([op]) => op !== 'set').map(([op]) => op)
  assert.deepEqual(claimOps, Array(8).fill('consume'))
})

test('T1 a store without consume is refused 501 TABLE_ACTION_TOKEN_STORE_UNAVAILABLE and the token is left in place', async () => {
  const storage = kit.createConsumableStorage({ withConsume: false })
  const token = await mintToken(storage)
  await assert.rejects(
    () => tableActionInternals.consumeDryRunToken(storage, token, { actionId: 'swl-action', parametersHash: 'swl-parameters-hash' }),
    (error) => error.status === 501 && error.code === 'TABLE_ACTION_TOKEN_STORE_UNAVAILABLE',
  )
  assert.equal(storage.map.size, 1, 'nothing was claimed')
  assert.deepEqual(storage.calls.map(([op]) => op), ['set'], 'no get / delete fallback was attempted')
})

test('T1 the existing refusals keep their codes, and a refused token stays burned', async () => {
  const storage = kit.createConsumableStorage()
  await assert.rejects(
    () => tableActionInternals.consumeDryRunToken(storage, '  ', { actionId: 'a', parametersHash: 'h' }),
    (error) => error.status === 400 && error.code === 'TABLE_ACTION_DRY_RUN_TOKEN_REQUIRED',
  )
  const mismatched = await mintToken(storage)
  await assert.rejects(
    () => tableActionInternals.consumeDryRunToken(storage, mismatched, { actionId: 'swl-action', parametersHash: 'other' }),
    (error) => error.status === 409 && error.code === 'TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH',
  )
  await assert.rejects(
    () => tableActionInternals.consumeDryRunToken(storage, mismatched, { actionId: 'swl-action', parametersHash: 'swl-parameters-hash' }),
    (error) => error.status === 409 && error.code === 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID' && error.details.reason === undefined,
    'a mismatched claim burns the token (single-use semantics unchanged); a missing token does not claim nobody used it',
  )
  const expired = await mintToken(storage)
  const key = Array.from(storage.map.keys()).find((k) => k.endsWith(expired))
  storage.map.set(key, { ...storage.map.get(key), expiresAt: '2000-01-01T00:00:00.000Z' })
  await assert.rejects(
    () => tableActionInternals.consumeDryRunToken(storage, expired, { actionId: 'swl-action', parametersHash: 'swl-parameters-hash' }),
    (error) => error.status === 409 && error.code === 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID' && error.details.reason === 'expired',
    'an expired token that was still there was never used, and the page may say so',
  )
  assert.equal(storage.map.size, 0)
})

test('T1 a second copy of an apply that ran is told its token is gone, even when the rows it wrote now fail a check; a live token still meets that check and survives it', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const { dryRunToken: used } = await s.dryRun()
  assert.equal((await s.apply(used)).status, 'succeeded')
  const { dryRunToken: live } = await s.dryRun()
  // From here on every page of the sheet is full, so the bounded row check refuses.
  const page = Array(1000).fill(s.records.rows[0])
  let reads = 0
  const full = { recordsApi: { ...s.records.recordsApi, queryRecords: async () => { reads += 1; return page } } }
  await assert.rejects(() => s.apply(used, full), (error) => {
    assert.equal(error.code, 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID')
    assert.equal(error.status, 409)
    assert.equal(error.details.reason, undefined, 'it does not claim that nobody used the token')
    return true
  })
  assert.equal(reads, 0, 'answered before the sheet is read')
  await assert.rejects(() => s.apply(live, full), expectCode('TABLE_ACTION_EXISTING_ROWS_TOO_LARGE', 422))
  assert.equal((await s.apply(live)).status, 'succeeded', 'the refused check did not use up the live token')
})

// ── G: byte identity against the clean-tree literals ────────────────────────────────────────────────
test('G the revision, source-content, archive digests, evidence and response keys equal the clean-tree literals (through binder + guard)', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const dry = await s.dryRun()
  assert.equal(dry.revision, GOLDEN.dryRunRevision)
  assert.equal(kit.hashJsonForGolden(dry.evidence), GOLDEN.dryRunEvidenceHash)
  assert.deepEqual(Object.keys(dry).sort(), GOLDEN.dryRunResponseKeys, 'no new response key')
  const record = tokenRecordOf(s.storage)
  assert.deepEqual(Object.keys(record).sort(), [...GOLDEN.tokenRecordKeys, 'writeGeneration', 'writeGenerationToken', 'writeScope'].sort(), 'the record gains exactly the three binding keys')
  assert.equal(kit.hashJsonForGolden({ actionId: record.actionId, parametersHash: record.parametersHash, revision: record.revision, conflictPolicyReview: record.conflictPolicyReview }), GOLDEN.tokenComparedHash, 'the compared subset is unchanged')
  const applied = await s.apply(dry.dryRunToken)
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.dryRunRevision, GOLDEN.dryRunRevision)
  assert.equal(applied.sourceContentRevision, GOLDEN.applySourceContentRevision)
  assert.equal(stockPreparationSourceContentDigest(applied.sourceContentRevision), GOLDEN.applySourceContentDigest)
  assert.equal(kit.hashJsonForGolden(applied.evidence), GOLDEN.applyEvidenceHash)
  const second = await s.dryRun()
  assert.equal(second.revision, GOLDEN.secondDryRunRevision)
  assert.equal(kit.hashJsonForGolden(second.evidence), GOLDEN.secondDryRunEvidenceHash)
  const snapshot = await prepareStockPreparationMvpSnapshot({ action: s.action, parameters: s.parameters, sourceAdapter: s.source.adapter, recordsApi: s.records.recordsApi, plannedAt: kit.GOLDEN_PLANNED_AT, runId: kit.GOLDEN_RUN_ID })
  assert.equal(snapshot.archiveRevision, GOLDEN.archiveRevision)
})

// Batch-refresh step 4 PR-3a (plan-final §2.10 "Goldens ... green twice"): the SAME literals with the governance
// handle ABSENT — a direct lib caller plans exactly as before (dry-run, second dry-run, mvp-persist) — and the
// mvp-persist literal with the handle WIRED for this not-governed project too (G above drives dry-run and apply
// wired). A handle-absent APPLY can no longer write: the writer's tripwire (E-1 layer (b)) refuses it 501
// governance_absent with nothing written — no lane without the consult can write any project.
test('G2 (PR-3a) the clean-tree literals hold with the governance handle ABSENT (dry-run, second dry-run, mvp-persist) and WIRED for a not-governed project (mvp-persist); a handle-absent apply is refused 501 governance_absent before any write', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const absent = { refreshGovernance: undefined }
  const dry = await s.dryRun(absent)
  assert.equal(dry.revision, GOLDEN.dryRunRevision)
  assert.equal(kit.hashJsonForGolden(dry.evidence), GOLDEN.dryRunEvidenceHash)
  assert.deepEqual(Object.keys(dry).sort(), GOLDEN.dryRunResponseKeys, 'no new response key')
  const record = tokenRecordOf(s.storage)
  assert.deepEqual(Object.keys(record).sort(), [...GOLDEN.tokenRecordKeys, 'writeGeneration', 'writeGenerationToken', 'writeScope'].sort())
  assert.equal(kit.hashJsonForGolden({ actionId: record.actionId, parametersHash: record.parametersHash, revision: record.revision, conflictPolicyReview: record.conflictPolicyReview }), GOLDEN.tokenComparedHash)
  await assert.rejects(() => s.apply(dry.dryRunToken, absent), (error) => {
    assert.equal(error.status, 501)
    assert.equal(error.code, 'STOCK_PREP_REFRESH_GOVERNANCE_UNCONSULTED')
    assert.equal(error.details.reason, 'governance_absent')
    return true
  })
  assert.equal(s.records.calls.filter(([op]) => op === 'createRecord' || op === 'patchRecord').length, 0, 'nothing written')
  // The literals of the second preview need the golden apply's rows: write them through the wired apply.
  const wiredHarness = kit.createLibWriteLockHarness()
  const wired = scenario({ harness: wiredHarness })
  const first = await wired.dryRun()
  assert.equal((await wired.apply(first.dryRunToken)).status, 'succeeded')
  const second = await wired.dryRun(absent)
  assert.equal(second.revision, GOLDEN.secondDryRunRevision)
  assert.equal(kit.hashJsonForGolden(second.evidence), GOLDEN.secondDryRunEvidenceHash)
  const snapshotWired = await prepareStockPreparationMvpSnapshot({
    action: wired.action, parameters: wired.parameters, sourceAdapter: wired.source.adapter, recordsApi: wired.records.recordsApi,
    plannedAt: kit.GOLDEN_PLANNED_AT, runId: kit.GOLDEN_RUN_ID, refreshGovernance: wiredHarness.refresh().handleFor('tenant_rgw_default'),
  })
  assert.equal(snapshotWired.archiveRevision, GOLDEN.archiveRevision)
})

// ── T2 ────────────────────────────────────────────────────────────────────────────────────────────
test('T2 the binding is stored alongside the token only: generation 3 and generation 99 plan byte-identically', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  for (let i = 0; i < 2; i += 1) await harness.lock.bumpGeneration(s.scope, { reason: 'small_preview' })
  const at3 = await s.dryRun()
  const record3 = tokenRecordOf(s.storage)
  assert.equal(record3.writeGeneration, 3)
  assert.equal(record3.writeScope, s.scope)
  assert.equal(typeof record3.writeGenerationToken, 'string')
  s.storage.map.clear()
  for (let i = 0; i < 95; i += 1) await harness.lock.bumpGeneration(s.scope, { reason: 'small_preview' })
  const at99 = await s.dryRun()
  assert.equal(tokenRecordOf(s.storage).writeGeneration, 99)
  const comparable = (dry) => { const { dryRunToken, ...rest } = withoutReadPhaseClock(dry); assert.equal(typeof dryRunToken, 'string'); return rest }
  assert.deepEqual(comparable(at99), comparable(at3), 'response (token aside) and evidence are deep-equal')
  assert.equal(at99.revision, GOLDEN.dryRunRevision)
  const text = JSON.stringify(at99)
  for (const key of ['writeScope', 'writeGeneration', 'writeGenerationToken', record3.writeGenerationToken, s.scope]) {
    assert.equal(text.includes(key), false, `the response never carries ${key}`)
  }
})

// ── T3 ────────────────────────────────────────────────────────────────────────────────────────────
test('T3 (E03) token A planned at generation 1, token B at generation 2: A is PLAN_SUPERSEDED before any read or write, B applies', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const a = await s.dryRun()
  const b = await s.dryRun()
  const readsBefore = s.source.calls.length
  await assert.rejects(() => s.apply(a.dryRunToken), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
    assert.equal(error.status, 409)
    assert.equal(error.details.reason, 'newer_plan')
    assert.equal(error.details.tokenGeneration, 1)
    assert.equal(error.details.currentGeneration, 2)
    return true
  })
  assert.equal(s.records.writes().length, 0, 'zero writes')
  assert.equal(s.source.calls.length, readsBefore, 'zero source reads: refused before the re-plan')
  await assert.rejects(() => s.apply(a.dryRunToken), expectCode('TABLE_ACTION_DRY_RUN_TOKEN_INVALID', 409), 'the superseded token stays burned')
  const applied = await s.apply(b.dryRunToken)
  assert.equal(applied.status, 'succeeded')
  assert.equal(applied.apply.counts.created, 2)
})

// ── T4 ────────────────────────────────────────────────────────────────────────────────────────────
test('T4 an unbound token (minted without the lock service) is refused token_unbound, zero writes', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const dry = await s.dryRun({ projectWriteGenerationBinder: undefined })
  assert.equal(Object.prototype.hasOwnProperty.call(tokenRecordOf(s.storage), 'writeScope'), false, 'calibration: unbound')
  await assert.rejects(() => s.apply(dry.dryRunToken), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED)
    assert.equal(error.details.reason, 'token_unbound')
    return true
  })
  assert.equal(s.records.writes().length, 0)
})

// ── T5 ────────────────────────────────────────────────────────────────────────────────────────────
test('T5 no guard -> 501, a guard for another scope -> 500; the token is NOT consumed and nothing is read or written', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const dry = await s.dryRun()
  const reads = s.source.calls.length
  await assert.rejects(() => s.apply(dry.dryRunToken, { projectWriteGuard: undefined }), expectCode(PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 501))
  const otherScope = sheetWriteScopeKey('sheet_swl_other_t5')
  await harness.lock.withProjectWriteLease(otherScope, { purpose: 'small_apply' }, async (wrongGuard) => {
    await assert.rejects(() => s.apply(dry.dryRunToken, { projectWriteGuard: wrongGuard }), expectCode(PROJECT_WRITE_ERROR_CODES.GUARD_SCOPE_MISMATCH, 500))
  })
  assert.equal(s.storage.map.size, 1, 'the token is still there')
  assert.equal(s.records.writes().length, 0)
  assert.equal(s.source.calls.length, reads)
  const applied = await s.apply(dry.dryRunToken)
  assert.equal(applied.status, 'succeeded', 'and still applies once the guard is right')
})

// Codex review P1-a: a records host that does not declare fenced writes is refused (501) BEFORE the token is
// claimed — the run never sends a fence a host would silently ignore, and the operator keeps the token.
test('T5b a records host without fence support -> 501 host_fence_unsupported; the token is NOT consumed and nothing is written', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const dry = await s.dryRun()
  const plain = kit.createRecordsApi({ hostFence: false })
  assert.equal(plain.recordsApi.supportsWriteFence, undefined, 'calibration: this host declares nothing')
  await harness.lock.withProjectWriteLease(s.scope, { purpose: 'small_apply' }, async (guard) => {
    await assert.rejects(() => s.apply(dry.dryRunToken, { projectWriteGuard: guard, recordsApi: plain.recordsApi }), (error) => {
      assert.equal(error.status, 501)
      assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE)
      assert.equal(error.details.reason, 'host_fence_unsupported')
      return true
    })
  })
  assert.equal(s.storage.map.size, 1, 'the token is still there')
  assert.equal(plain.writes().length, 0)
  const applied = await s.apply(dry.dryRunToken)
  assert.equal(applied.status, 'succeeded', 'and still applies on a host that honours the fence')
})

// ── T6 ────────────────────────────────────────────────────────────────────────────────────────────
test('T6 (E04) a preview while A is mid-write is refused (no token, generation unchanged); after A releases it supersedes', async () => {
  const harness = kit.createLibWriteLockHarness()
  const gate = kit.deferred()
  const entered = kit.deferred()
  const records = kit.createRecordsApi({ beforeWrite: async () => { entered.resolve(); await gate.promise } })
  const a = scenario({ harness, records })
  const tokenA = (await a.dryRun()).dryRunToken
  const running = a.apply(tokenA)
  await entered.promise
  const b = scenario({ harness, records })
  const before = await harness.lock.readState(a.scope)
  await assert.rejects(() => b.dryRun(), expectCode(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409))
  assert.equal(b.storage.map.size, 0, 'no token minted')
  assert.equal((await harness.lock.readState(a.scope)).generation, before.generation, 'generation unchanged')
  gate.resolve()
  const applied = await running
  assert.equal(applied.status, 'succeeded')
  const retry = await b.dryRun()
  assert.equal(typeof retry.dryRunToken, 'string')
  assert.equal((await harness.lock.readState(a.scope)).generation, before.generation + 1)
})

test('T6-lapse (E08) A stalls past TTL + GRACE after its first fence: B supersedes; the host fence refuses A\'s in-flight write (nothing lands)', async () => {
  const clock = kit.createClock()
  const harness = kit.createLibWriteLockHarness({ clock })
  const gate = kit.deferred()
  const entered = kit.deferred()
  let held = false
  const records = kit.createRecordsApi({
    beforeWrite: async (op) => {
      if (op === 'createRecord' && !held) { held = true; entered.resolve(); await gate.promise }
    },
  })
  const a = scenario({ harness, records })
  const tokenA = (await a.dryRun()).dryRunToken
  const running = a.apply(tokenA)
  await entered.promise // A passed its first fence and is inside host write #1
  clock.advance(PROJECT_WRITE_LEASE_TTL_MS + PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS)
  const b = scenario({ harness, records: kit.createRecordsApi() })
  const preview = await b.dryRun()
  assert.equal(typeof preview.dryRunToken, 'string', 'B cleared the abandoned lease and bumped')
  const row = harness.db.rows(PROJECT_WRITE_LOCK_TABLE)[0]
  assert.equal(row.last_interrupted_purpose, 'small_apply')
  gate.resolve()
  await assert.rejects(() => running, (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
    assert.equal(error.status, 409)
    assert.equal(error.details.partial, false, 'the host refused the write inside its transaction: nothing landed')
    assert.equal(error.details.written, 0)
    assert.equal(error.details.attemptedWrites, 0)
    assert.equal(error.details.counts.created, 0)
    assert.equal(error.details.abortedAtDecisionIndex, 0)
    return true
  })
  assert.equal(records.writes().length, 1, 'A reached the host exactly once')
  assert.equal(records.rows.length, 0, 'and the host wrote nothing for it')
  assert.equal(records.fences.length, 1, 'that one write carried the host fence')
})

// Codex review P1-a, end to end in the lib: A is held INSIDE its second create (past its pre-write CAS);
// the lease lapses; B previews (clears A's lease, bumps) and applies the same plan to completion; then A's
// held create resumes. The host fence refuses it, so there is no duplicate idempotency key, A reports
// LEASE_LOST with its partial counts (1 row landed) and B succeeded.
test('T6-takeover (Codex P1-a) A held inside a create, B takes over and applies: A\'s create is refused, no duplicate key, A LEASE_LOST, B succeeded', async () => {
  const clock = kit.createClock()
  const harness = kit.createLibWriteLockHarness({ clock })
  const blocked = kit.deferred()
  const release = kit.deferred()
  let calls = 0
  const records = kit.createRecordsApi({
    beforeWrite: async () => {
      calls += 1
      if (calls === 2) { blocked.resolve(); await release.promise }
    },
  })
  const a = scenario({ harness, records })
  const b = scenario({ harness, records })
  const tokenA = (await a.dryRun()).dryRunToken
  const runningA = a.apply(tokenA)
  const settledA = runningA.then(() => null, (error) => error)
  await blocked.promise
  assert.equal(records.rows.length, 1, 'calibration: A landed its first row and sits inside its second create')
  clock.advance(PROJECT_WRITE_LEASE_TTL_MS + PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS)
  const tokenB = (await b.dryRun()).dryRunToken
  const resultB = await b.apply(tokenB)
  assert.equal(resultB.status, 'succeeded', 'B succeeded')
  const rowsAfterB = records.rows.length
  release.resolve()
  const errorA = await settledA
  assert.ok(errorA, 'A must not report success')
  assert.equal(errorA.code, PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
  assert.equal(errorA.status, 409)
  assert.equal(errorA.details.partial, true, 'A landed one row before the takeover')
  assert.equal(errorA.details.written, 1)
  assert.equal(errorA.details.abortedAtDecisionIndex, 1, 'A stopped AT the refused create')
  assert.equal(records.rows.length, rowsAfterB, 'A\'s held create wrote nothing')
  const keys = records.rows.map((row) => row.data.idempotencyKey)
  assert.equal(keys.length, new Set(keys).size, 'no duplicate idempotency key')
})

test('T6-final a lease lost AFTER the last write is LEASE_LOST with the partial counts, never "succeeded" (final re-assert)', async () => {
  const clock = kit.createClock()
  const harness = kit.createLibWriteLockHarness({ clock })
  const records = kit.createRecordsApi()
  const s = scenario({ harness, records })
  const token = (await s.dryRun()).dryRunToken
  const plannedWrites = 2
  // After the plan's LAST write has committed, the lease lapses and another plan bumps: nothing is left
  // for the pre-write CAS or the host fence to see; only the final re-assert can.
  const originalCreate = records.recordsApi.createRecord
  let seen = 0
  records.recordsApi.createRecord = async (input) => {
    const out = await originalCreate(input)
    seen += 1
    if (seen === plannedWrites) {
      clock.advance(PROJECT_WRITE_LEASE_TTL_MS + PROJECT_WRITE_LEASE_TAKEOVER_GRACE_MS)
      await harness.lock.bumpGeneration(s.scope, { reason: 'small_preview' })
    }
    return out
  }
  await assert.rejects(() => s.apply(token), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.LEASE_LOST)
    assert.equal(error.status, 409)
    assert.equal(error.details.partial, true)
    assert.equal(error.details.written, plannedWrites, 'every write landed and is reported')
    assert.equal(error.details.abortedAtDecisionIndex, plannedWrites, 'the stop sits after the last decision (the golden plan is two adds)')
    return true
  })
  assert.equal(records.rows.length, plannedWrites)
})

test('T6-bump-first a preview committed before A acquires: A is PLAN_SUPERSEDED before any source read or write; the token is burned', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const tokenA = (await s.dryRun()).dryRunToken
  await harness.lock.bumpGeneration(s.scope, { reason: 'small_preview' })
  const reads = s.source.calls.length
  await assert.rejects(() => s.apply(tokenA), expectCode(PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED, 409))
  assert.equal(s.source.calls.length, reads)
  assert.equal(s.records.writes().length, 0)
  assert.equal(s.storage.map.size, 0, 'burned')
})

// ── T7 ────────────────────────────────────────────────────────────────────────────────────────────
test('T7 the lock store fails mid-run: the writer stops, 503 STORE_FAILED with the partial counts', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const token = (await s.dryRun()).dryRunToken
  let holderCas = 0
  harness.db.faults.updateRow = (args) => {
    if (args.set && Object.prototype.hasOwnProperty.call(args.set, 'lease_seq') && !Object.prototype.hasOwnProperty.call(args.set, 'lease_id')) {
      holderCas += 1
      if (holderCas === 2) return Object.assign(new Error('connection lost'), { code: '08006' })
    }
    return null
  }
  await assert.rejects(() => s.apply(token), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
    assert.equal(error.status, 503)
    assert.equal(error.details.partial, true)
    assert.equal(error.details.written, 1)
    assert.equal(error.details.abortedAtDecisionIndex, 1)
    return true
  })
  assert.equal(s.records.writes().length, 1)
})

test('T7b (review round 2) a host write that RAISED after committing counts as attempted: decision 0 fails post-commit, decision 1 is fenced -> partial true, written 0', async () => {
  const harness = kit.createLibWriteLockHarness()
  const records = kit.createRecordsApi()
  const create = records.recordsApi.createRecord
  let creates = 0
  records.recordsApi.createRecord = async (input) => {
    creates += 1
    const landed = await create(input)
    if (creates === 1) throw Object.assign(new Error('connection reset after commit'), { code: 'ECONNRESET' })
    return landed
  }
  const s = scenario({ harness, records })
  const token = (await s.dryRun()).dryRunToken
  let holderCas = 0
  harness.db.faults.updateRow = (args) => {
    if (args.set && Object.prototype.hasOwnProperty.call(args.set, 'lease_seq') && !Object.prototype.hasOwnProperty.call(args.set, 'lease_id')) {
      holderCas += 1
      if (holderCas === 2) return Object.assign(new Error('connection lost'), { code: '08006' })
    }
    return null
  }
  await assert.rejects(() => s.apply(token), (error) => {
    assert.equal(error.code, PROJECT_WRITE_ERROR_CODES.STORE_FAILED)
    assert.equal(error.details.written, 0, 'no write was CONFIRMED')
    assert.equal(error.details.attemptedWrites, 1, 'one host write was attempted')
    assert.equal(error.details.partial, true, 'rows may have landed')
    assert.equal(error.details.abortedAtDecisionIndex, 1)
    return true
  })
  assert.equal(records.rows.length, 1, 'calibration: the "failed" write is in fact on the sheet')
})

test('T7c (review round 2) refusals before any host write report partial: false positively (binding check, pre-write store failure)', async () => {
  const harness = kit.createLibWriteLockHarness()
  const s = scenario({ harness })
  const stale = (await s.dryRun()).dryRunToken
  await s.dryRun()
  await assert.rejects(() => s.apply(stale), (error) => error.code === PROJECT_WRITE_ERROR_CODES.PLAN_SUPERSEDED && error.details.partial === false)
  // Batch-refresh step 4 PR-3a: the governance consult now reads the lock row FIRST (before any source read),
  // so a lock store that is down refuses there — 503 STOCK_PREP_REFRESH_STORE_FAILED naming the lock, partial
  // false; a caller without the governance handle reaches the binder's own refusal as before.
  harness.db.faults.selectOne = new Error('down')
  await assert.rejects(() => s.dryRun(), (error) => error.code === 'STOCK_PREP_REFRESH_STORE_FAILED' && error.details.store === 'lock' && error.details.partial === false)
  harness.db.faults.selectOne = new Error('down')
  await assert.rejects(() => s.dryRun({ refreshGovernance: undefined }), (error) => error.code === PROJECT_WRITE_ERROR_CODES.STORE_FAILED && error.details.partial === false)
})

// ── T9 ────────────────────────────────────────────────────────────────────────────────────────────
test('T9 (E02, R-52) the scope is the sheet: another project on the same sheet is excluded; the same project on another sheet proceeds; two tenant strings are one scope', async () => {
  const harness = kit.createLibWriteLockHarness()
  const gate = kit.deferred()
  const entered = kit.deferred()
  const recordsA = kit.createRecordsApi({ beforeWrite: async () => { entered.resolve(); await gate.promise } })
  const a = scenario({ harness, records: recordsA, tenantId: 'tenant-swl-a' })
  const running = a.apply((await a.dryRun()).dryRunToken)
  await entered.promise
  const otherProject = scenario({ harness, projectNo: 'SYN-SWL-0004' })
  await assert.rejects(() => otherProject.dryRun(), expectCode(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409), 'another project on the SAME sheet is the same scope')
  assert.equal(otherProject.storage.map.size, 0, 'no token for it')
  const otherSheet = scenario({ harness, sheetId: 'sheet_swl_golden_b' })
  assert.equal((await otherSheet.apply((await otherSheet.dryRun()).dryRunToken)).status, 'succeeded', 'same project, another sheet: independent')
  const otherTenant = scenario({ harness, tenantId: 'tenant-swl-b' })
  await assert.rejects(() => otherTenant.dryRun(), expectCode(PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED, 409), 'same sheet under another tenant string is the SAME scope')
  gate.resolve()
  assert.equal((await running).status, 'succeeded')
})

test('T9b (R-52) two projects planned on one EMPTY sheet: only the newest plan can write, so the sheet never ends with both', async () => {
  const harness = kit.createLibWriteLockHarness()
  const records = kit.createRecordsApi()
  const p1 = scenario({ harness, records, projectNo: 'SYN-SWL-0006' })
  const p2 = scenario({ harness, records, projectNo: 'SYN-SWL-0007' })
  const t1 = (await p1.dryRun()).dryRunToken
  const t2 = (await p2.dryRun()).dryRunToken
  const [r1, r2] = await Promise.allSettled([p1.apply(t1), p2.apply(t2)])
  assert.equal(r1.status, 'rejected', 'the older plan (project 1) never writes')
  assert.ok(['STOCK_PREP_PROJECT_PLAN_SUPERSEDED', 'STOCK_PREP_PROJECT_WRITE_LOCKED'].includes(r1.reason.code), r1.reason.code)
  if (r2.status === 'rejected') {
    // The stale apply held the sheet for a moment; the newest plan was refused BUSY and kept its token (I4).
    assert.equal(r2.reason.code, 'STOCK_PREP_PROJECT_WRITE_LOCKED')
    assert.equal((await p2.apply(t2)).status, 'succeeded', 'the busy apply of the newest plan succeeds on retry')
  }
  const projects = new Set(records.rows.map((row) => row.data.projectNo))
  assert.equal(projects.size, 1, 'one project on the sheet')
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-project-write-guard-apply.test.cjs', tests, { passLine: '✓ stock-preparation-project-write-guard-apply' })
