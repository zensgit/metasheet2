'use strict'

// The three shared rule plan routes over the real handlers and both real stores, on the synthetic in-memory
// project-sheet substrate: list, save, and copy into one sheet. The memory db has locks but no rollback, so
// what a failed audit undoes is proven by the real-DB cases only.

const assert = require('node:assert/strict')
const { mountProjectSheetRoutes, call } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { PROJECT_TARGET_CREATE_LOCK_PREFIX } = require('../lib/stock-preparation-project-target-store.cjs')
const { RULE_PLAN_LOCK_PREFIX } = require('../lib/stock-preparation-material-rule-plan-store.cjs')
const { RULE_PLAN_TABLE, planDigest } = require('../lib/stock-preparation-material-rule-plans.cjs')
const { STOCK_PREP_ADMIN, STOCK_PREP_PULL, STOCK_PREP_OPERATE, STOCK_PREP_READ } = require('../lib/stock-preparation-workbench-access.cjs')

const tenantId = 'tenant-rule-plans'
const elsewhere = 'tenant-elsewhere'
const projectNo = 'PRJ-RULE-PLANS-1'
const plansPath = '/api/integration/stock-preparation/material-change-rules/plans'
const rulesPath = '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules'
const usagePath = '/api/integration/stock-preparation/material-change-rules/usage'
const admin = { id: 'admin-plans', tenantId, permissions: [STOCK_PREP_ADMIN] }
const puller = { id: 'pull-plans', tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
const operator = { id: 'operate-plans', tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] }
const shared = { preset: 'custom', name: 'Synthetic shared', overrides: { version_changed: 'must' } }
const edited = { ...shared, overrides: { version_changed: 'warn' } }
const unknownPlan = 'srp_00000000-0000-4000-8000-00000000ffff'
const invalid = 'STOCK_PREP_RULE_PLAN_REQUEST_INVALID'
const unavailable = 'STOCK_PREP_RULE_PLAN_UNAVAILABLE'
const membershipDenied = 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'
const tests = []

function test(name, fn, options = {}) {
  tests.push([name, async () => {
    const h = mountProjectSheetRoutes({ tenantId, projectNo, switchOn: options.switchOn !== false, serviceExtras: options.serviceExtras })
    try {
      const { sheetId } = h.seedRegistryRow(projectNo, { archived: options.archived })
      const row = h.registryRows()[0]
      Object.assign(row, {
        material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [],
        material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null,
      })
      const createBody = { planId: null, expectedVersion: 0, status: 'active', plan: shared }
      const applyBody = { expectedTargetId: row.id, expectedVersion: 0, planId: unknownPlan, expectedPlanVersion: 1, replaceExisting: false }
      const list = extra => call(h.routes, 'GET', plansPath, { user: puller, ...extra })
      const save = extra => call(h.routes, 'POST', plansPath, { user: admin, body: createBody, ...extra })
      const apply = extra => call(h.routes, 'POST', rulesPath + '/apply-plan', { user: admin, params: { projectNo }, body: applyBody, ...extra })
      const created = async (plan = shared) => {
        const res = await save({ body: { ...createBody, plan } })
        assert.equal(res.statusCode, 200, JSON.stringify(res.body))
        return res.body.data.item
      }
      await fn({ h, sheetId, row, createBody, applyBody, list, save, apply, created })
      assert.deepEqual(h.provisioning.calls, [], 'shared plans never touch a host sheet')
    } finally {
      h.restore()
    }
  }])
}

function refusal(res, status, code) {
  assert.equal(res.statusCode, status, JSON.stringify(res.body))
  assert.equal(res.body.ok, false)
  if (code) assert.equal(res.body.error.code, code)
  assert.doesNotMatch(JSON.stringify(res.body), /Synthetic|planted-secret|srp_|PRJ-RULE/)
}

const planRows = h => h.db.rowsOf(RULE_PLAN_TABLE)
const noWrites = h => assert.equal(h.db.calls.some(op => /^(insertOne|updateRow):/.test(op)), false)
const queued = () => new Promise(resolve => setImmediate(resolve))

async function verifyDisabledSwitch({ h, list, save, apply }) {
  for (const request of [list, save, apply]) refusal(await request({ user: undefined }), 401)
  refusal(await list({ user: operator }), 403, 'FORBIDDEN')
  for (const request of [save, apply]) refusal(await request({ user: puller }), 403, 'FORBIDDEN')
  for (const request of [list, save, apply]) refusal(await request(), 404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
  assert.deepEqual([h.db.calls, h.tenantDirectoryCalls, h.auditAppends], [[], [], []])
}
test('the permission gate precedes the feature switch and both precede I/O', verifyDisabledSwitch, { switchOn: false })

test('a request with anything missing, extra or unknown is refused before any I/O', async ({ h, createBody, applyBody, list, save, apply }) => {
  for (const request of [list, save, apply]) {
    for (const query of [{ projectNo }, { 'planted-secret': '1' }, { tenantId: [tenantId] }, { tenantId: ' ' }, { workspaceId: '' }, []]) {
      refusal(await request({ query }), 400, invalid)
    }
  }
  refusal(await list({ body: { tenantId } }), 400, invalid)
  for (const body of [[], ['planted-secret']]) refusal(await list({ body }), 400, invalid)
  for (const [request, body] of [[save, createBody], [apply, applyBody]]) {
    for (const key of Object.keys(body)) {
      const { [key]: _dropped, ...rest } = body
      refusal(await request({ body: rest }), 400, invalid)
      // The same number of keys, one of them unknown.
      refusal(await request({ body: { ...rest, 'planted-secret': 1 } }), 400, invalid)
    }
    for (const bad of [[], { ...body, tenantId }, { ...body, 'planted-secret': 1 }]) refusal(await request({ body: bad }), 400, invalid)
  }
  // The content of the plan is never taken from an apply request.
  refusal(await apply({ body: { ...applyBody, plan: shared } }), 400, invalid)
  assert.deepEqual([h.db.calls, h.tenantDirectoryCalls, h.auditAppends], [[], [], []])
})

test('values that mean nothing are refused by the store without a transaction', async ({ h, createBody, applyBody, save, apply }) => {
  for (const patch of [{ plan: null }, { plan: { ...shared, name: '标准设备' } }, { plan: { ...shared, 'planted-secret': 1 } },
    { status: 'retired' }, { status: 'deleted' }, { expectedVersion: 1 }, { planId: 'planted-secret' }]) {
    refusal(await save({ body: { ...createBody, ...patch } }), 400, invalid)
  }
  for (const patch of [{ planId: null }, { planId: [unknownPlan] }, { expectedPlanVersion: 0 }, { expectedVersion: -1 },
    { expectedTargetId: '' }, { replaceExisting: 'true' }]) {
    refusal(await apply({ body: { ...applyBody, ...patch } }), 400, invalid)
  }
  assert.deepEqual([h.db.calls, h.auditAppends], [[], []])
})

test('no request can steer the tenant, and a principal without verified membership reaches no database', async ({ h, list, save, apply }) => {
  for (const request of [list, save, apply]) {
    refusal(await request({ query: { tenantId: elsewhere } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
    refusal(await request({ params: { projectNo, tenantId: elsewhere } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
    refusal(await request({ authenticatedTenantId: elsewhere }), 403, 'OPERATOR_SCOPE_TENANT_CONTRADICTED')
    refusal(await request({ user: { ...admin, tenantId: null }, headers: { 'x-tenant-id': tenantId } }), 403, 'OPERATOR_SCOPE_TENANT_REQUIRED')
  }
  assert.deepEqual(h.tenantDirectoryCalls, [])
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
  for (const request of [list, save, apply]) refusal(await request({ authenticatedTenantId: tenantId }), 403, membershipDenied)
  assert.deepEqual([h.db.calls, h.auditAppends], [[], []])
})

test('create, edit, retire and restore answer the stored plan, and each audits handles only', async ({ h, row, createBody, list, save }) => {
  const before = { ...row }
  h.services.stockPreparationAuditStore.append = async () => assert.fail('a save requires the in-transaction append')
  const first = await save({ authenticatedTenantId: tenantId, query: { tenantId, workspaceId: 'synthetic-workspace' } })
  assert.equal(first.statusCode, 200, JSON.stringify(first.body))
  assert.equal(first.headers['Cache-Control'], 'private, no-store')
  const { item } = first.body.data
  assert.deepEqual(first.body.data, { item: { id: item.id, version: 1, status: 'active', plan: shared, updatedAt: item.updatedAt }, written: true })
  assert.equal(new Date(item.updatedAt).toISOString(), item.updatedAt)
  const change = async (expectedVersion, status, plan) => (await save({ body: { planId: item.id, expectedVersion, status, plan } })).body.data
  const outcomes = []
  for (const step of [[1, 'active', edited], [2, 'active', edited], [2, 'retired', null], [3, 'retired', null], [3, 'active', null], [4, 'active', null]]) {
    const { item: next, written } = await change(...step)
    outcomes.push([next.version, next.status, written])
    assert.deepEqual(next.plan, edited)
  }
  assert.deepEqual(outcomes, [[2, 'active', true], [2, 'active', false], [3, 'retired', true], [3, 'retired', false], [4, 'active', true], [4, 'active', false]])
  // Exact rows: a shared plan names no project, and a name or a choice never reaches the audit.
  assert.deepEqual(h.auditAppends, ['created', 'updated', 'retired', 'restored'].map((word, index) => ({
    tenantId, subjectId: item.id, actor: admin.id, action: 'project_fields_update', mode: 'material_rule_plan_' + word,
    detail: { version: index + 1, tenantClaimVerified: index === 0 },
  })))
  assert.deepEqual(planRows(h).map(stored => [stored.tenant_id, stored.created_by, stored.updated_by]), [[tenantId, admin.id, admin.id]])
  assert.deepEqual(row, before, 'saving a shared plan changes no sheet')
  for (const user of [puller, admin]) {
    const res = await list({ user, query: { tenantId } })
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.equal(res.headers['Cache-Control'], 'private, no-store')
    const { items, ...rest } = res.body.data
    assert.deepEqual(rest, { count: 1, limit: 100, may: { set: user === admin } })
    assert.deepEqual(items.map(({ updatedAt, ...entry }) => [typeof updatedAt, entry]), [['string', { id: item.id, version: 4, status: 'active', plan: edited }]])
  }
  refusal(await save({ body: { ...createBody, planId: item.id, expectedVersion: 1 } }), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  refusal(await save(), 409, 'STOCK_PREP_RULE_PLAN_NAME_TAKEN')
  refusal(await save({ body: { ...createBody, planId: unknownPlan, expectedVersion: 1 } }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  assert.equal(h.auditAppends.length, 4)
})

test('applying copies the stored plan into the sheet, audits once, and the usage list says where it came from', async ({ h, row, sheetId, applyBody, created, save, apply }) => {
  const item = await created()
  h.auditAppends.length = 0
  const body = { ...applyBody, planId: item.id }
  const first = await apply({ body, authenticatedTenantId: tenantId, query: { tenantId } })
  assert.equal(first.statusCode, 200, JSON.stringify(first.body))
  assert.equal(first.headers['Cache-Control'], 'private, no-store')
  const state = { targetId: row.id, projectNo, sheetId, status: 'active', version: 1, rules: { active: shared, saved: [shared] }, may: { set: true } }
  const origin = { planId: item.id, planVersion: 1, sheetChanged: false, planState: 'same' }
  assert.deepEqual(first.body.data, { ...state, written: true, replaced: false, origin })
  assert.deepEqual([row.material_rule_plan_id, row.material_rule_plan_version, row.material_rule_plan_digest], [item.id, 1, planDigest(shared)])
  assert.deepEqual(h.auditAppends, [{
    tenantId, projectId: projectNo, subjectId: sheetId, actor: admin.id, action: 'project_fields_update', mode: 'material_rule_plan_applied',
    detail: { targetId: row.id, version: 1, planId: item.id, planVersion: 1, replaced: false, tenantClaimVerified: true },
  }])
  const again = await apply({ body: { ...body, expectedVersion: 1 } })
  assert.deepEqual(again.body.data, { ...state, written: false, replaced: false, origin })
  assert.equal(h.auditAppends.length, 1, 'applying what is already there audits nothing')

  const usage = async () => (await call(h.routes, 'GET', usagePath, { user: puller })).body.data.items.map(entry => [entry.targetId, entry.version, entry.origin])
  assert.deepEqual(await usage(), [[row.id, 1, origin]])
  assert.equal((await save({ body: { planId: item.id, expectedVersion: 1, status: 'active', plan: edited } })).statusCode, 200)
  assert.deepEqual(await usage(), [[row.id, 1, { ...origin, planState: 'updated' }]])
  assert.deepEqual(row.material_change_rules.active, shared, 'an edit of the shared plan changes no sheet')
  // The single-project read keeps its shape.
  const single = await call(h.routes, 'GET', rulesPath, { user: puller, params: { projectNo } })
  assert.deepEqual(single.body.data, { ...state, may: { set: false } })

  // The sheet's own change is replaced only with the explicit choice, and the audit says so.
  const own = { ...shared, overrides: { parent_changed: 'must' } }
  assert.equal((await call(h.routes, 'POST', rulesPath, { user: admin, params: { projectNo },
    body: { expectedTargetId: row.id, expectedVersion: 1, editorVersion: 2, rules: { active: own, saved: [own] } } })).statusCode, 200)
  const update = { ...body, expectedVersion: 2, expectedPlanVersion: 2 }
  refusal(await apply({ body: update }), 409, 'STOCK_PREP_RULE_PLAN_SHEET_CHANGED')
  const replaced = (await apply({ body: { ...update, replaceExisting: true } })).body.data
  assert.deepEqual([replaced.version, replaced.replaced, replaced.rules], [3, true, { active: edited, saved: [edited] }])
  assert.deepEqual(h.auditAppends.at(-1).detail,
    { targetId: row.id, version: 3, planId: item.id, planVersion: 2, replaced: true, tenantClaimVerified: false })
  assert.doesNotMatch(JSON.stringify(h.auditAppends), /Synthetic|version_changed|parent_changed/)
})

test('an apply names the registration and both versions it saw, and a retired plan is not copied', async ({ h, applyBody, created, save, apply }) => {
  const item = await created()
  const body = { ...applyBody, planId: item.id }
  const rulesConflict = 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT'
  refusal(await apply({ body: { ...body, expectedVersion: 1 } }), 409, rulesConflict)
  refusal(await apply({ body: { ...body, expectedTargetId: 'other-registration' } }), 409, rulesConflict)
  refusal(await apply({ body: { ...body, expectedPlanVersion: 2 } }), 409, 'STOCK_PREP_RULE_PLAN_CONFLICT')
  refusal(await apply(), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  refusal(await apply({ body, params: { projectNo: 'PRJ-MISSING' } }), 409, 'STOCK_PREPARATION_PROJECT_ABSENT')
  refusal(await apply({ body, params: {} }), 400, 'STOCK_PREPARATION_PROJECT_TARGET_REQUEST_INVALID')
  assert.equal((await save({ body: { planId: item.id, expectedVersion: 1, status: 'retired', plan: null } })).statusCode, 200)
  refusal(await apply({ body: { ...body, expectedPlanVersion: 2 } }), 409, 'STOCK_PREP_RULE_PLAN_RETIRED')
  assert.equal(h.registryRows()[0].material_change_rules_version, 0)
  assert.equal(h.auditAppends.some(entry => entry.mode === 'material_rule_plan_applied'), false)
})

async function verifyArchivedSheet({ created, applyBody, apply }) {
  const item = await created()
  refusal(await apply({ body: { ...applyBody, planId: item.id } }), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
}
test('an archived sheet takes no plan', verifyArchivedSheet, { archived: true })

test('another tenant’s plan is absent for everyone else, and its sheet with the same project number stays apart', async ({ h, applyBody, created, list, save, apply }) => {
  const item = await created()
  const other = { ...admin, id: 'admin-elsewhere', tenantId: elsewhere }
  const change = { planId: item.id, expectedVersion: 1, status: 'active', plan: edited }
  assert.deepEqual((await list({ user: other })).body.data.items, [])
  // A real foreign id and one that never existed get the same answer.
  for (const planId of [item.id, unknownPlan]) refusal(await save({ user: other, body: { ...change, planId } }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  h.seedRegistryRow(projectNo, { tenant: elsewhere })
  const theirs = h.registryRows()[1]
  Object.assign(theirs, { material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [],
    material_rule_plan_id: null, material_rule_plan_version: null, material_rule_plan_digest: null })
  const body = { ...applyBody, expectedTargetId: theirs.id }
  for (const planId of [item.id, unknownPlan]) refusal(await apply({ user: other, body: { ...body, planId } }), 409, 'STOCK_PREP_RULE_PLAN_ABSENT')
  refusal(await apply({ body: { ...body, planId: item.id } }), 409, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT')
  assert.equal(planRows(h)[0].version, 1)
  assert.deepEqual(h.registryRows().map(entry => entry.material_change_rules_version), [0, 0])
  assert.equal(h.auditAppends.length, 1)
})

test('revocation while queued on the lock stops a change and an unchanged request alike', async ({ h, applyBody, created, save, apply }) => {
  const item = await created()
  assert.equal((await apply({ body: { ...applyBody, planId: item.id } })).statusCode, 200)
  const audits = h.auditAppends.length
  let member
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member })
  const change = { planId: item.id, expectedVersion: 1, status: 'active' }
  const copy = { ...applyBody, planId: item.id, expectedVersion: 1 }
  for (const [prefix, request, body] of [
    [RULE_PLAN_LOCK_PREFIX, save, { ...change, plan: edited }], [RULE_PLAN_LOCK_PREFIX, save, { ...change, plan: shared }],
    [PROJECT_TARGET_CREATE_LOCK_PREFIX, apply, copy], [PROJECT_TARGET_CREATE_LOCK_PREFIX, apply, { ...copy, expectedPlanVersion: 2 }],
  ]) {
    member = true
    let pending
    h.db.calls.length = 0
    await h.db.transaction(async trx => {
      await trx.advisoryXactLock(prefix + tenantId)
      pending = request({ body })
      await queued()
      assert.equal(h.db.calls.at(-1), 'advisoryXactLock:' + prefix + tenantId, 'the request waits for the lock')
      member = false
    })
    refusal(await pending, 403, membershipDenied)
    noWrites(h)
  }
  assert.equal(h.auditAppends.length, audits)
})

test('the check under the lock stays bound to the same actor, tenant and admin tier', async ({ h, applyBody, created, save, apply }) => {
  const item = await created()
  const lock = h.db.selectOneForUpdate
  for (const patch of [{ id: 'another-admin' }, { tenantId: elsewhere }, { permissions: puller.permissions }]) {
    for (const [request, body] of [
      [save, { planId: item.id, expectedVersion: 1, status: 'active', plan: edited }], [apply, { ...applyBody, planId: item.id }],
    ]) {
      const user = { ...admin }
      h.db.selectOneForUpdate = async (...args) => {
        const locked = await lock(...args)
        Object.assign(user, patch)
        return locked
      }
      refusal(await request({ user, body }), 403)
    }
  }
  assert.equal(planRows(h)[0].version, 1)
  assert.equal(h.registryRows()[0].material_change_rules_version, 0)
  assert.equal(h.auditAppends.length, 1)
})

test('the list stays private when membership or the pull tier ends during the read', async ({ h, created, list }) => {
  await created()
  const plans = h.services.stockPreparationMaterialRulePlanStore
  const read = plans.list
  const user = { ...puller }
  let member = true
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member })
  plans.list = async input => {
    const items = await read(input)
    member = false
    return items
  }
  refusal(await list({ authenticatedTenantId: tenantId }), 403, membershipDenied)
  member = true
  plans.list = async input => {
    const items = await read(input)
    user.permissions = operator.permissions
    return items
  }
  refusal(await list({ user }), 403)
})

test('a store that skips the access check or the audit cannot report success', async ({ h, row, sheetId, save, apply }) => {
  const plans = h.services.stockPreparationMaterialRulePlanStore
  const targets = h.projectTargetStore
  const answer = { item: { id: unknownPlan, plan: shared }, rules: { active: shared, saved: [] } }
  // Neither hook runs the access check: nothing is audited, and unchanged content is not shown either.
  plans.save = async ({ onSaved }) => h.db.transaction(async trx => {
    await onSaved(trx, { planId: unknownPlan, version: 1, mode: 'material_rule_plan_created' })
    return { ...answer, written: true }
  })
  targets.applyMaterialRulePlan = async ({ onUpdated }) => h.db.transaction(async trx => {
    await onUpdated(trx, { targetId: row.id, sheetId, version: 1, planId: unknownPlan, planVersion: 1, replaced: false })
    return { ...answer, written: true }
  })
  for (const request of [save, apply]) refusal(await request(), 501, unavailable)
  plans.save = targets.applyMaterialRulePlan = async () => ({ ...answer, written: false })
  for (const request of [save, apply]) refusal(await request(), 501, unavailable)
  // Written without an audit row, or audited without a write.
  const checked = written => async ({ recheckAccess }) => { await recheckAccess(); return { ...answer, written } }
  plans.save = targets.applyMaterialRulePlan = checked(true)
  for (const request of [save, apply]) refusal(await request(), 500, 'STOCK_PREP_RULE_PLAN_AUDIT_MISMATCH')
  assert.deepEqual(h.auditAppends, [])
  plans.save = async ({ recheckAccess, onSaved }) => h.db.transaction(async trx => {
    await recheckAccess()
    await onSaved(trx, { planId: unknownPlan, version: 1, mode: 'material_rule_plan_created' })
    return { ...answer, written: false }
  })
  refusal(await save(), 500, 'STOCK_PREP_RULE_PLAN_AUDIT_MISMATCH')
})

test('missing audit support or vocabulary stops a write before the database', async ({ h, save, apply }) => {
  const audit = h.services.stockPreparationAuditStore
  audit.supportsAction = async () => ({ supported: false })
  for (const request of [save, apply]) refusal(await request(), 503, 'STOCK_PREPARATION_AUDIT_VOCABULARY_UNAVAILABLE')
  audit.appendWithin = undefined
  for (const request of [save, apply]) refusal(await request(), 501, 'AUDIT_STORE_UNAVAILABLE')
  assert.deepEqual(h.db.calls, [])
})

async function verifyMissingLibrary({ h, row, list, save }) {
  for (const request of [list, save]) refusal(await request(), 501, unavailable)
  const rules = { active: shared, saved: [] }
  const res = await call(h.routes, 'POST', rulesPath, { user: admin, params: { projectNo }, body: { expectedTargetId: row.id, expectedVersion: 0, rules } })
  assert.equal(res.statusCode, 200, JSON.stringify(res.body))
  assert.equal((await call(h.routes, 'GET', usagePath, { user: puller })).statusCode, 200)
  assert.deepEqual(planRows(h), [])
}
test('without the library store its two routes answer 501, and a sheet’s own rules still work', verifyMissingLibrary, { serviceExtras: { stockPreparationMaterialRulePlanStore: null } })

test('on a database without the new table or columns the plan routes answer 501 and the usage list still works', async ({ h, row, applyBody, created, list, save, apply }) => {
  const item = await created()
  const missing = async () => { throw Object.assign(new Error('planted-secret'), { code: '42P01' }) }
  const { select } = h.db
  h.db.select = async (table, options) => (table === RULE_PLAN_TABLE ? missing() : select(table, options))
  h.db.countRows = missing
  for (const request of [list, save]) refusal(await request(), 501, unavailable)
  for (const column of ['material_rule_plan_id', 'material_rule_plan_version', 'material_rule_plan_digest']) delete row[column]
  refusal(await apply({ body: { ...applyBody, planId: item.id } }), 501, unavailable)
  const usage = await call(h.routes, 'GET', usagePath, { user: puller })
  assert.equal(usage.statusCode, 200, JSON.stringify(usage.body))
  assert.equal(usage.body.data.items[0].origin, null)
  // An older registry store without the method.
  h.projectTargetStore.applyMaterialRulePlan = undefined
  refusal(await apply(), 501, unavailable)
  assert.equal(h.auditAppends.length, 1)
})

test('untyped store and audit errors echo nothing', async ({ h, applyBody, created, list, save, apply }) => {
  const item = await created()
  const fail = async () => { throw new Error('planted-secret') }
  h.services.stockPreparationAuditStore.appendWithin = fail
  h.services.stockPreparationMaterialRulePlanStore.list = fail
  refusal(await list(), 500, 'STOCK_PREPARATION_ROUTE_FAILED')
  refusal(await save({ body: { planId: item.id, expectedVersion: 1, status: 'active', plan: edited } }), 500, 'STOCK_PREPARATION_ROUTE_FAILED')
  refusal(await apply({ body: { ...applyBody, planId: item.id, expectedPlanVersion: planRows(h)[0].version } }), 500, 'STOCK_PREPARATION_ROUTE_FAILED')
})

test('the activated plugin hands the routes a library store on its own database', async () => {
  const entry = require('../index.cjs')
  const routes = new Map()
  const queries = []
  const context = {
    api: {
      http: { addRoute(method, routePath, handler) { routes.set(`${method.toUpperCase()} ${routePath}`, handler) } },
      database: { async query(sql, params = []) { queries.push([String(sql), params]); return [] } },
      multitable: { provisioning: {}, records: {} },
    },
    communication: { register() {}, call() {}, on() {}, emit() {} },
    logger: { info() {}, warn() {}, error() {} },
    services: { tenantPrincipalDirectory: { async verifyTenantMembership() { return { member: true } } } },
    storage: new Map(),
    config: {},
  }
  await entry.activate(context)
  try {
    queries.length = 0
    const res = await call(routes, 'GET', plansPath, { user: puller })
    assert.equal(res.statusCode, 200, JSON.stringify(res.body))
    assert.deepEqual(res.body.data, { count: 0, limit: 100, items: [], may: { set: false } })
    assert.equal(queries.length, 1)
    assert.match(queries[0][0], /integration_stock_prep_rule_plan/)
    assert.ok(queries[0][1].includes(tenantId), 'the read is bound to the proven tenant')
  } finally {
    await entry.deactivate()
  }
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-material-rule-plans-routes.test.cjs', tests)
