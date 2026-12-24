'use strict'

// iPaaS S1-b (ADR adr-ipaas-steps-s1-s4-20261116.md §3.2, §3.3, §4.1, §4.6, §10.2): the plugin side of the
// ConnectionCallPort over the REAL route stack, the REAL configured-read executor and the REAL SQL read-only
// adapter. Only the host facade, the stores and the claim table are fakes; every value is synthetic.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const LIB = path.join(__dirname, '..', 'lib')
const { createHandlers } = require(path.join(LIB, 'http-routes.cjs'))
const { createConnectionCallPort } = require(path.join(LIB, 'connection-call-service.cjs'))
const { validateReadSourceConfig } = require(path.join(LIB, 'read-source-config.cjs'))
const { ReadSourceConfigNotApprovedError, ReadSourceConfigNotFoundError } = require(path.join(LIB, 'read-source-config-store.cjs'))
const { createDataSourceSqlReadonlySourceAdapterFactory } = require(path.join(LIB, 'adapters', 'data-source-sql-readonly-source-adapter.cjs'))
const { consumableMap } = require('./support/consumable-storage.cjs')
const harness = require('./support/stock-preparation-project-sheet-harness.cjs')
const { runFailClosedSuite } = require('./support/fail-closed-suite-runner.cjs')

const FLAG = 'INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED'
const PURPOSE = 'automation.call-connection.read'
const SQL = 'data-source:sql-readonly'
const TENANT = 'tenant-s1b'
const OWNER = 'u_s1b_owner'
const SENTINEL = 'S1B-SENTINEL-NEVER-LEAVES'
const silentLogger = { info() {}, warn() {}, error() {} }

function config(mode, extra = {}) {
  const result = validateReadSourceConfig({
    version: 1,
    systemId: 'sys_sql',
    requiredKind: SQL,
    object: 'public.items',
    mode,
    operations: ['read'],
    fieldMap: [{ source: 'code', target: 'itemCode' }, { source: 'qty', target: 'qty' }],
    ...(mode === 'list_page' ? {} : { keyField: 'code' }),
    ...extra,
  }, { authoring: true })
  assert.equal(result.valid, true, JSON.stringify(result.errors))
  return result.normalized
}

const LIST = config('list_page')
const CONFIGS = {
  list: { config: LIST },
  single: { config: config('single_record') },
  resolver: { config: { ...LIST, mode: 'resolver_lookup' } },
  detail: { config: { ...LIST, mode: 'detail_with_lines' } },
  http: { config: { ...LIST, requiredKind: 'http' }, systemId: 'sys_http' },
  k3: { config: { ...LIST, requiredKind: 'erp:k3-wise-webapi' }, systemId: 'sys_k3' },
  bridge: { config: { ...LIST, requiredKind: 'bridge:legacy-sql-readonly' }, systemId: 'sys_bridge' },
  wrong_kind: { config: LIST, systemId: 'sys_http' },
  inactive: { config: LIST, systemId: 'sys_inactive' },
  absent: { config: LIST, systemId: 'sys_absent' },
  foreign: { config: LIST, systemId: 'sys_foreign' },
  dotted: { config: { ...LIST, fieldMap: [{ source: 'code', target: 'item.code' }] } },
  reserved: { config: { ...LIST, fieldMap: [{ source: 'code', target: 'constructor' }] } },
  digit: { config: { ...LIST, fieldMap: [{ source: 'code', target: '1code' }] } },
  workspace: { config: LIST, workspaceId: 'ws_a' },
  legacy_list: { config: { ...LIST, readPath: '/api/items', readMethod: 'GET', containerPaths: ['Rows'], keyField: 'code' } },
  projected: { config: LIST, systemId: 'sys_projected' },
  moved: { config: LIST, systemId: 'sys_moved' },
}
const SYSTEMS = {
  sys_sql: { kind: SQL, owner: OWNER },
  sys_inactive: { kind: SQL, owner: OWNER, status: 'inactive' },
  sys_foreign: { kind: SQL, owner: 'u_other' },
  sys_projected: { kind: SQL, owner: OWNER, config: { lookupProjection: { maxRows: 3 } } },
  sys_moved: { kind: SQL, owner: OWNER },
  sys_http: { kind: 'http' },
  sys_k3: { kind: 'erp:k3-wise-webapi' },
  sys_bridge: { kind: 'bridge:legacy-sql-readonly' },
}
const contentKeyOf = (id) => `content-${id}`

function fakeClaimDb() {
  const rows = []
  const matches = (row, where) => Object.entries(where).every(([key, value]) => row[key] === value)
  return {
    async insertOne(_table, row) {
      if (rows.some((existing) => existing.claim_key === row.claim_key)) {
        throw Object.assign(new Error('duplicate'), { code: '23505' })
      }
      rows.push({ ...row })
      return [row]
    },
    async selectOne(_table, where) { return rows.find((row) => matches(row, where)) || null },
    async select(_table, { where = {} } = {}) { return rows.filter((row) => matches(row, where)) },
    rows,
  }
}

function registration(overrides = {}) {
  return {
    registrationId: 'b2a-s1b',
    tenantScope: TENANT,
    sourceSystemType: SQL,
    sourceBindingRef: 'sys_sql',
    projectDataScope: { dataScopeRefs: ['list', 'single'] },
    objectScope: { sourceObjects: ['public.items'] },
    purpose: PURPOSE,
    ownerPrincipalRef: 'owner-ref',
    authorizationRef: 'auth-ref',
    operationRef: 'op-ref',
    effectiveAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    forbidReuse: true,
    sourceReadOperationLimit: 1,
    artifactReplayLimit: 0,
    consumptionState: 'unconsumed',
    consumedAt: null,
    b2bMigrationCondition: 'synthetic',
    expiryHandling: 'deny_replay',
    status: 'active',
    registrationVersion: 1,
    ...overrides,
  }
}

function mount({ rows = 3, select, registrations, env = { [FLAG]: 'true' }, breakAdapter = false, onMetadata = () => {}, createHandlers: create = createHandlers } = {}) {
  const log = { describe: 0, credentials: 0, selects: [] }
  const facade = {
    async test() { return { success: true } },
    async getSchema() { return { tables: [], views: [] } },
    async getTableInfo() { return { columns: [] } },
    async select(id, object, options, principal, armed) {
      log.selects.push({ id, object, options, principal, armed })
      if (select) return select(options)
      const table = Array.from({ length: rows }, (_, i) => ({ code: `C-${i}`, qty: i, hidden: SENTINEL }))
      return { data: table.filter((row) => !options.where || row.code === options.where.code).slice(0, options.limit) }
    },
  }
  const b2a = require(path.join(LIB, 'b2a-trial-registry.cjs'))
  const claimDb = fakeClaimDb()
  const systemRow = (input) => {
    const system = SYSTEMS[input.id]
    if (!system) throw Object.assign(new Error(SENTINEL), { name: 'ExternalSystemNotFoundError' })
    return {
      id: input.id, tenantId: TENANT, kind: system.kind, status: system.status || 'active',
      config: { dataSourceId: 'ds_1', ...(system.owner ? { dataSourceOwnerId: system.owner } : {}), ...system.config },
    }
  }
  const createSqlAdapter = createDataSourceSqlReadonlySourceAdapterFactory({ context: { api: { dataSources: facade } } })
  const h = harness.mountProjectSheetRoutes({
    tenantId: TENANT,
    projectNo: 'PRJ-S1B',
    switchOn: false,
    logger: silentLogger,
    serviceExtras: {
      readSourceConfigStore: {
        ...harness.inertService(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit']),
        async getForRuntime({ id, workspaceId }) {
          log.describe += 1
          if (id === 'draft') throw new ReadSourceConfigNotApprovedError('not approved', { id, status: 'draft' })
          const entry = CONFIGS[id]
          if (entry && entry.retired) throw new ReadSourceConfigNotApprovedError('not approved', { id, status: 'retired' })
          if (!entry || (entry.workspaceId || null) !== (workspaceId || null)) throw new ReadSourceConfigNotFoundError(SENTINEL, { id })
          return {
            id, tenantId: TENANT, workspaceId: entry.workspaceId || null, systemId: entry.systemId || 'sys_sql',
            object: entry.config.object, mode: entry.config.mode, version: 1, status: 'approved',
            contentKey: contentKeyOf(id), config: entry.config,
          }
        },
      },
      externalSystemRegistry: {
        ...harness.inertService(['upsertExternalSystem', 'deleteExternalSystem', 'listExternalSystems']),
        async getExternalSystem(input) { onMetadata(); return systemRow(input) },
        async getExternalSystemAdapterConfig(input) { return systemRow(input) },
        async getExternalSystemForAdapter(input) {
          log.credentials += 1
          // What the registry throws when the live connection no longer belongs to this principal.
          if (input.id === 'sys_moved') {
            throw Object.assign(new Error(SENTINEL), { name: 'ExternalSystemValidationError', details: { field: 'connectionId' } })
          }
          return systemRow(input)
        },
      },
      adapterRegistry: {
        createAdapter(system, deps) {
          if (breakAdapter) throw new Error(SENTINEL)
          return createSqlAdapter({ system, ...deps })
        },
        listAdapterKinds() { return ['http', SQL] },
      },
      b2aOperationClaim: b2a.createB2aOperationClaim({ db: claimDb }),
    },
  })
  const handlers = create(h.services, {
    context: {
      ...h.context,
      storage: consumableMap(),
      config: { ...h.context.config, ...(registrations ? { b2aTrialRegistry: { registryId: 'b2a-s1b-registry', registryVersion: 1, registrations } } : {}) },
    },
    logger: silentLogger,
  })
  const port = createConnectionCallPort({ governedEntries: handlers.governedEntries, env })
  let step = 0
  return {
    log,
    claimDb,
    handlers,
    port,
    restore: () => h.restore(),
    describe: (id, { userId, ...extra } = {}) => port.describeRead({ context: principal(userId), operation: operationOf(id), ...extra }),
    call: (id, { userId, operation = {}, inputs = {}, automation = {}, ...extra } = {}) => port.callRead({
      context: principal(userId),
      operation: { ...operationOf(id), ...operation },
      inputs,
      rowSource: 'adapter_records',
      signal: new AbortController().signal,
      checkpoint: async () => {},
      automation: { executionId: 'exec-1', stepPath: `s${step += 1}`, origin: 'steps_preview', ...automation },
      ...extra,
    }),
  }
}

function operationOf(id) {
  return { kind: 'read_source_config', configId: id, workspaceId: null, contentKey: contentKeyOf(id) }
}

function principal(id = OWNER, permissions = ['integration:read']) {
  const user = { id, tenantId: TENANT, permissions, roles: [], role: null }
  return { user, authUser: user, authenticatedTenantId: TENANT, query: {}, params: {}, body: {} }
}

async function withMount(options, fn) {
  const m = mount(options)
  try { await fn(m) } finally { m.restore() }
}

const tests = [
  ['P-01 describeRead answers the admitted shape with no credential load and no read', () => withMount({}, async (m) => {
    assert.deepEqual(await m.describe('list'), {
      ok: true, systemId: 'sys_sql', requiredKind: SQL, workspaceId: null, contentKey: contentKeyOf('list'),
      mode: 'list_page', rowSource: 'adapter_records', requiredNamedInputs: [], columns: ['itemCode', 'qty'],
    })
    assert.deepEqual((await m.describe('single')).requiredNamedInputs, ['key'])
    assert.equal(m.log.credentials, 0)
    assert.equal(m.log.selects.length, 0)
  })],

  ['P-02 describeRead refuses each inadmissible reference with its own reason, and callRead repeats it without a read', () => withMount({}, async (m) => {
    for (const [id, reason] of [
      ['missing', 'operation_not_found'], ['draft', 'operation_not_approved'], ['workspace', 'operation_not_found'],
      ['http', 'kind_not_admitted'], ['k3', 'kind_not_admitted'], ['bridge', 'kind_not_admitted'],
      ['wrong_kind', 'system_unavailable'], ['absent', 'system_unavailable'], ['foreign', 'system_unavailable'],
      ['inactive', 'system_inactive'], ['resolver', 'mode_not_admitted'], ['detail', 'mode_not_admitted'],
      ['legacy_list', 'mode_not_admitted'], ['projected', 'system_overrides_request'],
      ['dotted', 'columns_not_admitted'], ['reserved', 'columns_not_admitted'], ['digit', 'columns_not_admitted'],
    ]) {
      assert.deepEqual(await m.describe(id), { ok: false, reason }, id)
      assert.equal((await m.call(id)).reason, reason, `${id} (call)`)
    }
    assert.deepEqual(await m.describe('list', { inputs: { pageIndex: 2 } }), { ok: false, reason: 'page_not_admitted' })
    assert.equal((await m.describe('list', { inputs: { pageIndex: 1 } })).ok, true)
    assert.equal((await m.call('list', { inputs: { pageIndex: 2 } })).reason, 'page_not_admitted')
    assert.deepEqual(await m.describe('single', { inputs: { pageIndex: 1 } }), { ok: false, reason: 'page_not_admitted' }, 'a keyed read has no pages')
    const reader = { context: principal(OWNER, ['multitable:read']), operation: operationOf('list') }
    assert.deepEqual(await m.port.describeRead(reader), { ok: false, reason: 'principal_unauthorized' })
    assert.equal(m.log.credentials, 0)
    assert.equal(m.log.selects.length, 0)
  })],

  ['P-03 a config saved in a workspace is found with its hint and stamped with its own workspace', () => withMount({}, async (m) => {
    const operation = { ...operationOf('workspace'), workspaceId: 'ws_a' }
    assert.equal((await m.port.describeRead({ context: principal(), operation })).workspaceId, 'ws_a')
    assert.equal((await m.call('workspace', { operation: { workspaceId: 'ws_a' } })).reason, 'ok')
  })],

  ['P-04 the switch: only the exact literal reads; otherwise no lookup at all', async () => {
    for (const value of [undefined, '', '1', 'TRUE', ' true', 'false']) {
      await withMount({ env: value === undefined ? {} : { [FLAG]: value } }, async (m) => {
        assert.equal((await m.call('list')).reason, 'action_disabled', String(value))
        assert.equal(m.log.describe, 0)
        assert.equal(m.log.selects.length, 0)
      })
    }
  }],

  ['P-05 a list and a keyed read return the declared columns only, asked for with the automation cap', () => withMount({}, async (m) => {
    const { durationMs, ...list } = await m.call('list')
    assert.ok(durationMs >= 0)
    assert.deepEqual(list, {
      reason: 'ok', capReached: false, complete: true,
      data: { columns: ['itemCode', 'qty'], rows: [0, 1, 2].map((i) => ({ itemCode: `C-${i}`, qty: i })) },
    })
    assert.equal((await m.call('single', { inputs: { key: 'C-0' } })).reason, 'ok')
    assert.deepEqual(m.log.selects.map(({ principal: who, options }) => [who, options.limit]), [[OWNER, 100], [OWNER, 100]])
    assert.deepEqual(m.log.selects[1].options.where, { code: 'C-0' })
    assert.equal((await m.call('single')).reason, 'input_unresolved', 'a missing key is not a source fault')
  })],

  ['P-06 99 rows are published; 100 rows are not', async () => {
    await withMount({ rows: 99 }, async (m) => assert.equal((await m.call('list')).data.rows.length, 99))
    await withMount({ rows: 100 }, async (m) => {
      const result = await m.call('list')
      assert.equal(result.reason, 'row_cap_reached')
      assert.equal(result.capReached, true)
      assert.equal('data' in result, false)
    })
  }],

  ['P-07 every other sign of a partial page fails the step', () => {
    const { incompleteReason } = require(path.join(LIB, 'connection-call-admission.cjs'))
    const page = { done: true, nextCursor: null, adapterRecordCount: 5, effectiveLimit: null, sourceTotalCount: null }
    assert.equal(incompleteReason({ capReached: false }, page), null)
    for (const partial of [{ done: false }, { nextCursor: '5' }, { effectiveLimit: 5 }, { sourceTotalCount: 6 }]) {
      assert.equal(incompleteReason({ capReached: false }, { ...page, ...partial }), 'source_incomplete', JSON.stringify(partial))
    }
    assert.equal(incompleteReason({ capReached: false }, undefined), 'source_incomplete')
    assert.equal(incompleteReason({ capReached: true }, { ...page, done: false }), 'row_cap_reached', 'the lowest-numbered signal wins')
  }],

  ['P-08 dates leave as the text the HTTP route shows', () => withMount({
    select: () => ({ data: [{ code: new Date('2026-01-02T03:04:05.000Z'), qty: 1 }] }),
  }, async (m) => assert.equal((await m.call('list')).data.rows[0].itemCode, '2026-01-02T03:04:05.000Z'))],

  ['P-09 a reference that changed since it was pinned is refused before the credential load', () => withMount({}, async (m) => {
    assert.equal((await m.call('list', { operation: { contentKey: 'older' } })).reason, 'operation_changed')
    assert.equal((await m.call('list', { rowSource: 'raw_containers' })).reason, 'operation_changed')
    assert.equal(m.log.credentials, 0)
  })],

  ['P-10 source and adapter faults leave a closed reason and none of their text', async () => {
    await withMount({ select: () => { throw new Error(SENTINEL) } }, async (m) => {
      const result = await m.call('list')
      assert.equal(result.reason, 'source_error')
      assert.match(result.errorClass, /^READ_SOURCE_PROBE_[A-Z_]+$/)
      assert.ok(!JSON.stringify(result).includes(SENTINEL))
    })
    await withMount({ breakAdapter: true }, async (m) => {
      const { durationMs, ...result } = await m.call('list')
      assert.deepEqual(result, { reason: 'adapter_refused', capReached: false, complete: false })
      assert.equal((await m.call('list')).reason, 'adapter_refused', 'a refused adapter does not hold the slot')
    })
    await withMount({}, async (m) => {
      const { durationMs, ...result } = await m.call('moved')
      assert.deepEqual(result, { reason: 'system_unavailable', capReached: false, complete: false }, 'the live owner check refuses')
    })
  }],

  ['P-11 one read per system at a time; the slot is held until the source call settles', async () => {
    let finish
    await withMount({ select: () => new Promise((resolve) => { finish = resolve }) }, async (m) => {
      const realSetTimeout = global.setTimeout
      global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 20, ...args)
      let timedOut
      try { timedOut = await m.call('list') } finally { global.setTimeout = realSetTimeout }
      assert.equal(timedOut.reason, 'timeout')
      assert.equal((await m.call('list')).reason, 'busy', 'the timed-out request is still running at the source')
      assert.equal(m.log.selects.length, 1)
      const libModules = Object.keys(require.cache).filter((file) => file.startsWith(LIB))
      const kept = libModules.map((file) => [file, require.cache[file]])
      for (const file of libModules) delete require.cache[file]
      try {
        const reloaded = mount({ createHandlers: require(path.join(LIB, 'http-routes.cjs')).createHandlers })
        try { assert.equal((await reloaded.call('list')).reason, 'busy', 'a plugin reload does not forget it') } finally { reloaded.restore() }
      } finally {
        for (const [file, cached] of kept) require.cache[file] = cached
      }
      finish({ data: [] })
      await new Promise((resolve) => setImmediate(resolve))
      const next = m.call('list')
      while (m.log.selects.length < 2) await new Promise((resolve) => setImmediate(resolve))
      finish({ data: [] })
      assert.equal((await next).reason, 'ok')
    })
  }],

  ['P-11b a scheduled read waits its turn, first come first served; a preview does not wait', async () => {
    const finish = []
    const turns = async (n) => { for (let i = 0; i < 400 && finish.length < n; i += 1) await new Promise((resolve) => setImmediate(resolve)); assert.equal(finish.length, n) }
    const scheduled = { automation: { origin: 'schedule' } }
    await withMount({ select: (options) => new Promise((resolve) => { finish.push(() => resolve({ data: [{ code: options.where ? 'single' : 'list', qty: 1 }] })) }) }, async (m) => {
      const order = []
      const read = (id, name, extra = {}) => m.call(id, { ...scheduled, ...extra }).then((result) => { order.push(name); return result })
      const first = read('list', 'first')
      await turns(1)
      const second = read('list', 'second')
      await new Promise((resolve) => setTimeout(resolve, 5))
      const stop = new AbortController()
      const stopped = assert.rejects(m.call('list', { ...scheduled, signal: stop.signal }), { name: 'GovernedEntryAbortError' })
      await new Promise((resolve) => setTimeout(resolve, 5))
      const third = read('list', 'third')
      await new Promise((resolve) => setTimeout(resolve, 5))
      assert.equal((await m.call('list')).reason, 'busy', 'a person is told at once')
      stop.abort()
      await stopped
      assert.equal(m.log.credentials, 1, 'nothing is loaded for a read that waits')
      // Asks in every turn of the event loop from the release on: there is no gap for a newcomer to slip into.
      finish[0]()
      const newcomers = []
      while (finish.length < 2 && newcomers.length < 400) {
        newcomers.push(m.call('list'))
        await new Promise((resolve) => setImmediate(resolve))
      }
      assert.ok(newcomers.length > 0)
      assert.ok((await Promise.all(newcomers)).every(({ reason }) => reason === 'busy'), 'the slot goes to the next one waiting, never to a newcomer')
      finish[1]()
      await turns(3)
      finish[2]()
      assert.deepEqual((await Promise.all([first, second, third])).map(({ reason }) => reason), ['ok', 'ok', 'ok'])
      assert.deepEqual(order, ['first', 'second', 'third'])
      const after = m.call('list')
      await turns(4)
      finish[3]()
      assert.equal((await after).reason, 'ok', 'the slot is free again')
    })
  }],

  ['P-11c a wait ends: when it takes too long, and when the approval is withdrawn meanwhile', async () => {
    const finish = []
    const until = async (done) => { for (let i = 0; i < 400 && !done(); i += 1) await new Promise((resolve) => setImmediate(resolve)); assert.ok(done()) }
    const scheduled = { automation: { origin: 'schedule' } }
    await withMount({ select: () => new Promise((resolve) => { finish.push(() => resolve({ data: [] })) }) }, async (m) => {
      const first = m.call('list')
      await until(() => finish.length === 1)
      const realSetTimeout = global.setTimeout
      global.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 20_000 ? 20 : ms, ...args)
      try { assert.equal((await m.call('list', scheduled)).reason, 'busy') } finally { global.setTimeout = realSetTimeout }
      assert.equal(m.log.selects.length, 1)

      const waited = m.call('list', scheduled)
      await new Promise((resolve) => setTimeout(resolve, 5))
      const { config } = CONFIGS.list
      CONFIGS.list.config = { ...config, fieldMap: [{ source: 'qty', target: 'itemCode' }] }
      try {
        finish[0]()
        assert.equal((await first).reason, 'ok')
        assert.equal((await waited).reason, 'operation_changed')
      } finally { CONFIGS.list.config = config }
      assert.equal(m.log.selects.length, 1, 'the changed read never reached the source')

      const holder = m.call('list')
      await until(() => finish.length === 2)
      const withdrawn = m.call('list', scheduled)
      await new Promise((resolve) => setTimeout(resolve, 5))
      CONFIGS.list.retired = true
      try {
        finish[1]()
        assert.equal((await holder).reason, 'ok')
        assert.equal((await withdrawn).reason, 'operation_not_approved')
      } finally { delete CONFIGS.list.retired }
      assert.equal(m.log.selects.length, 2)
      const after = m.call('list')
      await until(() => finish.length === 3)
      finish[2]()
      assert.equal((await after).reason, 'ok', 'neither ending holds the slot')
    })
  }],

  ['P-11d a slot set left by the version before the queues still works, taken or free', () => withMount({}, async (m) => {
    const slots = globalThis[Symbol.for('metasheet.integration-core.configured-read-slots')]
    assert.ok(slots instanceof Set)
    const slot = JSON.stringify([TENANT, 'sys_sql'])
    slots.add(slot)
    assert.equal((await m.call('list')).reason, 'busy')
    slots.delete(slot)
    assert.equal((await m.call('list')).reason, 'ok')
    assert.equal(slots.size, 0)
  })],

  ['P-12 a stop is thrown to the caller, not reported as a source fault', () => withMount({}, async (m) => {
    const stopped = new AbortController()
    stopped.abort()
    await assert.rejects(m.call('list', { signal: stopped.signal }), { name: 'GovernedEntryAbortError' })
    await assert.rejects(m.call('list', { checkpoint: async () => { throw new Error('fenced') } }), { name: 'GovernedEntryAbortError' })
    assert.equal(m.log.selects.length, 0)
    assert.equal((await m.call('list')).reason, 'ok', 'a stopped call does not hold the slot')
  })],

  ['P-13 the port is closed: two methods, no extra operation, input or automation key', () => withMount({}, async (m) => {
    assert.deepEqual(Object.keys(m.port).sort(), ['callRead', 'describeRead'])
    for (const extra of [{ rowCap: 5 }, { operation: { url: 'x' } }, { inputs: { rowCap: 5 } }, { automation: { runAs: 'x' } }, { automation: { origin: 'button' } }]) {
      await assert.rejects(m.call('list', extra), TypeError, JSON.stringify(extra))
    }
    await assert.rejects(m.describe('list', { rowCap: 5 }), TypeError)
    const source = fs.readFileSync(path.join(LIB, 'connection-call-service.cjs'), 'utf8')
      + fs.readFileSync(path.join(LIB, 'connection-call-admission.cjs'), 'utf8')
    assert.doesNotMatch(source, /\.upsert\(|testConnection\(|fetch\(|require\('(?:node:)?https?'\)/)
  })],

  ['P-14 armed deployment: refused before the credential load; one registration is one read; schedules spend nothing', async () => {
    await withMount({ registrations: [registration({ purpose: 'pipeline-runner.source-read' })] }, async (m) => {
      assert.equal((await m.call('list')).reason, 'read_authorization_required', 'another purpose does not cover it')
      assert.equal(m.log.credentials, 0)
    })
    // describe reads the system once, the fence once more: the caller stops during the second.
    let metadataReads = 0
    let metadataHook = () => {}
    await withMount({ registrations: [registration()], onMetadata: () => metadataHook() }, async (m) => {
      assert.equal((await m.call('list', { automation: { origin: 'schedule' } })).reason, 'read_authorization_required')
      assert.equal(m.claimDb.rows.length, 0, 'a scheduled read spends no registration')
      const stop = new AbortController()
      metadataHook = () => { if (++metadataReads === 2) stop.abort() }
      await assert.rejects(m.call('list', { signal: stop.signal }), { name: 'GovernedEntryAbortError' })
      metadataHook = () => {}
      assert.equal(m.claimDb.rows.length, 0, 'a call stopped before the claim spends no registration')
      assert.equal(m.log.credentials, 0)
      assert.equal((await m.call('list')).reason, 'ok')
      assert.equal(m.log.selects[0].armed, true, 'the SQL adapter gets the armed floors')
      const credentials = m.log.credentials
      assert.equal((await m.call('list')).reason, 'read_authorization_required', 'another step of the same execution')
      assert.equal((await m.call('list', { automation: { executionId: 'exec-2' } })).reason, 'read_authorization_required')
      assert.equal(m.log.credentials, credentials)
      assert.equal(m.log.selects.length, 1)
    })
    await withMount({}, async (m) => {
      assert.equal((await m.call('list', { automation: { origin: 'schedule' } })).reason, 'ok')
      assert.equal(m.log.selects[0].armed, false, 'dormant deployment: nothing changes')
    })
  }],
]

runFailClosedSuite('connection-call-service.test.cjs', tests, { passLine: 'connection-call-service.test.cjs OK' })
