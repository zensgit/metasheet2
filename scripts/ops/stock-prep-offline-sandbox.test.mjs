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
  const url = 'postgresql://metasheet:' + '1'.repeat(64) + '@postgres:5432/metasheet?sslmode=disable'
  assert.equal(sourceConfig(url).database, 'metasheet')
  assert.throws(() => sourceConfig(url.replace('@postgres:', '@other:')), /DB_INVALID/)
  assert.throws(() => sourceConfig(url.replace('/metasheet?', '/other?')), /DB_INVALID/)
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

const { validateReport, validateRows } = await import('./stock-prep-offline-sandbox.mjs')

test('a green report must cover all steps and show first apply and second no-op', () => {
  const report = {
    summary: { pass: true, okCount: 8, skipCount: 0, failCount: 0 },
    steps: ['preflight', 'managed-tables', 'customer-pack', 'source-wiring', 'confirmation-queue',
      'acceptance-dry-run', 'acceptance-apply', 'acceptance-idempotent'].map(id => ({ id, status: 'OK' })),
    confirmationQueue: { confirmedCount: 1, pendingAfter: 0 },
    criterion1: { verdict: 'PASS', targetRowCount: 9, mappedExtNonEmptyFieldIds: ['a', 'b'] },
    criterion2: { verdict: 'PASS', counts: { skip: 9 } },
    acceptanceDryRun: { counts: { add: 9 } },
  }
  validateReport(report)
  assert.throws(() => validateReport({ ...report, steps: report.steps.slice(1) }), /STEPS/)
  assert.throws(() => validateReport({ ...report, criterion1: { ...report.criterion1, targetRowCount: 8 } }), /APPLY/)
  assert.throws(() => validateReport({ ...report, criterion2: { verdict: 'FAIL' } }), /REPLAY/)
  assert.throws(() => validateReport({ ...report, confirmationQueue: { confirmedCount: 0 } }), /CONFIRM/)
  report.steps[4].status = 'SKIP'
  assert.throws(() => validateReport(report), /STEPS/)
})

for (const deployment of ['alpha', 'beta']) {
  test(deployment + ' readback pins quantity to each occurrence, including both confirmed lines', () => {
    const spec = scenario({ OFFLINE_CASE: deployment })
    const keys = ['projectNo', 'idempotencyKey', 'componentCode', 'material', 'active', 'totalQuantity', ...spec.extensionFieldIds]
    const ids = Object.fromEntries(keys.map(key => [key, key]))
    const { duplicateResolvedKey, stableFingerprint } = require(lib + 'stock-preparation-conflict-planner.cjs').__internals
    const rows = [
      ['ROOT-A', 2], ['ROOT-A/SUB-B', 6], ['ROOT-A/SUB-C', 2],
      ['ROOT-A/SUB-B/LEAF-D', 24], ['ROOT-A/SUB-C/LEAF-D', 4], ['ROOT-A/SUB-B/LEAF-F', 30],
      ['ROOT-A/SUB-C/LEAF-E', 12], ['ROOT-A/SUB-B/LEAF-E', 6, 30], ['ROOT-A/SUB-B/LEAF-E', 12, 40],
    ].map(([line, totalQuantity, sortLine]) => {
      const path = line.split('/').map(part => 'SYN-PART-' + part)
      const base = JSON.stringify({ projectNo: spec.projectNo, componentSourceId: path.at(-1), parentSourceId: path.at(-2) ?? null, path })
      const idempotencyKey = sortLine ? duplicateResolvedKey(base, stableFingerprint(base), 'sortLine', sortLine) : base
      return { totalQuantity, projectNo: spec.projectNo, idempotencyKey, componentCode: 'a', material: 'b',
        ext_offlineCode: 'a', ext_offlineMaterial: 'b', active: true }
    })
    validateRows(spec, ids, [...rows].reverse())
    for (const [i, j] of [[3, 4], [7, 8]]) {
      const swapped = structuredClone(rows)
      swapped[i].totalQuantity = rows[j].totalQuantity
      swapped[j].totalQuantity = rows[i].totalQuantity
      assert.throws(() => validateRows(spec, ids, swapped), /ROWS/)
    }
    for (const altered of [{ idempotencyKey: rows[2].idempotencyKey }, { idempotencyKey: 'other' },
      { projectNo: 'other' }, { totalQuantity: 99 }, { totalQuantity: '2' }, { ext_offlineCode: '' }]) {
      const changed = [{ ...rows[0], ...altered }, ...rows.slice(1)]
      assert.throws(() => validateRows(spec, ids, changed), /ROWS/)
    }
    assert.throws(() => validateRows(spec, ids, rows.slice(1)), /ROWS/)
  })
}

test('only the reviewed synthetic pair may be applied with the exact, single-use preview token', async () => {
  const { rehearsalClient } = await import('./stock-prep-offline-sandbox.mjs')
  const spec = scenario({ OFFLINE_CASE: 'alpha' })
  let writes = 0
  const plan = { resolvedPolicy: 'keep_multiple_rows', resolvedGroupCount: 1, resolvedRowCount: 2,
    heldGroupCount: 0, heldRowCount: 0, tableScopeResolvedGroupCount: 1, resolvedPolicies: [{
      policy: 'keep_multiple_rows', scope: 'table_scope', discriminator: 'sortLine', rowCount: 2, fingerprint: 'synthetic',
    }] }
  const client = rehearsalClient(spec, async (url, init) => {
    if (init.method === 'PUT') {
      assert.equal(new URL(url).searchParams.get('projectNo'), spec.projectNo)
      assert.equal(JSON.parse(init.body).policies[0].fingerprint, 'synthetic')
      return Response.json({ ok: true })
    }
    if (url.endsWith('/apply')) {
      assert.deepEqual(JSON.parse(init.body).confirm, { dryRunToken: 't', acceptDuplicateResolution: true })
      writes++
    }
    return Response.json({ data: { canApply: true, dryRunToken: 't', counts: { add: 9, manual_confirm: 0 },
      evidence: { plan: { duplicateExpandedKeyResolution: plan } } } })
  })
  const route = spec.api + '/integration/table-actions/plm.stock-preparation.pull-bom.v1/'
  const send = (method, token = 't') => client(route + method, {
    method: 'POST', body: JSON.stringify({ parameters: { projectNo: spec.projectNo }, confirm: { dryRunToken: token } }),
  })
  await assert.rejects(send('apply'), /REVIEW/)
  await send('dry-run')
  await assert.rejects(send('apply', 'other'), /REVIEW/)
  await send('dry-run')
  await send('apply')
  await assert.rejects(send('apply'), /REVIEW/)
  for (const key of ['resolvedGroupCount', 'heldRowCount', 'resolvedRowCount', 'heldGroupCount', 'tableScopeResolvedGroupCount']) {
    plan[key]++
    await send('dry-run')
    await assert.rejects(send('apply'), /REVIEW/)
    plan[key]--
  }
  assert.equal(writes, 1)
})
