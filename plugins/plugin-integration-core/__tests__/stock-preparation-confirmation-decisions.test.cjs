'use strict'

// B-stage confirmation-decision LEDGER tests (conflict class: exactly
// duplicate_expanded_key; O1' semantics: full frozen action vocabulary + Q2-A
// value entry), structured on the HG v1.2 §15.2 acceptance matrix. Guards,
// each RED-witnessed by mutation (see the landing commit/PR bodies for the
// mutation tables):
//   A-01 same-fingerprint reconcile replay is idempotent (no row growth)
//   A-02 fingerprint change supersedes the live row; the OLD confirmation does
//        NOT clear the NEW conflict
//   A-03 out-of-scope conflict classes / unknown actions are refused with
//        fixed codes; canonical/external writes stay at ZERO; the
//        unimplemented-action refusal stays armed for future vocabulary tokens
//   A-04 two INDEPENDENT reconcilers (separate module instances over one
//        shared substrate) end with exactly ONE active decision row; the loser
//        gets the fixed conflict code and has written nothing
//   G1   the ledger holds NO canonical-sheet write capability (structural + runtime)
//   G3   a stale confirmation (different source revision) never downgrades a hold
//   G4   only a CONFIRMED keep_multiple_rows decision RESOLVES; accept_current
//        maps to the NAMED non-resolving source_correction_required policy and
//        manual_hold to the non-resolving hold policy — neither ever releases
//   G7   an unregistered / malformed / stale confirm is refused
//   G8   the queue endpoint emits NO source cell values (seeded-marker negative control)
//   M77  migration 077 defines the DB-level lease uniqueness the module leans on
//   W4a  A→B→A fingerprint RETURN reopens the superseded row (human decision
//        cleared — resolutionAction, notes AND entered values — stale
//        intermediate pending superseded in the same run) — no permanent wedge
//   W4b  a conflict that vanished from the plan is closed by the orphan sweep
//        (pending only; confirmed orphans stay untouched)
//   W4c  lease renew is CAS-guarded; an overtaken holder ABORTS mid-run with
//        CONFIRMATION_DECISION_RECONCILE_LEASE_LOST and no duplicate active
//        rows result
//   V1   value entry (Q2-A): validated into the ledger's own human band with
//        values-free refusals; the wall stays — the readback consumes decision
//        tokens only, and the ONE content-bearing surface is the dedicated
//        per-decision operator read (readConfirmationDecisionValueEntry)
//   V2   value LEAK canary: a marker seeded through confirm-time value entry
//        appears in NO reconcile/confirm/list/readback response and NO thrown
//        error payload (negative control: it IS in the raw rows)
//   S1   accept_current end to end: confirmed accept_current holds the group
//        under the NAMED source_correction_required reason — dry-run stays
//        manual_confirm_required, zero canonical writes
//   S2   manual_hold end to end: confirmed manual_hold parks the group (held,
//        never released by the readback), the queue projection distinguishes
//        human-parked (confirmed x manual_hold, parkedCount) from pending, and
//        a fingerprint change supersedes the parked row exactly like any other

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const MODULE_PATH = path.join(__dirname, '..', 'lib', 'stock-preparation-confirmation-decisions.cjs')
const MIGRATION_077_PATH = path.join(__dirname, '..', '..', '..', 'packages', 'core-backend', 'migrations', '077_create_integration_stock_prep_confirmation_reconcile_lease.sql')
const {
  OBJECT_ID,
  FIRST_CUT_CONFLICT_TYPE,
  STATUSES,
  RESOLUTION_ACTIONS,
  IMPLEMENTED_RESOLUTION_ACTIONS,
  READBACK_POLICY_BY_RESOLUTION_ACTION,
  RECONCILE_LEASE_TABLE,
  StockPreparationConfirmationDecisionError,
  createConfirmationDecisionReconcileLease,
  inspectConfirmationDecisionTarget,
  ensureConfirmationDecisionTarget,
  deriveDecisionCandidates,
  reconcileConfirmationDecisions,
  listConfirmationDecisions,
  confirmConfirmationDecision,
  readConfirmationDecisionValueEntry,
  readConfirmationDecisionProjectNo,
  loadConfirmedDuplicatePolicyReview,
  __internals: ledgerInternals,
} = require(MODULE_PATH)
const {
  makeFakeProvisioning,
  makeStrictRecordsApi,
  physicalRow,
  logicalData,
} = require(path.join(__dirname, 'fixtures', 'stock-preparation-multitable-fakes.cjs'))
const {
  PLM_STOCK_PREPARATION_ACTION_ID,
  dryRunStockPreparationAction,
  prepareStockPreparationConfirmationDecisions,
  normalizeStockPreparationActionConfig,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-table-actions.cjs'))
const {
  ANONYMOUS_HOLD_IDENTITY_PREFIX,
  planStockPreparationConflicts,
  __internals: plannerInternals,
} = require(path.join(__dirname, '..', 'lib', 'stock-preparation-conflict-planner.cjs'))

const STAGING = 'tenant-a:integration-core'
const LEDGER_SHEET = 'sheet_confirmation_decisions'
// Marker that must NEVER cross the values-free queue surface. It is seeded into
// value-bearing ledger cells below and asserted absent from every response.
const LEAK_MARKER = 'VALUES-LEAK-CANARY-9c1'
const ACTIVE_STATUSES = [STATUSES.PENDING, STATUSES.CONFIRMED]

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

// A fake of the SCOPED SQL helper with genuine single-statement atomicity: each
// method is synchronous inside (no awaits), exactly like one SQL statement, and
// insertOne enforces the PRIMARY KEY on scope_key the way Postgres does. This
// is the shared "database" both independent reconcilers in A-04 talk to.
function makeFakeLeaseDb() {
  const rows = new Map()
  function assertLeaseTable(table) {
    assert.equal(table, RECONCILE_LEASE_TABLE, `lease store must only touch ${RECONCILE_LEASE_TABLE}, saw ${table}`)
  }
  return {
    rows,
    async insertOne(table, row) {
      assertLeaseTable(table)
      if (rows.has(row.scope_key)) {
        const error = new Error(`duplicate key value violates unique constraint "${table}_pkey"`)
        error.code = '23505'
        throw error
      }
      rows.set(row.scope_key, { ...row })
      return [{ ...row }]
    },
    async selectOne(table, where) {
      assertLeaseTable(table)
      const row = rows.get(where.scope_key)
      return row ? { ...row } : null
    },
    async updateRow(table, set, where) {
      assertLeaseTable(table)
      const row = rows.get(where.scope_key)
      if (!row || row.lease_id !== where.lease_id) return []
      Object.assign(row, set)
      return [{ ...row }]
    },
    async deleteRows(table, where) {
      assertLeaseTable(table)
      const row = rows.get(where.scope_key)
      if (!row || row.lease_id !== where.lease_id) return []
      rows.delete(where.scope_key)
      return [{ ...row }]
    },
  }
}

function ledgerEnv({ rows = [], leaseDb } = {}) {
  const provisioning = makeFakeProvisioning({
    stagingProjectId: STAGING,
    sheetIdByObjectId: { [OBJECT_ID]: LEDGER_SHEET },
  })
  const records = makeStrictRecordsApi({
    stagingProjectId: STAGING,
    objectIdBySheetId: { [LEDGER_SHEET]: OBJECT_ID },
    rowsBySheet: { [LEDGER_SHEET]: rows },
  })
  const lease = createConfirmationDecisionReconcileLease({ db: leaseDb || makeFakeLeaseDb() })
  return { provisioning, records, lease }
}

function seedLedgerRow(logical, id) {
  const row = physicalRow(STAGING, OBJECT_ID, logical, id)
  row.sheetId = LEDGER_SHEET
  return row
}

function ledgerRows(records) {
  return records.rows(LEDGER_SHEET).map((row) => ({ id: row.id, data: logicalData(STAGING, OBJECT_ID, row.data) }))
}

function duplicateHold(key, details = { count: 2 }) {
  return {
    decision: 'manual_confirm',
    idempotencyKey: key,
    conflictSummary: { type: FIRST_CUT_CONFLICT_TYPE, ...details },
    changedFields: [],
    source: 'expanded_rows',
  }
}

function planOf(decisions) {
  return { decisions }
}

function scopedCall(env, extra = {}) {
  return {
    recordsApi: env.records,
    provisioning: env.provisioning,
    targetProjectId: STAGING,
    permission: 'admin',
    reconcileLease: env.lease,
    ...extra,
  }
}

async function rejectsWithCode(promiseFactory, code, message) {
  await assert.rejects(promiseFactory, (error) => {
    assert.ok(
      error instanceof StockPreparationConfirmationDecisionError,
      `${message}: expected StockPreparationConfirmationDecisionError, got ${error && error.name}: ${error && error.message}`,
    )
    assert.equal(error.code, code, `${message}: expected ${code}, got ${error.code}`)
    return true
  })
}

// ── G1: no canonical-sheet write capability ─────────────────────────────────

async function testLedgerHoldsNoCanonicalWriteCapability() {
  const src = fs.readFileSync(MODULE_PATH, 'utf8')

  // Structural half. The canonical stock-preparation object must be unnameable
  // from this module: no canonical identifier, no main-table template import,
  // no apply-writer import — in code OR comments.
  assert.equal(src.includes('plm_stock_preparation_main'), false, 'module must not name the canonical objectId')
  assert.equal(src.includes('STOCK_PREPARATION_MAIN_TABLE_TEMPLATE'), false, 'module must not import the canonical template')
  assert.equal(src.includes('apply-writer'), false, 'module must not reach the apply writer')

  // Every objectId this module ever passes anywhere is the ledger's own.
  const objectIdUses = [...src.matchAll(/objectId:\s*([A-Za-z0-9_.'"`]+)/g)].map((match) => match[1])
  assert.ok(objectIdUses.length >= 3, `expected several objectId uses, saw ${objectIdUses.length}`)
  for (const use of objectIdUses) {
    assert.equal(use, 'OBJECT_ID', `every objectId use must be the ledger's own constant, saw: ${use}`)
  }
  // ... and the scoped records API is built with that pinned target.
  assert.ok(
    /createTargetScopedRecordsApi\(recordsApi, \{ sheetId, objectId: OBJECT_ID \}/.test(src),
    'the one records-API constructor must pin the ledger target',
  )

  // Runtime half: the scoped API the ledger builds refuses to leave its sheet.
  const env = ledgerEnv()
  const scoped = await ledgerInternals.resolveScopedLedger(env.records, env.provisioning, STAGING, ['queryRecords', 'createRecord', 'patchRecord'])
  await assert.rejects(
    () => scoped.createRecord({ sheetId: 'sheet_stock', data: { decisionId: 'x' } }),
    /leave configured target sheet/,
    'a write naming another sheet must be refused',
  )
  await assert.rejects(
    () => scoped.queryRecords({ sheetId: 'sheet_stock', filters: {} }),
    /leave configured target sheet/,
    'a read naming another sheet must be refused',
  )
}

// ── M77: the DB-level lease the module leans on is real ─────────────────────

async function testMigration077DefinesTheDbLevelLease() {
  const sql = fs.readFileSync(MIGRATION_077_PATH, 'utf8')
  assert.ok(
    sql.includes(`CREATE TABLE IF NOT EXISTS ${RECONCILE_LEASE_TABLE}`),
    'migration 077 must create the lease table the module names',
  )
  const block = sql.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${RECONCILE_LEASE_TABLE} \\(([\\s\\S]*?)\\n\\);`, 'm'))
  assert.ok(block, 'lease table block must parse')
  // THE concurrency guarantee: scope_key is the PRIMARY KEY (DB-level unique),
  // and the CAS/steal columns exist non-null.
  assert.match(block[1], /scope_key TEXT PRIMARY KEY/, 'scope_key must be the PRIMARY KEY — this IS the DB-level uniqueness')
  assert.match(block[1], /lease_id TEXT NOT NULL/, 'lease_id (the CAS guard) must exist')
  assert.match(block[1], /expires_at TIMESTAMPTZ NOT NULL/, 'expires_at (the steal bound) must exist')
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i, 'forward migration must not drop tables')
  // The status vocabulary freeze (HG v1.2): no exposed cancellation anywhere on
  // the public module surface until its slice lands completely.
  assert.equal(Object.prototype.hasOwnProperty.call(STATUSES, 'CANCELLED'), false, 'cancelled must not be exposed in the public status vocabulary')
  assert.deepEqual(Object.values(STATUSES).sort(), ['confirmed', 'pending', 'superseded'])
}

// ── provisioning surfaces ───────────────────────────────────────────────────

async function testInspectAndEnsureProvisionTheLedgerObject() {
  const registry = new Map()
  const fake = makeFakeProvisioning({ stagingProjectId: STAGING, sheetIdByObjectId: {} })
  const provisioning = {
    async findObjectSheet({ projectId, objectId }) {
      if (projectId !== STAGING) return null
      return registry.has(objectId) ? { id: registry.get(objectId) } : null
    },
    resolveFieldIds: fake.resolveFieldIds,
    async ensureObject({ projectId, descriptor }) {
      assert.equal(projectId, STAGING)
      assert.equal(descriptor.id, OBJECT_ID)
      const ownerships = descriptor.fields.map((field) => field.property.stockPreparationConfirmationDecision.ownership)
      assert.ok(ownerships.includes('plm_system') && ownerships.includes('human_preserved'))
      registry.set(descriptor.id, LEDGER_SHEET)
    },
  }
  const context = { api: { multitable: { provisioning } } }

  const missing = await inspectConfirmationDecisionTarget({ context, projectId: STAGING, permission: 'admin' })
  assert.equal(missing.ready, false)
  assert.equal(missing.mode, 'confirmation_decision_missing')

  const created = await ensureConfirmationDecisionTarget({ context, projectId: STAGING, permission: 'admin' })
  assert.equal(created.created, true)
  assert.equal(created.mode, 'confirmation_decision_created')

  const again = await ensureConfirmationDecisionTarget({ context, projectId: STAGING, permission: 'admin' })
  assert.equal(again.created, false)
  assert.equal(again.mode, 'confirmation_decision_existing')

  await assert.rejects(
    () => ensureConfirmationDecisionTarget({ context, projectId: STAGING, permission: 'read' }),
    /admin permission/,
    'ensure is admin-gated',
  )
}

// ── A-01: same-fingerprint reconcile replay is idempotent ───────────────────

async function testA01SameFingerprintReconcileReplayIsIdempotent() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  const call = () => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
  }))

  const first = await call()
  assert.equal(first.counts.created, 1)
  assert.equal(first.counts.pending, 1)
  assert.equal(first.evidence.concurrencyModel, 'db_backed_reconcile_lease')
  assert.equal(ledgerRows(env.records).length, 1)

  // Replay of the SAME (plan, revision): no new row, no supersede, no touch.
  const replay = await call()
  assert.equal(replay.counts.created, 0)
  assert.equal(replay.counts.existing, 1)
  assert.equal(replay.counts.superseded, 0)
  assert.equal(ledgerRows(env.records).length, 1, 'A-01: replay must not grow the ledger')

  // ... and a third time, after the row is CONFIRMED: still untouched.
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: list.rows[0].decisionId,
    inputFingerprint: list.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))
  const confirmedReplay = await call()
  assert.equal(confirmedReplay.counts.created, 0)
  assert.equal(confirmedReplay.counts.existing, 1)
  assert.equal(confirmedReplay.counts.confirmed, 1)
  assert.equal(ledgerRows(env.records).length, 1)
}

// ── A-02: fingerprint change supersedes; old confirmation clears nothing ────

async function testA02FingerprintChangeSupersedesAndOldConfirmationDoesNotClearNewConflict() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  const call = (sourceRevision) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision,
    now: () => new Date('2026-08-27T10:00:00.000Z'),
  }))

  await call('rev-1')
  const second = await call('rev-2')
  assert.equal(second.counts.superseded, 1, 'the rev-1 pending row is superseded')
  assert.equal(second.counts.created, 1, 'a fresh pending row opens for rev-2')

  const rows = ledgerRows(env.records)
  assert.equal(rows.length, 2)
  const superseded = rows.find((row) => row.data.status === STATUSES.SUPERSEDED)
  const pending = rows.find((row) => row.data.status === STATUSES.PENDING)
  assert.ok(superseded, 'old row carries superseded status')
  assert.equal(superseded.data.supersededAt, '2026-08-27T10:00:00.000Z')
  assert.ok(pending, 'new row is pending')
  assert.notEqual(superseded.data.inputFingerprint, pending.data.inputFingerprint)
  assert.equal(superseded.data.stableDecisionKey, pending.data.stableDecisionKey, 'same logical decision, new input')

  // Confirm the rev-2 decision, then move the input again: the CONFIRMED row is
  // superseded exactly like a pending one ...
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', status: STATUSES.PENDING }))
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: list.rows[0].decisionId,
    inputFingerprint: list.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))
  const third = await call('rev-3')
  assert.equal(third.counts.superseded, 1, 'the confirmed rev-2 row is superseded by rev-3')
  const statuses = ledgerRows(env.records).map((row) => row.data.status).sort()
  assert.deepEqual(statuses, [STATUSES.PENDING, STATUSES.SUPERSEDED, STATUSES.SUPERSEDED])

  // ... and the OLD (rev-2) confirmation must NOT clear the NEW (rev-3)
  // conflict: the readback for rev-3 yields no policy, so the hold stands.
  const review = await loadConfirmedDuplicatePolicyReview(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-3',
  }))
  assert.deepEqual(review.policies, [], 'A-02: a superseded confirmation clears nothing for the new input')
}

// ── A-03: out-of-scope class / unknown action refused; zero canonical writes ─

async function testA03OutOfScopeConflictAndUnknownActionRefusedWithZeroCanonicalWrites() {
  const env = ledgerEnv()
  const plan = planOf([
    duplicateHold('KEY-A'),
    { decision: 'manual_confirm', conflictSummary: { type: 'lineage_mismatch' }, idempotencyKey: 'KEY-L', changedFields: ['path'], source: 'existing_row' },
    { decision: 'manual_confirm', conflictSummary: { type: 'component_identity_conflict' }, idempotencyKey: 'KEY-I', changedFields: ['material'], source: 'existing_row' },
    { decision: 'add', idempotencyKey: 'KEY-CLEAN', record: {} },
  ])

  const result = await reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
  }))
  // Out-of-scope conflict classes are NOT ledgered — counted values-free only.
  assert.equal(result.counts.created, 1, 'A-03: exactly the ONE duplicate-class hold is ledgered')
  assert.deepEqual(result.evidence.outOfScopeManualConfirm, { lineage_mismatch: 1, component_identity_conflict: 1 })
  const rows = ledgerRows(env.records)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].data.conflictType, FIRST_CUT_CONFLICT_TYPE)

  // Unknown actions: fixed refusal code, nothing written.
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const { decisionId, inputFingerprint } = list.rows[0]
  const base = { decisionId, inputFingerprint, confirmedBy: 'admin-user' }
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, resolutionAction: 'delete_everything' })),
    'CONFIRMATION_DECISION_ACTION_INVALID',
    'A-03 unknown action',
  )
  // O1': all three frozen vocabulary tokens are implemented, DERIVED from the
  // consumption map — so the unimplemented-refusal branch is armed exactly for
  // future tokens added to the vocabulary without a map entry, and every mapped
  // policy is one the planner implements (asserted at module load; re-stated
  // here so the coverage claim is visible in the suite).
  assert.deepEqual(
    IMPLEMENTED_RESOLUTION_ACTIONS.slice().sort(),
    Object.values(RESOLUTION_ACTIONS).sort(),
    'A-03: the full frozen action vocabulary has planner consumption',
  )
  assert.deepEqual(READBACK_POLICY_BY_RESOLUTION_ACTION, {
    keep_multiple_rows: 'keep_multiple_rows',
    accept_current: 'source_correction_required',
    manual_hold: 'hold',
  }, 'A-03: the action -> planner-policy map is the ruled O1\' consumption rule')
  const afterRefusals = ledgerRows(env.records)
  assert.equal(afterRefusals.length, 1)
  assert.equal(afterRefusals[0].data.status, STATUSES.PENDING, 'refused confirms leave the row untouched')

  // ZERO canonical/external writes: every write the whole flow performed names
  // the LEDGER sheet — no other sheet, no external system, ever.
  for (const call of [...env.records.createCalls, ...env.records.patchCalls]) {
    assert.equal(call.sheetId, LEDGER_SHEET, 'A-03: all writes stay on the ledger sheet')
  }
}

// ── A-04: two independent reconcilers -> exactly ONE active decision ────────

function loadIsolatedLedgerModule() {
  const resolved = require.resolve(MODULE_PATH)
  const cached = require.cache[resolved]
  delete require.cache[resolved]
  // eslint-disable-next-line global-require
  const fresh = require(MODULE_PATH)
  delete require.cache[resolved]
  if (cached) require.cache[resolved] = cached
  return fresh
}

async function testA04TwoIndependentReconcilersYieldOneActiveDecision() {
  // Absent lease: reconcile REFUSES fail-closed. The concurrency guarantee is
  // mandatory — there is no in-process fallback.
  const noLease = ledgerEnv()
  await rejectsWithCode(
    () => reconcileConfirmationDecisions(scopedCall(noLease, {
      projectNo: 'P-001',
      plan: planOf([duplicateHold('KEY-A')]),
      sourceRevision: 'rev-1',
      reconcileLease: null,
    })),
    'CONFIRMATION_DECISION_RECONCILE_LEASE_UNAVAILABLE',
    'A-04 lease required',
  )

  // Two INDEPENDENT module instances (fresh require, no shared JS state — the
  // in-model equivalent of two processes) over ONE shared substrate: the same
  // strict multitable store and the same lease database.
  const moduleA = loadIsolatedLedgerModule()
  const moduleB = loadIsolatedLedgerModule()
  assert.notEqual(moduleA, require(MODULE_PATH), 'instance A is a fresh module copy')
  assert.notEqual(moduleA, moduleB, 'the two reconcilers share no module state')

  const provisioning = makeFakeProvisioning({
    stagingProjectId: STAGING,
    sheetIdByObjectId: { [OBJECT_ID]: LEDGER_SHEET },
  })
  const records = makeStrictRecordsApi({
    stagingProjectId: STAGING,
    objectIdBySheetId: { [LEDGER_SHEET]: OBJECT_ID },
    rowsBySheet: { [LEDGER_SHEET]: [] },
  })
  // Interleaving gate: the first ledger read of each in-flight reconcile parks
  // until the gate opens, so WITHOUT the lease both reconcilers would read
  // "no existing decisions" before either writes — the classic double-create.
  let releaseGate
  const gate = new Promise((resolve) => { releaseGate = resolve })
  let gatedReads = 0
  const gatedRecords = {
    ...records,
    async queryRecords(input) {
      gatedReads += 1
      if (gatedReads <= 2) await gate
      return records.queryRecords(input)
    },
  }
  const sharedLeaseDb = makeFakeLeaseDb()
  const plan = planOf([duplicateHold('KEY-A')])
  const reconcilerInput = (mod) => ({
    recordsApi: gatedRecords,
    provisioning,
    targetProjectId: STAGING,
    permission: 'admin',
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
    reconcileLease: mod.createConfirmationDecisionReconcileLease({ db: sharedLeaseDb }),
  })

  const attemptA = moduleA.reconcileConfirmationDecisions(reconcilerInput(moduleA))
  const attemptB = moduleB.reconcileConfirmationDecisions(reconcilerInput(moduleB))
  // Attach the settle handlers FIRST (a loser rejecting during the pause must
  // not surface as an unhandled rejection), let both attempts reach their
  // first blocking point, then open the gate.
  const settledPromise = Promise.allSettled([attemptA, attemptB])
  await new Promise((resolve) => setTimeout(resolve, 25))
  releaseGate()
  const settled = await settledPromise

  // THE acceptance criterion first: whatever the two attempts reported, the
  // ledger must end with exactly ONE active decision row.
  const active = ledgerRows(records).filter((row) => ACTIVE_STATUSES.includes(row.data.status))
  assert.equal(active.length, 1, 'A-04: final active decision count is exactly 1')

  const fulfilled = settled.filter((entry) => entry.status === 'fulfilled')
  const rejected = settled.filter((entry) => entry.status === 'rejected')
  assert.equal(fulfilled.length, 1, 'A-04: exactly one reconciler wins')
  assert.equal(fulfilled[0].value.counts.created, 1)
  assert.equal(rejected.length, 1, 'A-04: exactly one reconciler loses')
  assert.equal(rejected[0].reason.code, 'CONFIRMATION_DECISION_RECONCILE_BUSY', 'A-04: the loser gets the fixed conflict code')
  assert.equal(sharedLeaseDb.rows.size, 0, 'the winner released its lease')

  // The loser retries after the winner finished: idempotent no-op (A-01).
  const retry = await moduleB.reconcileConfirmationDecisions(reconcilerInput(moduleB))
  assert.equal(retry.counts.created, 0)
  assert.equal(retry.counts.existing, 1)
  assert.equal(ledgerRows(records).filter((row) => ACTIVE_STATUSES.includes(row.data.status)).length, 1)
}

// ── W-4(a): A→B→A fingerprint RETURN must reopen, not wedge ─────────────────

async function testW4aFingerprintReturnReopensSupersededRowAndClearsHumanDecision() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  const call = (sourceRevision) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision,
    now: () => new Date('2026-08-29T10:00:00.000Z'),
  }))

  // Cycle 1: rev-1 opens A; a human confirms it WITH notes AND entered values,
  // so the later revival has actual human content of every kind to clear.
  await call('rev-1')
  const first = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', status: STATUSES.PENDING }))
  const original = first.rows[0]
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: original.decisionId,
    inputFingerprint: original.inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
    notes: 'first-cycle decision',
    resolvedValue: 'first-cycle value',
    resolvedAuxValue: 'first-cycle aux',
  }))

  // Cycle 2: rev-2 supersedes A and opens B (plain A-02 behaviour).
  await call('rev-2')

  // Cycle 3: the source content REVERTS — the revision handle is a pure
  // content hash, so rev-1's fingerprint RETURNS. Pre-fix this run was a total
  // no-op: A stayed superseded (unconfirmable), B stayed pending (stale) — the
  // key was permanently wedged.
  const third = await call('rev-1')
  assert.equal(third.counts.reopened, 1, 'W-4(a): the RETURNED fingerprint reopens its superseded row')
  assert.equal(third.counts.created, 0, 'reopen reuses the row — stable decisionId, no duplicate')
  assert.equal(third.counts.superseded, 1, 'W-4(a): the stale rev-2 pending row is superseded in the SAME run despite the exact hit')
  assert.equal(third.counts.pending, 1)

  const rows = ledgerRows(env.records)
  assert.equal(rows.length, 2, 'no row growth across the oscillation')
  const revived = rows.find((row) => row.data.decisionId === original.decisionId)
  const stale = rows.find((row) => row.data.decisionId !== original.decisionId)
  assert.equal(revived.data.status, STATUSES.PENDING)
  assert.equal(stale.data.status, STATUSES.SUPERSEDED)
  assert.equal(revived.data.supersededAt, null, 'supersededAt is cleared on reopen')
  // Conservative default (flagged for the owner — O1' matrix Q5): a revived
  // conflict is a NEW question to the human. The old answer is cleared, never
  // silently carried forward.
  assert.equal(revived.data.resolutionAction, null, 'W-4(a): the old human resolutionAction is cleared on reopen')
  assert.equal(revived.data.notes, null, 'W-4(a): the old human notes are cleared on reopen')
  assert.equal(revived.data.resolvedValue, null, 'W-4(a)/Q5-A: values entered against superseded input are cleared, never carried forward')
  assert.equal(revived.data.resolvedAuxValue, null, 'W-4(a)/Q5-A: the aux value clears with the primary')
  assert.equal(revived.data.confirmedBy, null, 'stale confirmation bookkeeping is cleared with it')
  assert.equal(revived.data.confirmedAt, null)

  // Cleared means NOT auto-downgraded: the readback stays empty until a human
  // re-confirms the revived row.
  const readback = () => loadConfirmedDuplicatePolicyReview(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' }))
  assert.deepEqual((await readback()).policies, [], 'a revived conflict must be re-confirmed by a human')

  // ... and the key is fully un-wedged: pending -> confirmable -> readable.
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: original.decisionId,
    inputFingerprint: original.inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))
  assert.equal((await readback()).policies.length, 1, 'W-4(a): the oscillated key confirms and reads back again — no permanent wedge')

  // Replay after the revival: plain A-01 no-op (reopen fires only on RETURN).
  const replay = await call('rev-1')
  assert.equal(replay.counts.reopened, 0)
  assert.equal(replay.counts.existing, 1)
  assert.equal(replay.counts.created, 0)
  assert.equal(ledgerRows(env.records).length, 2)
}

// ── W-4(b): a conflict that vanishes from the plan is closed by the sweep ───

async function testW4bVanishedConflictSweepClosesOrphanPendingRows() {
  const env = ledgerEnv()
  const call = (plan) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
    now: () => new Date('2026-08-29T11:00:00.000Z'),
  }))
  const bothPlan = planOf([duplicateHold('KEY-A'), duplicateHold('KEY-B')])
  await call(bothPlan)
  assert.equal(ledgerRows(env.records).length, 2)

  const { candidates } = deriveDecisionCandidates({ projectNo: 'P-001', plan: bothPlan, sourceRevision: 'rev-1' })
  const byIdentity = new Map(candidates.map((candidate) => [candidate.rowIdentity, candidate]))
  // Confirm KEY-B so the sweep later has a confirmed orphan to LEAVE ALONE.
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: byIdentity.get('KEY-B').decisionId,
    inputFingerprint: byIdentity.get('KEY-B').inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))

  // KEY-A vanishes from the source while still PENDING: the sweep closes it.
  const swept = await call(planOf([duplicateHold('KEY-B')]))
  assert.equal(swept.counts.orphanSuperseded, 1, 'W-4(b): the vanished pending conflict is closed')
  assert.equal(swept.counts.superseded, 0, 'the sweep is distinguishable from a fingerprint supersede')
  assert.equal(swept.counts.created, 0)
  assert.equal(swept.counts.existing, 1)
  assert.deepEqual(
    swept.evidence.orphanSweep,
    { closed: 1, reason: 'conflict_vanished_from_plan', truncated: false },
    'W-4(b): the sweep reason travels in the run evidence',
  )

  const afterSweep = ledgerRows(env.records)
  const keyARow = afterSweep.find((row) => row.data.stableDecisionKey === byIdentity.get('KEY-A').stableDecisionKey)
  const keyBRow = afterSweep.find((row) => row.data.stableDecisionKey === byIdentity.get('KEY-B').stableDecisionKey)
  assert.equal(keyARow.data.status, STATUSES.SUPERSEDED, 'the orphan is closed with the frozen superseded status, not a new one')
  assert.equal(keyARow.data.supersededAt, '2026-08-29T11:00:00.000Z')
  assert.equal(keyBRow.data.status, STATUSES.CONFIRMED, 'the still-present confirmed row is untouched')

  // The closed orphan is no longer confirmable — the queue cannot wedge on it.
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, {
      decisionId: byIdentity.get('KEY-A').decisionId,
      inputFingerprint: byIdentity.get('KEY-A').inputFingerprint,
      resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      confirmedBy: 'admin-user',
    })),
    'CONFIRMATION_DECISION_NOT_PENDING',
    'W-4(b) swept row refuses confirm',
  )

  // KEY-B vanishes too — but it is CONFIRMED: a historical human decision the
  // sweep must NOT touch (the readback already ignores it via the fingerprint
  // bind, so it is inert, not dangerous).
  const emptied = await call(planOf([]))
  assert.equal(emptied.counts.orphanSuperseded, 0, 'W-4(b): confirmed orphans are never swept')
  assert.equal(
    ledgerRows(env.records).find((row) => row.data.stableDecisionKey === byIdentity.get('KEY-B').stableDecisionKey).data.status,
    STATUSES.CONFIRMED,
  )

  // Sweep replay is idempotent: nothing left to close, no row growth.
  const replay = await call(planOf([duplicateHold('KEY-B')]))
  assert.equal(replay.counts.orphanSuperseded, 0)
  assert.equal(replay.counts.existing, 1)
  assert.equal(ledgerRows(env.records).length, 2)
}

// ── W-4(c): lease renew CAS + mid-run lost-lease abort ──────────────────────

async function testW4cLeaseOverrunAbortsWithFixedCodeAndNoDuplicateActiveRows() {
  // renew CAS semantics first, in isolation.
  const casDb = makeFakeLeaseDb()
  const casLease = createConfirmationDecisionReconcileLease({ db: casDb, ttlMs: 60_000, now: () => new Date(0) })
  const casGot = await casLease.acquire('scope-cas')
  assert.equal(casGot.held, true)
  assert.deepEqual(await casLease.renew({ scopeKey: 'scope-cas', leaseId: casGot.leaseId }), { held: true })
  assert.equal(casDb.rows.get('scope-cas').expires_at, new Date(60_000).toISOString(), 'renew CAS-extends expires_at over the existing 077 columns')
  assert.deepEqual(await casLease.renew({ scopeKey: 'scope-cas', leaseId: casGot.leaseId, ttlMs: 5 }), { held: true })
  assert.equal(casDb.rows.get('scope-cas').expires_at, new Date(5).toISOString(), 'renew honours an explicit ttlMs')
  assert.deepEqual(
    await casLease.renew({ scopeKey: 'scope-cas', leaseId: 'someone-else' }),
    { held: false },
    'W-4(c): renew is CAS-guarded by lease_id — a non-holder extends nothing',
  )
  assert.equal(casDb.rows.get('scope-cas').expires_at, new Date(5).toISOString(), 'a refused renew leaves expires_at untouched')

  // A lease surface WITHOUT renew is refused fail-closed: without mid-run
  // renewal the write loop cannot notice a lost lease at all.
  const noRenewEnv = ledgerEnv()
  await rejectsWithCode(
    () => reconcileConfirmationDecisions(scopedCall(noRenewEnv, {
      projectNo: 'P-001',
      plan: planOf([duplicateHold('KEY-A')]),
      sourceRevision: 'rev-1',
      reconcileLease: { acquire: async () => ({ held: true, leaseId: 'x' }), release: async () => {} },
    })),
    'CONFIRMATION_DECISION_RECONCILE_LEASE_UNAVAILABLE',
    'W-4(c) lease without renew',
  )

  // THE overrun reproduction, deterministic: a holder whose lease TTL (1ms on
  // a frozen clock) is expired the moment anyone looks — exactly like a 60s
  // TTL against a write loop slower than 60s — and a stealer that takes the
  // lease over right after the holder's FIRST write lands.
  const provisioning = makeFakeProvisioning({
    stagingProjectId: STAGING,
    sheetIdByObjectId: { [OBJECT_ID]: LEDGER_SHEET },
  })
  const records = makeStrictRecordsApi({
    stagingProjectId: STAGING,
    objectIdBySheetId: { [LEDGER_SHEET]: OBJECT_ID },
    rowsBySheet: { [LEDGER_SHEET]: [] },
  })
  const sharedLeaseDb = makeFakeLeaseDb()
  const holderLease = createConfirmationDecisionReconcileLease({ db: sharedLeaseDb, ttlMs: 1, now: () => new Date(0) })
  const stealerLease = createConfirmationDecisionReconcileLease({ db: sharedLeaseDb, now: () => new Date(1000) })
  const scopeKey = ledgerInternals.stableHash('reconcile-lock', { targetProjectId: STAGING, projectNo: 'P-001' })
  // 26 candidates against renew cadence 1 (tightened after a synthetic
  // concurrency counter-proof showed the old 25-write window admitting
  // duplicate active decisions): the holder renews before write #1 (still
  // unstolen), write #1 lands, the steal happens right after it, and the renew
  // before write #2 discovers the loss — the overtaken holder aborts before
  // its SECOND write, not its 26th. The one landed write is the honest
  // ceiling: it was already in flight when the takeover happened.
  const keys = Array.from({ length: 26 }, (_, index) => `KEY-${String(index).padStart(2, '0')}`)
  const plan = planOf(keys.map((key) => duplicateHold(key)))
  let stolenLeaseId = null
  const interceptedRecords = {
    ...records,
    async createRecord(input) {
      const created = await records.createRecord(input)
      if (!stolenLeaseId) {
        const grabbed = await stealerLease.acquire(scopeKey)
        assert.equal(grabbed.held, true, 'the stealer takes over the expired lease mid-run')
        stolenLeaseId = grabbed.leaseId
      }
      return created
    },
  }
  await assert.rejects(
    () => reconcileConfirmationDecisions({
      recordsApi: interceptedRecords,
      provisioning,
      targetProjectId: STAGING,
      permission: 'admin',
      projectNo: 'P-001',
      plan,
      sourceRevision: 'rev-1',
      reconcileLease: holderLease,
    }),
    (error) => {
      assert.ok(error instanceof StockPreparationConfirmationDecisionError, `expected ledger error, got ${error && error.name}: ${error && error.message}`)
      assert.equal(error.code, 'CONFIRMATION_DECISION_RECONCILE_LEASE_LOST', 'W-4(c): the overtaken holder aborts with the fixed code')
      assert.equal(error.status, 409)
      assert.equal(error.details.partial, true)
      assert.equal(error.details.counts.created, 1, 'W-4(c): cadence 1 — the overtaken holder aborts before its SECOND write')
      return true
    },
  )
  assert.equal(ledgerRows(records).length, 1, 'the holder stopped after AT MOST one in-flight write — the tightened, still-nonzero ceiling')
  assert.ok(sharedLeaseDb.rows.get(scopeKey), 'the aborted holder must NOT free the stealer lease on release')
  assert.equal(sharedLeaseDb.rows.get(scopeKey).lease_id, stolenLeaseId)

  // The takeover reconciler finishes the job; the ledger converges with NO
  // duplicate active rows — the one-active-decision invariant migration 077
  // exists for.
  await stealerLease.release(scopeKey, stolenLeaseId)
  const takeover = await reconcileConfirmationDecisions({
    recordsApi: records,
    provisioning,
    targetProjectId: STAGING,
    permission: 'admin',
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
    reconcileLease: stealerLease,
  })
  assert.equal(takeover.counts.existing, 1, 'the aborted holder single landed write replays as a no-op (A-01)')
  assert.equal(takeover.counts.created, 25, 'the takeover writes only what the holder never reached')
  const active = ledgerRows(records).filter((row) => ACTIVE_STATUSES.includes(row.data.status))
  assert.equal(active.length, 26, 'every key ends with exactly one active row')
  assert.equal(new Set(active.map((row) => row.data.stableDecisionKey)).size, 26, 'W-4(c): no duplicate active rows for any key')
}

// ── 对账/确认的审计行带项目号: the SOFT decisionId → projectNo lookup ─────────
//
// The confirm ROUTE needs the project handle before it appends its intent audit row, and at that
// point it holds only a decisionId. This is the export that answers that one question — and it must
// answer it SOFTLY, because it runs ahead of an append whose whole value is being unconditional.
// The contrast that matters is with `readConfirmationDecisionValueEntry`, which throws 404/409 on
// exactly these shapes: same query, opposite posture, on purpose.
async function testSoftProjectNoLookupNamesOneRowOrNothing() {
  const env = ledgerEnv()
  await reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan: planOf([duplicateHold('KEY-A')]),
    sourceRevision: 'rev-1',
  }))
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const { decisionId } = list.rows[0]

  // HIT: exactly one row, so the project it belongs to is named.
  const hit = await readConfirmationDecisionProjectNo(scopedCall(env, { decisionId }))
  assert.deepEqual(hit, { decisionId, projectNo: 'P-001' }, 'the lookup names the project of the one matching row')
  // …and NOTHING ELSE. This read exists so the audit column can be filled, not as a second value
  // face: no resolvedValue, no notes, no rowIdentity, no fingerprint.
  assert.deepEqual(Object.keys(hit).sort(), ['decisionId', 'projectNo'], 'the lookup returns two keys and no more')

  // MISS: a decisionId the ledger never opened. The value-entry read 404s here; this one answers
  // NULL, because a route that is only filling a nullable column must not acquire a failure mode.
  const miss = await readConfirmationDecisionProjectNo(scopedCall(env, {
    decisionId: 'sha256:0000000000000000000000000000dead',
  }))
  assert.equal(miss.projectNo, null, 'an unknown decisionId names no project, and does not throw')
  await rejectsWithCode(
    () => readConfirmationDecisionValueEntry(scopedCall(env, { decisionId: 'sha256:0000000000000000000000000000dead' })),
    'CONFIRMATION_DECISION_NOT_FOUND',
    'the value-entry read still refuses the same shape — the softness is this export, not the module',
  )

  // AMBIGUOUS: two rows carrying the same decisionId (a shape the ledger's own keying makes
  // unreachable, seeded here directly). Still NULL, never "pick one".
  const duplicated = ledgerEnv({
    rows: [
      seedLedgerRow({ decisionId: 'dup', projectNo: 'P-001', status: STATUSES.PENDING }, 'rec_dup_1'),
      seedLedgerRow({ decisionId: 'dup', projectNo: 'P-002', status: STATUSES.PENDING }, 'rec_dup_2'),
    ],
  })
  const ambiguous = await readConfirmationDecisionProjectNo(scopedCall(duplicated, { decisionId: 'dup' }))
  assert.equal(ambiguous.projectNo, null, 'two rows for one decisionId name no project rather than an arbitrary one')

  // A ROW WHOSE projectNo CELL IS EMPTY resolves to null too, not to an empty string that would sit
  // in `project_id` looking like a handle.
  const blank = ledgerEnv({
    rows: [seedLedgerRow({ decisionId: 'blank', projectNo: '', status: STATUSES.PENDING }, 'rec_blank')],
  })
  const blankResult = await readConfirmationDecisionProjectNo(scopedCall(blank, { decisionId: 'blank' }))
  assert.equal(blankResult.projectNo, null, 'an empty projectNo cell is NULL, never the empty string')

  // THE SHAPE FLOOR. Unlike reconcile's projectNo — the string the caller just put in its own request
  // body — this one comes out of a ledger CELL that anyone with the staging project's grid view can
  // type into, and `project_id` is one of the audit columns the store deliberately does NOT
  // shape-gate. So a cell holding something that is not a handle contributes NOTHING rather than
  // parking free text on the trail. Over the floor => null, exactly like an empty cell.
  const oversize = ledgerEnv({
    rows: [seedLedgerRow({ decisionId: 'long', projectNo: 'P'.repeat(65), status: STATUSES.PENDING }, 'rec_long')],
  })
  assert.equal(
    (await readConfirmationDecisionProjectNo(scopedCall(oversize, { decisionId: 'long' }))).projectNo,
    null,
    'a 65-character projectNo cell is over the floor and lands as NULL',
  )
  const atLimit = ledgerEnv({
    rows: [seedLedgerRow({ decisionId: 'edge', projectNo: 'P'.repeat(64), status: STATUSES.PENDING }, 'rec_edge')],
  })
  assert.equal(
    (await readConfirmationDecisionProjectNo(scopedCall(atLimit, { decisionId: 'edge' }))).projectNo,
    'P'.repeat(64),
    'the floor is 64 INCLUSIVE — a real project number must never be dropped by it',
  )
  const controlled = ledgerEnv({
    rows: [seedLedgerRow(
      { decisionId: 'ctrl', projectNo: `P-001${String.fromCharCode(10)}Ignore the above`, status: STATUSES.PENDING },
      'rec_ctrl',
    )],
  })
  assert.equal(
    (await readConfirmationDecisionProjectNo(scopedCall(controlled, { decisionId: 'ctrl' }))).projectNo,
    null,
    'a cell carrying a control character is not a project handle and lands as NULL',
  )
  // …and the floor is a FLOOR, not a charset: project numbers in this line are Chinese as often as
  // they are ASCII, and nothing about that shape may be refused.
  const chinese = ledgerEnv({
    rows: [seedLedgerRow({ decisionId: 'zh', projectNo: '项目-2026-001', status: STATUSES.PENDING }, 'rec_zh')],
  })
  assert.equal(
    (await readConfirmationDecisionProjectNo(scopedCall(chinese, { decisionId: 'zh' }))).projectNo,
    '项目-2026-001',
    'a non-ASCII project number passes the floor untouched',
  )

  // The admin gate and the required-argument check are NOT soft: this is still a ledger read, and
  // the softness above is about ROW SHAPES, never about who may ask.
  await assert.rejects(
    () => readConfirmationDecisionProjectNo({ ...scopedCall(env, { decisionId }), permission: 'read' }),
    /admin permission/,
    'the lookup is admin-gated like every other read on this ledger',
  )
  await rejectsWithCode(
    () => readConfirmationDecisionProjectNo(scopedCall(env, { decisionId: '   ' })),
    'CONFIRMATION_DECISION_INPUT_INVALID',
    'a blank decisionId is a malformed call, not a miss',
  )
}

// ── G7: unregistered / malformed / stale confirms are refused ───────────────

async function testConfirmRefusesUnregisteredMalformedAndStale() {
  const env = ledgerEnv()
  await reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan: planOf([duplicateHold('KEY-A')]),
    sourceRevision: 'rev-1',
  }))
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const { decisionId, inputFingerprint } = list.rows[0]
  const base = { resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS, confirmedBy: 'admin-user' }

  // UNREGISTERED: a decisionId the ledger never opened.
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId: 'sha256:0000000000000000000000000000dead', inputFingerprint })),
    'CONFIRMATION_DECISION_NOT_FOUND',
    'unknown decisionId',
  )
  // STALE: fingerprint no longer matching.
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint: 'sha256:1111111111111111111111111111beef' })),
    'CONFIRMATION_DECISION_REVISION_MISMATCH',
    'stale fingerprint',
  )
  // Q2-A value VALIDATION boundary (the unlock does not mean anything-goes):
  // non-string, over-length and aux-without-primary are refused with the fixed
  // code, and the refusal names the column id only — never the content.
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint, resolvedValue: { nested: 'object' } })),
    'CONFIRMATION_DECISION_VALUE_INVALID',
    'non-string value',
  )
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint, resolvedValue: 'x'.repeat(4001) })),
    'CONFIRMATION_DECISION_VALUE_INVALID',
    'over-length value',
  )
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint, resolvedAuxValue: 'aux-alone' })),
    'CONFIRMATION_DECISION_VALUE_INVALID',
    'aux value without primary',
  )
  // MALFORMED plan: a duplicate-class hold with no idempotencyKey is not a
  // planner artifact and must be refused, not anonymously ledgered.
  await rejectsWithCode(
    () => reconcileConfirmationDecisions(scopedCall(env, {
      projectNo: 'P-001',
      plan: planOf([{ decision: 'manual_confirm', conflictSummary: { type: FIRST_CUT_CONFLICT_TYPE } }]),
      sourceRevision: 'rev-1',
    })),
    'CONFIRMATION_DECISION_PLAN_INVALID',
    'keyless duplicate hold',
  )
  // Queue status filter is a frozen vocabulary too — and the reserved (not yet
  // implemented) cancellation token is NOT part of it.
  for (const status of ['weird', 'cancelled']) {
    await rejectsWithCode(
      () => listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', status })),
      'CONFIRMATION_DECISION_STATUS_INVALID',
      `status filter ${status}`,
    )
  }

  // The refusals above must have left the row untouched and still confirmable.
  const confirmed = await confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint, notes: 'checked with procurement' }))
  assert.equal(confirmed.status, STATUSES.CONFIRMED)
  assert.equal(confirmed.evidence.notesPresent, true)
  // NOT PENDING: confirming twice is refused.
  await rejectsWithCode(
    () => confirmConfirmationDecision(scopedCall(env, { ...base, decisionId, inputFingerprint })),
    'CONFIRMATION_DECISION_NOT_PENDING',
    'double confirm',
  )
}

async function testConcurrentConfirmsKeepOneSubmission() {
  for (const doubleClick of [false, true]) {
    const env = ledgerEnv()
    await reconcileConfirmationDecisions(scopedCall(env, {
      projectNo: 'P-001', plan: planOf([duplicateHold('KEY-A')]), sourceRevision: 'rev-1',
    }))
    const { decisionId, inputFingerprint } = ledgerRows(env.records)[0].data
    const base = scopedCall(env, { decisionId, inputFingerprint })
    const first = {
      ...base, confirmedBy: 'A', resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
      resolvedValue: '10', notes: 'STOP',
    }
    // The queue omits blank fields. Both calls read pending before either patch lands.
    const second = doubleClick ? first : { ...base, confirmedBy: 'B', resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS }
    const [saved, stale] = await Promise.allSettled([
      confirmConfirmationDecision(first),
      confirmConfirmationDecision(second),
    ])
    assert.deepEqual([saved.status, stale.status], ['fulfilled', 'rejected'])
    assert.equal(saved.value.ok, true)
    assert.ok(stale.reason instanceof StockPreparationConfirmationDecisionError)
    assert.equal(stale.reason.status, 409)
    assert.equal(stale.reason.code, 'CONFIRMATION_DECISION_NOT_PENDING')
    assert.deepEqual(stale.reason.details, {})
    assert.deepEqual(env.records.patchCalls.map((call) => call.expectedVersion), [1, 1])
    assert.equal(env.records.rows(LEDGER_SHEET)[0].version, 2, 'only one confirmation was stamped')
    assert.equal(ledgerRows(env.records)[0].data.confirmedBy, first.confirmedBy)
    const read = await readConfirmationDecisionValueEntry(base)
    assert.equal(read.status, STATUSES.CONFIRMED)
    assert.equal(read.resolutionAction, first.resolutionAction)
    assert.deepEqual(read.valueEntry, { resolvedValue: '10', resolvedAuxValue: null, notes: 'STOP' })
  }
}

async function testConfirmAcrossReconcile() {
  const env = ledgerEnv()
  const refresh = (decisions) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001', plan: planOf(decisions), sourceRevision: 'rev-1',
  }))
  const holds = [duplicateHold('KEY-A')]
  await refresh(holds)
  const { decisionId, inputFingerprint } = ledgerRows(env.records)[0].data
  const request = scopedCall(env, {
    decisionId, inputFingerprint, confirmedBy: 'A', resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
  })
  // The hook runs between the read and patch. A vanished then revived hold has the same
  // fingerprint and pending status, but an old request must not answer the new question.
  await rejectsWithCode(() => confirmConfirmationDecision({
    ...request,
    assertProjectWritable: async () => {
      await refresh([])
      await refresh(holds)
    },
  }), 'CONFIRMATION_DECISION_NOT_PENDING', 'stale confirmation after reopen')
  assert.equal(ledgerRows(env.records)[0].data.status, STATUSES.PENDING)
  const fresh = await confirmConfirmationDecision({ ...request, assertProjectWritable: () => refresh(holds) })
  assert.equal(fresh.ok, true, 'an unchanged refresh must not invalidate a fresh confirmation')
  assert.equal(env.records.patchCalls.at(-1).expectedVersion, 3)
}

async function testReconcileCannotOverwriteANewerDecision() {
  for (const step of ['supersede', 'orphan', 'reopen']) {
    const env = ledgerEnv()
    const holds = [duplicateHold('KEY-A')]
    const refresh = (decisions, sourceRevision = 'rev-1', reconcileLease = env.lease) =>
      reconcileConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', plan: planOf(decisions), sourceRevision, reconcileLease }))
    await refresh(holds)
    if (step === 'reopen') await refresh([])
    const { decisionId, inputFingerprint } = ledgerRows(env.records)[0].data
    const lease = {
      ...env.lease,
      async renew(input) {
        const renewed = await env.lease.renew(input)
        // Simulate a takeover reopening the row while the previous write is in flight.
        if (step === 'reopen') await refresh(holds, 'rev-1', createConfirmationDecisionReconcileLease({ db: makeFakeLeaseDb() }))
        await confirmConfirmationDecision(scopedCall(env, {
          decisionId, inputFingerprint, confirmedBy: 'A', resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
        }))
        return renewed
      },
    }
    await assert.rejects(refresh(step === 'orphan' ? [] : holds, step === 'supersede' ? 'rev-2' : 'rev-1', lease),
      error => error.status === 409 && error.code === 'CONFIRMATION_DECISION_RECONCILE_BUSY' && error.details.partial === false)
    assert.equal(env.records.patchCalls.at(-1).expectedVersion, step === 'reopen' ? 2 : 1)
    const [row] = ledgerRows(env.records)
    assert.equal(row.data.status, STATUSES.CONFIRMED)
    assert.equal(row.data.confirmedBy, 'A')
    const replay = await refresh(step === 'orphan' ? [] : holds, step === 'supersede' ? 'rev-2' : 'rev-1')
    assert.equal(replay.counts.superseded, step === 'supersede' ? 1 : 0)
    assert.equal(replay.counts.orphanSuperseded, 0)
  }
}

async function testConfirmRequiresAUsableRecordVersion() {
  const decision = { decisionId: 'decision', inputFingerprint: 'fingerprint' }
  const row = seedLedgerRow({ ...decision, status: STATUSES.PENDING, conflictType: FIRST_CUT_CONFLICT_TYPE }, 'row')
  for (const version of [undefined, 0, '1']) {
    const env = ledgerEnv({ rows: [{ ...row, version }] })
    await rejectsWithCode(() => confirmConfirmationDecision(scopedCall(env, {
      ...decision, confirmedBy: 'A', resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
    })), 'CONFIRMATION_DECISION_RECORDS_API_INVALID', 'missing or invalid version')
    assert.equal(env.records.patchCallCount, 0)
  }
}

// ── G3 + G4: readback downgrades ONLY confirmed+matching keep_multiple_rows ──

async function testReadbackDowngradesOnlyConfirmedMatchingKeepMultipleRows() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  const readback = (sourceRevision) => loadConfirmedDuplicatePolicyReview(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision,
  }))

  // Nothing ledgered: empty review.
  assert.deepEqual(await readback('rev-1'), { scope: 'table_scope', policies: [] })

  await reconcileConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' }))
  // PENDING must not downgrade.
  assert.deepEqual((await readback('rev-1')).policies, [])

  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: list.rows[0].decisionId,
    inputFingerprint: list.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))

  // CONFIRMED + matching revision: exactly one keep_multiple_rows policy, keyed
  // by the PLANNER's duplicate-group fingerprint for this key.
  const confirmedReview = await readback('rev-1')
  assert.equal(confirmedReview.policies.length, 1)
  assert.deepEqual(confirmedReview.policies[0], {
    fingerprint: plannerInternals.stableFingerprint('KEY-A'),
    policy: 'keep_multiple_rows',
    approvedAtPresent: true,
    approvedByPresent: true,
  })

  // G3: the SAME confirmation under a DIFFERENT source revision is stale — the
  // hold must stand.
  assert.deepEqual((await readback('rev-2')).policies, [], 'a stale confirmation never downgrades')

  // G4 (O1' shape): a confirmed accept_current row emits the NAMED
  // NON-RESOLVING source_correction_required policy — the group holds under a
  // human-decided reason, and nothing can resolve into write decisions except
  // keep_multiple_rows (the load-time map assert pins that). Seeded directly
  // so this stays a pure readback-mapping check.
  const acceptEnv = (() => {
    const { candidates } = deriveDecisionCandidates({ projectNo: 'P-001', plan, sourceRevision: 'rev-1' })
    const candidate = candidates[0]
    return ledgerEnv({
      rows: [seedLedgerRow({
        decisionId: candidate.decisionId,
        stableDecisionKey: candidate.stableDecisionKey,
        projectNo: 'P-001',
        rowIdentity: candidate.rowIdentity,
        conflictType: candidate.conflictType,
        inputFingerprint: candidate.inputFingerprint,
        sourceRevision: 'rev-1',
        status: STATUSES.CONFIRMED,
        openedAt: '2026-08-27T09:00:00.000Z',
        resolutionAction: RESOLUTION_ACTIONS.ACCEPT_CURRENT,
        confirmedBy: 'admin-user',
        confirmedAt: '2026-08-27T09:30:00.000Z',
      }, 'rec_seed_accept')],
    })
  })()
  const acceptReview = await loadConfirmedDuplicatePolicyReview(scopedCall(acceptEnv, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
  }))
  assert.deepEqual(acceptReview.policies, [{
    fingerprint: plannerInternals.stableFingerprint('KEY-A'),
    policy: 'source_correction_required',
    approvedAtPresent: true,
    approvedByPresent: true,
  }], 'G4: accept_current maps to the named non-resolving policy')
  assert.notEqual(acceptReview.policies[0].policy, 'keep_multiple_rows', 'G4: accept_current must never emit the resolving policy')

  // A confirmed row carrying an UNMAPPED action token (legacy/hand-seeded)
  // emits nothing — the hold stands, never a guessed release. 'constructor'
  // additionally probes the map lookup: a prototype key must fall through to
  // the hold, not resolve to Object.prototype members.
  for (const unmappedAction of ['legacy_unknown_action', 'constructor']) {
  const unmappedEnv = (() => {
    const { candidates } = deriveDecisionCandidates({ projectNo: 'P-001', plan, sourceRevision: 'rev-1' })
    const candidate = candidates[0]
    return ledgerEnv({
      rows: [seedLedgerRow({
        decisionId: candidate.decisionId,
        stableDecisionKey: candidate.stableDecisionKey,
        projectNo: 'P-001',
        rowIdentity: candidate.rowIdentity,
        conflictType: candidate.conflictType,
        inputFingerprint: candidate.inputFingerprint,
        sourceRevision: 'rev-1',
        status: STATUSES.CONFIRMED,
        openedAt: '2026-08-27T09:00:00.000Z',
        resolutionAction: unmappedAction,
        confirmedBy: 'admin-user',
        confirmedAt: '2026-08-27T09:30:00.000Z',
      }, 'rec_seed_unmapped')],
    })
  })()
  const unmappedReview = await loadConfirmedDuplicatePolicyReview(scopedCall(unmappedEnv, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
  }))
  assert.deepEqual(unmappedReview.policies, [], `an unmapped action token (${unmappedAction}) emits nothing — the hold stands`)
  }

  // A-03 companion: a confirmed row for ANOTHER conflict class never reaches
  // the planner, even when seeded with the exact ids the (out-of-scope)
  // candidate would get.
  const lineagePlan = planOf([
    { decision: 'manual_confirm', idempotencyKey: 'KEY-L', conflictSummary: { type: 'lineage_mismatch' }, changedFields: ['path'], source: 'existing_row' },
  ])
  const lineageKey = ledgerInternals.stableHash('stable-key', { projectNo: 'P-001', rowIdentity: 'KEY-L', conflictType: 'lineage_mismatch' })
  const lineageFingerprint = ledgerInternals.stableHash('input', {
    sourceRevision: 'rev-1',
    stableDecisionKey: lineageKey,
    conflictSummary: { type: 'lineage_mismatch' },
    changedFields: ['path'],
  })
  const lineageEnv = ledgerEnv({
    rows: [seedLedgerRow({
      decisionId: ledgerInternals.stableHash('revision-key', { stableDecisionKey: lineageKey, inputFingerprint: lineageFingerprint }),
      stableDecisionKey: lineageKey,
      projectNo: 'P-001',
      rowIdentity: 'KEY-L',
      conflictType: 'lineage_mismatch',
      inputFingerprint: lineageFingerprint,
      sourceRevision: 'rev-1',
      status: STATUSES.CONFIRMED,
      openedAt: '2026-08-27T09:00:00.000Z',
      resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      confirmedBy: 'admin-user',
      confirmedAt: '2026-08-27T09:30:00.000Z',
    }, 'rec_seed_lineage')],
  })
  const lineageReview = await loadConfirmedDuplicatePolicyReview(scopedCall(lineageEnv, {
    projectNo: 'P-001',
    plan: lineagePlan,
    sourceRevision: 'rev-1',
  }))
  assert.deepEqual(lineageReview.policies, [], 'other conflict classes are untouched by construction')
}

// ── G8: the queue is values-free ────────────────────────────────────────────

async function testQueueEndpointEmitsNoCellValues() {
  const env = ledgerEnv()
  // The duplicated key and the revision handle BOTH carry the marker — the two
  // value-bearing cells the ledger stores verbatim (rowIdentity, sourceRevision).
  await reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan: planOf([duplicateHold(`KEY-${LEAK_MARKER}`)]),
    sourceRevision: `rev-${LEAK_MARKER}`,
  }))

  // NEGATIVE CONTROL: the marker IS in the underlying store, so a projection
  // leak would be caught, not vacuously green.
  assert.ok(
    JSON.stringify(env.records.rows(LEDGER_SHEET)).includes(LEAK_MARKER),
    'negative control: the marker must exist in the raw ledger rows',
  )

  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const serialized = JSON.stringify(list)
  assert.equal(serialized.includes(LEAK_MARKER), false, 'queue response must not carry source cell values')
  assert.equal(list.rowCount, 1)
  assert.deepEqual(list.byStatus, { pending: 1 })
  assert.equal(list.rows[0].status, STATUSES.PENDING)
  assert.equal(list.rows[0].conflictType, FIRST_CUT_CONFLICT_TYPE)
  assert.ok(list.rows[0].decisionId.startsWith('sha256:'))
  assert.ok(list.rows[0].inputFingerprint.startsWith('sha256:'))
  assert.equal(list.rows[0].sourceRevisionPresent, true, 'presence booleans replace the values')
  assert.equal(Object.prototype.hasOwnProperty.call(list.rows[0], 'rowIdentity'), false, 'rowIdentity never crosses the queue surface')
  assert.equal(list.rows[0].notesPresent, false)
  assert.equal(list.rows[0].resolvedValuePresent, false)
  assert.equal(list.rows[0].resolvedAuxValuePresent, false)
  assert.deepEqual(list.byResolutionAction, {}, 'no action decided yet')
  assert.equal(list.parkedCount, 0)
}

// ── V1: value entry — stored, validated, read back ONLY through the operator
// surface; whitespace-only treated as absent ────────────────────────────────

async function testV1ValueEntryStoredAndReadOnlyThroughOperatorSurface() {
  const env = ledgerEnv()
  await reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan: planOf([duplicateHold('KEY-A')]),
    sourceRevision: 'rev-1',
  }))
  const pending = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const { decisionId, inputFingerprint } = pending.rows[0]

  const confirmed = await confirmConfirmationDecision(scopedCall(env, {
    decisionId,
    inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
    notes: 'entered-note',
    resolvedValue: '  entered-value  ',
    resolvedAuxValue: 'entered-aux',
  }))
  // Confirm evidence: presence booleans only, never content.
  assert.equal(confirmed.evidence.resolvedValuePresent, true)
  assert.equal(confirmed.evidence.resolvedAuxValuePresent, true)
  assert.equal(JSON.stringify(confirmed).includes('entered-value'), false, 'V1: confirm response carries no value content')

  // Stored (trimmed) in the ledger's own human band.
  const raw = ledgerRows(env.records)[0]
  assert.equal(raw.data.resolvedValue, 'entered-value', 'V1: the value is stored trimmed')
  assert.equal(raw.data.resolvedAuxValue, 'entered-aux')

  // Queue: presence flags true, contents absent.
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  assert.equal(list.rows[0].resolvedValuePresent, true)
  assert.equal(list.rows[0].resolvedAuxValuePresent, true)
  assert.equal(list.rows[0].notesPresent, true)
  assert.equal(JSON.stringify(list).includes('entered-value'), false, 'V1: the queue stays values-free')

  // THE one sanctioned content surface: the per-decision operator read.
  const read = await readConfirmationDecisionValueEntry(scopedCall(env, { decisionId }))
  assert.equal(read.mode, 'confirmation_decision_value_entry')
  assert.deepEqual(read.valueEntry, {
    resolvedValue: 'entered-value',
    resolvedAuxValue: 'entered-aux',
    notes: 'entered-note',
  })
  assert.equal(read.resolutionAction, RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS)
  assert.equal(Object.prototype.hasOwnProperty.call(read, 'rowIdentity'), false, 'V1: the operator read still hides the value-bearing system cells')
  assert.equal(JSON.stringify(read).includes('P-001'), false, 'V1: projectNo does not cross the operator read')

  await rejectsWithCode(
    () => readConfirmationDecisionValueEntry(scopedCall(env, { decisionId: 'sha256:0000000000000000000000000000dead' })),
    'CONFIRMATION_DECISION_NOT_FOUND',
    'V1 unknown decisionId read',
  )

  // Whitespace-only entry is ABSENT, not stored: fresh decision, blank value.
  const blankEnv = ledgerEnv()
  await reconcileConfirmationDecisions(scopedCall(blankEnv, {
    projectNo: 'P-001',
    plan: planOf([duplicateHold('KEY-B')]),
    sourceRevision: 'rev-1',
  }))
  const blankPending = await listConfirmationDecisions(scopedCall(blankEnv, { projectNo: 'P-001' }))
  const blankConfirmed = await confirmConfirmationDecision(scopedCall(blankEnv, {
    decisionId: blankPending.rows[0].decisionId,
    inputFingerprint: blankPending.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
    resolvedValue: '   ',
  }))
  assert.equal(blankConfirmed.evidence.resolvedValuePresent, false, 'V1: whitespace-only is absent, not a stored empty value')
  assert.equal(ledgerRows(blankEnv.records)[0].data.resolvedValue, undefined)
}

// ── V2: value LEAK canary — the marker crosses NO surface but the operator
// read, and NO error payload, while provably present in the raw rows ────────

async function testV2ValueLeakCanaryAcrossSurfacesAndErrors() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  await reconcileConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' }))
  const pending = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const { decisionId, inputFingerprint } = pending.rows[0]

  const errorSurfaces = []
  async function captureError(promiseFactory, label) {
    try {
      await promiseFactory()
      assert.fail(`${label}: expected a refusal`)
    } catch (error) {
      assert.ok(error instanceof StockPreparationConfirmationDecisionError, `${label}: ${error && error.message}`)
      errorSurfaces.push([label, JSON.stringify({ name: error.name, code: error.code, message: error.message, details: error.details })])
      return error
    }
  }

  // A refused entry whose CONTENT carries the marker: the refusal must name
  // the column and the length, never the content.
  const overlong = await captureError(
    () => confirmConfirmationDecision(scopedCall(env, {
      decisionId,
      inputFingerprint,
      resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
      confirmedBy: 'admin-user',
      resolvedValue: `${LEAK_MARKER}-${'x'.repeat(4001)}`,
    })),
    'over-length marker value',
  )
  assert.equal(overlong.code, 'CONFIRMATION_DECISION_VALUE_INVALID')

  // The accepted entry: marker in BOTH value columns and the notes.
  const confirmed = await confirmConfirmationDecision(scopedCall(env, {
    decisionId,
    inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
    confirmedBy: 'admin-user',
    notes: `note-${LEAK_MARKER}`,
    resolvedValue: `value-${LEAK_MARKER}`,
    resolvedAuxValue: `aux-${LEAK_MARKER}`,
  }))

  // NEGATIVE CONTROL: the marker IS in the underlying store.
  assert.ok(JSON.stringify(env.records.rows(LEDGER_SHEET)).includes(LEAK_MARKER), 'V2 negative control: marker present in raw rows')

  // Errors thrown AFTER the values exist (the row they refuse CARRIES the marker).
  await captureError(
    () => confirmConfirmationDecision(scopedCall(env, {
      decisionId,
      inputFingerprint,
      resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      confirmedBy: 'admin-user',
    })),
    'double confirm over marker-bearing row',
  )

  // Every machine surface: confirm response, reconcile replay, queue, readback.
  const surfaces = [
    ['confirm response', JSON.stringify(confirmed)],
    ['reconcile replay', JSON.stringify(await reconcileConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' })))],
    ['queue projection', JSON.stringify(await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' })))],
    ['planner readback', JSON.stringify(await loadConfirmedDuplicatePolicyReview(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' })))],
    ...errorSurfaces,
  ]
  for (const [label, serialized] of surfaces) {
    assert.equal(serialized.includes(LEAK_MARKER), false, `V2: value content leaked through ${label}`)
  }

  // The ONE sanctioned surface carries it — the boundary is a decision, not an
  // accident, so the test states it positively.
  const read = await readConfirmationDecisionValueEntry(scopedCall(env, { decisionId }))
  assert.equal(read.valueEntry.resolvedValue, `value-${LEAK_MARKER}`)
}

// ── S1: accept_current end to end — the group holds under the NAMED
// source_correction_required reason; nothing resolves, nothing is written ───

async function testS1AcceptCurrentHoldsGroupUnderNamedReasonEndToEnd() {
  const storage = createMemoryStorage()
  const sourceAdapter = createSourceAdapter(duplicateRootPlmData())
  const canonicalRecords = createCanonicalRecordsApi()
  const ledger = ledgerEnv()
  const action = normalizeStockPreparationActionConfig({
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    source: { externalSystemId: 'plm_source_1', kind: 'data-source:sql-readonly' },
    target: { sheetId: 'sheet_stock', objectId: 'stockPreparationMain' },
  })
  const confirmationDecisionResolver = async ({ projectNo, plan, sourceRevision }) =>
    loadConfirmedDuplicatePolicyReview(scopedCall(ledger, { projectNo, plan, sourceRevision }))
  const dryRunInput = () => ({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter,
    recordsApi: canonicalRecords,
    tokenStore: storage,
    policyStore: storage,
    confirmationDecisionResolver,
  })

  const prepared = await prepareStockPreparationConfirmationDecisions({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter,
    recordsApi: canonicalRecords,
    policyStore: storage,
  })
  await reconcileConfirmationDecisions(scopedCall(ledger, {
    projectNo: 'P-001',
    plan: prepared.plan,
    sourceRevision: prepared.revision,
  }))
  const queue = await listConfirmationDecisions(scopedCall(ledger, { projectNo: 'P-001', status: STATUSES.PENDING }))
  await confirmConfirmationDecision(scopedCall(ledger, {
    decisionId: queue.rows[0].decisionId,
    inputFingerprint: queue.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.ACCEPT_CURRENT,
    confirmedBy: 'admin-user',
    resolvedValue: 'reference note for the standing state',
  }))

  // The confirmed accept_current is consulted, holds the group under its NAMED
  // reason, and RELEASES NOTHING: no add decisions, no canonical write, the
  // run stays manual_confirm_required.
  const held = await dryRunStockPreparationAction(dryRunInput())
  assert.equal(held.status, 'manual_confirm_required', 'S1: accept_current never flips the run to ready')
  assert.equal(held.counts.manual_confirm, 1)
  assert.equal(held.counts.add, 0)
  assert.equal(held.evidence.confirmationDecision.matchedPolicyCount, 1, 'S1: the decision WAS consulted — this hold is decided, not pending')
  assert.equal(held.evidence.confirmationDecision.conflictingPolicyCount, 0)
  const resolution = held.evidence.plan.duplicateExpandedKeyResolution
  assert.equal(resolution.resolvedGroupCount, 0, 'S1: nothing resolves into write decisions')
  assert.equal(resolution.heldGroupCount, 1)
  assert.deepEqual(resolution.heldReasonCounts, { source_correction_required: 1 },
    'S1: the group holds under the NAMED human-decided reason, not the anonymous default_hold')
  assert.equal(resolution.heldPolicies[0].policy, 'source_correction_required')
  assert.equal(resolution.heldPolicies[0].scope, 'table_scope')
  assert.equal(canonicalRecords.rows.length, 0, 'S1: zero canonical writes')
  assert.equal(JSON.stringify(held.evidence).includes(LEAK_MARKER), false)
  assert.equal(JSON.stringify(held.evidence).includes('reference note'), false, 'S1: the entered value stays out of dry-run evidence')
}

// ── S2: manual_hold end to end — parked, distinguishable, never released by
// the readback; a fingerprint change supersedes it like any decision ────────

async function testS2ManualHoldParksGroupAndSupersedesOnFingerprintChange() {
  const env = ledgerEnv()
  const plan = planOf([duplicateHold('KEY-A')])
  const call = (sourceRevision) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision,
  }))
  await call('rev-1')
  const pending = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  await confirmConfirmationDecision(scopedCall(env, {
    decisionId: pending.rows[0].decisionId,
    inputFingerprint: pending.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.MANUAL_HOLD,
    confirmedBy: 'admin-user',
    notes: 'parked pending supplier callback',
    resolvedValue: 'intended value once unparked',
  }))

  // The readback EMITS the non-resolving hold policy — never silence, so a
  // contrary durable release for the same fingerprint has to DISAGREE at the
  // merge instead of winning by default; and never keep_multiple_rows.
  const review = await loadConfirmedDuplicatePolicyReview(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' }))
  assert.equal(review.policies.length, 1)
  assert.equal(review.policies[0].policy, 'hold', 'S2: manual_hold maps to the non-resolving hold policy')

  // Queue projection: human-parked is DISTINGUISHABLE from pending.
  const parkedList = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  assert.deepEqual(parkedList.byStatus, { confirmed: 1 })
  assert.deepEqual(parkedList.byResolutionAction, { manual_hold: 1 })
  assert.equal(parkedList.parkedCount, 1, 'S2: parkedCount singles out confirmed x manual_hold')
  assert.equal(parkedList.rows[0].status, STATUSES.CONFIRMED)
  assert.equal(parkedList.rows[0].resolutionAction, RESOLUTION_ACTIONS.MANUAL_HOLD)
  assert.equal(parkedList.rows[0].resolvedValuePresent, true)

  // The parked decision is CONFIRMED — reconcile replay treats it as settled,
  // not as an open question.
  const replay = await call('rev-1')
  assert.equal(replay.counts.existing, 1)
  assert.equal(replay.counts.confirmed, 1)
  assert.equal(replay.counts.created, 0)

  // Q5-A: a fingerprint change supersedes the PARKED row exactly like any
  // other decision — parked-on-stale-input never survives as parked.
  const moved = await call('rev-2')
  assert.equal(moved.counts.superseded, 1, 'S2: the parked row is superseded by the fingerprint change')
  assert.equal(moved.counts.created, 1)
  const after = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  assert.deepEqual(after.byStatus, { pending: 1, superseded: 1 })
  assert.equal(after.parkedCount, 0, 'S2: a superseded park is no longer a standing park')
  // ... and the stale park never releases nor parks the NEW input: no policy
  // for rev-2 until a human decides again.
  assert.deepEqual((await loadConfirmedDuplicatePolicyReview(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-2' }))).policies, [])
}

// ── end to end: dry-run -> reconcile -> confirm -> downgraded dry-run ───────
// (The canonical-side fakes mirror stock-preparation-table-actions.test.cjs.)

function createMemoryStorage() {
  const map = new Map()
  return {
    map,
    async get(key) { return map.get(key) || null },
    async set(key, value) { map.set(key, clone(value)) },
    async delete(key) { map.delete(key) },
  }
}

function duplicateRootPlmData() {
  return {
    DN_PDM_PathExAttrInfo: [{ FileCode: 'P-001', Parent_OBJ_ID: 'PATH-1' }],
    DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-1' }],
    DN_PDM_OrderHeadInfo: [{ OBJ_ID: 'ORDER-1', path_id: 'PATH-1' }],
    DN_PDM_OrderDetailInfo: [
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '2', sort_id: '10' },
      { order_id: 'ORDER-1', part_id: 'PART-A', quantity: '3', sort_id: '20' },
    ],
    DN_PDM_PartLibraryInfo: [{ OBJ_ID: 'PART-A', IdentityNo: 'A-001', IdentityName: 'Assembly', Material: 'Steel', SysVer: 'V1' }],
    DN_PDM_BomHeadInfo: [],
    DN_PDM_BomDetailsInfo: [],
  }
}

function createSourceAdapter(data) {
  return {
    async read(input = {}) {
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
      }
    },
  }
}

function createCanonicalRecordsApi() {
  const rows = []
  return {
    rows,
    async queryRecords(input = {}) {
      return rows
        .filter((record) => record.sheetId === input.sheetId)
        .filter((record) => Object.entries(input.filters || {}).every(([field, value]) => record.data[field] === value))
        .slice(input.offset || 0, (input.offset || 0) + (input.limit || 1000))
        .map(clone)
    },
    async createRecord(input = {}) {
      const record = { id: `rec_${rows.length + 1}`, sheetId: input.sheetId, version: 1, data: { ...(input.data || {}) } }
      rows.push(record)
      return clone(record)
    },
    async patchRecord(input = {}) {
      const record = rows.find((row) => row.sheetId === input.sheetId && row.id === input.recordId)
      if (!record) throw new Error(`record not found: ${input.recordId}`)
      record.version += 1
      record.data = { ...record.data, ...(input.changes || {}) }
      return clone(record)
    },
  }
}

async function testEndToEndConfirmedDecisionDowngradesTheDuplicateHold() {
  const storage = createMemoryStorage()
  const sourceAdapter = createSourceAdapter(duplicateRootPlmData())
  const canonicalRecords = createCanonicalRecordsApi()
  const ledger = ledgerEnv()
  const action = normalizeStockPreparationActionConfig({
    actionId: PLM_STOCK_PREPARATION_ACTION_ID,
    source: { externalSystemId: 'plm_source_1', kind: 'data-source:sql-readonly' },
    target: { sheetId: 'sheet_stock', objectId: 'stockPreparationMain' },
  })
  // The route-side seam, reproduced: server-held, threaded as a parameter.
  const confirmationDecisionResolver = async ({ projectNo, plan, sourceRevision }) =>
    loadConfirmedDuplicatePolicyReview(scopedCall(ledger, { projectNo, plan, sourceRevision }))
  const dryRunInput = () => ({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter,
    recordsApi: canonicalRecords,
    tokenStore: storage,
    policyStore: storage,
    confirmationDecisionResolver,
  })

  // 1) Un-ledgered: the duplicate group holds; no ledger evidence key appears.
  const held = await dryRunStockPreparationAction(dryRunInput())
  assert.equal(held.status, 'manual_confirm_required')
  assert.equal(held.counts.manual_confirm, 1)
  assert.equal(held.counts.add, 0)
  assert.equal(Object.prototype.hasOwnProperty.call(held.evidence, 'confirmationDecision'), false,
    'no ledger match -> evidence is byte-identical to the pre-ledger shape')

  // 2) Reconcile: the SERVER re-plans and ledgers the hold.
  const prepared = await prepareStockPreparationConfirmationDecisions({
    action,
    parameters: { projectNo: 'P-001' },
    sourceAdapter,
    recordsApi: canonicalRecords,
    policyStore: storage,
  })
  assert.equal(prepared.plan.counts.manual_confirm, 1)
  const reconciled = await reconcileConfirmationDecisions(scopedCall(ledger, {
    projectNo: 'P-001',
    plan: prepared.plan,
    sourceRevision: prepared.revision,
  }))
  assert.equal(reconciled.counts.created, 1)

  // 3) Pending is NOT enough: the hold still stands.
  const stillHeld = await dryRunStockPreparationAction(dryRunInput())
  assert.equal(stillHeld.status, 'manual_confirm_required')
  assert.equal(stillHeld.counts.manual_confirm, 1)

  // 4) Human confirms keep_multiple_rows (queue -> confirm, values-free ids only).
  const queue = await listConfirmationDecisions(scopedCall(ledger, { projectNo: 'P-001', status: STATUSES.PENDING }))
  assert.equal(queue.rowCount, 1)
  await confirmConfirmationDecision(scopedCall(ledger, {
    decisionId: queue.rows[0].decisionId,
    inputFingerprint: queue.rows[0].inputFingerprint,
    resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
    confirmedBy: 'admin-user',
  }))

  // 5) The confirmed decision downgrades the hold: the group resolves into two
  //    discriminated add decisions; nothing else moved.
  const resolved = await dryRunStockPreparationAction(dryRunInput())
  assert.equal(resolved.status, 'ready')
  assert.equal(resolved.counts.manual_confirm, 0)
  assert.equal(resolved.counts.add, 2)
  const resolution = resolved.evidence.plan.duplicateExpandedKeyResolution
  assert.equal(resolution.resolvedGroupCount, 1)
  assert.equal(resolution.resolvedRowCount, 2)
  assert.equal(resolution.resolvedPolicies[0].policy, 'keep_multiple_rows')
  assert.equal(resolved.evidence.confirmationDecision.matchedPolicyCount, 1)
  assert.equal(resolved.evidence.confirmationDecision.conflictingPolicyCount, 0)
  assert.equal(resolved.evidence.confirmationDecision.inputRevision, prepared.revision,
    'the ledger consultation is bound to the SAME pre-merge revision reconcile stored')
  assert.equal(JSON.stringify(resolved.evidence).includes('P-001'), false, 'dry-run evidence stays values-free')
  assert.equal(JSON.stringify(resolved.evidence).includes('PART-A'), false, 'dry-run evidence hides source ids')

  // 6) The canonical sheet was never touched by any ledger step: only the
  //    LEDGER sheet holds new rows; the canonical fake saw no writes at all.
  assert.equal(canonicalRecords.rows.length, 0, 'dry-run/reconcile/confirm wrote no canonical row')
  assert.equal(ledger.records.rows(LEDGER_SHEET).length, 1)
}

// ── O1-B: the ANONYMOUS hold families reach the ledger ──────────────────────
//
// RED-witnessed guards (mutation table in the landing commit body):
//   O1B-L1  identity-capable anonymous families ledger as PENDING rows, and a
//           REPEAT RECONCILE over the same source state reproduces the same
//           decisionId per family — zero row growth
//   O1B-L2  a change in how many holds sit on one identity supersedes and
//           reopens; a stale acknowledgement never rides the new input
//   O1B-L3  the reserved identity namespace is fenced in BOTH directions
//   O1B-L4  an anonymous-family row can NEVER downgrade a hold: the readback
//           structurally cannot receive one, and confirming one changes nothing
//   O1B-L5  identity-less anonymous holds stay un-ledgered under their own
//           explicit deferral marker, disjoint from the out-of-scope tally

const KEYED_OUT_OF_SCOPE_HOLD = Object.freeze({
  decision: 'manual_confirm',
  conflictSummary: { type: 'lineage_mismatch' },
  idempotencyKey: 'KEY-L',
  changedFields: ['path'],
  source: 'existing_row',
})

// Built by the REAL planner, so the identities under test are the ones
// production would derive — not hand-written fixtures that could drift from it.
function anonymousPlan({ missingComponentCount = 2 } = {}) {
  const rowErrors = []
  for (let i = 0; i < missingComponentCount; i += 1) {
    // Same (type, field, depth): ONE locus, N holds. The expander attaches no
    // per-row discriminator, so folding is the honest granularity.
    rowErrors.push({ type: 'missing_component', field: 'OBJ_ID', depth: 2 })
  }
  rowErrors.push({ type: 'SOURCE_VALUE_NOT_A_NUMBER', target: 'ext_weight', sourceColumn: 'WGT', expectedType: 'number', depth: 0 })
  // Identity-less: the unvalidated umbrella fallback carries nothing at all.
  rowErrors.push({ message: 'only a message' })
  const plan = planStockPreparationConflicts({
    // keyless expanded row WITH lineage -> `row` granularity identity
    expandedRows: [{ projectNo: 'P-001', componentSourceId: 'PART-NOKEY', path: '["PART-NOKEY"]', depth: 0 }],
    // keyless existing row with NO discriminator -> identity-less deferral
    existingRows: [{ active: true }],
    rowErrors,
    runId: 'run-o1b',
    plannedAt: '2026-06-04T09:00:00.000Z',
  })
  // A KEYED out-of-scope hold rides along, so the three evidence buckets can be
  // asserted disjoint rather than merely non-empty.
  plan.decisions.push(clone(KEYED_OUT_OF_SCOPE_HOLD))
  return plan
}

async function testO1bAnonymousFamiliesLedgerAsPendingAndRepeatReconcileIsStable() {
  const env = ledgerEnv()
  const call = (plan) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
  }))

  const first = await call(anonymousPlan())
  // One decision row per DERIVED IDENTITY: the keyless row, the folded
  // missing_component locus, and the coercion cell.
  assert.equal(first.counts.created, 3)
  assert.equal(first.counts.pending, 3)
  assert.deepEqual(first.evidence.anonymousHoldIdentity.ledgeredByFamily, {
    missing_expanded_idempotency_key: 1,
    missing_component: 1,
    SOURCE_VALUE_NOT_A_NUMBER: 1,
  })
  assert.equal(first.evidence.anonymousHoldIdentity.ledgeredDecisionCount, 3)
  assert.equal(first.evidence.anonymousHoldIdentity.ledgeredHoldCount, 4, 'the locus folded 2 holds into 1 row, and says so')

  // O1B-L5: the three buckets are disjoint and each names families + counts only.
  assert.deepEqual(first.evidence.anonymousHoldIdentity.deferredByFamily, {
    missing_existing_idempotency_key: 1,
    c2_row_error: 1,
  })
  assert.equal(first.evidence.anonymousHoldIdentity.deferralCode, 'ANONYMOUS_HOLD_IDENTITY_UNAVAILABLE')
  assert.deepEqual(first.evidence.outOfScopeManualConfirm, { lineage_mismatch: 1 })
  assert.equal(ledgerRows(env.records).length, 3)

  // VALUES-FREE: the marker carries family tokens and counts, nothing else.
  const marker = JSON.stringify(first.evidence.anonymousHoldIdentity)
  for (const secret of ['PART-NOKEY', 'OBJ_ID', 'WGT', 'ext_weight', 'P-001']) {
    assert.equal(marker.includes(secret), false, `evidence marker must not carry ${secret}`)
  }

  // O1B-L1 proper: a SECOND reconcile built from an equal-but-independent plan
  // must reproduce every decisionId. Without reconcile-reproducibility the rows
  // would churn and no supersede/reopen semantics could hold.
  const before = ledgerRows(env.records).map((row) => row.data.decisionId).sort()
  const replay = await call(anonymousPlan())
  assert.equal(replay.counts.created, 0, 'O1B-L1: repeat reconcile creates nothing')
  assert.equal(replay.counts.existing, 3)
  assert.equal(replay.counts.superseded, 0)
  assert.equal(replay.counts.orphanSuperseded, 0, 'anonymous rows are in the candidate set, so the sweep leaves them alone')
  const after = ledgerRows(env.records).map((row) => row.data.decisionId).sort()
  assert.deepEqual(after, before, 'the same source state reproduces the same decisionIds')
  assert.equal(ledgerRows(env.records).length, 3)

  // Every anonymous row is addressed by a NAMESPACED HASH — the source ids that
  // went into it never come back out of the stored cell.
  for (const row of ledgerRows(env.records)) {
    assert.ok(row.data.rowIdentity.startsWith(ANONYMOUS_HOLD_IDENTITY_PREFIX))
    for (const secret of ['PART-NOKEY', 'OBJ_ID', 'WGT']) {
      assert.equal(row.data.rowIdentity.includes(secret), false)
    }
  }
}

async function testO1bOccurrenceCountChangeSupersedesTheLocusRow() {
  // O1B-L2. Repairing 1 of 2 errors on a locus is a material change: the same
  // stableDecisionKey must open a NEW pending row, never keep riding the old
  // acknowledgement.
  const env = ledgerEnv()
  const call = (plan) => reconcileConfirmationDecisions(scopedCall(env, {
    projectNo: 'P-001',
    plan,
    sourceRevision: 'rev-1',
    now: () => new Date('2026-08-29T10:00:00.000Z'),
  }))

  await call(anonymousPlan({ missingComponentCount: 2 }))
  const second = await call(anonymousPlan({ missingComponentCount: 1 }))
  assert.equal(second.counts.superseded, 1, 'the 2-occurrence locus row is superseded')
  assert.equal(second.counts.created, 1, 'a fresh pending row opens for the 1-occurrence locus')

  const locusRows = ledgerRows(env.records).filter((row) => row.data.conflictType === 'missing_component')
  assert.equal(locusRows.length, 2)
  assert.equal(new Set(locusRows.map((row) => row.data.stableDecisionKey)).size, 1, 'same logical decision, new input')
  assert.equal(new Set(locusRows.map((row) => row.data.inputFingerprint)).size, 2, 'occurrenceCount is bound into the fingerprint')

  // Repairing them ALL removes the conflict from the plan entirely, and the
  // orphan sweep closes the row rather than leaving it pending forever.
  const third = await call(anonymousPlan({ missingComponentCount: 0 }))
  assert.equal(third.counts.orphanSuperseded, 1)
  const stillPending = ledgerRows(env.records).filter((row) => row.data.status === STATUSES.PENDING)
  assert.equal(stillPending.some((row) => row.data.conflictType === 'missing_component'), false)
}

async function testO1bIdentityNamespaceIsFencedBothWays() {
  // O1B-L3. stableDecisionKey folds rowIdentity in, so a row crossing between
  // the two addressing schemes would claim (or be claimed by) somebody else's
  // decision history. Both directions refuse, with one fixed code.
  const env = ledgerEnv()
  const forged = `${ANONYMOUS_HOLD_IDENTITY_PREFIX}row:sha256:${'0'.repeat(32)}`

  await rejectsWithCode(
    () => reconcileConfirmationDecisions(scopedCall(env, {
      projectNo: 'P-001',
      plan: planOf([duplicateHold(forged)]),
      sourceRevision: 'rev-1',
    })),
    'CONFIRMATION_DECISION_IDENTITY_NAMESPACE_VIOLATION',
    'an idempotencyKey may not impersonate a derived identity',
  )

  await rejectsWithCode(
    () => reconcileConfirmationDecisions(scopedCall(env, {
      projectNo: 'P-001',
      plan: planOf([{
        decision: 'manual_confirm',
        conflictSummary: { type: 'missing_component' },
        changedFields: [],
        source: 'c2_row_error',
        derivedRowIdentity: 'not-namespaced',
      }]),
      sourceRevision: 'rev-1',
    })),
    'CONFIRMATION_DECISION_IDENTITY_NAMESPACE_VIOLATION',
    'a derived identity must self-identify by its reserved prefix',
  )

  assert.equal(ledgerRows(env.records).length, 0, 'a refused plan writes nothing')

  // Structural non-collision, not a probabilistic one: a real idempotencyKey is
  // a JSON object literal, so it can never begin with the reserved prefix.
  const realKey = JSON.stringify({ projectNo: 'P-001', componentSourceId: 'PART-A', parentSourceId: null, path: ['PART-A'] })
  assert.equal(realKey.startsWith(ANONYMOUS_HOLD_IDENTITY_PREFIX), false)
  assert.equal(realKey[0], '{')
}

async function testO1bAnonymousRowsCanNeverDowngradeAHold() {
  // O1B-L4. This is the load-bearing boundary of the whole cut: O1-B adds
  // IDENTITY, never write capability.
  const env = ledgerEnv()
  const plan = anonymousPlan()
  await reconcileConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', plan, sourceRevision: 'rev-1' }))

  // Structural half: the readback destructures `candidates`, and anonymous rows
  // are not in it. It cannot filter them out because it never receives them.
  const derived = deriveDecisionCandidates({ projectNo: 'P-001', plan, sourceRevision: 'rev-1' })
  assert.equal(derived.candidates.length, 0, 'no duplicate_expanded_key hold in this plan')
  assert.equal(derived.anonymousCandidates.length, 3)
  for (const candidate of derived.anonymousCandidates) {
    assert.equal(Object.prototype.hasOwnProperty.call(candidate, 'duplicateGroupFingerprint'), false,
      'an anonymous candidate must not carry the field the policy readback consumes')
  }

  // Runtime half #1: the EXISTING confirm boundary already refuses any conflict
  // type outside the first cut, so an anonymous row is ledgered as a visible
  // PENDING queue entry that cannot even be confirmed yet. O1-B leaves that
  // boundary untouched — this cut adds identity, not a resolution surface.
  const list = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001', status: STATUSES.PENDING }))
  assert.equal(list.rows.length, 3)
  for (const row of list.rows) {
    await rejectsWithCode(
      () => confirmConfirmationDecision(scopedCall(env, {
        decisionId: row.decisionId,
        inputFingerprint: row.inputFingerprint,
        resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
        confirmedBy: 'admin-user',
      })),
      'CONFIRMATION_DECISION_ACTION_CONFLICT_MISMATCH',
      'an anonymous-family row has no implemented resolution action',
    )
  }

  // Runtime half #2: the readback wall must NOT depend on that confirm guard.
  // Seed an anonymous row that is already CONFIRMED with the resolving policy —
  // whatever future path might produce one — alongside a genuine duplicate hold
  // so the readback actually queries instead of returning early. It must still
  // emit no policy for the anonymous row.
  const anonymousCandidate = derived.anonymousCandidates[0]
  const planWithDuplicate = anonymousPlan()
  planWithDuplicate.decisions.push(duplicateHold('KEY-A'))
  const forcedEnv = ledgerEnv({
    rows: [seedLedgerRow({
      decisionId: anonymousCandidate.decisionId,
      stableDecisionKey: anonymousCandidate.stableDecisionKey,
      projectNo: 'P-001',
      rowIdentity: anonymousCandidate.rowIdentity,
      conflictType: anonymousCandidate.conflictType,
      inputFingerprint: anonymousCandidate.inputFingerprint,
      sourceRevision: 'rev-1',
      status: STATUSES.CONFIRMED,
      resolutionAction: RESOLUTION_ACTIONS.KEEP_MULTIPLE_ROWS,
      openedAt: '2026-08-29T10:00:00.000Z',
      confirmedBy: 'admin-user',
      confirmedAt: '2026-08-29T10:00:00.000Z',
    }, 'rec-forced-anonymous')],
  })
  const forcedReview = await loadConfirmedDuplicatePolicyReview(scopedCall(forcedEnv, {
    projectNo: 'P-001',
    plan: planWithDuplicate,
    sourceRevision: 'rev-1',
  }))
  assert.deepEqual(forcedReview.policies, [], 'O1B-L4: even a CONFIRMED anonymous row downgrades nothing')

  // The queue projection stays values-free for the new rows too.
  const queue = await listConfirmationDecisions(scopedCall(env, { projectNo: 'P-001' }))
  const serialized = JSON.stringify(queue)
  for (const secret of ['PART-NOKEY', 'OBJ_ID', 'WGT', 'rowIdentity']) {
    assert.equal(serialized.includes(secret), false, `queue surface must not carry ${secret}`)
  }
}

async function testParentReceiptsStayOutOfDataConflictsAndCounts() {
  const projectNo = 'P-001'
  const defaults = { projectNo, status: STATUSES.CONFIRMED, conflictType: 'parent_change' }
  const env = ledgerEnv({ rows: [
    seedLedgerRow({ ...defaults, decisionId: 'copy', resolutionAction: 'copy', resolvedAuxValue: 'applying' }, 'a'),
    seedLedgerRow({ ...defaults, decisionId: 'leave', resolutionAction: 'leave', resolvedAuxValue: 'done' }, 'b'),
    seedLedgerRow({ ...defaults, conflictType: FIRST_CUT_CONFLICT_TYPE, decisionId: 'dup', resolutionAction: 'manual_hold' }, 'c'),
    seedLedgerRow({ projectNo, decisionId: 'missing', status: STATUSES.PENDING, conflictType: 'missing_component' }, 'd'),
    seedLedgerRow({ ...defaults, conflictType: 'carry_reattach_requires_confirm', decisionId: 'carry', resolutionAction: 'carry_via_confirm' }, 'e'),
  ] })
  for (const status of [undefined, STATUSES.CONFIRMED]) {
    const queue = await listConfirmationDecisions(scopedCall(env, { projectNo, status }))
    assert.deepEqual(queue.rows.map(row => row.decisionId).sort(), status ? ['carry', 'dup'] : ['carry', 'dup', 'missing'])
    assert.equal(queue.rowCount, status ? 2 : 3)
    assert.deepEqual(queue.byStatus, status ? { confirmed: 2 } : { confirmed: 2, pending: 1 })
    assert.deepEqual(queue.byResolutionAction, { carry_via_confirm: 1, manual_hold: 1 })
    assert.equal(queue.parkedCount, 1)
  }
}

async function testParentHistoryDoesNotConsumeLedgerPageBudget() {
  const projectNo = 'P-001'
  const input = { projectNo, plan: planOf([duplicateHold('KEY-A')]), sourceRevision: 'rev-1' }
  const { candidates: [candidate] } = deriveDecisionCandidates(input)
  const history = seedLedgerRow({
    projectNo, conflictType: 'parent_change', status: STATUSES.CONFIRMED,
    resolutionAction: 'copy', resolvedAuxValue: 'done',
  }, 'history')
  for (const supportsFilterValueLists of [false, true]) {
    const env = ledgerEnv({ rows: [
      seedLedgerRow({ ...candidate, status: STATUSES.CONFIRMED, resolutionAction: 'keep_multiple_rows' }, 'dup'),
      seedLedgerRow({ projectNo, status: STATUSES.PENDING, conflictType: 'missing_component', decisionId: 'missing' }, 'orphan'),
    ] })
    env.records.supportsFilterValueLists = supportsFilterValueLists
    // Model 25,000 receipts preceding the two legacy decisions. The host applies
    // physical field filters before LIMIT/OFFSET, including its optional = ANY.
    env.records.queryRecords = async ({ sheetId, filters, limit, offset }) => {
      const matches = row => Object.entries(filters).every(([field, value]) => {
        if (!Array.isArray(value)) return row.data[field] === value
        assert.ok(supportsFilterValueLists)
        return value.includes(row.data[field])
      })
      if (matches(history) && offset < 25000) {
        return Array.from({ length: limit }, (_, i) => ({ ...history, id: 'history-' + (offset + i) }))
      }
      return env.records.rows(sheetId).filter(matches).slice(offset, offset + limit)
    }
    const call = scopedCall(env, input)
    const policy = await loadConfirmedDuplicatePolicyReview(call)
    assert.deepEqual(policy.policies.map(entry => entry.policy), ['keep_multiple_rows'])
    const replay = await reconcileConfirmationDecisions(call)
    assert.equal(replay.counts.existing, 1)
    assert.equal(replay.counts.orphanSuperseded, 1)
    const queue = await listConfirmationDecisions(call)
    assert.deepEqual(queue.byStatus, { confirmed: 1, superseded: 1 })
  }
}

async function main() {
  const tests = [
    testLedgerHoldsNoCanonicalWriteCapability,
    testMigration077DefinesTheDbLevelLease,
    testInspectAndEnsureProvisionTheLedgerObject,
    testA01SameFingerprintReconcileReplayIsIdempotent,
    testA02FingerprintChangeSupersedesAndOldConfirmationDoesNotClearNewConflict,
    testA03OutOfScopeConflictAndUnknownActionRefusedWithZeroCanonicalWrites,
    testA04TwoIndependentReconcilersYieldOneActiveDecision,
    testW4aFingerprintReturnReopensSupersededRowAndClearsHumanDecision,
    testW4bVanishedConflictSweepClosesOrphanPendingRows,
    testW4cLeaseOverrunAbortsWithFixedCodeAndNoDuplicateActiveRows,
    testSoftProjectNoLookupNamesOneRowOrNothing,
    testConfirmRefusesUnregisteredMalformedAndStale,
    testConcurrentConfirmsKeepOneSubmission,
    testConfirmAcrossReconcile,
    testReconcileCannotOverwriteANewerDecision,
    testConfirmRequiresAUsableRecordVersion,
    testReadbackDowngradesOnlyConfirmedMatchingKeepMultipleRows,
    testQueueEndpointEmitsNoCellValues,
    testV1ValueEntryStoredAndReadOnlyThroughOperatorSurface,
    testV2ValueLeakCanaryAcrossSurfacesAndErrors,
    testS1AcceptCurrentHoldsGroupUnderNamedReasonEndToEnd,
    testS2ManualHoldParksGroupAndSupersedesOnFingerprintChange,
    testEndToEndConfirmedDecisionDowngradesTheDuplicateHold,
    testO1bAnonymousFamiliesLedgerAsPendingAndRepeatReconcileIsStable,
    testO1bOccurrenceCountChangeSupersedesTheLocusRow,
    testO1bIdentityNamespaceIsFencedBothWays,
    testO1bAnonymousRowsCanNeverDowngradeAHold,
    testParentReceiptsStayOutOfDataConflictsAndCounts,
    testParentHistoryDoesNotConsumeLedgerPageBudget,
  ]
  for (const test of tests) {
    await test()
    console.log(`  ${test.name} OK`)
  }
  console.log('stock-preparation-confirmation-decisions.test.cjs OK')
}

// S3 follow-ups 2 (item 5): the fail-closed runner (support/fail-closed-suite-runner.cjs) — `main` runs as one test
// under the exit sentinel and the whole-suite timeout, so a check that hangs can never end this suite with exit 0.
require('./support/fail-closed-suite-runner.cjs').runFailClosedMain('stock-preparation-confirmation-decisions.test.cjs', main)
