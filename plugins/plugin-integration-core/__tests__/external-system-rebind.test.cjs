'use strict'

// A connection that moves to another origin takes no stored secret with it.

const assert = require('node:assert/strict')
const { isDeepStrictEqual } = require('node:util')
const path = require('node:path')
const lib = (name) => require(path.join(__dirname, '..', 'lib', name))
const { createExternalSystemRegistry } = lib('external-systems.cjs')
const { httpOrigin } = lib('external-system-rebind.cjs')
const { createHttpAdapter } = lib(path.join('adapters', 'http-adapter.cjs'))

const ONE = 'https://one.example.test/api/'
const TWO = 'https://two.example.test/api/'

function harness() {
  const rows = []
  const matches = (row, where) => Object.entries(where).every(([key, value]) => isDeepStrictEqual(row[key] ?? null, value ?? null))
  const db = {
    async selectOne(_table, where) {
      const row = rows.find((candidate) => matches(candidate, where))
      return row ? structuredClone(row) : null
    },
    async select(_table, { where }) { return rows.filter((row) => matches(row, where)) },
    async insertOne(_table, row) { rows.push(structuredClone(row)); return [row] },
    async updateRow(_table, set, where) {
      const row = rows.find((candidate) => matches(candidate, where))
      return row ? [Object.assign(row, JSON.parse(JSON.stringify(set)))] : []
    },
    async deleteRows() { return [] },
    async countRows() { return 0 },
    async transaction(fn) { return fn(db) },
  }
  let seq = 0
  const registry = createExternalSystemRegistry({
    db,
    idGenerator: () => `sys_${++seq}`,
    credentialStore: {
      async encrypt(value) { return `enc:${Buffer.from(value).toString('base64')}` },
      async decrypt(value) { return Buffer.from(value.slice(4), 'base64').toString() },
      async fingerprint() { return 'fp' },
    },
  })
  return { db, rows, registry }
}

const base = { tenantId: 't1', name: 'orders', kind: 'http', role: 'source' }

async function stored(config, credentials, kind = 'http') {
  const h = harness()
  const { id } = await h.registry.upsertExternalSystem({ ...base, kind, status: 'active', config, ...(credentials ? { credentials } : {}) })
  const update = (input) => h.registry.upsertExternalSystem({ ...base, kind, id, ...input })
  const refused = async (input, fields) => {
    const before = JSON.stringify(h.rows)
    await assert.rejects(update(input), (error) => {
      assert.equal(error.name, 'ExternalSystemConflictError', 'answered as a 409')
      assert.equal(error.code, 'EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED')
      assert.deepEqual(error.details.fields, fields)
      assert.doesNotMatch(`${error.message}${JSON.stringify(error.details)}`, /example\.test|first|topsecret/)
      return true
    })
    assert.equal(JSON.stringify(h.rows), before, 'nothing was written')
  }
  return { ...h, id, update, refused, row: h.rows[0], publicConfig: async () => (await h.registry.getExternalSystem({ tenantId: 't1', id })).config }
}

async function sameOriginNeedsNothing() {
  const s = await stored({ baseUrl: ONE, headers: { 'X-Auth': 'topsecret' } }, { bearerToken: 'first' })
  const cipher = s.row.credentials_encrypted
  await s.update({ config: { baseUrl: 'https://ONE.example.test:443/v2/' } })
  await s.update({ config: { timeoutMs: 5000 } })
  await s.update({ config: await s.publicConfig() })
  await s.update({ status: 'inactive' })
  assert.equal(s.row.credentials_encrypted, cipher)
  assert.equal(s.row.config.headers['X-Auth'], 'topsecret')
  await s.update({ credentials: { bearerToken: 'second' } })
  assert.notEqual(s.row.credentials_encrypted, cipher, 'a new secret for the same address goes in alone')
}

async function anotherOriginNeedsTheSecretAgain() {
  for (const baseUrl of [TWO, 'http://one.example.test/api/', 'https://one.example.test:8443/api/', '', null]) {
    const s = await stored({ baseUrl: ONE }, { bearerToken: 'first' })
    await s.refused({ config: { baseUrl } }, ['credentials'])
  }
  const s = await stored({ baseUrl: ONE }, { bearerToken: 'first' })
  await s.update({ config: { baseUrl: TWO }, credentials: { bearerToken: 'second' } })
  assert.equal(s.row.config.baseUrl, TWO)
  await s.update({ config: { baseUrl: ONE }, credentials: null })
  assert.equal(s.row.credentials_encrypted, null, 'an explicit null is an answer too')

  // `url` takes over once `baseUrl` is cleared.
  const t = await stored({ baseUrl: ONE, url: TWO }, { bearerToken: 'first' })
  await t.refused({ config: { baseUrl: null } }, ['credentials'])

  // Found by name rather than by id: the same row, the same rule.
  await assert.rejects(t.registry.upsertExternalSystem({ ...base, config: { baseUrl: TWO } }), { code: 'EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED' })
}

async function secretsInTheConfigCountToo() {
  const h = await stored({ baseUrl: ONE, headers: { 'X-Auth': 'topsecret' } })
  await h.refused({ config: { baseUrl: TWO } }, ['headers'])
  // What the edit form sends: the public projection, with the address changed.
  await h.refused({ config: { ...await h.publicConfig(), baseUrl: TWO } }, ['headers'])
  await h.update({ config: { baseUrl: TWO, headers: null } })

  const both = await stored({ baseUrl: ONE, headers: { 'X-Auth': 'topsecret' }, apiKeyHeader: 'X-Key' }, { apiKey: 'first' })
  await both.refused({ config: { baseUrl: TWO }, credentials: { apiKey: 'second' } }, ['headers', 'apiKeyHeader'])
  await both.refused({ config: { baseUrl: TWO, headers: {}, apiKeyHeader: 'X-Key' } }, ['credentials'])
  await both.update({ config: { baseUrl: TWO, headers: {}, apiKeyHeader: 'X-Key' }, credentials: { apiKey: 'second' } })

  const carriers = [{ headers: { 'X-Auth': 'topsecret' } }, { query: { sig: 'topsecret' } }, { path: '/orders?sig=topsecret' }, { upsertPath: '/save?sig=topsecret' }]
  for (const carrier of carriers) {
    const s = await stored({ baseUrl: ONE, objects: { orders: { path: '/orders', ...carrier } } })
    await s.refused({ config: { baseUrl: TWO } }, ['objects'])
    await s.update({ config: { baseUrl: TWO, objects: { orders: { path: '/orders' } } } })
  }
  const short = await stored({ baseUrl: ONE, objects: { orders: '/orders?sig=topsecret', items: '/items' } })
  await short.refused({ config: { baseUrl: TWO } }, ['objects'])
  await short.update({ config: { baseUrl: TWO, objects: { orders: '/orders' } } })
}

async function aPrototypeKeyDoesNotStandInForTheAddress() {
  const s = await stored({ baseUrl: ONE }, { bearerToken: 'first' })
  await s.refused({ config: JSON.parse(`{"baseUrl":null,"url":"${TWO}","__proto__":{"baseUrl":"${ONE}"}}`) }, ['credentials'])
  const t = await stored({ url: ONE }, { bearerToken: 'first' })
  await t.refused({ config: JSON.parse(`{"url":"${TWO}","__proto__":{"baseUrl":"${ONE}"}}`) }, ['credentials'])
}

async function nothingStoredNothingToState() {
  const s = await stored({ baseUrl: ONE, headers: {}, healthPath: '/ping', objects: { orders: { path: '/orders', query: {} } } })
  await s.update({ config: { baseUrl: TWO } })
  assert.equal(s.row.config.baseUrl, TWO)
}

async function otherKindsAreUntouched() {
  for (const kind of ['erp:k3-wise-webapi', 'bridge:legacy-sql-readonly']) {
    const s = await stored({ baseUrl: ONE, headers: { 'X-Auth': 'topsecret' } }, { sessionId: 'first' }, kind)
    const cipher = s.row.credentials_encrypted
    await s.update({ config: { baseUrl: TWO } })
    assert.deepEqual([s.row.config.baseUrl, s.row.config.headers['X-Auth'], s.row.credentials_encrypted], [TWO, 'topsecret', cipher])
  }
}

async function twoSavesNeverMixASecretWithAnotherAddress() {
  const race = async (credentials, first, late) => {
    const s = await stored({ baseUrl: ONE }, credentials)
    const { updateRow } = s.db
    s.db.updateRow = async (...args) => {
      s.db.updateRow = updateRow
      await s.update(first)
      return updateRow(...args)
    }
    return { ...s, late: s.update(late) }
  }
  const lost = { code: 'EXTERNAL_SYSTEM_CHANGED_MEANWHILE' }
  const old = { bearerToken: 'first' }
  const rotate = { credentials: { bearerToken: 'for-one' } }

  await assert.rejects((await race(old, { config: { baseUrl: TWO }, credentials: { bearerToken: 'for-two' } }, { config: { timeoutMs: 5000 } })).late, lost)
  await assert.rejects((await race(old, { config: { baseUrl: TWO }, credentials: { bearerToken: 'for-two' } }, rotate)).late, lost)
  // No ciphertext on either side of the move: only the address tells the two apart.
  await assert.rejects((await race(null, { config: { baseUrl: TWO }, credentials: null }, rotate)).late, lost)
  await assert.rejects((await race(null, rotate, { config: { baseUrl: TWO } })).late, lost)

  const both = await race(old, rotate, { config: { timeoutMs: 5000 } })
  await both.late
  assert.equal(both.row.config.timeoutMs, 5000, 'a new secret and an unrelated setting do not get in each other\'s way')
}

async function theOriginIsTheOneTheAdapterDials() {
  const cases = [
    { baseUrl: ONE }, { url: TWO }, { baseUrl: ONE, url: TWO }, { baseUrl: '', url: TWO }, { baseUrl: 'HTTPS://One.Example.Test:443' },
    { baseUrl: 'http://one.example.test:80' }, { baseUrl: ' https://one.example.test ' }, { baseUrl: 'ftp://one.example.test' },
    { baseUrl: 'nonsense' }, { baseUrl: ['https://one.example.test'] }, {},
  ]
  for (const config of cases) {
    let dialled = null
    try {
      const adapter = createHttpAdapter({
        system: { id: 's', name: 's', kind: 'http', role: 'source', config: { ...config, objects: { o: { path: '/o', operations: ['read'] } } } },
        fetchImpl: async (url) => {
          dialled = new URL(url).origin
          return new Response('[]', { headers: { 'content-type': 'application/json' } })
        },
      })
      await adapter.read({ object: 'o' })
    } catch {
      // Refused before anything was dialled.
    }
    assert.equal(httpOrigin(config), dialled, JSON.stringify(config))
  }
}

async function main() {
  await sameOriginNeedsNothing()
  await anotherOriginNeedsTheSecretAgain()
  await secretsInTheConfigCountToo()
  await aPrototypeKeyDoesNotStandInForTheAddress()
  await nothingStoredNothingToState()
  await otherKindsAreUntouched()
  await twoSavesNeverMixASecretWithAnotherAddress()
  await theOriginIsTheOneTheAdapterDials()
  console.log('✓ external-system rebind: another origin needs its authentication details again')
}

main().catch((error) => { console.error(error); process.exit(1) })
