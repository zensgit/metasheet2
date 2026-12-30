'use strict'

const assert = require('node:assert/strict')
const { mountProjectSheetRoutes, call } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { PROJECT_TARGET_CREATE_LOCK_PREFIX } = require('../lib/stock-preparation-project-target-store.cjs')
const { STOCK_PREP_ADMIN, STOCK_PREP_PULL, STOCK_PREP_OPERATE, STOCK_PREP_READ } = require('../lib/stock-preparation-workbench-access.cjs')

const tenantId = 'tenant-rules'
const projectNo = 'PRJ-RULES-1'
const path = '/api/integration/stock-preparation/projects/:projectNo/target/material-change-rules'
const usagePath = '/api/integration/stock-preparation/material-change-rules/usage'
const admin = { id: 'admin-rules', tenantId, permissions: [STOCK_PREP_ADMIN] }
const puller = { id: 'pull-rules', tenantId, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE, STOCK_PREP_PULL] }
const defaultRules = { active: { preset: 'std', name: '标准设备', overrides: {} }, saved: [] }
const rules = {
  active: { preset: 'custom', name: 'Synthetic active', overrides: { version_changed: 'warn' } },
  saved: [{ preset: 'spare', name: 'Synthetic spare', overrides: { parent_changed: 'must' } }],
}
const invalid = 'STOCK_PREP_MATERIAL_CHANGE_RULES_INVALID'
const unavailable = 'STOCK_PREP_MATERIAL_CHANGE_RULES_UNAVAILABLE'
const absent = 'STOCK_PREPARATION_PROJECT_ABSENT'
const conflict = 'STOCK_PREP_MATERIAL_CHANGE_RULES_CONFLICT'
const tests = []

// The real route handlers and registry store share the synthetic in-memory project-sheet substrate.
function test(name, fn, options = {}) {
  tests.push([name, async () => {
    const h = mountProjectSheetRoutes({ tenantId, projectNo, switchOn: options.switchOn !== false })
    try {
      const { sheetId } = h.seedRegistryRow(projectNo, { archived: options.archived })
      const row = h.registryRows()[0]
      Object.assign(row, { material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [] })
      const body = { expectedTargetId: row.id, expectedVersion: 0, rules }
      const request = (method, extra) => call(h.routes, method, path, {
        user: admin, params: { projectNo }, body: method === 'POST' ? body : {}, ...extra,
      })
      await fn({ h, sheetId, row, body, get: extra => request('GET', extra), set: extra => request('POST', extra) })
      assert.deepEqual(h.provisioning.calls, [], 'settings never touch a host sheet')
    } finally {
      h.restore()
    }
  }])
}

function refusal(res, status, code) {
  assert.equal(res.statusCode, status, JSON.stringify(res.body))
  assert.equal(res.body.ok, false)
  if (code) assert.equal(res.body.error.code, code)
  assert.doesNotMatch(JSON.stringify(res.body), /Synthetic active|Synthetic spare|planted-secret/)
}

async function verifyDisabledSwitch({ h, get, set }) {
  refusal(await get({ user: undefined }), 401)
  refusal(await get({ user: { ...puller, permissions: [STOCK_PREP_PULL] } }), 403)
  refusal(await set({ user: puller }), 403)
  for (const request of [get, set]) refusal(await request(), 404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
  assert.deepEqual(h.db.calls, [])
  assert.deepEqual(h.tenantDirectoryCalls, [])
  assert.deepEqual(h.auditAppends, [])
}
test('the permission gate precedes the feature switch and both precede I/O', verifyDisabledSwitch, { switchOn: false })

test('read uses the registered sheet and exposes only this project’s settings with the caller’s rights', async ({ h, get, set, row, sheetId }) => {
  row.note = 'planted-secret'
  for (const user of [puller, admin]) {
    const result = await get({ user, query: { tenantId, workspaceId: 'synthetic-workspace' } })
    assert.equal(result.statusCode, 200)
    assert.equal(result.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(result.body.data, {
      targetId: row.id, projectNo, sheetId, status: 'active', version: 0, rules: defaultRules,
      may: { set: user === admin },
    })
  }
  refusal(await set({ user: puller }), 403)
  assert.deepEqual(h.tenantDirectoryCalls, [puller, puller, admin, admin].map(user => ({ userId: user.id, tenantId })))
  assert.deepEqual(h.auditAppends, [])
})

test('one change audits only metadata inside its registry transaction, and a no-op never audits', async ({ h, row, body, get, set, sheetId }) => {
  const audit = h.services.stockPreparationAuditStore
  audit.append = async () => assert.fail('settings require the in-transaction append')
  const written = await set({ authenticatedTenantId: tenantId, query: { tenantId } })
  assert.equal(written.statusCode, 200)
  assert.deepEqual(h.tenantDirectoryCalls, [admin, admin].map(user => ({ userId: user.id, tenantId })))
  const state = { targetId: row.id, projectNo, sheetId, status: 'active', version: 1, rules, may: { set: true } }
  assert.deepEqual(written.body.data, { ...state, written: true })
  assert.deepEqual((await get()).body.data, state)
  assert.deepEqual((await set({ body: { ...body, expectedVersion: 1 } })).body.data, { ...state, written: false })
  refusal(await set(), 409, conflict)
  refusal(await set({ body: { ...body, expectedVersion: 1, expectedTargetId: 'other-registration' } }), 409, conflict)
  assert.equal(h.db.calls.filter(op => op.startsWith('updateRow:')).length, 1)
  assert.deepEqual(h.auditAppends, [{
    tenantId, projectId: projectNo, subjectId: sheetId, actor: admin.id,
    action: 'project_fields_update', mode: 'material_change_rules',
    detail: { targetId: row.id, version: 1, tenantClaimVerified: true },
  }])
})

test('a previous editor cannot replace a saved copy even with the current order revision', async ({ h, row, body, set }) => {
  assert.equal((await set()).statusCode, 200)
  const earlier = { ...rules.saved[0], overrides: {} }
  const update = { ...body, expectedVersion: 1, rules: { active: earlier, saved: [earlier] } }
  for (const request of [update, { ...update, editorVersion: 1 }, { ...update, editorVersion: '2' }]) {
    const response = await set({ body: request })
    refusal(response, 409, conflict)
    assert.match(response.body.error.message, /刷新/)
  }
  const missing = await set({ body: { expectedTargetId: row.id, rules, editorVersion: 2 } })
  refusal(missing, 400, invalid)
  assert.match(missing.body.error.message, /刷新/)
  assert.deepEqual(row.material_change_rules, rules)
  assert.equal(h.auditAppends.length, 1)
  const edited = await set({ body: { ...update, editorVersion: 2 } })
  assert.equal(edited.statusCode, 200)
  assert.deepEqual(row.material_change_rules, update.rules)
})

test('two registrations of the same sheet have distinct audit handles, even at the same version', async ({ h, set, body, row }) => {
  const first = await set()
  assert.equal(first.statusCode, 200)
  assert.equal(first.headers['Cache-Control'], 'private, no-store')
  Object.assign(row, { id: 'new-registration', material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [] })
  refusal(await set(), 409, conflict)
  assert.equal((await set({ body: { ...body, expectedTargetId: row.id } })).statusCode, 200)
  assert.deepEqual(h.auditAppends.map(entry => entry.detail), [body.expectedTargetId, row.id].map(targetId =>
    ({ targetId, version: 1, tenantClaimVerified: false })))
})

test('a project cleanup lock prevents the write without a retry or a leaked database error', async ({ h, set, row }) => {
  let attempts = 0
  h.db.updateRow = async () => {
    attempts += 1
    throw Object.assign(new Error('planted-secret'), { code: '55P03' })
  }
  refusal(await set(), 409, conflict)
  assert.equal(attempts, 1)
  assert.equal(row.material_change_rules_version, 0)
  assert.deepEqual(h.auditAppends, [])
})

test('history is an explicit read of this registration only, with no old copies on normal reads or audit rows', async ({ h, row, body, get, set, sheetId }) => {
  const query = { history: 'previous', tenantId, workspaceId: 'workspace-syn' }
  const initial = { targetId: row.id, projectNo, sheetId, status: 'active', version: 0, history: [] }
  assert.deepEqual((await get({ query, user: puller })).body.data, initial)
  assert.equal((await set()).statusCode, 200)
  assert.deepEqual((await get({ query })).body.data, { ...initial, version: 1 })
  const next = { ...body, expectedVersion: 1, editorVersion: 2, rules: defaultRules }
  const changed = await set({ body: next })
  assert.equal(changed.statusCode, 200)
  assert.equal(Object.hasOwn(changed.body.data, 'history'), false)
  assert.equal((await set({ body: { ...next, expectedVersion: 2 } })).body.data.written, false)
  refusal(await set({ body: next }), 409, conflict)
  for (const user of [admin, puller]) {
    const result = await get({ query, user })
    assert.equal(result.statusCode, 200)
    assert.equal(result.headers['Cache-Control'], 'private, no-store')
    assert.deepEqual(result.body.data, { ...initial, version: 2, history: [{ version: 1, active: rules.active }] })
    const ordinary = await get({ user })
    assert.equal(Object.hasOwn(ordinary.body.data, 'history'), false)
    assert.doesNotMatch(JSON.stringify(ordinary.body), /Synthetic active|Synthetic spare/)
  }
  assert.equal(h.auditAppends.length, 2)
  assert.doesNotMatch(JSON.stringify(h.auditAppends), /Synthetic active|Synthetic spare|version_changed|parent_changed/)
  assert.doesNotMatch(JSON.stringify(await h.projectTargetStore.get({ tenantId, projectNo })), /Synthetic active|material_change_rules_history/)
})

test('operator suggestions round-trip for this registration and its earlier active version', async ({ h, body, get, set }) => {
  const actions = {
    quantity_increase: 'supplement', quantity_decrease: 'choose', added: 'append',
    spec_changed: 'independent', material_changed: 'update',
    designer_changed: 'log', remark_changed: 'must',
  }
  const manual = {
    lead_days: 'reconfirm', purchase_reply: 'clear', arrival_date: 'recalculate',
    warehouse_status: 'initialize', owner: 'reassign',
  }
  const extended = {
    active: { ...rules.active, actions, manual },
    saved: [{ ...rules.saved[0], actions: { added: 'choose' }, manual: { owner: 'keep' } }],
  }
  assert.deepEqual((await get({})).body.data.rules, defaultRules)
  assert.equal((await set({ body: { ...body, rules: extended } })).body.data.version, 1)
  assert.deepEqual((await get({})).body.data.rules, extended)
  assert.equal((await set({ body: { ...body, expectedVersion: 1, rules: extended } })).body.data.written, false)
  refusal(await set({ body: { ...body, rules: defaultRules } }), 409, conflict)
  const next = { ...extended, active: { ...extended.active, manual: { ...manual, owner: 'keep' } } }
  assert.equal((await set({ body: { ...body, expectedVersion: 1, rules: next } })).body.data.version, 2)
  assert.deepEqual((await get({ query: { history: 'previous' } })).body.data.history, [{ version: 1, active: extended.active }])
  assert.deepEqual((await get({})).body.data.rules, next)
  assert.doesNotMatch(JSON.stringify(h.auditAppends), /quantity_increase|purchase_reply|reassign|recalculate/)
})

test('empty, unknown or unsafe choices anywhere in a plan reject the whole save', async ({ h, body, get, set }) => {
  const fragments = [
    { manual: {} }, { actions: {} }, { actions: null }, { manual: [] }, { unknown: {} },
    { actions: { quantity_decrease: 'supplement' } }, { actions: { quantity_increase: 'append' } },
    { actions: { spec_changed: 'log' } }, { actions: { remark_changed: 'auto' } },
    { actions: { parent_changed: 'must' } }, { actions: { version_changed: 'warn' } },
    { actions: { unrecognized: 'choose' } }, { actions: { constructor: 'choose' } },
    { manual: { owner: 'clear' } }, { manual: { arrival_date: 'initialize' } },
    { manual: { warehouse_status: 'recalculate' } }, { manual: { unrecognized: 'keep' } },
    { overrides: { quantity_changed: 'auto' }, actions: { quantity_decrease: 'update' } },
  ]
  for (const fragment of fragments) {
    for (const candidate of [
      { ...rules, active: { ...rules.active, ...fragment } },
      { ...rules, saved: [{ ...rules.saved[0], ...fragment }] },
    ]) refusal(await set({ body: { ...body, rules: candidate } }), 400, invalid)
  }
  assert.equal((await get({})).body.data.version, 0)
  assert.deepEqual(h.auditAppends, [])
})

test('history respects project, tier, tenant and query boundaries and is never writable directly', async ({ h, body, get, set }) => {
  const query = { history: 'previous' }
  refusal(await get({ query, user: { ...puller, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] } }), 403)
  refusal(await get({ query: { ...query, tenantId: 'another' } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
  for (const history of ['', 'true', ['previous'], 'previous ', 'all', 1]) {
    refusal(await get({ query: { history } }), 400, invalid)
  }
  refusal(await get({ query: { ...query, sheetId: 'someone-else' } }), 400, invalid)
  refusal(await set({ query }), 400, invalid)
  refusal(await set({ body: { ...body, history: [] } }), 400, invalid)
  assert.deepEqual(h.db.calls, [])
  refusal(await get({ query, user: { ...admin, tenantId: 'another' } }), 409, absent)
  refusal(await get({ query, params: { projectNo: 'PRJ-MISSING' } }), 409, absent)
  assert.deepEqual(h.auditAppends, [])
})

test('a history outage never fabricates an empty list, discloses a broken plan or obscures the current rules', async ({ row, get, set, h }) => {
  const query = { history: 'previous' }
  delete row.material_change_rules_history
  refusal(await get({ query }), 501, unavailable)
  refusal(await set(), 501, unavailable)
  assert.deepEqual((await get()).body.data.rules, defaultRules)
  row.material_change_rules_history = [{ version: 1, active: { ...rules.active, name: 'planted-secret' } }]
  refusal(await get({ query }), 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_CORRUPT')
  assert.deepEqual((await get()).body.data.rules, defaultRules)
  const original = h.projectTargetStore.getMaterialChangeRules
  h.projectTargetStore.getMaterialChangeRules = async input => original({ ...input, includeHistory: false })
  refusal(await get({ query }), 501, unavailable)
  assert.deepEqual(h.auditAppends, [])
})

test('the same project number in another tenant is isolated and a request cannot steer the tenant', async ({ h, get, set, row }) => {
  const other = { ...admin, tenantId: 'tenant-elsewhere' }
  for (const request of [get, set]) {
    refusal(await request({ query: { tenantId: other.tenantId } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
    refusal(await request({ params: { projectNo, tenantId: other.tenantId } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
    refusal(await request({ authenticatedTenantId: other.tenantId }), 403, 'OPERATOR_SCOPE_TENANT_CONTRADICTED')
    refusal(await request({ user: { ...admin, tenantId: null } }), 403, 'OPERATOR_SCOPE_TENANT_REQUIRED')
  }
  assert.deepEqual(h.db.calls, [])
  assert.deepEqual(h.tenantDirectoryCalls, [])
  for (const request of [get, set]) refusal(await request({ user: other }), 409, absent)
  h.seedRegistryRow(projectNo, { tenant: other.tenantId })
  Object.assign(h.registryRows()[1], { material_change_rules: rules, material_change_rules_version: 4, material_change_rules_history: [] })
  assert.deepEqual((await get({ user: other })).body.data.rules, rules)
  assert.deepEqual((await get()).body.data.rules, defaultRules)
  refusal(await set({ user: other }), 409, conflict)
  assert.equal(row.material_change_rules, null)
  assert.deepEqual(h.auditAppends, [])
})

test('a principal without verified membership never reaches the registry', async ({ h, get, set }) => {
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member: false })
  for (const request of [get, set]) {
    refusal(await request({ authenticatedTenantId: tenantId }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  }
  assert.deepEqual(h.db.calls, [])
  assert.deepEqual(h.auditAppends, [])
})

test('a verified tenant claim works without a carried tenant but never substitutes for the host directory', async ({ h, get, set }) => {
  const caller = { user: { id: admin.id, permissions: admin.permissions }, authenticatedTenantId: tenantId }
  const directory = h.services.tenantPrincipalDirectory
  const verify = directory.verifyTenantMembership
  for (const request of [get, set]) {
    directory.verifyTenantMembership = async input => {
      directory.verifyTenantMembership = undefined
      return verify(input)
    }
    refusal(await request(caller), 501, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE')
    directory.verifyTenantMembership = verify
    assert.equal((await request(caller)).statusCode, 200)
  }
  assert.equal(h.auditAppends.length, 1)
  assert.equal(h.auditAppends[0].detail.tenantClaimVerified, true)
})

test('current settings and history stay private if membership expires during the read', async ({ h, row, get }) => {
  Object.assign(row, { material_change_rules: rules, material_change_rules_version: 2,
    material_change_rules_history: [{ version: 1, active: rules.active }] })
  let member
  const read = h.projectTargetStore.getMaterialChangeRules
  h.projectTargetStore.getMaterialChangeRules = async input => {
    const state = await read(input)
    member = false
    return state
  }
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member })
  for (const query of [{}, { history: 'previous' }]) {
    member = true
    refusal(await get({ user: puller, authenticatedTenantId: tenantId, query }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
    assert.equal(member, false)
  }
  assert.deepEqual(h.auditAppends, [])
})

test('revocation while queued on the tenant lock blocks both an edit and an unchanged submission', async ({ h, row, body, set }) => {
  let member
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => ({ member })
  const key = PROJECT_TARGET_CREATE_LOCK_PREFIX + tenantId
  for (const submitted of [rules, defaultRules]) {
    member = true
    let pending
    h.db.calls.length = 0
    await h.db.transaction(async trx => {
      await trx.advisoryXactLock(key)
      pending = set({ body: { ...body, rules: submitted } })
      // Flush the in-memory route up to the harness's FIFO lock, still held by this transaction.
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(h.db.calls, ['transaction', 'advisoryXactLock:' + key, 'transaction', 'isolation:read committed', 'advisoryXactLock:' + key])
      member = false
    })
    refusal(await pending, 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
    assert.equal(h.db.calls.some(op => op.startsWith('updateRow:')), false)
    assert.equal(row.material_change_rules_version, 0)
    assert.deepEqual(h.auditAppends, [])
  }
})

test('the second check stays bound to the original actor, tenant and required tier', async ({ h, get, set, row }) => {
  const read = h.projectTargetStore.getMaterialChangeRules
  const lock = h.db.selectOneForUpdate
  for (const patch of [{ id: 'another-admin' }, { tenantId: 'another-tenant' }, { permissions: [STOCK_PREP_READ] }]) {
    const reader = { ...puller }
    const writer = { ...admin }
    h.projectTargetStore.getMaterialChangeRules = async input => {
      const result = await read(input)
      Object.assign(reader, patch)
      return result
    }
    h.db.selectOneForUpdate = async (...args) => {
      const result = await lock(...args)
      Object.assign(writer, patch)
      return result
    }
    refusal(await get({ user: reader }), 403)
    refusal(await set({ user: writer }), 403)
  }
  assert.equal(row.material_change_rules_version, 0)
  assert.deepEqual(h.auditAppends, [])
})

test('a stalled membership recheck releases the lock and a late approval cannot resume the write', async ({ h, set, row }) => {
  let checks = 0
  let approve
  h.services.tenantPrincipalDirectory.verifyTenantMembership = async () => {
    if (++checks === 2) return new Promise(resolve => { approve = resolve })
    return { member: true }
  }
  refusal(await set(), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  assert.equal(checks, 2)
  assert.equal(await h.db.transaction(trx => trx.tryAdvisoryXactLock(PROJECT_TARGET_CREATE_LOCK_PREFIX + tenantId)), true)
  approve({ member: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(row.material_change_rules_version, 0)
  assert.deepEqual(h.auditAppends, [])
  assert.equal((await set()).statusCode, 200)
  assert.equal(h.auditAppends.length, 1)
})

test('simultaneous editors cannot both win or create two audit entries', async ({ h, set, body, get }) => {
  const second = { ...body, rules: { ...rules, saved: [] } }
  const responses = await Promise.all([set(), set({ body: second })])
  assert.deepEqual(responses.map(res => res.statusCode).sort(), [200, 409])
  refusal(responses.find(res => res.statusCode === 409), 409, conflict)
  assert.equal(h.auditAppends.length, 1)
  const { data } = (await get()).body
  assert.equal(data.version, 1)
  assert.deepEqual(data.rules, responses.find(res => res.statusCode === 200).body.data.rules)
})

test('a store claiming a write without the audit hook cannot report success', async ({ h, set }) => {
  h.projectTargetStore.updateMaterialChangeRules = async () => ({ written: true })
  refusal(await set(), 500, 'STOCK_PREP_MATERIAL_CHANGE_RULES_AUDIT_MISMATCH')
  assert.deepEqual(h.auditAppends, [])
})

test('an older store omitting the access hook cannot audit an edit or return unchanged settings', async ({ h, set, row, sheetId }) => {
  h.projectTargetStore.updateMaterialChangeRules = async ({ onUpdated }) => h.db.transaction(async trx => {
    await onUpdated(trx, { targetId: row.id, sheetId, version: 1 })
    return { written: true, rules }
  })
  refusal(await set(), 501, unavailable)
  h.projectTargetStore.updateMaterialChangeRules = async () => ({ written: false, rules })
  refusal(await set(), 501, unavailable)
  assert.deepEqual(h.auditAppends, [])
})

test('no client sheet, hidden property, cross-scope query or illegal rule can be submitted', async ({ h, body, get, set }) => {
  for (const request of [get, set]) {
    for (const query of [{ sheetId: 'other' }, { projectNo }, { targetId: 'other' }, { tenantId: [tenantId] }]) {
      refusal(await request({ query }), 400, invalid)
    }
  }
  refusal(await get({ body: { sheetId: 'other' } }), 400, invalid)
  for (const bad of [
    {}, [], { ...body, tenantId }, { ...body, sheetId: 'other' }, { ...body, 'planted-secret': 'other' },
    { ...body, expectedVersion: -1 }, { ...body, expectedTargetId: '' }, { ...body, rules: { ...rules, extra: true } },
    { ...body, rules: { ...rules, active: { ...rules.active, overrides: { quantity_changed: 'auto' } } } },
  ]) refusal(await set({ body: bad }), 400, invalid)
  assert.equal(h.db.calls.some(op => op.startsWith('updateRow:')), false)
  assert.deepEqual(h.auditAppends, [])
})

async function verifyArchivedProject({ h, get, set }) {
  const read = await get()
  assert.equal(read.statusCode, 200)
  assert.equal(read.body.data.status, 'archived')
  const previous = await get({ query: { history: 'previous' } })
  assert.equal(previous.body.data.status, 'archived')
  assert.equal(previous.body.data.version, read.body.data.version)
  assert.equal(Object.hasOwn(previous.body.data, 'may'), false)
  assert.deepEqual(read.body.data.may, { set: false })
  refusal(await set(), 409, 'STOCK_PREPARATION_PROJECT_ARCHIVED')
  assert.deepEqual(h.auditAppends, [])
}
test('archived projects stay readable but immutable', verifyArchivedProject, { archived: true })

test('an older schema or an unwired store never reports successful persistence', async ({ h, row, get, set }) => {
  delete row.material_change_rules_version
  for (const request of [get, set]) refusal(await request(), 501, unavailable)
  h.projectTargetStore.getMaterialChangeRules = undefined
  h.projectTargetStore.updateMaterialChangeRules = undefined
  for (const request of [get, set]) refusal(await request(), 501, unavailable)
  assert.deepEqual(h.auditAppends, [])
})

function listUsage(h, extra) {
  return call(h.routes, 'GET', usagePath, { user: puller, params: {}, body: {}, ...extra })
}

test('the usage list names each sheet’s plan in one query and never carries rule contents or another tenant', async ({ h, row, sheetId }) => {
  Object.assign(row, { material_change_rules: rules, material_change_rules_version: 3, note: 'planted-secret' })
  const seed = (no, patch, options) => {
    const seeded = h.seedRegistryRow(no, options)
    return Object.assign(h.registryRows().at(-1), {
      material_change_rules: null, material_change_rules_version: 0, material_change_rules_history: [], ...patch,
    }) && seeded.sheetId
  }
  const archivedSheet = seed('PRJ-RULES-2', {}, { archived: true })
  // Two registrations of one sheet: neither project can edit its rules, even though one is archived.
  seed('PRJ-RULES-3', { sheet_id: archivedSheet })
  seed('PRJ-ELSEWHERE', { material_change_rules: { ...rules, active: { ...rules.active, name: 'Other tenant plan' } },
    material_change_rules_version: 1, sheet_id: sheetId }, { tenant: 'tenant-elsewhere' })
  h.db.calls.length = 0
  const result = await listUsage(h, { query: { tenantId, workspaceId: 'synthetic-workspace' } })
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(result.headers['Cache-Control'], 'private, no-store')
  const standard = { readable: true, version: 0, plan: { name: '标准设备', preset: 'std', adjusted: false }, copies: [], origin: null }
  const [, second, third] = h.registryRows()
  assert.deepEqual(result.body.data, { count: 3, items: [
    { projectNo, targetId: row.id, sheetId, status: 'active', shared: false, readable: true, version: 3,
      plan: { name: 'Synthetic active', preset: 'custom', adjusted: true }, copies: ['Synthetic spare'], origin: null },
    { projectNo: 'PRJ-RULES-2', targetId: second.id, sheetId: archivedSheet, status: 'archived', shared: true, ...standard },
    { projectNo: 'PRJ-RULES-3', targetId: third.id, sheetId: archivedSheet, status: 'active', shared: true, ...standard },
  ] })
  assert.doesNotMatch(JSON.stringify(result.body), /version_changed|parent_changed|overrides|planted-secret|Other tenant plan/)
  assert.equal(h.db.calls.length, 1, 'one query serves the whole list')
  assert.deepEqual(h.auditAppends, [])
})

test('the usage list says whether a plan was adjusted, not merely saved, without listing the change', async ({ h, row }) => {
  const adjusted = async (preset, choices) => {
    Object.assign(row, { material_change_rules_version: 2,
      material_change_rules: { active: { preset, name: 'Synthetic plan', overrides: {}, ...choices }, saved: [] } })
    const { body } = await listUsage(h)
    assert.deepEqual(Object.keys(body.data.items[0].plan), ['name', 'preset', 'adjusted'])
    return body.data.items[0].plan.adjusted
  }
  // A choice put back to the default stays written in the document.
  for (const [preset, same, changed] of [
    ['std', {}, { overrides: { version_changed: 'must' } }],
    ['std', { overrides: { version_changed: 'warn', removed: 'must' } }, { actions: { quantity_increase: 'choose' } }],
    ['spare', { actions: { quantity_increase: 'independent', spec_changed: 'choose' } }, { actions: { quantity_increase: 'supplement' } }],
    ['custom', { manual: { arrival_date: 'reconfirm', owner: 'keep' } }, { manual: { owner: 'reassign' } }],
  ]) {
    assert.equal(await adjusted(preset, same), false, JSON.stringify(same))
    assert.equal(await adjusted(preset, changed), true, JSON.stringify(changed))
  }
})

test('one damaged document marks its own row and leaves the rest of the usage list readable', async ({ h, row }) => {
  h.seedRegistryRow('PRJ-RULES-2')
  Object.assign(h.registryRows()[1], { material_change_rules: { ...rules, extra: 'planted-secret' }, material_change_rules_version: 2 })
  const { statusCode, body } = await listUsage(h)
  assert.equal(statusCode, 200)
  assert.deepEqual(body.data.items.map(item => [item.projectNo, item.readable, item.version, item.plan, item.copies]), [
    [projectNo, true, 0, { name: '标准设备', preset: 'std', adjusted: false }, []],
    ['PRJ-RULES-2', false, null, null, []],
  ])
  assert.doesNotMatch(JSON.stringify(body), /planted-secret|Synthetic/)
  // A database without the settings columns is an outage for every sheet, not a list of damaged ones.
  delete row.material_change_rules_version
  refusal(await listUsage(h), 501, unavailable)
  h.projectTargetStore.listMaterialChangeRulesUsage = async () => { throw new Error('planted-secret') }
  refusal(await listUsage(h), 500, 'STOCK_PREPARATION_ROUTE_FAILED')
  h.projectTargetStore.listMaterialChangeRulesUsage = undefined
  refusal(await listUsage(h), 501, unavailable)
})

test('the usage list keeps the gate, tenant and membership checks of the single-project read', async ({ h }) => {
  refusal(await listUsage(h, { user: undefined }), 401)
  refusal(await listUsage(h, { user: { ...puller, permissions: [STOCK_PREP_READ, STOCK_PREP_OPERATE] } }), 403, 'FORBIDDEN')
  for (const query of [{ history: 'previous' }, { projectNo }, { sheetId: 'other' }, { tenantId: [tenantId] }, { tenantId: ' ' }]) {
    refusal(await listUsage(h, { query }), 400, invalid)
  }
  refusal(await listUsage(h, { body: { tenantId } }), 400, invalid)
  refusal(await listUsage(h, { query: { tenantId: 'tenant-elsewhere' } }), 403, 'OPERATOR_SCOPE_TENANT_MISMATCH')
  refusal(await listUsage(h, { authenticatedTenantId: 'tenant-elsewhere' }), 403, 'OPERATOR_SCOPE_TENANT_CONTRADICTED')
  refusal(await listUsage(h, { user: { ...admin, tenantId: null } }), 403, 'OPERATOR_SCOPE_TENANT_REQUIRED')
  const directory = h.services.tenantPrincipalDirectory
  directory.verifyTenantMembership = async () => ({ member: false })
  refusal(await listUsage(h, { authenticatedTenantId: tenantId }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  assert.deepEqual(h.db.calls, [], 'every refusal precedes the registry')
  // Membership that ends while the list is being read withholds the list.
  let member = true
  directory.verifyTenantMembership = async () => ({ member })
  const read = h.projectTargetStore.listMaterialChangeRulesUsage
  h.projectTargetStore.listMaterialChangeRulesUsage = async input => {
    const items = await read(input)
    member = false
    return items
  }
  refusal(await listUsage(h, { authenticatedTenantId: tenantId }), 403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED')
  // So does losing the pull tier, even while the person stays in the tenant.
  const caller = { ...puller }
  member = true
  h.projectTargetStore.listMaterialChangeRulesUsage = async input => {
    const items = await read(input)
    caller.permissions = [STOCK_PREP_READ, STOCK_PREP_OPERATE]
    return items
  }
  refusal(await listUsage(h, { user: caller }), 403)
})

async function verifyUsageListOff({ h }) {
  refusal(await listUsage(h), 404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED')
  assert.deepEqual(h.db.calls, [])
  assert.deepEqual(h.tenantDirectoryCalls, [])
}
test('the usage list is off with the project-sheets switch, before any I/O', verifyUsageListOff, { switchOn: false })

test('missing audit support or vocabulary blocks writes before updating the registry', async ({ h, set, row }) => {
  const audit = h.services.stockPreparationAuditStore
  audit.supportsAction = async () => ({ supported: false })
  refusal(await set(), 503, 'STOCK_PREPARATION_AUDIT_VOCABULARY_UNAVAILABLE')
  audit.appendWithin = undefined
  refusal(await set(), 501, 'AUDIT_STORE_UNAVAILABLE')
  assert.equal(row.material_change_rules, null)
  assert.deepEqual(h.auditAppends, [])
})

test('untyped store errors and transaction failures do not echo payloads', async ({ h, get, set }) => {
  const fail = async () => { throw new Error('planted-secret') }
  h.projectTargetStore.getMaterialChangeRules = fail
  h.services.stockPreparationAuditStore.appendWithin = fail
  for (const request of [get, set]) refusal(await request(), 500, 'STOCK_PREPARATION_ROUTE_FAILED')
  assert.deepEqual(h.auditAppends, [])
})

require('./support/fail-closed-suite-runner.cjs').runFailClosedSuite('stock-preparation-material-change-rules-routes.test.cjs', tests)
