import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { scenario, configure, prepareSource, sourceConfig } from './stock-prep-offline-sandbox.mjs'

const require = createRequire(import.meta.url)
const lib = '../../plugins/plugin-integration-core/lib/'
const { createCustomerPackCatalog } = require(lib + 'stock-preparation-customer-pack-catalog.cjs')
const { createConfiguredExtFieldMapping } = require(lib + 'stock-preparation-ext-field-mapping-config.cjs')
const { normalizeStockPreparationActionConfig } = require(lib + 'stock-preparation-table-actions.cjs')

test('settings are restricted to the two isolated synthetic deployments', () => {
  assert.throws(() => scenario({ OFFLINE_CASE: 'other' }), /CASE_INVALID/)
  assert.throws(() => scenario({ OFFLINE_CASE: 'beta', OFFLINE_TENANT: 'unapproved' }), /TENANT_INVALID/)
  assert.throws(() => scenario({ OFFLINE_CASE: 'alpha', OFFLINE_API: 'https://example.invalid/api' }), /API_INVALID/)
  assert.throws(() => sourceConfig('postgresql://external.invalid/metasheet'), /DB_INVALID/)
  assert.throws(() => sourceConfig('postgresql://metasheet@postgres:5432/other'), /DB_INVALID/)
})

for (const id of ['alpha', 'beta']) {
  test(id + ' generates a valid two-field pack and an action with no inline credentials', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ms-sandbox-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const spec = scenario({ OFFLINE_CASE: id })
    assert.equal(spec.projectNo, id === 'alpha' ? 'SYN-PROJ-0001' : 'SYN-PROJ-0002')
    await configure(spec, dir)
    const read = name => readFile(join(dir, name), 'utf8')
    const env = (await read('sandbox.env')).trim().split('\n')
    assert.equal(env.length, 5)
    const raw = JSON.parse(env.find(line => line.startsWith('INTEGRATION_CORE_STOCK_PREPARATION_TABLE_ACTIONS_JSON=')).split('=')[1])
    const action = normalizeStockPreparationActionConfig(raw[0])
    assert.equal(action.source.kind, 'data-source:sql-readonly')
    assert.equal(action.source.externalSystemId, spec.systemId)
    assert.equal(Object.keys(action.target.fieldIdMap).length, 37)
    const packs = JSON.parse(await read('packs.json'))
    const mapping = JSON.parse(await read('mapping.json'))
    const normalized = createConfiguredExtFieldMapping({
      config: { stockPreparationExtFieldMapping: mapping }, packCatalog: createCustomerPackCatalog({ packs }),
    })
    assert.deepEqual(normalized.mappings.map(m => m.target), action.extensionFieldIds)
    const password = await read('source.password')
    assert.ok(/^[0-9a-f]{64}$/.test(password) && !env.join('').includes(password))
    assert.equal((await stat(join(dir, 'source.password'))).mode & 0o777, 0o600)
    await assert.rejects(configure(spec, dir), { code: 'EEXIST' })
    assert.ok(password === await read('source.password'))
  })
}

test('existing source or role stops before any SQL changes', async () => {
  const calls = []
  const db = { query: async sql => { calls.push(sql); return { rowCount: 1 } } }
  await assert.rejects(prepareSource(db, scenario({ OFFLINE_CASE: 'alpha' }), '1'.repeat(64)), /SOURCE_OCCUPIED/)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /^SELECT /)
})
