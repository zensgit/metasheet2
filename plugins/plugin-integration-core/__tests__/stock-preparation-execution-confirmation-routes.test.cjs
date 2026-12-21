'use strict'

// Real route, scope, governance and continuation store on the synthetic project-sheet substrate.
const assert = require('node:assert/strict')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const { world, SOURCE_CONTENT_DIGEST } = require('./support/stock-preparation-execution-confirmation-kit.cjs')
const { REFRESH_STORE_TABLES } = require('../lib/stock-preparation-continuation-store.cjs')
const { changePlanFingerprintOf } = require('../lib/stock-preparation-continuation-pairing.cjs')
const { STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL } = require('../lib/stock-preparation-workbench-access.cjs')
const { REFRESH_DECISION_AUDIT } = require('../lib/stock-preparation-refresh-decisions.cjs')

const route = '/api/integration/stock-preparation/projects/:projectNo/refresh/executions/:executionId/confirmed-changes'
const tenantId = 'tenant-ec-a'
const projectNo = 'SYN-EC'
const puller = { id: 'u_ec', tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
const sentinel = 'synthetic-private-ec'
const confirmedAt = '2026-12-18T12:00:00.000Z'

function mount(options = {}) {
  const h = harness.mountProjectSheetRoutes({
    tenantId, projectNo, switchOn: true,
    refreshOptions: { lockOnRefreshDb: true },
    serviceExtras: {
      stockPreparationConfirmationDecisionLease: {
        async acquire() { return { leaseId: 'lease_ec' } }, async release() { return true }, async renew() { return true },
      },
      ...options,
    },
  })
  const { sheetId } = h.seedRegistryRow(projectNo)
  Object.assign(h.registryRows()[0], {
    pilot_enabled_at: new Date('2026-12-01T00:00:00Z'), pilot_enabled_by: 'u_admin', pilot_readiness_version: 1,
  })
  const read = (request = {}) => harness.call(h.routes, 'GET', route, {
    user: puller, params: { projectNo, executionId: h.refresh?.rows('execution')[0]?.id || 'unknown' }, ...request,
  })
  return { h, sheetId, read }
}

async function seed({ h, sheetId }) {
  const records = Array.from({ length: 21 }, (_, index) => ({
    recordId: 'rec_' + String(index).padStart(2, '0'), key: sentinel + index,
    fields: { totalQuantity: { before: 4, after: 6 }, componentSpec: { before: '20 mm', after: '25 mm' } },
  }))
  const planFingerprint = changePlanFingerprintOf({ projectNo, records, sourceContentDigest: SOURCE_CONTENT_DIGEST })
  const fixture = world({ scope: { tenantId, sheetId, projectNo }, store: h.refresh.store, db: h.refresh.db, confirmedAt })
  const executionId = await fixture.execute(records)
  const plan = h.refresh.rows('changePlan')[0]
  return { records, planFingerprint, executionId, planId: plan.id, confirmedAt: new Date(plan.confirmed_at).toISOString() }
}

const tests = []
tests.push(['puller reads only the original bound changes, one audited private page at a time', async () => {
  const st = mount()
  const { h, read } = st
  try {
    const { records, planFingerprint, executionId, planId, confirmedAt: recordedAt } = await seed(st)
    const rows = h.refresh.snapshot()
    const storage = Array.from(h.context.storage.keys())
    for (const offset of [0, 20]) {
      const res = await read({ authenticatedTenantId: tenantId, query: { tenantId, recordCursor: String(offset) } })
      assert.equal(res.statusCode, 200, JSON.stringify(res.body.error))
      assert.equal(res.headers['Cache-Control'], 'private, no-store')
      assert.deepEqual(res.body.data, {
        executionId, planFingerprint, confirmedAt: recordedAt, recordCount: 21, recordCursor: offset,
        nextCursor: offset === 0 ? 20 : null,
        queueEvidence: {
          firstOpenedAt: recordedAt, lastOpenedAt: recordedAt,
          holdCount: 21, directCount: 21, candidateCount: 0, relationshipCount: 0,
        },
        records: records.slice(offset, offset + 20).map(({ key, fields }) => ({ key, fields })),
      })
    }
    assert.equal(h.auditAppends.length, 2)
    assert.deepEqual(h.tenantDirectoryCalls, Array.from({ length: 4 }, () => ({ userId: puller.id, tenantId })))
    assert.deepEqual(h.auditAppends.map(entry => entry.detail.itemCount), [20, 1])
    for (const entry of h.auditAppends) {
      assert.equal(entry.mode, 'execution_confirmation_read')
      assert.equal(entry.action, REFRESH_DECISION_AUDIT.readAction)
      assert.equal(entry.actor, puller.id)
      assert.equal(entry.tenantId, tenantId)
      assert.deepEqual(entry.detail, { operation: entry.mode, total: 21, itemCount: entry.detail.itemCount, tenantClaimVerified: true })
      for (const token of [sentinel, '20 mm', '25 mm', planId, executionId, planFingerprint, 'queueEvidence', 'firstOpenedAt',
        'lastOpenedAt', 'holdCount', 'directCount', 'candidateCount', 'relationshipCount', h.refresh.rows('hold')[0].id]) {
        assert.ok(!JSON.stringify(entry).includes(token))
      }
    }
    assert.deepEqual(Array.from(h.context.storage.keys()), storage, 'does not create a read receipt')
    assert.equal(h.refresh.snapshot(), rows)
    assert.equal(h.records.calls.length + h.source.calls.length, 0)
  } finally { h.restore() }
}])

tests.push(['a missing queue link omits the summary and preserves the private confirmation and its original audit', async () => {
  const st = mount()
  const { h, read } = st
  try {
    const { planId } = await seed(st)
    const first = await read()
    const { queueEvidence, ...original } = first.body.data
    assert.equal(queueEvidence.holdCount, 21)
    const plan = h.refresh.db.tables.get(REFRESH_STORE_TABLES.changePlan).get(planId)
    plan.hold_ids[0] = 'private-unrelated-id'
    const second = await read()
    assert.equal(second.statusCode, 200)
    assert.deepEqual(second.body.data, original)
    assert.deepEqual(h.auditAppends[1].detail, h.auditAppends[0].detail)
    assert.ok(!JSON.stringify([second.body, h.auditAppends]).includes('private-unrelated-id'))
    assert.equal(h.records.calls.length + h.source.calls.length, 0)
  } finally { h.restore() }
}])

tests.push(['a failed queue lookup withholds the whole page without emitting a successful read audit or driver details', async () => {
  const st = mount()
  const { h, read } = st
  try {
    await seed(st)
    h.refresh.db.faults.select = ({ table, where }) => table === REFRESH_STORE_TABLES.hold
      && where.resolution === 'change_plan_confirmed' ? new Error(sentinel) : undefined
    const res = await read()
    assert.equal(res.statusCode, 503)
    assert.equal(res.body.data, undefined)
    assert.ok(!JSON.stringify(res.body).includes(sentinel))
    assert.deepEqual(h.auditAppends, [])
    assert.equal(h.records.calls.length + h.source.calls.length, 0)
  } finally { h.restore() }
}])

tests.push(['archived projects still allow audited confirmation history for a verified puller', async () => {
  const st = mount()
  try {
    const { h, read } = st
    await seed(st)
    Object.assign(h.registryRows()[0], { status: 'archived', archived_at: new Date('2026-12-19T00:00:00Z'), archived_by: 'u_admin' })
    const res = await read({ query: { recordCursor: '20' } })
    assert.equal(res.statusCode, 200)
    assert.equal(res.body.data.records.length, 1)
    assert.equal(h.auditAppends.length, 1)
    assert.equal(h.auditAppends[0].detail.tenantClaimVerified, false)
    assert.deepEqual(h.tenantDirectoryCalls, [puller, puller].map(({ id }) => ({ userId: id, tenantId })))
  } finally { st.h.restore() }
}])

tests.push(['refusal at entry does not audit a read that never took place', async () => {
  const st = mount()
  try {
    await seed(st)
    st.h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
    const res = await st.read({ authenticatedTenantId: tenantId })
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
    assert.equal(res.body.data, undefined)
    assert.deepEqual(st.h.auditAppends, [])
  } finally { st.h.restore() }
}])

tests.push(['revocation during the audit withholds the page and retains just the server read audit', async () => {
  const st = mount()
  try {
    const { h, read } = st
    const { planFingerprint, executionId, planId } = await seed(st)
    let member = true
    const events = []
    h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => {
      events.push(member ? 'allowed' : 'denied')
      return { member }
    }
    const audit = h.services.stockPreparationAuditStore
    const append = audit.append.bind(audit)
    audit.append = async entry => {
      const result = await append(entry)
      events.push('audited')
      member = false
      return result
    }
    const res = await read({ authenticatedTenantId: tenantId, query: { recordCursor: '20' } })
    assert.equal(res.statusCode, 403)
    assert.equal(res.body.error.code, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
    assert.equal(res.headers['Cache-Control'], 'private, no-store')
    assert.equal(res.body.data, undefined)
    assert.deepEqual(events, ['allowed', 'audited', 'denied'])
    assert.equal(h.auditAppends.length, 1)
    assert.deepEqual(h.auditAppends[0].detail, { operation: 'execution_confirmation_read', total: 21, itemCount: 1, tenantClaimVerified: true })
    const evidence = JSON.stringify([res.body, h.auditAppends])
    for (const token of [sentinel, '20 mm', '25 mm', planId, executionId, planFingerprint]) assert.ok(!evidence.includes(token))
    assert.equal(h.records.calls.length + h.source.calls.length, 0)
  } finally { st.h.restore() }
}])

tests.push(['the final check requires the same principal, tenant, pull tier and a working directory', async () => {
  for (const [change, status, code] of [
    ['principal', 403, 'OPERATOR_SCOPE_PRINCIPAL_UNKNOWN'],
    ['tenant', 403, 'OPERATOR_SCOPE_TENANT_MISMATCH'],
    ['tier', 403, 'OPERATOR_SCOPE_TIER_REQUIRED'],
    ['missing', 501, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE'],
    ['error', 503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE'],
  ]) {
    const st = mount()
    try {
      const { h, read } = st
      await seed(st)
      const user = { ...puller }
      const directory = h.services.tenantPrincipalDirectory
      const audit = h.services.stockPreparationAuditStore
      const append = audit.append.bind(audit)
      audit.append = async entry => {
        const result = await append(entry)
        if (change === 'principal') user.id = 'u_other'
        if (change === 'tenant') user.tenantId = 'tenant-ec-b'
        if (change === 'tier') user.permissions = [STOCK_PREP_READ, STOCK_PREP_OPERATE]
        if (change === 'missing') directory.verifyTenantMembership = undefined
        if (change === 'error') directory.verifyTenantMembership = async () => {
          throw Object.assign(new Error(sentinel), { status: 403, code: sentinel, details: { value: sentinel } })
        }
        return result
      }
      const res = await read({ user })
      assert.equal(res.statusCode, status, change)
      assert.equal(res.body.error.code, code, change)
      assert.equal(res.body.data, undefined)
      assert.ok(!JSON.stringify(res.body).includes(sentinel))
      assert.equal(h.auditAppends.length, 1)
      assert.equal(h.auditAppends[0].actor, puller.id)
      assert.equal(h.auditAppends[0].tenantId, tenantId)
    } finally { st.h.restore() }
  }
}])

tests.push(['denies permissions, tenant steering and untrusted selectors before any private response', async () => {
  const st = mount()
  const { h, read } = st
  try {
    const { planId } = await seed(st)
    assert.equal((await read({ user: undefined })).statusCode, 401)
    for (const user of [
      { ...puller, permissions: [STOCK_PREP_READ] },
      { ...puller, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] },
      { id: 'global', roles: ['admin'], permissions: ['integration:admin'] },
    ]) assert.equal((await read({ user })).statusCode, 403)
    assert.equal((await read({ query: { tenantId: 'tenant-ec-b' } })).statusCode, 403)
    for (const request of [
      { params: { projectNo, executionId: 'invalid/id' } }, { body: { planId } }, { body: [] },
      { query: { [sentinel]: 'x' } }, { query: { sheetId: st.sheetId } }, { query: { planId } },
      ...['', '01', '1', '-1', '40', '1e2', ['0'], { value: '0' }].map(recordCursor => ({ query: { recordCursor } })),
    ]) {
      const res = await read(request)
      assert.equal(res.statusCode, 400)
      assert.ok(!JSON.stringify(res.body).includes(sentinel))
    }
    assert.equal(h.auditAppends.length + h.records.calls.length + h.source.calls.length, 0)
  } finally { h.restore() }
}])

tests.push(['foreign execution, missing execution and unbound execution have the same refusal', async () => {
  let refusal
  for (const mismatch of [
    { tenant_id: 'tenant-ec-b', sheet_id: 'foreign-sheet', project_no: 'other' },
    { sheet_id: 'other-sheet', project_no: 'other' },
    { refresh_binding: {} },
  ]) {
    const st = mount()
    try {
      const { read, h } = st
      const { executionId } = await seed(st)
      Object.assign(h.refresh.db.tables.get(REFRESH_STORE_TABLES.execution).get(executionId), mismatch)
      const unknown = await read({ params: { projectNo, executionId: 'unknown' } })
      const actual = await read()
      assert.equal(actual.statusCode, 404)
      assert.equal(actual.body.error.code, 'STOCK_PREP_REFRESH_EXECUTION_NOT_FOUND')
      assert.deepEqual(actual.body, unknown.body)
      if (refusal) assert.deepEqual(actual.body, refusal)
      refusal = actual.body
      assert.equal(h.auditAppends.length + h.records.calls.length + h.source.calls.length, 0)
    } finally { st.h.restore() }
  }
}])

tests.push(['a corrupt tenant on the project’s own sheet still closes the whole governance scope', async () => {
  const st = mount()
  try {
    const { executionId } = await seed(st)
    st.h.refresh.db.tables.get(REFRESH_STORE_TABLES.execution).get(executionId).tenant_id = 'tenant-ec-b'
    const actual = await st.read()
    const unknown = await st.read({ params: { projectNo, executionId: 'unknown' } })
    assert.equal(actual.statusCode, 409)
    assert.equal(actual.body.error.code, 'STOCK_PREP_REFRESH_TENANT_MISMATCH')
    assert.deepEqual(unknown.body, actual.body)
    assert.ok(!JSON.stringify(actual.body).includes(sentinel))
    assert.equal(st.h.auditAppends.length, 0)
  } finally { st.h.restore() }
}])

tests.push(['audit failure never serves a private value, and unwired governance cannot fall back to the sheet', async () => {
  const st = mount()
  try {
    await seed(st)
    let attempted = false
    st.h.services.stockPreparationAuditStore.append = async () => { attempted = true; throw new Error(sentinel) }
    const res = await st.read()
    assert.equal(attempted, true)
    assert.ok(res.statusCode >= 500)
    assert.ok(!JSON.stringify(res.body).includes(sentinel))
    assert.equal(res.body.data, undefined)
  } finally { st.h.restore() }
  const legacy = mount({ stockPreparationRefreshGovernance: null })
  try {
    assert.equal((await legacy.read()).statusCode, 501)
    assert.equal(legacy.h.records.calls.length + legacy.h.source.calls.length, 0)
  } finally { legacy.h.restore() }
}])

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-execution-confirmation-routes.test.cjs', tests)
