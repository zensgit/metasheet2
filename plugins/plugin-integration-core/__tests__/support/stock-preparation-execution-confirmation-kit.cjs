'use strict'

const assert = require('node:assert/strict')
const kit = require('./stock-preparation-refresh-store-kit.cjs')
const pairing = require('../../lib/stock-preparation-continuation-pairing.cjs')
const { REFRESH_STORE_TABLES: T, createStockPreparationContinuationStore } = require('../../lib/stock-preparation-continuation-store.cjs')

const DEFAULT_SCOPE = Object.freeze({ tenantId: 'tenant_a', sheetId: 'sheet_a', projectNo: 'order_a' })
const DEFAULT_CONFIRMED_AT = '2026-12-18T10:00:00.000Z'
const SOURCE_CONTENT_DIGEST = 'a'.repeat(32)

// The same in-memory DB kit as the recovery suite. Exercise the real confirmation, begin, finish and recovery
// transactions so neither the execution binding nor the fingerprint and absorption rules are reimplemented here.
function world({ scope = DEFAULT_SCOPE, store, db, confirmedAt = DEFAULT_CONFIRMED_AT } = {}) {
  const clock = kit.createClock(confirmedAt)
  if (store && !db) throw new Error('the injected store needs its matching synthetic database')
  db ??= kit.createFakeRefreshDb({ clock })
  store ??= createStockPreparationContinuationStore({ db, now: clock.now })
  const { bumpWithin } = kit.createFakeBumpWithin()
  const sourceContentDigest = SOURCE_CONTENT_DIGEST
  const fingerprint = (records) => pairing.changePlanFingerprintOf({ projectNo: scope.projectNo, records, sourceContentDigest })
  const scopedRows = (table) => db.rows(table).filter((item) =>
    item.tenant_id === scope.tenantId && item.sheet_id === scope.sheetId && item.project_no === scope.projectNo)

  async function confirm(records) {
    const holds = records.map((record) => {
      const hold = {
        kind: 'content_change', subject: { recordId: record.recordId }, confirmable: false,
        notConfirmableReason: 'needs_step5', detail: { ...record, reason: 'plm_system_refresh' },
      }
      return { ...hold, fingerprint: pairing.holdFingerprint(hold) }
    })
    await store.reconcileHolds({
      ...scope, holds, decisionVersionObserved: scopedRows(T.state)[0]?.decision_version || 0,
      computation: { lane: 'small_preview', suspended: true, generationToken: 'preview', sourceContentDigest },
    })
    const plan = await store.confirmChangePlan({
      ...scope, confirmedBy: 'private-puller',
      holds: scopedRows(T.hold).filter((item) => item.status === 'open').map(({ id, fingerprint }) => ({ id, fingerprint })),
      echo: { holdSetFingerprint: scopedRows(T.state)[0].hold_set_fingerprint, sourceContentDigest, planFingerprint: fingerprint(records) },
      sourceIdentity: { externalSystemId: 'private-system', sourceScopeDigest: 'private-source', readPlanDigest: 'private-read-plan' },
    }, { bumpWithin })
    return plan.changePlanId
  }
  async function begin(changePlanId) {
    return store.beginExecution({
      ...scope, lane: 'small_apply', startedBy: 'private-puller', tokenRevision: 'revision',
      guard: { leaseRunId: 'run', leaseId: 'lease', generationToken: 'token', generation: 1, fencingEpoch: 1 },
      planDigest: 'apply', plannedCounts: { update: 2 }, intent: kit.emptyIntentFor('apply'),
      refreshBinding: { continuations: [], changePlanId, holdSetFingerprint: null },
    })
  }
  const finish = (execution, status = 'succeeded', count = 1) => store.finishExecution({
    ...scope, executionId: execution.id, status, written: count, attemptedWrites: count,
  })
  async function execute(records) {
    const execution = await begin(await confirm(records))
    await finish(execution)
    return execution.id
  }
  const ctx = { store, scope, readSheetRows: () => assert.fail('history must not read the current sheet') }
  return { db, ctx, store, begin, finish, confirm, execute }
}

module.exports = { world, DEFAULT_SCOPE, DEFAULT_CONFIRMED_AT, SOURCE_CONTENT_DIGEST }
