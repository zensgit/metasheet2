'use strict'

const assert = require('node:assert/strict')
const { createConnectionShareStore, isConnectionSharingEnabled } = require('../lib/connection-share-store.cjs')
const { createConnectionCallPort } = require('../lib/connection-call-service.cjs')
const { createExternalSystemRegistry } = require('../lib/external-systems.cjs')
const { createConnectionResolver } = require('../lib/connection-resolver.cjs')
const { createReadSourceConfigStore } = require('../lib/read-source-config-store.cjs')
const { createDataSourceSqlReadonlySourceAdapterFactory } = require('../lib/adapters/data-source-sql-readonly-source-adapter.cjs')
const { createMetaSheetStagingSourceAdapterFactory } = require('../lib/adapters/metasheet-staging-source-adapter.cjs')
const { registerIntegrationRoutes } = require('../lib/http-routes.cjs')
const { validateReadSourceConfig } = require('../lib/read-source-config.cjs')
const { baseServices, call, makeMemoryDb } = require('./support/stock-preparation-project-sheet-harness.cjs')
const { runFailClosedSuite } = require('./support/fail-closed-suite-runner.cjs')
const { sheetReadPort, withSheetReadPort } = require('./support/sheet-read-authority-kit.cjs')

const FLAG = 'INTEGRATION_CONNECTION_SHARING_ENABLED'
const SHARES = 'integration_connection_shares'
const SYSTEMS = 'integration_external_systems'
const SQL = 'data-source:sql-readonly'
const SHEET = 'metasheet:staging'
const SYSTEM = '/api/integration/external-systems/:id'
const SHARE = SYSTEM + '/share'
const READ = '/api/integration/read-source-configs/:id/read'
const APPROVE = '/api/integration/read-source-configs/:id/approve'
const tenantId = 'tenant-a'
const workspaceId = 'same-label'
const owner = { id: 'owner', tenantId, permissions: ['integration:write'] }
const admin = { id: 'admin', tenantId, permissions: ['integration:admin'] }
const reader = { id: 'reader', tenantId, permissions: ['integration:read', 'workflow:execute'] }
const writer = { ...reader, permissions: ['integration:write', 'workflow:execute'] }
const operation = { kind: 'read_source_config', configId: 'approved', contentKey: 'version-1', workspaceId }
const optIn = { acceptShared: true }
const unavailable = { ok: false, reason: 'system_unavailable' }

function mount() {
  const env = { [FLAG]: 'true', INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED: 'true' }
  const db = makeMemoryDb()
  const shares = db.rowsOf(SHARES)
  const system = {
    id: 'sys', tenant_id: tenantId, workspace_id: null, connection_id: 'ds', kind: SQL,
    role: 'source', status: 'active', config: { dataSourceOwnerId: owner.id },
  }
  db.rowsOf(SYSTEMS).push(system)
  const config = {
    version: 1, systemId: system.id, requiredKind: SQL, object: 'public.items', mode: 'list_page',
    operations: ['read'], fieldMap: [{ source: 'code', target: 'code' }],
  }
  const approved = {
    id: operation.configId, tenant_id: tenantId, workspace_id: workspaceId, system_id: system.id,
    object: config.object, mode: config.mode, status: 'approved', version: 1, content_key: operation.contentKey, config,
    updated_by: owner.id,
  }
  db.rowsOf('integration_read_source_configs').push(approved)
  db.deleteRows = async () => assert.fail('revocation must preserve history')
  db.selectOneForKeyShare = db.selectOne
  // Model the parent's FOR UPDATE using the harness's transaction-scoped mutex.
  const transaction = db.transaction
  const isolation = []
  db.transaction = fn => transaction(trx => fn({
    ...trx,
    async setTransactionIsolationLevel(level) { isolation.push(String(level).toLowerCase()) },
    async selectOneForUpdate(table, where) {
      assert.equal(table, SYSTEMS)
      await trx.advisoryXactLock(where.id)
      return trx.selectOneForUpdate(table, where)
    },
    async insertOne(table, row) {
      if (table === 'integration_read_source_config_audit') return trx.insertOne(table, row)
      assert.equal(table, SHARES)
      assert.ok(!shares.some(s => s.system_id === row.system_id && s.tenant_id === row.tenant_id && !s.revoked_at))
      shares.push({ ...row })
      return [row]
    },
  }))
  const loads = []
  const selects = []
  const facade = {
    async resolveConnectionRegistration(id, input) {
      if (input.principal !== owner.id || input.tenantId !== tenantId) throw new Error('not found')
      return { id, tenantId, type: 'postgres', scopeKind: 'tenant' }
    },
    async select(_id, _object, _options, principal) {
      selects.push(principal)
      return { data: [{ code: 'item' }] }
    },
    async getSchema() { return { tables: [], views: [] } },
    async getTableInfo() { return { columns: [] } },
    async test() { return { success: true } },
  }
  const registry = createExternalSystemRegistry({
    db,
    credentialStore: { async encrypt() { assert.fail() }, async fingerprint() { assert.fail() } },
    connectionResolver: createConnectionResolver({ facade }),
  })
  const sqlAdapter = createDataSourceSqlReadonlySourceAdapterFactory({ context: { api: { dataSources: facade } } })
  // The real sheet source: `sheetReaders` may read the whole sheet, nobody else.
  const adapterDeps = []
  const sheetReaders = []
  const sheetQueries = []
  const sheetPort = sheetReadPort(({ userId }) => (sheetReaders.includes(userId) ? { readableFieldIds: ['code'] } : null))
  const sheetAdapter = createMetaSheetStagingSourceAdapterFactory({
    context: withSheetReadPort({ api: { multitable: { records: { async queryRecords(input) {
      sheetQueries.push(input)
      return [{ id: 'rec_1', sheetId: input.sheetId, version: 1, data: { code: 'item' } }]
    } } } } }, sheetPort),
  })
  const store = createConnectionShareStore({ db, env })
  const services = {
    ...baseServices(),
    externalSystemRegistry: {
      ...registry,
      getExternalSystemForAdapter(input) {
        loads.push({ principal: input.principal, runAs: input.runAs })
        const load = () => registry.getExternalSystemForAdapter(input)
        return m.onLoad ? m.onLoad(load) : load()
      },
    },
    connectionShareStore: store,
    readSourceConfigStore: createReadSourceConfigStore({ db }),
    adapterRegistry: {
      createAdapter(system, deps) {
        adapterDeps.push(deps)
        return (system.kind === SHEET ? sheetAdapter : sqlAdapter)({ system, ...deps })
      },
      listAdapterKinds: () => [SQL, SHEET],
    },
  }
  const routes = new Map()
  const http = { addRoute(method, path, handler) { routes.set(method + ' ' + path, handler) } }
  const { governedEntries } = registerIntegrationRoutes({ context: { api: { http } }, services })
  const port = createConnectionCallPort({ governedEntries, env })
  const context = user => ({ user, authUser: user, authenticatedTenantId: user.tenantId, body: {}, params: {}, query: {} })
  const route = (method, path, user, extra) => call(routes, method, path, {
    ...context(user), ...(method === 'POST' && path === SHARE ? { body: { shared: true } } : {}), params: { id: path === READ || path === APPROVE ? approved.id : system.id }, query: { workspaceId }, ...extra,
  })
  const open = async () => {
    const response = await route('POST', SHARE, owner)
    assert.deepEqual(response.body, { ok: true, data: { shared: true } })
    return shares.find(row => !row.revoked_at).id
  }
  const m = {
    isolation, env, db, shares, system, approved, store, loads, selects, route, open, context, governedEntries,
    adapterDeps, sheetReaders, sheetQueries, sheetPort,
    describe: (extra, user = reader) => port.describeRead({ context: context(user), operation, ...extra }),
    run: (extra, user = reader) => port.callRead({
      context: context(user), operation, inputs: {}, rowSource: 'adapter_records',
      automation: { executionId: 'execution', stepPath: 'step', origin: 'schedule' }, ...extra,
    }),
    // The automation read as the port makes it, without the port's own admission in front.
    entry: (user, extra) => governedEntries.runGovernedConfiguredRead(context(user),
      { configId: approved.id, workspaceId, rowSource: 'adapter_records' },
      { readPurpose: 'automation.call-connection.read', readRun: { runId: 'run', attended: false }, rowCap: 100, ...extra }),
    // The approved read now names a sheet of this installation; its stored config claims an owner under both keys.
    overSheet() {
      system.kind = SHEET
      system.config = {
        dataSourceOwnerId: owner.id, connectionOwnerId: owner.id, objects: { items: { sheetId: 'sheet_1', fields: ['code'] } },
      }
      const checked = validateReadSourceConfig({
        version: 1, systemId: system.id, requiredKind: SHEET, object: 'items', mode: 'list_page', operations: ['read'],
        readPath: '/items', readMethod: 'GET', containerPaths: ['Data'], fieldMap: [{ source: 'code', target: 'code' }],
      })
      assert.equal(checked.valid, true, JSON.stringify(checked.errors))
      approved.config = checked.normalized
      approved.object = 'items'
    },
  }
  return m
}

const tests = [
  ['Only the stamped owner opens. Concurrent opens reuse one server id. Only the owner or admin revokes', async () => {
    const m = mount()
    const spoof = { body: { shared: true, requesterId: owner.id, ownerId: owner.id, grantId: 'client', admin: true } }
    for (const user of [writer, admin]) assert.equal((await m.route('POST', SHARE, user, spoof)).statusCode, 403)
    assert.equal(m.shares.length, 0)
    await Promise.all([m.open(), m.open()])
    assert.equal(m.shares.length, 1)
    const [grant] = m.shares
    assert.equal(grant.owner_id, owner.id)
    assert.equal(grant.scope, 'tenant')
    assert.equal((await m.route('POST', SHARE, owner, spoof)).statusCode, 200)
    assert.equal((await m.route('DELETE', SHARE, writer, spoof)).statusCode, 403)
    assert.equal(grant.revoked_at, null)
    assert.equal((await m.route('DELETE', SHARE, admin)).statusCode, 200)
    assert.equal(grant.revoked_by, admin.id)
    assert.ok(grant.revoked_at)
    assert.equal(m.shares.length, 1)
    assert.equal((await m.route('POST', SHARE, owner, spoof)).statusCode, 200)
    assert.notEqual(m.shares[1].id, 'client')
    assert.notEqual(m.shares[1].id, grant.id)
  }],

  ['Only a stamped canonical SQL connection can be shared, and a new owner can replace a stale grant', async () => {
    const m = mount()
    m.system.config = {}
    assert.equal((await m.route('POST', SHARE, owner)).statusCode, 403)
    m.system.config = { dataSourceOwnerId: owner.id, dataSourceId: 'ds' }
    m.system.connection_id = null
    assert.equal((await m.route('POST', SHARE, owner)).statusCode, 403)
    m.system.connection_id = 'ds'
    m.system.kind = 'http'
    m.system.config = { connectionOwnerId: owner.id }
    assert.equal((await m.route('POST', SHARE, owner)).statusCode, 403)
    assert.equal(m.shares.length, 0)
    m.system.kind = SQL
    m.system.config = { dataSourceOwnerId: owner.id }
    const id = await m.open()
    assert.equal((await m.store.getActive(tenantId, m.system)).grantId, id)
    m.system.config.dataSourceOwnerId = writer.id
    assert.equal(await m.store.getActive(tenantId, m.system), null)
    assert.equal(m.shares[0].revoked_at, null)
    assert.equal((await m.route('DELETE', SHARE, owner)).statusCode, 403)
    assert.equal((await m.route('POST', SHARE, writer)).statusCode, 200)
    assert.ok(m.shares[0].revoked_at)
    assert.equal((await m.store.getActive(tenantId, m.system)).ownerId, writer.id)
  }],

  ['A grant covers only the connection it was given for, also while a read is under way', async () => {
    const m = mount()
    const grantId = await m.open()
    m.system.connection_id = 'other-ds'
    assert.deepEqual(await m.describe(optIn), unavailable)
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'system_unavailable')
    assert.equal((await m.route('GET', SYSTEM, owner)).body.data.shared, false)
    assert.equal((await m.route('GET', '/api/integration/external-systems', owner)).body.data[0].shared, false)
    assert.equal(m.loads.length, 0)
    assert.notEqual(await m.open(), grantId)
    // Each number is the checkpoint at which the binding moves: before the load, then before the outbound read.
    for (const at of [1, 2]) {
      const n = mount()
      const id = await n.open()
      let checkpoints = 0
      const checkpoint = async () => { if (++checkpoints === at) n.system.connection_id = 'other-ds' }
      assert.equal((await n.run({ ...optIn, grantId: id, checkpoint })).reason, 'system_unavailable')
      assert.equal(n.selects.length, 0)
    }
    // Moved for the load alone, and back before the recheck.
    const n = mount()
    const id = await n.open()
    n.onLoad = load => { n.system.connection_id = 'other-ds'; return load().finally(() => { n.system.connection_id = 'ds' }) }
    assert.equal((await n.run({ ...optIn, grantId: id })).reason, 'system_unavailable')
    assert.equal(n.loads.length, 1)
    assert.equal(n.selects.length, 0)
  }],

  ['A lost revoke that comes back as a POST without its override header does not share', async () => {
    const m = mount()
    const replay = await m.route('POST', SHARE, owner, { body: undefined })
    assert.equal(replay.statusCode, 400)
    assert.equal(replay.body.error.code, 'CONNECTION_SHARING_NOT_CONFIRMED')
    assert.equal(m.shares.length, 0)
  }],

  ['The sharing view of the list carries an id and a boolean, and nothing when sharing is off', async () => {
    const m = mount()
    await m.open()
    const list = user => m.route('GET', '/api/integration/external-systems', user, { query: { workspaceId, view: 'sharing' } })
    assert.deepEqual((await list(owner)).body.data, [{ id: 'sys', shared: true }])
    assert.deepEqual((await list(reader)).body.data, [])
    delete m.env.INTEGRATION_CONNECTION_SHARING_ENABLED
    m.db.calls.length = 0
    assert.deepEqual((await list(owner)).body.data, [])
    assert.deepEqual(m.db.calls, [])
  }],

  ['The automation view says whose connection a rule would read through, names those it can use, and nothing else', async () => {
    const m = mount()
    m.system.name = 'ERP'
    m.db.rowsOf(SYSTEMS).push(
      { ...m.system, id: 'mine', name: 'Mine', config: { dataSourceOwnerId: reader.id } },
      { ...m.system, id: 'http', name: 'Web', kind: 'http', config: { connectionOwnerId: reader.id } },
    )
    const list = async (user) => {
      const res = await m.route('GET', '/api/integration/external-systems', user, { query: { workspaceId, view: 'automation' } })
      return res.body.data
    }
    const mine = { id: 'mine', access: 'own', name: 'Mine' }
    const http = { id: 'http', access: 'unsupported' }
    assert.deepEqual(await list(reader), [{ id: 'sys', access: 'none' }, mine, http])
    await m.open()
    assert.deepEqual(await list(reader), [{ id: 'sys', access: 'shared', name: 'ERP' }, mine, http])
    // An owner who may automate would find the share too: own comes first.
    for (const user of [owner, { ...owner, permissions: ['integration:read', 'workflow:execute'] }]) assert.equal((await list(user))[0].access, 'own')
    const noAutomation = { ...reader, permissions: ['integration:read'] }
    assert.deepEqual(await list(noAutomation), [{ id: 'sys', access: 'none' }, mine, http])
    // A session without a tenant claim keeps its own connections and sees no share.
    const claimless = await m.route('GET', '/api/integration/external-systems', reader, { authenticatedTenantId: undefined, query: { workspaceId, view: 'automation' } })
    assert.deepEqual(claimless.body.data, [{ id: 'sys', access: 'none' }, mine, http])
    m.system.status = 'inactive'
    assert.deepEqual((await list(reader))[0], { id: 'sys', access: 'inactive' })
    m.system.status = 'active'
    delete m.env.INTEGRATION_CONNECTION_SHARING_ENABLED
    assert.equal((await list(reader))[0].access, 'none')
  }],

  ['An owner who can only read may still revoke, but not open', async () => {
    const m = mount()
    await m.open()
    const demoted = { ...owner, permissions: ['integration:read'] }
    assert.equal((await m.route('DELETE', SHARE, reader)).statusCode, 403)
    assert.equal((await m.route('DELETE', SHARE, demoted)).statusCode, 200)
    assert.ok(m.shares[0].revoked_at)
    assert.equal((await m.route('POST', SHARE, demoted)).statusCode, 403)
  }],

  ['A requester without a verified tenant claim cannot use a grant, and toggles pin the isolation first', async () => {
    const m = mount()
    const grantId = await m.open()
    const context = { ...m.context(reader), authenticatedTenantId: undefined }
    assert.equal((await m.describe({ ...optIn, context })).reason, 'principal_unauthorized')
    assert.equal((await m.run({ ...optIn, grantId, context })).reason, 'principal_unauthorized')
    await m.route('DELETE', SHARE, owner)
    assert.deepEqual(m.isolation, ['read committed', 'read committed'])
  }],

  ['The authenticated tenant wins over every carrier and the same workspace label grants nothing', async () => {
    const m = mount()
    const other = 'tenant-b'
    for (const method of ['POST', 'DELETE']) {
      for (const carrier of ['body', 'query', 'params']) {
        const res = await m.route(method, SHARE, owner, { [carrier]: { id: 'sys', tenantId: other } })
        assert.equal(res.body.error.code, 'TENANT_MISMATCH', carrier)
      }
      assert.equal((await m.route(method, SHARE, owner, { authenticatedTenantId: undefined })).statusCode, 403)
      assert.equal((await m.route(method, SHARE, owner, { authenticatedTenantId: other })).statusCode, 403)
      assert.equal((await m.route(method, SHARE, { ...owner, tenantId: other })).statusCode, 403)
    }
    const grantId = await m.open()
    assert.equal(await m.store.getActive(other, m.system), null)
    assert.equal(await m.store.getActive(tenantId, { ...m.system, id: 'different' }), null)
    const foreign = { ...reader, tenantId: other }
    assert.equal((await m.run({ ...optIn, grantId }, foreign)).reason, 'operation_not_found')
    assert.equal((await m.route('DELETE', SHARE, { ...admin, tenantId: other })).statusCode, 403)
    m.shares[0].tenant_id = other
    assert.deepEqual(await m.describe(optIn), unavailable)
    assert.equal(m.loads.length, 0)
  }],

  ['GET and list expose just a boolean, and only to someone who can change it', async () => {
    const m = mount()
    for (const shared of [false, true, false]) {
      if (shared) await m.open()
      else if (m.shares.length) await m.route('DELETE', SHARE, owner)
      for (const user of [owner, admin, reader]) {
        const one = await m.route('GET', SYSTEM, user)
        const list = await m.route('GET', '/api/integration/external-systems', user)
        for (const system of [one.body.data, list.body.data[0]]) {
          // An admin can end a grant but never start one.
          if (user === reader || (user === admin && !shared)) assert.ok(!('shared' in system))
          else assert.equal(system.shared, shared)
          assert.ok(!('grantId' in system) && !('share' in system))
        }
      }
    }
    assert.equal(m.loads.length, 0)
  }],

  ['The directory batches statuses, filters foreign and stale rows and omits other owners\' statuses', async () => {
    const m = mount()
    await m.open()
    m.db.rowsOf(SYSTEMS).push(
      { ...m.system, id: 'other', config: { dataSourceOwnerId: writer.id } },
      { ...m.system, id: 'foreign' },
      { ...m.system, id: 'revoked' },
      { ...m.system, id: 'moved', connection_id: 'other-ds' },
      { ...m.system, id: 'pointer', connection_id: null },
    )
    const grant = m.shares[0]
    m.shares.push(
      { ...grant, system_id: 'other' },
      { ...grant, system_id: 'foreign', tenant_id: 'tenant-b' },
      { ...grant, system_id: 'revoked', revoked_at: new Date() },
      { ...grant, system_id: 'moved' },
    )
    for (const user of [owner, admin]) {
      m.db.calls.length = 0
      const result = await m.route('GET', '/api/integration/external-systems', user)
      const statuses = Object.fromEntries(result.body.data.map(row => [row.id, row.shared]))
      const canOpen = user === owner ? false : undefined
      assert.deepEqual(statuses, { sys: true, other: undefined, foreign: canOpen, revoked: canOpen, moved: canOpen, pointer: undefined })
      assert.deepEqual(m.db.calls.filter(entry => entry.endsWith(SHARES)), ['select:' + SHARES])
    }
  }],

  ['Switch OFF ignores even live grants, preserves owner reads and permits revocation', async () => {
    const m = mount()
    const grantId = await m.open()
    m.db.calls.length = 0
    for (const value of [undefined, false, true, '', '1', 'TRUE', ' true', 'true ', 'false']) {
      m.env[FLAG] = value
      assert.equal(isConnectionSharingEnabled(m.env), false)
      assert.equal((await m.route('POST', SHARE, owner)).statusCode, 403)
      assert.ok(!('shared' in (await m.route('GET', SYSTEM, owner)).body.data))
      assert.equal(await m.store.getActive(tenantId, m.system), null)
      assert.deepEqual(await m.describe(optIn), unavailable)
      assert.equal((await m.run({ ...optIn, grantId })).reason, 'system_unavailable')
    }
    assert.equal((await m.run({}, owner)).reason, 'ok')
    assert.equal((await m.route('DELETE', SHARE, admin)).statusCode, 200)
    assert.equal(m.shares[0].revoked_by, admin.id)
    assert.deepEqual(m.db.calls.filter(entry => entry.endsWith(SHARES)), ['updateRow:' + SHARES])
  }],

  ['Only an explicit boolean opts in. A grant alone cannot change an existing call or description', async () => {
    const m = mount()
    const grantId = await m.open()
    m.db.calls.length = 0
    for (const extra of [{}, { grantId }, { acceptShared: 1 }, { acceptShared: 'true' }, { acceptShared: false }]) {
      if (!extra.grantId) assert.deepEqual(await m.describe(extra), unavailable)
      assert.equal((await m.run({ grantId, ...extra })).reason, 'system_unavailable')
    }
    assert.equal((await m.run()).reason, 'system_unavailable')
    await assert.rejects(m.describe({ grantId }), TypeError)
    await assert.rejects(m.run({ operation: { ...operation, grantId } }), TypeError)
    await assert.rejects(m.run({ inputs: { acceptShared: true } }), TypeError)
    assert.ok(!m.db.calls.some(entry => entry.endsWith(SHARES)))
    assert.equal(m.loads.length, 0)
    assert.deepEqual((await m.describe(optIn)).share, { grantId, ownerId: owner.id })
    assert.equal((await m.run(optIn)).reason, 'operation_changed')
    assert.equal((await m.run({ ...optIn, grantId: 'wrong' })).reason, 'operation_changed')
    assert.equal(m.loads.length, 0)
  }],

  ['Only the data plane runs as owner. The requester still needs both permissions and an approved read', async () => {
    const m = mount()
    const grantId = await m.open()
    for (const permissions of [[], ['workflow:execute'], ['integration:read'], ['integration:admin']]) {
      const user = { ...reader, permissions }
      assert.equal((await m.describe(optIn, user)).reason, 'principal_unauthorized')
      assert.equal((await m.run({ ...optIn, grantId }, user)).reason, 'principal_unauthorized')
    }
    m.approved.status = 'draft'
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'operation_not_approved')
    m.approved.status = 'approved'
    assert.equal(m.loads.length, 0)
    const context = m.context(reader)
    const before = structuredClone(context)
    assert.equal((await m.run({ ...optIn, grantId, context })).reason, 'ok')
    assert.deepEqual(context, before)
    const own = await m.describe(optIn, owner)
    assert.equal(own.ok, true)
    assert.ok(!('share' in own))
    assert.equal((await m.run(optIn, owner)).reason, 'ok')
    assert.deepEqual(m.loads, [{ principal: owner.id, runAs: 'owner' }, { principal: owner.id, runAs: 'user' }])
    assert.deepEqual(m.selects, [owner.id, owner.id])
  }],

  ['Through a share only a read the owner approved may be used. The owner may use every one', async () => {
    const m = mount()
    const grantId = await m.open()
    const approveAs = async (user) => {
      m.approved.status = 'draft'
      assert.equal((await m.route('POST', APPROVE, user)).statusCode, 200)
    }
    await approveAs(writer)
    for (const user of [reader, writer]) {
      assert.deepEqual(await m.describe(optIn, user), { ok: false, reason: 'operation_not_shared' })
      assert.equal((await m.run({ ...optIn, grantId }, user)).reason, 'operation_not_shared')
    }
    assert.equal(m.loads.length, 0)
    assert.equal(m.selects.length, 0)
    assert.equal((await m.describe(optIn, owner)).ok, true)
    assert.equal((await m.run(optIn, owner)).reason, 'ok')
    await approveAs(owner)
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'ok')
  }],

  ['The adapter of a shared read is told two people: whose connection it is, and who asked', async () => {
    const m = mount()
    const grantId = await m.open()
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'ok')
    assert.equal((await m.run({ ...optIn, grantId, automation: { executionId: 'click', stepPath: 'step', origin: 'steps_preview' } }, writer)).reason, 'ok')
    assert.equal((await m.run(optIn, owner)).reason, 'ok')
    assert.equal((await m.route('POST', READ, owner)).statusCode, 200)
    assert.deepEqual(m.adapterDeps, [
      { principal: owner.id, operatorId: reader.id, cellsAsShown: true },
      { principal: owner.id, operatorId: writer.id, cellsAsShown: true },
      { principal: owner.id, operatorId: owner.id, cellsAsShown: true },
      { principal: owner.id, operatorId: owner.id },
    ])
  }],

  ['A sheet of this installation cannot be shared, and an automation reads none, also with a grant row for it', async () => {
    const m = mount()
    const grantId = await m.open()
    m.overSheet()
    m.sheetReaders.push(owner.id, reader.id)
    assert.equal(await m.store.getActive(tenantId, m.system), null)
    assert.equal((await m.route('POST', SHARE, owner)).statusCode, 403)
    for (const user of [owner, reader]) {
      assert.deepEqual(await m.describe(optIn, user), { ok: false, reason: 'kind_not_admitted' })
      for (const extra of [{}, optIn, { ...optIn, grantId }]) {
        assert.equal((await m.run(extra, user)).reason, 'kind_not_admitted')
      }
      await assert.rejects(m.entry(user, { grantId }), { code: 'CONFIGURED_READ_SHARE_UNAVAILABLE' })
    }
    assert.deepEqual([m.loads, m.adapterDeps, m.sheetPort.calls, m.sheetQueries], [[], [], [], []])
  }],

  ['Behind the admission the sheet source still asks for the person of the call, never for the owner', async () => {
    const m = mount()
    m.overSheet()
    m.sheetReaders.push(owner.id)
    for (const read of [() => m.entry(reader), async () => (await m.route('POST', READ, reader)).body.data]) {
      const { evidence, data } = await read()
      assert.deepEqual([evidence.ok, evidence.errorCode, data], [false, 'READ_SOURCE_PROBE_AUTH_FAILED', null])
    }
    assert.deepEqual(m.sheetPort.calls, [{ userId: reader.id, sheetId: 'sheet_1' }, { userId: reader.id, sheetId: 'sheet_1' }])
    assert.deepEqual(m.sheetQueries, [])
    m.sheetReaders.push(reader.id)
    const { evidence, data } = await m.entry(reader)
    assert.equal(evidence.ok, true, JSON.stringify(evidence))
    assert.deepEqual(data.containers.primary.records, [{ code: 'item' }])
    assert.equal(m.sheetQueries.length, 1)
  }],

  ['Revocation stops the next read. Reopening invalidates old ids. A changed owner invalidates the new grant', async () => {
    const m = mount()
    const grantId = await m.open()
    await m.route('DELETE', SHARE, owner)
    assert.deepEqual(await m.describe(optIn), unavailable)
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'system_unavailable')
    assert.equal(m.shares[0].revoked_by, owner.id)
    const next = await m.open()
    assert.notEqual(next, grantId)
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'operation_changed')
    assert.equal((await m.describe(optIn)).share.grantId, next)
    m.system.config.dataSourceOwnerId = 'new-owner'
    assert.deepEqual(await m.describe(optIn), unavailable)
    assert.equal((await m.run({ ...optIn, grantId: next })).reason, 'system_unavailable')
    assert.equal(m.loads.length, 0)
  }],

  ['Recheck after the load checkpoint, before credentials or outbound IO', async () => {
    for (const change of ['revoke', 'reopen', 'owner', 'switch', 'fault']) {
      const m = mount()
      const grantId = await m.open()
      let checkpoints = 0
      const checkpoint = async () => {
        checkpoints++
        if (change === 'revoke' || change === 'reopen') await m.route('DELETE', SHARE, owner)
        if (change === 'reopen') await m.open()
        if (change === 'owner') m.system.config.dataSourceOwnerId = 'new-owner'
        if (change === 'switch') m.env[FLAG] = 'false'
        if (change === 'fault') failGrantLookup(m.db)
      }
      const result = await m.run({ ...optIn, grantId, checkpoint })
      assert.equal(checkpoints, 1, change)
      assert.equal(result.reason, change === 'reopen' ? 'operation_changed' : 'system_unavailable', change)
      assert.equal(m.loads.length, 0, change)
      assert.equal(m.selects.length, 0, change)
    }
  }],

  ['A revocation while waiting at the outbound checkpoint stops the adapter', async () => {
    const m = mount()
    const grantId = await m.open()
    let checkpoints = 0
    const checkpoint = async () => {
      if (++checkpoints === 2) await m.route('DELETE', SHARE, admin)
    }
    const result = await m.run({ ...optIn, grantId, checkpoint })
    assert.equal(checkpoints, 2)
    assert.equal(m.loads.length, 1)
    assert.equal(m.selects.length, 0)
    assert.equal(result.reason, 'system_unavailable')
  }],

  ['A stop during a grant recheck is still a caller abort', async () => {
    for (const stage of ['load', 'read']) {
      const m = mount()
      const grantId = await m.open()
      const stop = new AbortController()
      const checkpoint = current => {
        if (current.stage !== stage) return
        const select = m.db.selectOne
        m.db.selectOne = (table, where) => {
          if (table === SHARES) stop.abort()
          return select(table, where)
        }
      }
      await assert.rejects(m.run({ ...optIn, grantId, checkpoint, signal: stop.signal }), {
        name: 'GovernedEntryAbortError', failureStage: stage,
      })
      assert.equal(m.loads.length, stage === 'load' ? 0 : 1)
      assert.equal(m.selects.length, 0)
    }
  }],

  ['A failed grant query refuses the shared read and reveals no database error', async () => {
    const m = mount()
    const grantId = await m.open()
    failGrantLookup(m.db)
    assert.deepEqual(await m.describe(optIn), unavailable)
    assert.equal((await m.run({ ...optIn, grantId })).reason, 'system_unavailable')
    const res = await m.route('GET', SYSTEM, owner)
    assert.equal(res.statusCode, 503)
    assert.doesNotMatch(JSON.stringify(res.body), /SENTINEL/)
    assert.equal(m.loads.length, 0)
    assert.equal((await m.run(optIn, owner)).reason, 'ok')
  }],

  ['Workbench, probe, objects, schema and test remain requester-only and cannot submit a grant', async () => {
    const m = mount()
    const grantId = await m.open()
    const extra = { ...optIn, grantId }
    assert.equal((await m.route('POST', READ, writer, { body: extra })).statusCode, 400)
    await assert.rejects(m.governedEntries.runGovernedConfiguredRead(m.context(reader), { configId: 'approved' }, { grantId }), TypeError)
    assert.equal(m.loads.length, 0)
    m.db.calls.length = 0
    for (const [method, path, body] of [
      ['POST', READ, {}],
      ['POST', SYSTEM + '/read-source-probe', { config: m.approved.config, boundedSmoke: true, inputs: {} }],
      ['GET', SYSTEM + '/objects', {}],
      ['GET', SYSTEM + '/schema', {}],
    ]) {
      const res = await m.route(method, path, writer, { body, query: { workspaceId, object: 'public.items', ...extra } })
      assert.equal(res.body.ok, false, path)
      assert.deepEqual(m.loads.shift(), { principal: writer.id, runAs: 'user' }, path)
    }
    const tested = await m.route('POST', SYSTEM + '/test', writer, { body: extra })
    assert.deepEqual([tested.statusCode, tested.body.error.code], [403, 'CONNECTION_TEST_OWNER_ONLY'])
    assert.equal(m.loads.length, 0)
    assert.ok(!m.db.calls.some(entry => entry.endsWith(SHARES) || entry.startsWith('updateRow:')))
    assert.equal(m.selects.length, 0)
    assert.equal((await m.route('POST', READ, owner)).statusCode, 200)
    assert.deepEqual(m.loads, [{ principal: owner.id, runAs: 'user' }])
    assert.deepEqual(m.selects, [owner.id])
  }],
]

function failGrantLookup(db) {
  const select = db.selectOne
  db.selectOne = (table, where) => {
    if (table === SHARES) throw new Error('SENTINEL')
    return select(table, where)
  }
}

runFailClosedSuite('connection-sharing.test.cjs', tests)
