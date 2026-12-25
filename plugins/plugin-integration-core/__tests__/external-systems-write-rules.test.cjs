'use strict'

// Write rules an approved read depends on: a "new" connection never lands on an existing row, a SQL
// system keeps its connection, a partial write keeps what it did not mention, and the public config
// projection hides credentials without letting a form save the placeholder over them.

const assert = require('node:assert/strict')
const path = require('node:path')
const { createExternalSystemRegistry, ExternalSystemConflictError, ExternalSystemValidationError } =
  require(path.join(__dirname, '..', 'lib', 'external-systems.cjs'))

const T = 'tenant_1'

function harness() {
  const rows = []
  let seq = 0
  const matches = (row, where) => Object.entries(where || {}).every(([k, v]) => (row[k] ?? null) === (v ?? null))
  const db = {
    rows,
    failInsert: null,
    async selectOne(_table, where) { return rows.find((row) => matches(row, where)) || null },
    async select(_table, options = {}) { return rows.filter((row) => matches(row, options.where)) },
    async insertOne(_table, row) {
      if (db.failInsert) throw db.failInsert
      rows.push({ ...row })
      return [rows[rows.length - 1]]
    },
    async updateRow(_table, set, where) {
      const row = rows.find((candidate) => matches(candidate, where))
      if (!row) return []
      Object.assign(row, set)
      return [row]
    },
    async countRows() { return 0 },
    async deleteRows() { return [] },
    async transaction(fn) { return fn(db) },
  }
  const registry = createExternalSystemRegistry({
    db,
    idGenerator: () => `sys_${++seq}`,
    credentialStore: {
      async encrypt(value) { return `enc:${Buffer.from(value).toString('base64')}` },
      async decrypt(value) { return Buffer.from(value.slice(4), 'base64').toString() },
      async fingerprint() { return 'fp' },
    },
    dataSourceBinder: { async assertReferenceable() {} },
    connectionResolver: { async resolve(binding) { return { connectionId: binding.connectionId } } },
  })
  return { db, rows, registry }
}

const http = (extra = {}) => ({
  tenantId: T, name: 'orders', kind: 'http', role: 'source', status: 'active',
  config: { baseUrl: 'https://one.example.test' }, credentials: { bearerToken: 'first' }, ...extra,
})
const sql = (extra = {}) => ({
  tenantId: T, name: 'warehouse', kind: 'data-source:sql-readonly', role: 'source', status: 'active',
  connectionId: 'ds_1', config: { schema: 'dbo' }, principal: 'owner_1', ...extra,
})
const conflict = (code) => (error) => error instanceof ExternalSystemConflictError && error.code === code

async function createOnlyNeverTouchesAnExistingRow() {
  const { db, rows, registry } = harness()
  await registry.upsertExternalSystem(http({ createOnly: true }))
  const before = JSON.stringify(rows)
  await assert.rejects(registry.upsertExternalSystem(http({
    createOnly: true, config: { baseUrl: 'https://two.example.test' }, credentials: { bearerToken: 'second' },
  })), conflict('EXTERNAL_SYSTEM_NAME_CONFLICT'))
  assert.equal(JSON.stringify(rows), before, 'the existing row is byte-identical')

  // Another scope may use the same name.
  await registry.upsertExternalSystem(http({ createOnly: true, workspaceId: 'ws_1' }))
  assert.equal(rows.length, 2)

  // Lost race: the lookup saw nothing, the unique index answers.
  db.failInsert = Object.assign(new Error('localized driver prose'), { code: '23505', constraint: 'uniq_integration_external_systems_scope_name' })
  await assert.rejects(registry.upsertExternalSystem(http({ createOnly: true, name: 'raced' })), conflict('EXTERNAL_SYSTEM_NAME_CONFLICT'))
  const other = Object.assign(new Error('pk'), { code: '23505', constraint: 'integration_external_systems_pkey' })
  db.failInsert = other
  await assert.rejects(registry.upsertExternalSystem(http({ createOnly: true, name: 'raced' })), (error) => error === other)

  // A rename onto a taken name is the same answer.
  const { updateRow } = db
  db.updateRow = async () => { throw Object.assign(new Error('unique'), { code: '23505', constraint: 'uniq_integration_external_systems_scope_name' }) }
  await assert.rejects(registry.upsertExternalSystem(http({ id: rows[0].id, name: 'taken' })), conflict('EXTERNAL_SYSTEM_NAME_CONFLICT'))
  db.updateRow = updateRow

  for (const bad of [{ createOnly: 'true' }, { createOnly: 1 }, { createOnly: null }, { createOnly: true, id: 'sys_1' }]) {
    await assert.rejects(registry.upsertExternalSystem(http(bad)), ExternalSystemValidationError)
  }
}

async function upsertByNameStaysAvailable() {
  const { rows, registry } = harness()
  const first = await registry.upsertExternalSystem(http())
  const second = await registry.upsertExternalSystem(http({ config: { baseUrl: 'https://two.example.test' } }))
  assert.equal(second.id, first.id, 'seed and replay callers stay re-runnable')
  assert.equal(rows.length, 1)
}

async function sqlConnectionIsFixed() {
  const { rows, registry } = harness()
  const created = await registry.upsertExternalSystem(sql())
  const before = JSON.stringify(rows)
  for (const target of [{ id: created.id }, {}]) {
    await assert.rejects(registry.upsertExternalSystem(sql({ ...target, connectionId: 'ds_2' })),
      conflict('EXTERNAL_SYSTEM_CONNECTION_IMMUTABLE'))
  }
  assert.equal(JSON.stringify(rows), before)
  const same = await registry.upsertExternalSystem(sql({ id: created.id, name: 'renamed' }))
  assert.equal(same.connectionId, 'ds_1', 're-asserting the same connection is allowed')

  // A pre-cutover row has no connection yet; giving it one is the documented conversion.
  rows.push({
    id: 'legacy', tenant_id: T, workspace_id: null, project_id: null, name: 'legacy', kind: 'data-source:sql-readonly',
    role: 'source', status: 'active', config: { dataSourceId: 'ds_1' }, capabilities: {}, connection_id: null,
    legacy_connection_fallback_eligible: true,
  })
  const converted = await registry.upsertExternalSystem(sql({ id: 'legacy', name: 'legacy' }))
  assert.equal(converted.connectionId, 'ds_1')
  // While the rollback marker is on, one re-point is still the documented way out; it retires the
  // marker, and the row is then as fixed as any other.
  const legacy = (id) => sql({ id: 'legacy', name: 'legacy', connectionId: id, config: { dataSourceId: id } })
  assert.equal((await registry.upsertExternalSystem(legacy('ds_2'))).connectionId, 'ds_2')
  await assert.rejects(registry.upsertExternalSystem(legacy('ds_1')), conflict('EXTERNAL_SYSTEM_CONNECTION_IMMUTABLE'))
}

async function partialWriteKeepsWhatItOmits() {
  const { rows, registry } = harness()
  const tested = { projectId: 'p1', lastTestedAt: '2026-12-01T00:00:00.000Z', lastError: 'refused' }
  const { id } = await registry.upsertExternalSystem(http(tested))
  const minimal = { tenantId: T, id, name: 'orders', kind: 'http', role: 'source' }
  const stored = () => [rows[0].project_id, rows[0].last_tested_at, rows[0].last_error]

  await registry.upsertExternalSystem({ ...minimal, status: 'inactive' })
  assert.equal(rows[0].status, 'inactive')
  assert.deepEqual(stored(), ['p1', tested.lastTestedAt, 'refused'])

  await registry.upsertExternalSystem({ ...minimal, status: 'active', lastError: null })
  assert.deepEqual(stored(), ['p1', tested.lastTestedAt, null], 'null still clears')

  await registry.upsertExternalSystem({ ...minimal, config: { baseUrl: 'https://two.example.test' }, credentials: { bearerToken: 'second' } })
  assert.deepEqual(stored(), ['p1', null, null], 'a changed endpoint has not been tested')

  await registry.upsertExternalSystem({ ...minimal, projectId: null })
  assert.equal(rows[0].project_id, null)
}

async function aSaveNeverUndoesAnother() {
  // `between` runs after a save has read the row and before it writes.
  const interleave = (h, between) => {
    const { updateRow } = h.db
    h.db.updateRow = async (...args) => {
      h.db.updateRow = updateRow
      await between()
      return updateRow(...args)
    }
  }
  const minimal = { tenantId: T, name: 'orders', kind: 'http', role: 'source' }
  const h = harness()
  const { id } = await h.registry.upsertExternalSystem(http())
  interleave(h, () => h.registry.upsertExternalSystem({
    ...minimal, id, status: 'inactive', projectId: 'p1', lastTestedAt: '2026-12-01T00:00:00.000Z', capabilities: { read: true },
  }))
  await h.registry.upsertExternalSystem({ ...minimal, id, name: 'renamed' })
  const [row] = h.rows
  assert.deepEqual([row.name, row.status, row.project_id, row.last_tested_at, row.capabilities],
    ['renamed', 'inactive', 'p1', '2026-12-01T00:00:00.000Z', { read: true }])
  interleave(h, () => h.registry.upsertExternalSystem({
    ...minimal, id, config: { baseUrl: 'https://two.example.test' }, credentials: { bearerToken: 'second' },
  }))
  await h.registry.upsertExternalSystem({ ...minimal, id, status: 'active' })
  assert.equal(row.config.baseUrl, 'https://two.example.test')

  // A test that started on an active system does not re-enable one disabled meanwhile.
  row.status = 'inactive'
  await assert.rejects(h.registry.upsertExternalSystem({ ...minimal, id, status: 'active', expectedStatus: 'active' }),
    conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'))
  assert.equal(row.status, 'inactive')
  await assert.rejects(h.registry.upsertExternalSystem({ ...minimal, id, status: 'error', expectedStatus: 'active' }),
    conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'))

  // An edit form opened while the last test had failed submits `error` with everything else.
  await h.registry.upsertExternalSystem({ ...minimal, id, name: 'edited', status: 'error' })
  assert.deepEqual([row.name, row.status], ['edited', 'inactive'], 'the save lands, the system stays disabled')
  await h.registry.upsertExternalSystem({ ...minimal, id, status: 'active' })
  assert.equal(row.status, 'active', 'enabling is still possible')
  interleave(h, () => h.registry.upsertExternalSystem({ ...minimal, id, status: 'inactive' }))
  await assert.rejects(h.registry.upsertExternalSystem({ ...minimal, id, status: 'error' }), conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'))
  assert.equal(row.status, 'inactive', 'also when it is disabled while the save runs')
  row.status = 'active'
  interleave(h, () => h.registry.upsertExternalSystem({ ...minimal, id, status: 'inactive' }))
  await h.registry.upsertExternalSystem({ ...minimal, id, status: 'error', expectedStatus: 'inactive' })
  assert.equal(row.status, 'inactive', 'also when the caller expected it to be disabled')
  row.status = 'error'
  await assert.rejects(h.registry.upsertExternalSystem({ ...minimal, id, status: 'error', expectedStatus: 'active' }),
    conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'), 'the status a test started from is the one compared')

  // The one re-point of a migrated row is one, also when two arrive together.
  const m = harness()
  m.rows.push({
    id: 'legacy', tenant_id: T, workspace_id: null, project_id: null, name: 'legacy', kind: 'data-source:sql-readonly',
    role: 'source', status: 'active', config: { dataSourceId: 'ds_1' }, capabilities: {}, connection_id: 'ds_1',
    legacy_connection_fallback_eligible: true,
  })
  const repoint = (target) => sql({ id: 'legacy', name: 'legacy', connectionId: target, config: { dataSourceId: target } })
  interleave(m, () => m.registry.upsertExternalSystem(repoint('ds_2')))
  await assert.rejects(m.registry.upsertExternalSystem(repoint('ds_3')), conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'))
  assert.equal(m.rows[0].connection_id, 'ds_2')

  // The same for a row that gets its first connection.
  Object.assign(m.rows[0], { connection_id: null, legacy_connection_fallback_eligible: false })
  interleave(m, () => m.registry.upsertExternalSystem(repoint('ds_2')))
  await assert.rejects(m.registry.upsertExternalSystem(repoint('ds_3')), conflict('EXTERNAL_SYSTEM_CHANGED_MEANWHILE'))
  assert.equal(m.rows[0].connection_id, 'ds_2')

  interleave(m, async () => { m.rows.length = 0 })
  await assert.rejects(m.registry.upsertExternalSystem(sql({ id: 'legacy', name: 'legacy', connectionId: 'ds_2' })),
    (error) => error.name === 'ExternalSystemNotFoundError')
}

async function aPlaceholderIsNeverStored() {
  const { rows, registry } = harness()
  const refused = (error) => error instanceof ExternalSystemValidationError && error.code === 'EXTERNAL_SYSTEM_CONFIG_REDACTED'
  const config = { authorityCode: 'plain-authority', list: [{ appKey: 'plain-one', label: 'a' }, { appKey: 'plain-two', label: 'b' }] }
  const created = await registry.upsertExternalSystem(http({ config }))
  // A copy: the new row has nothing the placeholder could stand for.
  await assert.rejects(registry.upsertExternalSystem(http({ name: 'copy', createOnly: true, config: created.config })), refused)
  // An edited list: its hidden items can no longer be told apart.
  const edited = JSON.parse(JSON.stringify(created.config))
  edited.list[0].label = 'changed'
  await assert.rejects(registry.upsertExternalSystem(http({ id: created.id, config: edited })), refused)
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].config, config)
  // A row that already holds one from before stays editable.
  rows[0].config = { authorityCode: '[redacted]', baseUrl: 'https://one.example.test' }
  await registry.upsertExternalSystem(http({ id: created.id, config: { authorityCode: '[redacted]', baseUrl: 'https://two.example.test' } }))
  assert.equal(rows[0].config.baseUrl, 'https://two.example.test')
}

async function publicConfigHidesCredentialsAndSurvivesARoundTrip() {
  const { rows, registry } = harness()
  const config = {
    baseUrl: 'https://one.example.test',
    authorityCode: 'plain-authority',
    nested: { appKey: 'plain-app-key', app_secret: 'plain-app-secret', label: 'visible' },
    headers: { 'X-Vendor-Api-Key': 'plain-vendor-key', 'X-Request-Id': 'diagnostic' },
    accessToken: 'plain-token',
    list: [{ accessKey: 'plain-access-key' }],
    appSecret: '',
  }
  const created = await registry.upsertExternalSystem(http({ config }))
  assert.doesNotMatch(JSON.stringify(created), /plain-/)
  assert.equal(created.config.nested.label, 'visible')
  assert.equal(created.config.headers['X-Request-Id'], 'diagnostic')
  assert.equal(created.config.appSecret, '', 'an unset credential reads as unset')
  const listed = await registry.listExternalSystems({ tenantId: T })
  assert.doesNotMatch(JSON.stringify(listed), /plain-/)
  const loaded = await registry.getExternalSystemForAdapter({ tenantId: T, id: created.id })
  assert.deepEqual(loaded.config, config, 'the adapter still receives the stored values')

  // The workbench edits the projection as JSON and posts all of it.
  const form = JSON.parse(JSON.stringify(created.config))
  form.baseUrl = 'https://one.example.test/v2'
  form.nested.appKey = 'typed-app-key'
  await registry.upsertExternalSystem(http({ id: created.id, config: form, credentials: undefined }))
  assert.deepEqual(rows[0].config, {
    ...config, baseUrl: 'https://one.example.test/v2', nested: { ...config.nested, appKey: 'typed-app-key' },
  })
}

async function main() {
  await createOnlyNeverTouchesAnExistingRow()
  await upsertByNameStaysAvailable()
  await sqlConnectionIsFixed()
  await partialWriteKeepsWhatItOmits()
  await publicConfigHidesCredentialsAndSurvivesARoundTrip()
  await aSaveNeverUndoesAnother()
  await aPlaceholderIsNeverStored()
  console.log('✓ external-systems write rules: create-only, fixed SQL connection, partial writes, config projection')
}

main().catch((error) => { console.error(error); process.exit(1) })
