'use strict'

// Whose an HTTP connection is: the last person to give it authentication material or an address.

const assert = require('node:assert/strict')
const { isDeepStrictEqual } = require('node:util')
const path = require('node:path')
const { createExternalSystemRegistry } = require(path.join(__dirname, '..', 'lib', 'external-systems.cjs'))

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

const base = { tenantId: 't1', name: 'orders', kind: 'http', role: 'source', status: 'active' }

async function created(config = {}, input = {}) {
  const h = harness()
  const { id } = await h.registry.upsertExternalSystem({ ...base, principal: 'ann', credentials: { bearerToken: 'first' }, ...input, config: { baseUrl: ONE, ...config } })
  const [row] = h.rows
  return {
    ...h, row,
    owner: () => row.config.connectionOwnerId,
    by: (principal, change) => h.registry.upsertExternalSystem({ ...base, id, principal, ...change }),
  }
}

async function theClientNeverSaysWhoOwnsIt() {
  const s = await created({ connectionOwnerId: 'mallory' })
  assert.equal(s.owner(), 'ann')
  await s.by('bob', { config: { connectionOwnerId: 'bob' } })
  assert.equal(s.owner(), 'ann')
  await s.by('bob', { config: { connectionOwnerId: null, timeoutMs: 5000 } })
  assert.equal(s.owner(), 'ann')
}

async function givingMaterialOrAnAddressMakesItYours() {
  const headers = { 'X-Auth': 'one', Accept: 'a' }
  const withHeaders = () => created({ headers, objects: { o: { path: '/o', query: { sig: 'one' } } } })
  for (const change of [
    { credentials: { bearerToken: 'second' } },
    { credentials: null },
    { config: { headers: { ...headers, 'X-Auth': 'two' } } },
    { config: { headers: null } },
    { config: { apiKeyHeader: 'X-Key' } },
    { config: { objects: { o: { path: '/o', query: { sig: 'two' } } } } },
    { config: { objects: { o: { path: '/o?sig=two', query: { sig: 'one' } } } } },
    { config: { objects: { o: '/o?sig=two' } } },
  ]) {
    const s = await withHeaders()
    await s.by('bob', change)
    assert.equal(s.owner(), 'bob', JSON.stringify(change))
  }
  const open = await created({}, { credentials: undefined })
  await open.by('bob', { config: { baseUrl: TWO } })
  assert.equal(open.owner(), 'bob', 'nothing to give again, but the reads now go to where bob says')
}

async function anythingElseLeavesItWhoseItWas() {
  const headers = { 'X-Auth': 'one', Accept: 'a' }
  const s = await created({ headers, objects: { o: { path: '/o', query: { sig: 'one' } } } })
  const { config: shown } = await s.registry.getExternalSystem({ tenantId: 't1', id: s.row.id })
  for (const change of [
    { status: 'inactive' },
    { name: 'renamed' },
    { config: { baseUrl: 'https://one.example.test/v2/', timeoutMs: 5000 } },
    { config: { headers: { Accept: 'a', 'X-Auth': 'one' } } },
    { config: { objects: { o: { path: '/other', query: { sig: 'one' } } } } },
    { config: shown },
  ]) {
    await s.by('bob', change)
    assert.equal(s.owner(), 'ann', JSON.stringify(change))
  }
  await s.by('ann', { credentials: { bearerToken: 'second' } })
  assert.equal(s.owner(), 'ann')
}

async function aWriteByNobodyKnownLeavesNoOwner() {
  const s = await created()
  await s.by(undefined, { credentials: { bearerToken: 'second' } })
  assert.equal('connectionOwnerId' in s.row.config, false)
  await s.by('bob', { config: { timeoutMs: 5000 } })
  assert.equal('connectionOwnerId' in s.row.config, false, 'an edit without material does not claim it')
  await s.by('bob', { credentials: { bearerToken: 'third' } })
  assert.equal(s.owner(), 'bob')
  assert.equal('connectionOwnerId' in (await created({}, { principal: undefined })).row.config, false)
}

async function onlyHttpRowsCarryIt() {
  for (const kind of ['erp:k3-wise-webapi', 'bridge:legacy-sql-readonly']) {
    const s = await created({ connectionOwnerId: 'mallory' }, { kind })
    await s.by('bob', { kind, credentials: { bearerToken: 'second' }, config: { connectionOwnerId: 'bob' } })
    assert.equal('connectionOwnerId' in s.row.config, false)
  }
}

async function main() {
  await theClientNeverSaysWhoOwnsIt()
  await givingMaterialOrAnAddressMakesItYours()
  await anythingElseLeavesItWhoseItWas()
  await aWriteByNobodyKnownLeavesNoOwner()
  await onlyHttpRowsCarryIt()
  console.log('✓ external-system connection owner: the last person to give it material or an address')
}

main().catch((error) => { console.error(error); process.exit(1) })
